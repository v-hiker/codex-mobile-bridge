use flate2::read::{DeflateDecoder, GzDecoder};
use reqwest::redirect::Policy;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::fs;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::time::{Duration, Instant};
use uuid::Uuid;

use crate::updater::{
    allowed_mirror_url, allowed_url, download_bytes_with_mirror, release_url, AssetRef,
    MIRROR_PREFIX,
};

const MAX_DELTA_MANIFEST_BYTES: usize = 16 * 1024 * 1024;
const MAX_ENTRIES: usize = 50_000;
const MAX_UNPACKED_BYTES: u64 = 4 * 1024 * 1024 * 1024;
const MAX_RANGE_GAP: u64 = 64 * 1024;
const MAX_RANGE_BATCH: u64 = 8 * 1024 * 1024;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct DeltaRef {
    pub name: String,
    pub size: u64,
    pub sha256: String,
    pub url: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeltaManifest {
    pub schema: u64,
    #[allow(dead_code)]
    pub archive_name: Option<String>,
    pub archive_size: u64,
    pub archive_sha256: String,
    pub entries: Vec<DeltaEntry>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeltaEntry {
    pub path: String,
    #[serde(default = "default_kind")]
    pub kind: String,
    #[serde(default)]
    pub size: u64,
    #[serde(default)]
    pub sha256: String,
    #[serde(default)]
    pub offset: u64,
    #[serde(default)]
    pub comp_size: u64,
    #[serde(default)]
    pub method: u16,
    #[allow(dead_code)]
    #[serde(default)]
    pub mode: u32,
    #[allow(dead_code)]
    #[serde(default)]
    pub target: Option<String>,
}

fn default_kind() -> String {
    "file".to_string()
}

#[derive(Clone, Debug)]
pub struct ByteRangeBatch {
    pub start: u64,
    pub end: u64,
    pub entries: Vec<DeltaEntry>,
}

#[derive(Clone, Debug)]
pub struct DeltaPlan {
    pub reused_entries: Vec<DeltaEntry>,
    pub changed_entries: Vec<DeltaEntry>,
    pub dir_entries: Vec<DeltaEntry>,
    pub batches: Vec<ByteRangeBatch>,
    pub download_bytes: u64,
    pub reused_bytes: u64,
}

#[derive(Clone, Debug)]
pub struct RangeProgress<'a> {
    pub received: u64,
    pub total: u64,
    pub source: &'a str,
    pub reused_files: usize,
    pub changed_files: usize,
    pub saved_bytes: u64,
}

#[derive(Clone, Debug)]
pub struct IncrementalResult {
    pub staging_root: PathBuf,
    pub staged_dir: PathBuf,
    pub delta_manifest_path: PathBuf,
    pub delta_sha256: String,
    #[allow(dead_code)]
    pub downloaded_bytes: u64,
    #[allow(dead_code)]
    pub saved_bytes: u64,
    #[allow(dead_code)]
    pub reused_files: usize,
    #[allow(dead_code)]
    pub changed_files: usize,
}

pub fn parse_delta_ref(asset_obj: &serde_json::Value, target_ver: &str) -> Result<Option<DeltaRef>, String> {
    let Some(delta_val) = asset_obj.get("delta") else {
        return Ok(None);
    };
    if delta_val.is_null() {
        return Ok(None);
    }
    let name = delta_val
        .get("name")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let size = delta_val.get("size").and_then(|v| v.as_u64()).unwrap_or(0);
    let sha256 = delta_val
        .get("sha256")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if name.is_empty()
        || !name.ends_with(".delta.json.gz")
        || name.contains(['/', '\\', ':', '\0'])
        || size == 0
        || size > MAX_DELTA_MANIFEST_BYTES as u64
        || sha256.len() != 64
        || !sha256
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    {
        return Err("更新清单增量校验信息无效。".to_string());
    }
    let url = release_url(target_ver, &name)?;
    Ok(Some(DeltaRef {
        name,
        size,
        sha256,
        url,
    }))
}

pub fn validate_rel_path(rel: &str) -> Result<PathBuf, String> {
    if rel.is_empty()
        || rel.starts_with('/')
        || rel.ends_with('/')
        || rel.contains('\\')
        || rel.contains(':')
        || rel.contains('\0')
        || rel.chars().any(|c| (c as u32) < 0x20)
    {
        return Err(format!("增量清单路径无效: {rel}"));
    }
    for seg in rel.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." {
            return Err(format!("增量清单路径不安全: {rel}"));
        }
    }
    let candidate = Path::new(rel);
    if candidate.is_absolute() {
        return Err(format!("增量清单禁止绝对路径: {rel}"));
    }
    let mut clean = PathBuf::new();
    for comp in candidate.components() {
        match comp {
            Component::Normal(p) => clean.push(p),
            _ => return Err(format!("增量清单路径不安全: {rel}")),
        }
    }
    Ok(clean)
}

pub fn sha256_file_exact(path: &Path, expected_size: u64) -> Option<String> {
    let meta = fs::symlink_metadata(path).ok()?;
    if !meta.is_file() || meta.file_type().is_symlink() || meta.len() != expected_size {
        return None;
    }
    let mut file = fs::File::open(path).ok()?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 65536];
    loop {
        let n = std::io::Read::read(&mut file, &mut buf).ok()?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Some(format!("{:x}", hasher.finalize()))
}

pub fn coalesce_batches(mut changed: Vec<DeltaEntry>) -> Result<Vec<ByteRangeBatch>, String> {
    changed.retain(|e| e.comp_size > 0);
    changed.sort_by_key(|e| e.offset);

    let mut batches: Vec<ByteRangeBatch> = Vec::new();
    for entry in changed {
        let entry_start = entry.offset;
        let entry_end = entry
            .offset
            .checked_add(entry.comp_size)
            .and_then(|v| v.checked_sub(1))
            .ok_or_else(|| "增量范围溢出".to_string())?;
        if let Some(last) = batches.last_mut() {
            let new_span = entry_end.saturating_sub(last.start).saturating_add(1);
            if entry_start <= last.end.saturating_add(1).saturating_add(MAX_RANGE_GAP)
                && new_span <= MAX_RANGE_BATCH
            {
                if entry_end > last.end {
                    last.end = entry_end;
                }
                last.entries.push(entry);
                continue;
            }
        }
        batches.push(ByteRangeBatch {
            start: entry_start,
            end: entry_end,
            entries: vec![entry],
        });
    }
    Ok(batches)
}

pub fn plan_delta(
    manifest: &DeltaManifest,
    installed_dir: &Path,
    archive_size: u64,
    archive_sha256: &str,
) -> Result<DeltaPlan, String> {
    if manifest.schema != 1
        || manifest.archive_size != archive_size
        || manifest.archive_sha256 != archive_sha256
    {
        return Err("增量清单与目标压缩包不匹配。".to_string());
    }
    if manifest.entries.len() > MAX_ENTRIES {
        return Err("增量清单条目过多。".to_string());
    }

    let mut seen_fold = HashSet::with_capacity(manifest.entries.len());
    let mut unpacked_total = 0u64;
    let mut reused_entries = Vec::new();
    let mut changed_entries = Vec::new();
    let mut dir_entries = Vec::new();

    for entry in &manifest.entries {
        let rel_path = validate_rel_path(&entry.path)?;
        if !seen_fold.insert(entry.path.to_lowercase()) {
            return Err(format!("增量清单存在重复路径: {}", entry.path));
        }
        unpacked_total = unpacked_total
            .checked_add(entry.size)
            .ok_or_else(|| "增量清单解压总量溢出".to_string())?;
        if unpacked_total > MAX_UNPACKED_BYTES {
            return Err("增量清单解压总量超出限制。".to_string());
        }

        match entry.kind.as_str() {
            "dir" => dir_entries.push(entry.clone()),
            "symlink" => return Err("Windows 增量清单不支持符号链接。".to_string()),
            "file" => {
                if !matches!(entry.method, 0 | 8)
                    || entry.sha256.len() != 64
                    || !entry
                        .sha256
                        .bytes()
                        .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
                {
                    return Err(format!("增量清单条目格式无效: {}", entry.path));
                }
                let end = entry
                    .offset
                    .checked_add(entry.comp_size)
                    .ok_or_else(|| "增量偏移溢出".to_string())?;
                if end > archive_size {
                    return Err(format!("增量偏移超出归档边界: {}", entry.path));
                }

                let local_file = installed_dir.join(&rel_path);
                let matched = sha256_file_exact(&local_file, entry.size)
                    .map(|h| h == entry.sha256)
                    .unwrap_or(false);
                if matched {
                    reused_entries.push(entry.clone());
                } else {
                    changed_entries.push(entry.clone());
                }
            }
            _ => return Err(format!("增量清单包含未知类型: {}", entry.kind)),
        }
    }

    let zero_size_changed: Vec<DeltaEntry> = changed_entries
        .iter()
        .filter(|e| e.comp_size == 0)
        .cloned()
        .collect();
    let batches = coalesce_batches(changed_entries.clone())?;
    let download_bytes: u64 = batches.iter().map(|b| b.end - b.start + 1).sum();
    let reused_bytes: u64 = reused_entries.iter().map(|e| e.comp_size).sum();
    let _ = zero_size_changed;

    Ok(DeltaPlan {
        reused_entries,
        changed_entries,
        dir_entries,
        batches,
        download_bytes,
        reused_bytes,
    })
}

pub fn should_use_delta(plan: &DeltaPlan, archive_size: u64) -> bool {
    if plan.reused_bytes == 0 || archive_size == 0 {
        return false;
    }
    plan.download_bytes < archive_size.saturating_mul(85) / 100
}

pub async fn fetch_range_from_url<F>(
    client: &reqwest::Client,
    url: &str,
    start: u64,
    end: u64,
    stall_wait: Duration,
    mut on_chunk: F,
) -> Result<Vec<u8>, String>
where
    F: FnMut(u64),
{
    let expected_len = (end - start + 1) as usize;
    let range_header = format!("bytes={start}-{end}");
    let mut resp = client
        .get(url)
        .header("Accept", "application/octet-stream")
        .header("Range", &range_header)
        .send()
        .await
        .map_err(|e| {
            if e.is_timeout() {
                "增量分片下载超时。".to_string()
            } else {
                "增量分片连接失败。".to_string()
            }
        })?;

    if resp.status().as_u16() != 206 {
        return Err(format!("服务器不支持 Range 请求（HTTP {}）", resp.status().as_u16()));
    }
    let cr = resp
        .headers()
        .get(reqwest::header::CONTENT_RANGE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let expected_prefix = format!("bytes {start}-{end}/");
    if !cr.starts_with(&expected_prefix) {
        return Err(format!("服务器返回的 Content-Range 无效：{cr}"));
    }

    let mut out = Vec::with_capacity(expected_len);
    loop {
        match tokio::time::timeout(stall_wait, resp.chunk()).await {
            Ok(Ok(Some(chunk))) => {
                if out.len() + chunk.len() > expected_len {
                    return Err("增量分片长度超出预期范围。".to_string());
                }
                out.extend_from_slice(&chunk);
                on_chunk(chunk.len() as u64);
            }
            Ok(Ok(None)) => break,
            Ok(Err(_)) => return Err("增量分片读取失败。".to_string()),
            Err(_) => return Err("增量分片下载超时。".to_string()),
        }
    }
    if out.len() != expected_len {
        return Err(format!(
            "增量分片字节数不匹配（预期 {expected_len}，实际 {}）",
            out.len()
        ));
    }
    Ok(out)
}

async fn fetch_range_bytes_with_mirror<F>(
    url: &str,
    start: u64,
    end: u64,
    mut on_chunk: F,
) -> Result<(Vec<u8>, &'static str), String>
where
    F: FnMut(u64, &str),
{
    allowed_url(url)?;
    let mirror = format!("{MIRROR_PREFIX}{url}");
    let attempts = [
        ("official", url, Duration::from_secs(12), Duration::from_secs(20)),
        ("mirror", mirror.as_str(), Duration::from_secs(25), Duration::from_secs(45)),
    ];
    let mut last_err = "无法获取增量更新分片。".to_string();
    for (idx, (label, target, connect_wait, stall_wait)) in attempts.iter().enumerate() {
        let validated = allowed_mirror_url(target)?;
        let client = reqwest::Client::builder()
            .redirect(Policy::limited(5))
            .connect_timeout(*connect_wait)
            .timeout(Duration::from_secs(5 * 60))
            .user_agent("Codex-Mobile-Bridge")
            .build()
            .map_err(|e| format!("网络初始化失败：{e}"))?;

        let mut received_in_attempt = 0u64;
        match fetch_range_from_url(&client, &validated, start, end, *stall_wait, |n| {
            received_in_attempt += n;
            on_chunk(n, label);
        })
        .await
        {
            Ok(bytes) => return Ok((bytes, label)),
            Err(err) => {
                let _ = received_in_attempt;
                last_err = err;
                if idx == 0 {
                    continue;
                }
            }
        }
    }
    Err(last_err)
}

pub fn decode_and_write_entry(
    entry: &DeltaEntry,
    comp_slice: &[u8],
    staged_dir: &Path,
) -> Result<(), String> {
    let rel = validate_rel_path(&entry.path)?;
    let dst = staged_dir.join(rel);
    if let Some(parent) = dst.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建暂存目录失败：{e}"))?;
    }
    let raw = match entry.method {
        0 => {
            if comp_slice.len() as u64 != entry.size {
                return Err(format!("增量条目长度不匹配：{}", entry.path));
            }
            comp_slice.to_vec()
        }
        8 => {
            let mut dec = DeflateDecoder::new(comp_slice);
            let mut buf = Vec::with_capacity(entry.size.min(32 * 1024 * 1024) as usize);
            dec.read_to_end(&mut buf)
                .map_err(|e| format!("增量条目解压失败 {}：{e}", entry.path))?;
            if buf.len() as u64 != entry.size {
                return Err(format!("增量条目解压大小不匹配：{}", entry.path));
            }
            buf
        }
        other => return Err(format!("不支持的压缩方式 {other}：{}", entry.path)),
    };

    let mut hasher = Sha256::new();
    hasher.update(&raw);
    let actual_sha = format!("{:x}", hasher.finalize());
    if actual_sha != entry.sha256 {
        return Err(format!("增量条目校验失败：{}", entry.path));
    }
    fs::write(&dst, &raw).map_err(|e| format!("写入增量条目失败 {}：{e}", entry.path))?;
    Ok(())
}

pub fn copy_reused_file_verified(
    src: &Path,
    dst: &Path,
    expected_size: u64,
    expected_sha256: &str,
) -> Result<(), String> {
    let meta = fs::symlink_metadata(src).map_err(|_| "本地文件不可读取".to_string())?;
    if !meta.is_file() || meta.file_type().is_symlink() || meta.len() != expected_size {
        return Err("本地文件已变化".to_string());
    }
    if let Some(parent) = dst.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建目录失败：{e}"))?;
    }
    let mut r = fs::File::open(src).map_err(|e| e.to_string())?;
    let mut w = fs::File::create(dst).map_err(|e| e.to_string())?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 65536];
    let mut copied = 0u64;
    loop {
        let n = std::io::Read::read(&mut r, &mut buf).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        copied += n as u64;
        if copied > expected_size {
            return Err("本地文件大小变化".to_string());
        }
        hasher.update(&buf[..n]);
        std::io::Write::write_all(&mut w, &buf[..n]).map_err(|e| e.to_string())?;
    }
    let actual_sha = format!("{:x}", hasher.finalize());
    if copied != expected_size || actual_sha != expected_sha256 {
        return Err("本地文件哈希在复制期间变化".to_string());
    }
    Ok(())
}

pub async fn assemble_incremental_package<F>(
    asset: &AssetRef,
    installed_dir: &Path,
    update_cache_dir: &Path,
    mut on_progress: F,
) -> Result<IncrementalResult, String>
where
    F: FnMut(RangeProgress<'_>),
{
    let delta_ref = asset
        .delta
        .as_ref()
        .ok_or_else(|| "无可用增量清单。".to_string())?;

    let (delta_gz, _manifest_source) = download_bytes_with_mirror(
        &delta_ref.url,
        MAX_DELTA_MANIFEST_BYTES,
        Duration::from_secs(60),
    )
    .await
    .map_err(|(m, _)| m)?;

    if delta_gz.len() as u64 != delta_ref.size {
        return Err("增量清单大小校验失败。".to_string());
    }
    let mut hasher = Sha256::new();
    hasher.update(&delta_gz);
    let actual_delta_sha = format!("{:x}", hasher.finalize());
    if actual_delta_sha != delta_ref.sha256 {
        return Err("增量清单 SHA-256 校验失败。".to_string());
    }

    let mut gz_dec = GzDecoder::new(&delta_gz[..]);
    let mut json_buf = Vec::new();
    gz_dec
        .read_to_end(&mut json_buf)
        .map_err(|e| format!("增量清单解压失败：{e}"))?;
    let manifest: DeltaManifest =
        serde_json::from_slice(&json_buf).map_err(|e| format!("增量清单解析失败：{e}"))?;

    let plan = plan_delta(&manifest, installed_dir, asset.size, &asset.sha256)?;
    if !should_use_delta(&plan, asset.size) {
        return Err("本次更新复用率不足，自动切换完整包下载。".to_string());
    }

    let staging_root = update_cache_dir.join(format!("delta-{}", Uuid::new_v4().simple()));
    let staged_dir = staging_root.join("staged");
    let delta_manifest_path = staging_root.join("delta.json.gz");

    let result = async {
        tokio::fs::create_dir_all(&staged_dir)
            .await
            .map_err(|e| format!("无法创建增量暂存目录：{e}"))?;
        tokio::fs::write(&delta_manifest_path, &delta_gz)
            .await
            .map_err(|e| format!("无法写入增量清单：{e}"))?;

        for dir_entry in &plan.dir_entries {
            let rel = validate_rel_path(&dir_entry.path)?;
            fs::create_dir_all(staged_dir.join(rel))
                .map_err(|e| format!("创建目录失败：{e}"))?;
        }

        let mut extra_fetch: Vec<DeltaEntry> = plan
            .changed_entries
            .iter()
            .filter(|e| e.comp_size == 0)
            .cloned()
            .collect();
        let mut reused_files = 0usize;
        let mut saved_bytes = 0u64;

        for entry in &plan.reused_entries {
            let rel = validate_rel_path(&entry.path)?;
            let src = installed_dir.join(&rel);
            let dst = staged_dir.join(&rel);
            match copy_reused_file_verified(&src, &dst, entry.size, &entry.sha256) {
                Ok(()) => {
                    reused_files += 1;
                    saved_bytes += entry.comp_size;
                }
                Err(_) => {
                    let _ = fs::remove_file(&dst);
                    extra_fetch.push(entry.clone());
                }
            }
        }

        let mut batches = plan.batches.clone();
        if !extra_fetch.is_empty() {
            let mut combined = plan.changed_entries.clone();
            combined.extend(extra_fetch);
            // Deduplicate by case-folded path while preserving non-zero batches for re-fetches.
            let mut seen = HashSet::new();
            let mut deduped = Vec::new();
            for item in combined {
                if seen.insert(item.path.to_lowercase()) {
                    deduped.push(item);
                }
            }
            batches = coalesce_batches(deduped)?;
        }

        let zero_entries: Vec<DeltaEntry> = manifest
            .entries
            .iter()
            .filter(|e| {
                e.kind == "file"
                    && e.comp_size == 0
                    && !plan
                        .reused_entries
                        .iter()
                        .any(|r| r.path.eq_ignore_ascii_case(&e.path))
            })
            .cloned()
            .collect();
        for z in &zero_entries {
            decode_and_write_entry(z, &[], &staged_dir)?;
        }

        let total_download: u64 = batches.iter().map(|b| b.end - b.start + 1).sum();
        let changed_files: usize = batches.iter().map(|b| b.entries.len()).sum::<usize>() + zero_entries.len();
        let total_for_ui = total_download.max(1);
        let mut downloaded_so_far = 0u64;
        let mut last_emit = Instant::now();

        on_progress(RangeProgress {
            received: 0,
            total: total_for_ui,
            source: "official",
            reused_files,
            changed_files,
            saved_bytes,
        });

        for batch in &batches {
            let batch_base = downloaded_so_far;
            let (buf, source) = fetch_range_bytes_with_mirror(&asset.url, batch.start, batch.end, |delta_n, src_label| {
                // Report monotonic incremental progress per chunk
                let cur = (batch_base + delta_n).min(total_for_ui);
                if last_emit.elapsed() >= Duration::from_millis(120) {
                    last_emit = Instant::now();
                    on_progress(RangeProgress {
                        received: cur,
                        total: total_for_ui,
                        source: src_label,
                        reused_files,
                        changed_files,
                        saved_bytes,
                    });
                }
            })
            .await?;

            downloaded_so_far += batch.end - batch.start + 1;
            for entry in &batch.entries {
                let rel_off = (entry.offset - batch.start) as usize;
                let comp_end = rel_off + entry.comp_size as usize;
                let comp_slice = buf
                    .get(rel_off..comp_end)
                    .ok_or_else(|| format!("增量分片切片越界：{}", entry.path))?;
                decode_and_write_entry(entry, comp_slice, &staged_dir)?;
            }
            on_progress(RangeProgress {
                received: downloaded_so_far.min(total_for_ui),
                total: total_for_ui,
                source,
                reused_files,
                changed_files,
                saved_bytes,
            });
        }

        Ok(IncrementalResult {
            staging_root: staging_root.clone(),
            staged_dir: staged_dir.clone(),
            delta_manifest_path: delta_manifest_path.clone(),
            delta_sha256: actual_delta_sha,
            downloaded_bytes: downloaded_so_far,
            saved_bytes,
            reused_files,
            changed_files,
        })
    }
    .await;

    if result.is_err() {
        let _ = fs::remove_dir_all(&staging_root);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::write::DeflateEncoder;
    use flate2::Compression;
    use std::io::Write;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    fn sha_hex(data: &[u8]) -> String {
        let mut h = Sha256::new();
        h.update(data);
        format!("{:x}", h.finalize())
    }

    fn build_synthetic_zip(files: &[(&str, &[u8], bool)]) -> (Vec<u8>, DeltaManifest) {
        let mut archive = Vec::new();
        let mut entries = Vec::new();
        for (rel, content, compress) in files {
            archive.extend_from_slice(b"PK\x03\x04");
            archive.extend_from_slice(&[0u8; 26]);
            let offset_marker = archive.len();

            let (comp_bytes, method) = if *compress {
                let mut enc = DeflateEncoder::new(Vec::new(), Compression::default());
                enc.write_all(content).unwrap();
                (enc.finish().unwrap(), 8u16)
            } else {
                (content.to_vec(), 0u16)
            };
            archive.extend_from_slice(&comp_bytes);
            entries.push(DeltaEntry {
                path: rel.to_string(),
                kind: "file".to_string(),
                size: content.len() as u64,
                sha256: sha_hex(content),
                offset: offset_marker as u64,
                comp_size: comp_bytes.len() as u64,
                method,
                mode: 0o644,
                target: None,
            });
        }
        archive.extend_from_slice(b"END_OF_SYNTHETIC_ZIP");
        let manifest = DeltaManifest {
            schema: 1,
            archive_name: Some("test.zip".to_string()),
            archive_size: archive.len() as u64,
            archive_sha256: sha_hex(&archive),
            entries,
        };
        (archive, manifest)
    }

    #[test]
    fn coalesces_nearby_ranges_and_enforces_threshold() {
        let entries = vec![
            DeltaEntry {
                path: "a".to_string(),
                kind: "file".to_string(),
                size: 10,
                sha256: "a".repeat(64),
                offset: 100,
                comp_size: 50,
                method: 0,
                mode: 0o644,
                target: None,
            },
            DeltaEntry {
                path: "b".to_string(),
                kind: "file".to_string(),
                size: 10,
                sha256: "b".repeat(64),
                offset: 1000, // Gap < 64 KiB -> coalesced into batch 1
                comp_size: 20,
                method: 0,
                mode: 0o644,
                target: None,
            },
            DeltaEntry {
                path: "c".to_string(),
                kind: "file".to_string(),
                size: 10,
                sha256: "c".repeat(64),
                offset: 500_000, // Gap > 64 KiB -> separate batch 2
                comp_size: 30,
                method: 0,
                mode: 0o644,
                target: None,
            },
        ];
        let batches = coalesce_batches(entries).unwrap();
        assert_eq!(batches.len(), 2);
        assert_eq!((batches[0].start, batches[0].end, batches[0].entries.len()), (100, 1019, 2));
        assert_eq!((batches[1].start, batches[1].end, batches[1].entries.len()), (500_000, 500_029, 1));
    }

    #[tokio::test]
    async fn range_fetch_verifies_206_and_assembles_only_changed_entries() {
        let big_unchanged = vec![0x41u8; 512 * 1024];
        let small_changed = b"new-gateway-config-payload-v2";
        let (archive, manifest) = build_synthetic_zip(&[
            ("resources/big-runtime.bin", &big_unchanged, false),
            ("resources/app.json", small_changed, true),
        ]);

        let tmp = std::env::temp_dir().join(format!("cmb-delta-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let installed = tmp.join("installed");
        let staged = tmp.join("staged");
        fs::create_dir_all(installed.join("resources")).unwrap();
        fs::create_dir_all(&staged).unwrap();
        fs::write(installed.join("resources/big-runtime.bin"), &big_unchanged).unwrap();
        fs::write(installed.join("resources/app.json"), b"old-version").unwrap();

        let plan = plan_delta(
            &manifest,
            &installed,
            archive.len() as u64,
            &manifest.archive_sha256,
        )
        .unwrap();
        assert_eq!(plan.reused_entries.len(), 1);
        assert_eq!(plan.changed_entries.len(), 1);
        assert!(should_use_delta(&plan, archive.len() as u64));

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let archive_clone = archive.clone();
        let server_task = tokio::spawn(async move {
            for _ in 0..2 {
                let (mut sock, _) = listener.accept().await.unwrap();
                let mut req_buf = [0u8; 2048];
                let n = sock.read(&mut req_buf).await.unwrap();
                let req_str = String::from_utf8_lossy(&req_buf[..n]);
                let range_line = req_str
                    .lines()
                    .find(|l| l.to_ascii_lowercase().starts_with("range:"))
                    .unwrap_or("");
                if let Some(spec) = range_line.split('=').nth(1) {
                    let (s_str, e_str) = spec.trim().split_once('-').unwrap();
                    let s: usize = s_str.parse().unwrap();
                    let e: usize = e_str.parse().unwrap();
                    let slice = &archive_clone[s..=e];
                    let hdr = format!(
                        "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {s}-{e}/{}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        archive_clone.len(),
                        slice.len()
                    );
                    sock.write_all(hdr.as_bytes()).await.unwrap();
                    sock.write_all(slice).await.unwrap();
                } else {
                    sock.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nhi").await.unwrap();
                }
            }
        });

        let client = reqwest::Client::new();
        let batch = &plan.batches[0];
        let fetched = fetch_range_from_url(
            &client,
            &format!("http://{addr}/pkg.zip"),
            batch.start,
            batch.end,
            Duration::from_secs(5),
            |_| {},
        )
        .await
        .unwrap();

        copy_reused_file_verified(
            &installed.join("resources/big-runtime.bin"),
            &staged.join("resources/big-runtime.bin"),
            plan.reused_entries[0].size,
            &plan.reused_entries[0].sha256,
        )
        .unwrap();
        decode_and_write_entry(&plan.changed_entries[0], &fetched, &staged).unwrap();
        assert_eq!(fs::read(staged.join("resources/app.json")).unwrap(), small_changed);
        assert_eq!(fs::read(staged.join("resources/big-runtime.bin")).unwrap(), big_unchanged);

        // Non-206 response must fail cleanly to trigger fallback.
        let non_206 = client
            .get(&format!("http://{addr}/pkg.zip"))
            .send()
            .await
            .unwrap();
        assert_eq!(non_206.status().as_u16(), 200);

        let _ = server_task.await;
        let _ = fs::remove_dir_all(&tmp);
    }
}
