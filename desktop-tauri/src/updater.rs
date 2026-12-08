use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use ed25519_dalek::{pkcs8::DecodePublicKey, Signature, Verifier, VerifyingKey};
use reqwest::redirect::Policy;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::io::AsyncWriteExt;
use url::Url;
use uuid::Uuid;

pub const REPO: &str = "v-hiker/codex-mobile-bridge";
pub const RELEASES_URL: &str =
    "https://api.github.com/repos/v-hiker/codex-mobile-bridge/releases?per_page=100";
pub const MIRROR_PREFIX: &str = "https://gh-proxy.com/";
const MAX_PACKAGE: u64 = 1024 * 1024 * 1024;
const PENDING_TX_TIMEOUT_SECS: i64 = 15 * 60;
const PUBLIC_KEY_PEM: &str = include_str!("../../desktop/features/updates/update-public-key.pem");

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct SemVer {
    pub major: u64,
    pub minor: u64,
    pub patch: u64,
    pub channel_rank: u8,
    pub pre_num: u64,
}

pub fn parse_version(value: &str) -> Result<SemVer, String> {
    let (core, pre) = match value.split_once('-') {
        Some((c, p)) => (c, Some(p)),
        None => (value, None),
    };
    let mut parts = core.split('.');
    let major = parts
        .next()
        .and_then(parse_strict_uint)
        .ok_or_else(|| "更新版本格式无效。".to_string())?;
    let minor = parts
        .next()
        .and_then(parse_strict_uint)
        .ok_or_else(|| "更新版本格式无效。".to_string())?;
    let patch = parts
        .next()
        .and_then(parse_strict_uint)
        .ok_or_else(|| "更新版本格式无效。".to_string())?;
    if parts.next().is_some() {
        return Err("更新版本格式无效。".to_string());
    }
    let (channel_rank, pre_num) = match pre {
        None => (4, 0),
        Some(tag) => {
            let (kind, num_str) = tag
                .split_once('.')
                .ok_or_else(|| "更新版本格式无效。".to_string())?;
            let rank = match kind {
                "alpha" => 0,
                "beta" => 1,
                "preview" => 2,
                "rc" => 3,
                _ => return Err("更新版本格式无效。".to_string()),
            };
            let num = parse_strict_uint(num_str).ok_or_else(|| "更新版本格式无效。".to_string())?;
            (rank, num)
        }
    };
    Ok(SemVer {
        major,
        minor,
        patch,
        channel_rank,
        pre_num,
    })
}

fn parse_strict_uint(s: &str) -> Option<u64> {
    if s.is_empty() || (s.len() > 1 && s.starts_with('0')) || !s.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    s.parse().ok()
}

pub fn current_channel(v: &str) -> &'static str {
    if v.contains('-') {
        "preview"
    } else {
        "stable"
    }
}

pub fn release_url(v: &str, name: &str) -> Result<String, String> {
    parse_version(v)?;
    Ok(format!("https://github.com/{REPO}/releases/download/v{v}/{name}"))
}

pub fn asset_name(v: &str, format: &str) -> Result<String, String> {
    parse_version(v)?;
    if !matches!(format, "zip" | "exe") {
        return Err("此系统暂无应用内更新包。".to_string());
    }
    Ok(format!(
        "Codex-Mobile-Bridge-{v}-Windows-x64{}.{}",
        if format == "exe" { "-Setup" } else { "" },
        format
    ))
}

pub fn allowed_catalogue_url(value: &str) -> Result<String, String> {
    let prefix = format!("{RELEASES_URL}&page=");
    if let Some(page) = value.strip_prefix(&prefix) {
        if parse_strict_uint(page).filter(|&p| p >= 1).is_some() {
            return Ok(value.to_string());
        }
    }
    Err("更新地址未通过来源检查。".to_string())
}

pub fn allowed_url(value: &str) -> Result<String, String> {
    let url = Url::parse(value).map_err(|_| "更新地址未通过来源检查。".to_string())?;
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
        || url.fragment().is_some()
    {
        return Err("更新地址未通过来源检查。".to_string());
    }
    let host = url.host_str().unwrap_or("");
    if host == "api.github.com" && value != RELEASES_URL {
        return allowed_catalogue_url(value);
    }
    let download_prefix = format!("/{REPO}/releases/download/");
    if value == RELEASES_URL
        || (host == "github.com" && url.path().starts_with(&download_prefix))
        || matches!(
            host,
            "release-assets.githubusercontent.com" | "objects.githubusercontent.com"
        )
    {
        return Ok(url.into());
    }
    Err("更新地址未通过来源检查。".to_string())
}

pub fn allowed_mirror_url(value: &str) -> Result<String, String> {
    if let Some(nested) = value.strip_prefix(MIRROR_PREFIX) {
        allowed_url(nested)?;
        Ok(value.to_string())
    } else {
        allowed_url(value)
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct AssetRef {
    pub name: String,
    pub size: u64,
    #[allow(dead_code)]
    pub sha256: String,
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delta: Option<crate::delta::DeltaRef>,
}

pub enum InstallPackage {
    FullArchive(PathBuf),
    Incremental(crate::delta::IncrementalResult),
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct TransitionInfo {
    pub intent: String,
    pub from: String,
    pub to: String,
    #[serde(rename = "dataFormat")]
    pub data_format: String,
}

#[derive(Clone, Debug)]
pub struct Candidate {
    pub id: String,
    pub version: String,
    pub notes: String,
    pub asset: Option<AssetRef>,
    pub manual_install: bool,
    pub manual_release: bool,
    pub release_page: Option<String>,
    pub format: String,
    pub selected: bool,
    pub transition: TransitionInfo,
}

#[derive(Clone)]
struct CatalogueEntry {
    version: String,
    format: String,
    asset: AssetRef,
    has_manifest: bool,
    notes: String,
}

#[derive(Clone, Debug)]
pub struct Handoff {
    pub transaction: PathBuf,
    pub token: String,
    pub data_dir: PathBuf,
}

pub fn active_update_handoff(target: &Path, version: &str, pid: u32) -> Option<Handoff> {
    let tx = PathBuf::from(std::env::var_os("CMB_UPDATE_TRANSACTION")?);
    let data = PathBuf::from(std::env::var_os("CMB_UPDATE_DATA_DIR")?);
    let token = std::env::var("CMB_UPDATE_TOKEN").ok()?;
    if token.is_empty() || !tx.is_absolute() || !data.is_absolute() {
        return None;
    }
    let tx_parent = tx.parent()?;
    let target_parent = target.parent()?;
    if !paths_equal(tx_parent, target_parent) {
        return None;
    }
    if !tx
        .file_name()
        .and_then(|s| s.to_str())
        .map(|s| s.starts_with(".cmb-update-"))
        .unwrap_or(false)
    {
        return None;
    }
    let meta = fs::symlink_metadata(&tx).ok()?;
    if !meta.is_dir() || meta.file_type().is_symlink() || tx.join("result.json").exists() {
        return None;
    }
    let plan: Value = serde_json::from_str(&fs::read_to_string(tx.join("plan.json")).ok()?).ok()?;
    let ready: Value = serde_json::from_str(&fs::read_to_string(tx.join("ready.json")).ok()?).ok()?;
    let plan_target = Path::new(plan.get("target")?.as_str()?);
    let plan_data = Path::new(plan.get("dataDir")?.as_str()?);
    if !paths_equal(plan_target, target)
        || !paths_equal(plan_data, &data)
        || plan.get("token")?.as_str()? != token
        || plan.get("version")?.as_str()? != version
        || ready.get("token")?.as_str()? != token
    {
        return None;
    }
    if let Ok(launcher) = std::env::var("CMB_UPDATE_LAUNCHER_PID") {
        let lpid = parse_strict_uint(&launcher)? as u32;
        if lpid == 0 || lpid == pid {
            return None;
        }
        if tx.join("launched.json").exists() {
            let launched: Value =
                serde_json::from_str(&fs::read_to_string(tx.join("launched.json")).ok()?).ok()?;
            if launched.get("pid")?.as_u64()? != lpid as u64 {
                return None;
            }
        }
    } else if tx.join("launched.json").exists() {
        let launched: Value =
            serde_json::from_str(&fs::read_to_string(tx.join("launched.json")).ok()?).ok()?;
        if launched.get("pid")?.as_u64()? != pid as u64 {
            return None;
        }
    }
    Some(Handoff {
        transaction: tx,
        token,
        data_dir: data,
    })
}

fn paths_equal(a: &Path, b: &Path) -> bool {
    let ca = fs::canonicalize(a).unwrap_or_else(|_| a.to_path_buf());
    let cb = fs::canonicalize(b).unwrap_or_else(|_| b.to_path_buf());
    ca.to_string_lossy()
        .eq_ignore_ascii_case(&cb.to_string_lossy())
}

pub fn windows_install_target_writable(target: &Path) -> bool {
    let probe_name = format!(".cmb-write-probe-{}-{}", std::process::id(), Uuid::new_v4().simple());
    for dir in [Some(target), target.parent()].into_iter().flatten() {
        let probe = dir.join(&probe_name);
        match fs::OpenOptions::new().write(true).create_new(true).open(&probe) {
            Ok(f) => {
                drop(f);
                let _ = fs::remove_file(&probe);
            }
            Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => return false,
            Err(_) => return true,
        }
    }
    true
}

fn decode_pem_public_key(pem: &str) -> Result<VerifyingKey, String> {
    let b64: String = pem
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with("-----"))
        .collect();
    let der = BASE64
        .decode(b64)
        .map_err(|_| "更新清单签名无效。".to_string())?;
    VerifyingKey::from_public_key_der(&der).map_err(|_| "更新清单签名无效。".to_string())
}

fn verify_manifest(
    bytes: &[u8],
    current: &str,
    expected: &str,
    format: &str,
    channel: &str,
    intent: &str,
) -> Result<(String, String, Option<AssetRef>, bool, bool, Option<String>, TransitionInfo), String> {
    let envelope: Value =
        serde_json::from_slice(bytes).map_err(|_| "更新清单签名无效。".to_string())?;
    let payload_b64 = envelope
        .get("payload")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "更新清单签名无效。".to_string())?;
    let sig_b64 = envelope
        .get("signature")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "更新清单签名无效。".to_string())?;
    let payload_bytes = BASE64
        .decode(payload_b64)
        .map_err(|_| "更新清单签名无效。".to_string())?;
    let sig_bytes = BASE64
        .decode(sig_b64)
        .map_err(|_| "更新清单签名无效。".to_string())?;
    if sig_bytes.len() != 64 {
        return Err("更新清单签名无效。".to_string());
    }
    let key = decode_pem_public_key(PUBLIC_KEY_PEM)?;
    let sig = Signature::from_slice(&sig_bytes).map_err(|_| "更新清单签名无效。".to_string())?;
    key.verify(&payload_bytes, &sig)
        .map_err(|_| "更新清单签名无效。".to_string())?;

    let val: Value =
        serde_json::from_slice(&payload_bytes).map_err(|_| "更新版本不适用于当前应用。".to_string())?;
    if val.get("schema").and_then(|v| v.as_u64()) != Some(1)
        || val.get("version").and_then(|v| v.as_str()) != Some(expected)
    {
        return Err("更新版本不适用于当前应用。".to_string());
    }
    let target_ver = expected.to_string();
    let v_after = parse_version(&target_ver)?;
    let v_before = parse_version(current)?;
    let switching = intent == "switch-version";
    let returning =
        intent == "return-stable" && current_channel(current) == "preview" && channel == "stable" && !target_ver.contains('-');
    let data_format_str = val.get("dataFormat").and_then(|v| v.as_str());
    if !switching {
        let compatible_222 = current.starts_with("2.2.2-preview.")
            && target_ver == "2.2.1"
            && matches!(data_format_str, None | Some("bridge-data-v1"));
        if v_after == v_before
            || (v_after < v_before && (!returning || !compatible_222))
            || (channel == "stable" && target_ver.contains('-'))
            || (!current.contains('-') && target_ver.contains('-') && !(channel == "preview" && intent == "opt-in-preview"))
        {
            return Err("更新版本不适用于当前应用。".to_string());
        }
        if let Some(df) = data_format_str {
            if df != "bridge-data-v1" {
                return Err("此版本的数据格式兼容性尚未确认，已取消安装。".to_string());
            }
        }
    }

    let key_name = format!(
        "win32-x64{}",
        if format != "zip" {
            format!("-{format}")
        } else {
            String::new()
        }
    );
    let expected_name = asset_name(&target_ver, format)?;
    let notes = val
        .get("notes")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .chars()
        .take(20000)
        .collect::<String>();
    let transition = TransitionInfo {
        intent: intent.to_string(),
        from: current.to_string(),
        to: target_ver.clone(),
        data_format: if switching {
            "bridge-data-v1".to_string()
        } else {
            data_format_str.unwrap_or("bridge-data-v1").to_string()
        },
    };
    let asset_val = val.get("assets").and_then(|a| a.get(&key_name));
    if switching && asset_val.is_none() {
        return Ok((target_ver, notes, None, true, false, None, transition));
    }
    if !switching && format == "exe" && asset_val.is_none() {
        return Ok((
            target_ver.clone(),
            notes,
            None,
            false,
            true,
            Some(format!("https://github.com/{REPO}/releases/tag/v{target_ver}")),
            transition,
        ));
    }
    let asset_obj = asset_val.ok_or_else(|| "更新包校验信息不完整。".to_string())?;
    let a_name = asset_obj
        .get("name")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let a_size = asset_obj.get("size").and_then(|v| v.as_u64()).unwrap_or(0);
    let a_sha = asset_obj
        .get("sha256")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    if a_name != expected_name
        || a_size == 0
        || a_size > MAX_PACKAGE
        || a_sha.len() != 64
        || !a_sha.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    {
        return Err("更新包校验信息不完整。".to_string());
    }
    let delta = crate::delta::parse_delta_ref(asset_obj, &target_ver)?;
    let asset = AssetRef {
        name: expected_name.clone(),
        size: a_size,
        sha256: a_sha.to_string(),
        url: release_url(&target_ver, &expected_name)?,
        delta,
    };
    let manual_install = if switching {
        let compat = data_format_str == Some("bridge-data-v1")
            || (target_ver == "2.2.1" && data_format_str.is_none());
        !compat || format != "zip"
    } else {
        format == "exe"
    };
    Ok((
        target_ver,
        notes,
        Some(asset),
        manual_install,
        false,
        None,
        transition,
    ))
}

#[derive(Clone, Debug)]
pub struct CacheIdentity {
    pub version: String,
    pub platform: String,
    pub arch: String,
    pub format: String,
    #[allow(dead_code)]
    pub sha256: String,
}

pub fn cache_name(version: &str, sha256: &str, format: &str) -> String {
    format!("verified-{version}-win32-x64-{sha256}.{format}")
}

pub fn parse_cache_identity(id: &str) -> Option<CacheIdentity> {
    let rest = id.strip_prefix("verified-")?;
    let (body, format) = if let Some(b) = rest.strip_suffix(".zip") {
        (b, "zip")
    } else if let Some(b) = rest.strip_suffix(".exe") {
        (b, "exe")
    } else {
        return None;
    };
    let (prefix, sha) = body.rsplit_once('-')?;
    if sha.len() != 64 || !sha.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
        return None;
    }
    let version = prefix.strip_suffix("-win32-x64")?;
    if parse_version(version).is_err() {
        return None;
    }
    if cache_name(version, sha, format) != id {
        return None;
    }
    Some(CacheIdentity {
        version: version.to_string(),
        platform: "win32".to_string(),
        arch: "x64".to_string(),
        format: format.to_string(),
        sha256: sha.to_string(),
    })
}

pub fn clean_download_staging(directory: &Path) {
    let Ok(entries) = fs::read_dir(directory) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else { continue };
        if let Some(rest) = name_str
            .strip_prefix("download-")
            .or_else(|| name_str.strip_prefix("delta-"))
        {
            if !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_alphanumeric()) {
                if entry.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                    let _ = fs::remove_dir_all(entry.path());
                }
            }
        }
    }
}

pub fn reject_pending_transaction(target: &Path) -> Result<(), String> {
    let target_canon = fs::canonicalize(target).unwrap_or_else(|_| target.to_path_buf());
    let Some(parent) = target_canon.parent() else {
        return Ok(());
    };
    let Ok(entries) = fs::read_dir(parent) else {
        return Ok(());
    };
    for entry in entries.flatten() {
        let tx = entry.path();
        let name = entry.file_name();
        if !name.to_string_lossy().starts_with(".cmb-update-") {
            continue;
        }
        let Ok(meta) = fs::symlink_metadata(&tx) else { continue };
        if !meta.is_dir() || meta.file_type().is_symlink() {
            continue;
        }
        let Ok(plan_str) = fs::read_to_string(tx.join("plan.json")) else { continue };
        let Ok(plan) = serde_json::from_str::<Value>(&plan_str) else { continue };
        let Some(plan_target) = plan.get("target").and_then(|v| v.as_str()) else {
            continue;
        };
        if !paths_equal(Path::new(plan_target), &target_canon) {
            continue;
        }
        if tx.join("result.json").exists() {
            continue;
        }
        if tx.join("ready.json").exists()
            || tx.join("previous").exists()
            || tx.join("failed").exists()
        {
            return Err("上一次更新的恢复状态尚未确认，已保留备份；请检查更新日志并恢复后再试。".to_string());
        }
        let modified_secs = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0);
        let now_secs = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0);
        if now_secs - modified_secs > PENDING_TX_TIMEOUT_SECS {
            let _ = fs::remove_dir_all(&tx);
            continue;
        }
        if let Ok(helper_str) = fs::read_to_string(tx.join("helper.json")) {
            if let Ok(helper_val) = serde_json::from_str::<Value>(&helper_str) {
                if let Some(pid) = helper_val.get("pid").and_then(|v| v.as_u64()) {
                    if crate::win_system::process_alive(pid as u32) {
                        return Err("上一次更新事务尚未完成；请等待几分钟后再试。".to_string());
                    }
                    let _ = fs::remove_dir_all(&tx);
                    continue;
                }
            }
        }
        return Err("上一次更新事务尚未完成；请等待几分钟或重启电脑后再试。".to_string());
    }
    Ok(())
}

struct UpdaterInner {
    current: String,
    current_channel: String,
    channel: String,
    format: String,
    directory: PathBuf,
    skip_file: PathBuf,
    supported: bool,
    install_supported: bool,
    install_dir_protected: bool,
    checking: bool,
    skipping: bool,
    history_selected: bool,
    check_token: u64,
    catalogue_token: u64,
    candidate: Option<Candidate>,
    catalogue_assets: HashMap<String, CatalogueEntry>,
    cache_handoffs: HashSet<String>,
    state: Value,
}

pub struct Updater {
    inner: Arc<StdMutex<UpdaterInner>>,
    on_change: Arc<dyn Fn() + Send + Sync>,
}

impl Updater {
    pub fn new(
        current: String,
        directory: PathBuf,
        skip_file: PathBuf,
        supported: bool,
        install_supported: bool,
        install_dir_protected: bool,
        on_change: Arc<dyn Fn() + Send + Sync>,
    ) -> Self {
        let cur_chan = current_channel(&current).to_string();
        let format = if install_dir_protected {
            "exe".to_string()
        } else {
            "zip".to_string()
        };
        let initial_state = json!({
            "current": current,
            "currentChannel": cur_chan,
            "channel": cur_chan,
            "canInstall": supported && install_supported,
            "state": if supported { "idle" } else { "unsupported" }
        });
        Self {
            inner: Arc::new(StdMutex::new(UpdaterInner {
                current,
                current_channel: cur_chan.clone(),
                channel: cur_chan,
                format,
                directory,
                skip_file,
                supported,
                install_supported,
                install_dir_protected,
                checking: false,
                skipping: false,
                history_selected: false,
                check_token: 0,
                catalogue_token: 0,
                candidate: None,
                catalogue_assets: HashMap::new(),
                cache_handoffs: HashSet::new(),
                state: initial_state,
            })),
            on_change,
        }
    }

    pub fn status(&self) -> Value {
        self.inner
            .lock()
            .map(|g| g.state.clone())
            .unwrap_or(Value::Null)
    }

    pub fn busy(&self) -> bool {
        self.inner
            .lock()
            .map(|g| {
                matches!(
                    g.state.get("state").and_then(|v| v.as_str()),
                    Some("downloading" | "preparing" | "restarting")
                )
            })
            .unwrap_or(false)
    }

    pub fn can_install(&self) -> bool {
        self.inner
            .lock()
            .map(|g| g.supported && g.install_supported)
            .unwrap_or(false)
    }

    pub fn set_state(&self, state_name: &str, extra: Map<String, Value>) -> Value {
        let out = {
            let mut g = self.inner.lock().unwrap();
            let mut obj = Map::new();
            obj.insert("current".to_string(), Value::String(g.current.clone()));
            obj.insert(
                "currentChannel".to_string(),
                Value::String(g.current_channel.clone()),
            );
            obj.insert("channel".to_string(), Value::String(g.channel.clone()));
            obj.insert(
                "canInstall".to_string(),
                Value::Bool(g.supported && g.install_supported),
            );
            for (k, v) in extra {
                obj.insert(k, v);
            }
            obj.insert("state".to_string(), Value::String(state_name.to_string()));
            g.state = Value::Object(obj.clone());
            Value::Object(obj)
        };
        (self.on_change)();
        out
    }

    fn candidate_details(candidate: &Candidate, install_dir_protected: bool) -> Map<String, Value> {
        let mut m = Map::new();
        m.insert("version".to_string(), Value::String(candidate.version.clone()));
        m.insert("notes".to_string(), Value::String(candidate.notes.clone()));
        m.insert("candidateId".to_string(), Value::String(candidate.id.clone()));
        m.insert(
            "intent".to_string(),
            Value::String(candidate.transition.intent.clone()),
        );
        m.insert(
            "requiresConfirmation".to_string(),
            Value::Bool(candidate.transition.intent != "update"),
        );
        if install_dir_protected {
            m.insert("installDirProtected".to_string(), Value::Bool(true));
        }
        if candidate.selected {
            m.insert("selected".to_string(), Value::Bool(true));
            m.insert("format".to_string(), Value::String(candidate.format.clone()));
            if let Some(ref asset) = candidate.asset {
                m.insert("assetName".to_string(), Value::String(asset.name.clone()));
            }
            m.insert("manualInstall".to_string(), Value::Bool(candidate.manual_install));
        } else if candidate.manual_install {
            m.insert("manualInstall".to_string(), Value::Bool(true));
            m.insert("format".to_string(), Value::String(candidate.format.clone()));
            if let Some(ref asset) = candidate.asset {
                m.insert("assetName".to_string(), Value::String(asset.name.clone()));
            }
        }
        if candidate.manual_release {
            m.insert("manualRelease".to_string(), Value::Bool(true));
        }
        m
    }

    fn skip_identity(g: &UpdaterInner) -> String {
        format!("win32-x64:{}", g.channel)
    }

    fn skipped_versions(skip_file: &Path) -> HashMap<String, String> {
        let Ok(raw) = fs::read_to_string(skip_file) else {
            return HashMap::new();
        };
        serde_json::from_str::<HashMap<String, String>>(&raw).unwrap_or_default()
    }

    pub async fn check(&self, manual: bool, channel: Option<String>) -> Result<Value, String> {
        if let Some(ref ch) = channel {
            if !manual || !matches!(ch.as_str(), "stable" | "preview") {
                return Err("更新渠道无效。".to_string());
            }
        }
        let (selected, current, current_chan, format, token, skip_file, install_dir_protected) = {
            let mut g = self.inner.lock().unwrap();
            let sel = channel.unwrap_or_else(|| g.channel.clone());
            if g.checking && sel == g.channel && !g.history_selected
                || !g.supported
                || g.skipping
                || (!manual && (g.history_selected || g.channel != g.current_channel))
            {
                return Ok(g.state.clone());
            }
            if matches!(
                g.state.get("state").and_then(|v| v.as_str()),
                Some("downloading" | "preparing" | "restarting")
            ) {
                return Ok(g.state.clone());
            }
            g.history_selected = false;
            g.channel = sel.clone();
            g.check_token += 1;
            g.checking = true;
            g.candidate = None;
            (
                sel,
                g.current.clone(),
                g.current_channel.clone(),
                g.format.clone(),
                g.check_token,
                g.skip_file.clone(),
                g.install_dir_protected,
            )
        };
        self.set_state("checking", Map::new());

        let intent = if selected == current_chan {
            "update"
        } else if selected == "preview" {
            "opt-in-preview"
        } else {
            "return-stable"
        };

        let result: Result<Value, String> = async {
            asset_name(&current, &format)?;
            let releases_bytes =
                transfer_bytes(RELEASES_URL, 4 * 1024 * 1024, false, Duration::from_secs(30))
                    .await
                    .map_err(|(m, _)| m)?;
            if self.inner.lock().unwrap().check_token != token {
                return Ok(self.status());
            }
            let releases: Vec<Value> = serde_json::from_slice(&releases_bytes)
                .map_err(|_| "更新列表无效。".to_string())?;
            let cur_sv = parse_version(&current)?;
            let mut candidates: Vec<(SemVer, String)> = Vec::new();
            for item in releases {
                if item.get("draft").and_then(|v| v.as_bool()) == Some(true) {
                    continue;
                }
                let Some(tag) = item.get("tag_name").and_then(|v| v.as_str()) else {
                    continue;
                };
                let Some(ver_str) = tag.strip_prefix('v') else { continue };
                let Ok(sv) = parse_version(ver_str) else { continue };
                let prerelease = item.get("prerelease").and_then(|v| v.as_bool()) == Some(true);
                if selected == "stable" && (prerelease || ver_str.contains('-')) {
                    continue;
                }
                if intent == "opt-in-preview" && !ver_str.contains('-') {
                    continue;
                }
                let ok_order = if intent == "return-stable" {
                    sv != cur_sv
                } else {
                    sv > cur_sv
                };
                if !ok_order {
                    continue;
                }
                let has_manifest = item
                    .get("assets")
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter()
                            .any(|a| a.get("name").and_then(|n| n.as_str()) == Some("bridge-update.json"))
                    })
                    .unwrap_or(false);
                if has_manifest {
                    candidates.push((sv, ver_str.to_string()));
                }
            }
            candidates.sort_by(|a, b| b.0.cmp(&a.0));
            if candidates.is_empty() {
                return Ok(self.set_state("current", Map::new()));
            }
            let expected = candidates[0].1.clone();
            let manifest_url = release_url(&expected, "bridge-update.json")?;
            let m_bytes = transfer_bytes(&manifest_url, 256 * 1024, false, Duration::from_secs(30))
                .await
                .map_err(|(m, _)| m)?;
            if self.inner.lock().unwrap().check_token != token {
                return Ok(self.status());
            }
            let (ver, notes, asset, manual_install, manual_release, release_page, transition) =
                verify_manifest(&m_bytes, &current, &expected, &format, &selected, intent)?;
            let candidate = Candidate {
                id: Uuid::new_v4().to_string(),
                version: ver.clone(),
                notes,
                asset,
                manual_install,
                manual_release,
                release_page,
                format: format.clone(),
                selected: false,
                transition,
            };
            let skip_id = {
                let g = self.inner.lock().unwrap();
                Self::skip_identity(&g)
            };
            let skipped = Self::skipped_versions(&skip_file).get(&skip_id) == Some(&ver);
            let mut details = Self::candidate_details(&candidate, install_dir_protected);
            if skipped && manual {
                details.insert("skipped".to_string(), Value::Bool(true));
            }
            {
                let mut g = self.inner.lock().unwrap();
                if g.check_token != token {
                    return Ok(g.state.clone());
                }
                g.candidate = Some(candidate);
            }
            Ok(self.set_state(if skipped && !manual { "skipped" } else { "available" }, details))
        }
        .await;

        let out = match result {
            Ok(v) => v,
            Err(msg) => {
                let active = self.inner.lock().unwrap().check_token == token;
                if active {
                    let mut m = Map::new();
                    m.insert("message".to_string(), Value::String(msg));
                    self.set_state("error", m)
                } else {
                    self.status()
                }
            }
        };
        let mut g = self.inner.lock().unwrap();
        if g.check_token == token {
            g.checking = false;
        }
        Ok(out)
    }

    pub fn skip(&self) -> Result<Value, String> {
        let (candidate, skip_file, skip_id, install_dir_protected) = {
            let mut g = self.inner.lock().unwrap();
            let state_str = g.state.get("state").and_then(|v| v.as_str());
            if g.checking
                || matches!(state_str, Some("downloading" | "preparing" | "restarting"))
                || g.candidate.is_none()
                || state_str != Some("available")
            {
                return Err("请先检查更新。".to_string());
            }
            if g.skipping {
                return Ok(g.state.clone());
            }
            g.skipping = true;
            (
                g.candidate.clone().unwrap(),
                g.skip_file.clone(),
                Self::skip_identity(&g),
                g.install_dir_protected,
            )
        };
        let res: Result<(), String> = (|| {
            let mut skipped = Self::skipped_versions(&skip_file);
            skipped.insert(skip_id, candidate.version.clone());
            if let Some(p) = skip_file.parent() {
                fs::create_dir_all(p).map_err(|e| format!("保存跳过版本失败：{e}"))?;
            }
            let body = serde_json::to_string(&skipped).map_err(|e| e.to_string())?;
            fs::write(&skip_file, body).map_err(|e| format!("保存跳过版本失败：{e}"))?;
            Ok(())
        })();
        self.inner.lock().unwrap().skipping = false;
        res?;
        let details = Self::candidate_details(&candidate, install_dir_protected);
        Ok(self.set_state("skipped", details))
    }

    pub async fn list_versions(&self) -> Result<Value, String> {
        let (supported, current, token) = {
            let mut g = self.inner.lock().unwrap();
            if !g.supported {
                return Err("此系统暂无应用内更新包。".to_string());
            }
            g.catalogue_token += 1;
            (g.supported, g.current.clone(), g.catalogue_token)
        };
        let _ = supported;
        let _ = asset_name(&current, "zip")?;
        let mut assets_map: HashMap<String, CatalogueEntry> = HashMap::new();
        let mut releases_out: Vec<(SemVer, Value)> = Vec::new();
        let mut seen: HashSet<String> = HashSet::new();

        for page in 1u64.. {
            let url = format!("{RELEASES_URL}&page={page}");
            let bytes = transfer_bytes(&url, 8 * 1024 * 1024, true, Duration::from_secs(60))
                .await
                .map_err(|(m, _)| m)?;
            if self.inner.lock().unwrap().catalogue_token != token {
                return Err("版本列表已刷新，请重新选择。".to_string());
            }
            let rows: Vec<Value> =
                serde_json::from_slice(&bytes).map_err(|_| "更新列表无效。".to_string())?;
            if rows.len() > 100 {
                return Err("更新列表无效。".to_string());
            }
            let row_count = rows.len();
            for row in rows {
                if row.get("draft").and_then(|v| v.as_bool()) == Some(true) {
                    continue;
                }
                let Some(tag) = row.get("tag_name").and_then(|v| v.as_str()) else {
                    continue;
                };
                let Some(target) = tag.strip_prefix('v') else {
                    continue;
                };
                let Ok(sv) = parse_version(target) else {
                    continue;
                };
                if !seen.insert(target.to_string()) {
                    return Err("更新列表无效。".to_string());
                }
                let Some(published_at) = row.get("published_at").and_then(|v| v.as_str()) else {
                    return Err("更新列表无效。".to_string());
                };
                let Some(assets_arr) = row.get("assets").and_then(|v| v.as_array()) else {
                    return Err("更新列表无效。".to_string());
                };
                let manifest_matches: Vec<&Value> = assets_arr
                    .iter()
                    .filter(|item| item.get("name").and_then(|v| v.as_str()) == Some("bridge-update.json"))
                    .collect();
                let manifest_url = release_url(target, "bridge-update.json")?;
                if manifest_matches.len() > 1
                    || manifest_matches.iter().any(|item| {
                        item.get("browser_download_url").and_then(|v| v.as_str())
                            != Some(manifest_url.as_str())
                    })
                {
                    return Err("更新地址未通过来源检查。".to_string());
                }

                let mut listed = Vec::new();
                for format in ["zip", "exe"] {
                    let expected_name = asset_name(target, format)?;
                    let matches: Vec<&Value> = assets_arr
                        .iter()
                        .filter(|item| item.get("name").and_then(|v| v.as_str()) == Some(expected_name.as_str()))
                        .collect();
                    if matches.is_empty() {
                        continue;
                    }
                    if matches.len() != 1 {
                        return Err("更新包校验信息不完整。".to_string());
                    }
                    let asset = matches[0];
                    let size = asset.get("size").and_then(|v| v.as_u64()).unwrap_or(0);
                    let sha = asset
                        .get("digest")
                        .and_then(|v| v.as_str())
                        .and_then(|s| s.strip_prefix("sha256:"))
                        .unwrap_or("");
                    if size == 0
                        || size > MAX_PACKAGE
                        || sha.len() != 64
                        || !sha.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
                    {
                        return Err("更新包校验信息不完整。".to_string());
                    }
                    let dl_url = release_url(target, &expected_name)?;
                    if asset.get("browser_download_url").and_then(|v| v.as_str())
                        != Some(dl_url.as_str())
                    {
                        return Err("更新地址未通过来源检查。".to_string());
                    }
                    let id = Uuid::new_v4().to_string();
                    let notes = row
                        .get("body")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .chars()
                        .take(20000)
                        .collect::<String>();
                    assets_map.insert(
                        id.clone(),
                        CatalogueEntry {
                            version: target.to_string(),
                            format: format.to_string(),
                            asset: AssetRef {
                                name: expected_name.clone(),
                                size,
                                sha256: sha.to_string(),
                                url: dl_url,
                                delta: None,
                            },
                            has_manifest: manifest_matches.len() == 1,
                            notes,
                        },
                    );
                    listed.push(json!({
                        "id": id,
                        "name": expected_name,
                        "format": format,
                        "size": size
                    }));
                }
                if !listed.is_empty() {
                    releases_out.push((
                        sv,
                        json!({
                            "version": target,
                            "channel": current_channel(target),
                            "publishedAt": published_at,
                            "assets": listed
                        }),
                    ));
                }
            }
            if row_count < 100 {
                break;
            }
        }
        if self.inner.lock().unwrap().catalogue_token != token {
            return Err("版本列表已刷新，请重新选择。".to_string());
        }
        self.inner.lock().unwrap().catalogue_assets = assets_map;
        releases_out.sort_by(|a, b| b.0.cmp(&a.0));
        let releases: Vec<Value> = releases_out.into_iter().map(|(_, v)| v).collect();
        Ok(json!({
            "current": current,
            "platform": "win32",
            "arch": "x64",
            "releases": releases
        }))
    }

    pub async fn select_version(&self, id: &str) -> Result<Value, String> {
        let (selected, current, token, install_dir_protected) = {
            let mut g = self.inner.lock().unwrap();
            if matches!(
                g.state.get("state").and_then(|v| v.as_str()),
                Some("downloading" | "preparing" | "restarting")
            ) || g.skipping
            {
                return Ok(g.state.clone());
            }
            let sel = g
                .catalogue_assets
                .get(id)
                .cloned()
                .ok_or_else(|| "版本列表已刷新，请重新选择。".to_string())?;
            g.check_token += 1;
            g.checking = true;
            g.history_selected = true;
            g.candidate = None;
            (sel, g.current.clone(), g.check_token, g.install_dir_protected)
        };
        let mut checking_extra = Map::new();
        checking_extra.insert("selected".to_string(), Value::Bool(true));
        self.set_state("checking", checking_extra);

        let result: Result<Value, String> = async {
            let mut notes = selected.notes.clone();
            let mut manual_install = true;
            let mut transition = TransitionInfo {
                intent: "switch-version".to_string(),
                from: current.clone(),
                to: selected.version.clone(),
                data_format: "bridge-data-v1".to_string(),
            };
            if selected.has_manifest {
                let m_url = release_url(&selected.version, "bridge-update.json")?;
                let bytes = transfer_bytes(&m_url, 256 * 1024, false, Duration::from_secs(30))
                    .await
                    .map_err(|(m, _)| m)?;
                if self.inner.lock().unwrap().check_token != token {
                    return Ok(self.status());
                }
                let (_, m_notes, m_asset, m_manual, _, _, m_trans) = verify_manifest(
                    &bytes,
                    &current,
                    &selected.version,
                    &selected.format,
                    current_channel(&selected.version),
                    "switch-version",
                )?;
                if let Some(a) = m_asset {
                    if a.name != selected.asset.name
                        || a.size != selected.asset.size
                        || a.sha256 != selected.asset.sha256
                    {
                        return Err("更新包校验信息不完整。".to_string());
                    }
                }
                notes = m_notes;
                manual_install = m_manual;
                transition = m_trans;
            }
            let candidate = Candidate {
                id: Uuid::new_v4().to_string(),
                version: selected.version.clone(),
                notes,
                asset: Some(selected.asset.clone()),
                manual_install,
                manual_release: false,
                release_page: None,
                format: selected.format.clone(),
                selected: true,
                transition,
            };
            let details = Self::candidate_details(&candidate, install_dir_protected);
            {
                let mut g = self.inner.lock().unwrap();
                if g.check_token != token {
                    return Ok(g.state.clone());
                }
                g.candidate = Some(candidate);
            }
            Ok(self.set_state("available", details))
        }
        .await;

        let out = match result {
            Ok(v) => v,
            Err(msg) => {
                if self.inner.lock().unwrap().check_token == token {
                    let mut m = Map::new();
                    m.insert("selected".to_string(), Value::Bool(true));
                    m.insert("message".to_string(), Value::String(msg));
                    self.set_state("error", m)
                } else {
                    self.status()
                }
            }
        };
        let mut g = self.inner.lock().unwrap();
        if g.check_token == token {
            g.checking = false;
        }
        Ok(out)
    }

    pub fn cache_status(&self, in_use: bool) -> Result<Value, String> {
        let (dir, busy, handoffs) = {
            let g = self.inner.lock().unwrap();
            let b = matches!(
                g.state.get("state").and_then(|v| v.as_str()),
                Some("downloading" | "preparing" | "restarting")
            );
            (g.directory.clone(), b, g.cache_handoffs.clone())
        };
        let mut entries: Vec<(u128, String, Value)> = Vec::new();
        if dir.exists() {
            let meta = fs::symlink_metadata(&dir)
                .map_err(|_| "更新缓存已变化，请刷新后重试。".to_string())?;
            if !meta.is_dir() || meta.file_type().is_symlink() {
                return Err("更新缓存已变化，请刷新后重试。".to_string());
            }
            if let Ok(read_dir) = fs::read_dir(&dir) {
                for item in read_dir.flatten() {
                    let name = item.file_name();
                    let name_str = name.to_string_lossy().into_owned();
                    let Some(ident) = parse_cache_identity(&name_str) else { continue };
                    let Ok(fmeta) = fs::symlink_metadata(item.path()) else { continue };
                    if !fmeta.is_file() || fmeta.file_type().is_symlink() {
                        continue;
                    }
                    let modified_ms = fmeta
                        .modified()
                        .ok()
                        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                        .map(|d| d.as_millis())
                        .unwrap_or(0);
                    let row_in_use = in_use || busy || handoffs.contains(&name_str);
                    entries.push((
                        modified_ms,
                        name_str.clone(),
                        json!({
                            "id": name_str,
                            "version": ident.version,
                            "platform": ident.platform,
                            "arch": ident.arch,
                            "format": ident.format,
                            "size": fmeta.len(),
                            "modifiedAt": modified_ms as u64,
                            "inUse": row_in_use
                        }),
                    ));
                }
            }
        }
        entries.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
        let total_bytes: u64 = entries
            .iter()
            .filter_map(|(_, _, v)| v.get("size").and_then(|s| s.as_u64()))
            .sum();
        let json_entries: Vec<Value> = entries.into_iter().map(|(_, _, v)| v).collect();
        Ok(json!({ "entries": json_entries, "totalBytes": total_bytes }))
    }

    pub fn validate_and_sum_cache(&self, ids: &[String]) -> Result<(Vec<String>, u64), String> {
        if ids.is_empty() || ids.iter().any(|id| parse_cache_identity(id).is_none()) {
            return Err("更新缓存请求无效。".to_string());
        }
        let (dir, busy, handoffs) = {
            let g = self.inner.lock().unwrap();
            let b = matches!(
                g.state.get("state").and_then(|v| v.as_str()),
                Some("downloading" | "preparing" | "restarting")
            );
            (g.directory.clone(), b, g.cache_handoffs.clone())
        };
        if busy || ids.iter().any(|id| handoffs.contains(id)) {
            return Err("请等待应用更新完成后再删除缓存。".to_string());
        }
        let meta =
            fs::symlink_metadata(&dir).map_err(|_| "更新缓存已变化，请刷新后重试。".to_string())?;
        if !meta.is_dir() || meta.file_type().is_symlink() {
            return Err("更新缓存已变化，请刷新后重试。".to_string());
        }
        let unique: HashSet<String> = ids.iter().cloned().collect();
        let mut selected = Vec::new();
        let mut total = 0u64;
        for id in unique {
            let fmeta = fs::symlink_metadata(dir.join(&id))
                .map_err(|_| "更新缓存已变化，请刷新后重试。".to_string())?;
            if !fmeta.is_file() || fmeta.file_type().is_symlink() {
                return Err("更新缓存已变化，请刷新后重试。".to_string());
            }
            total += fmeta.len();
            selected.push(id);
        }
        Ok((selected, total))
    }

    pub fn delete_cache(&self, ids: &[String]) -> Result<Vec<String>, String> {
        let (selected, _) = self.validate_and_sum_cache(ids)?;
        let dir = self.inner.lock().unwrap().directory.clone();
        let mut deleted = Vec::new();
        for id in selected {
            let path = dir.join(&id);
            let fmeta = fs::symlink_metadata(&path)
                .map_err(|_| "更新缓存已变化，请刷新后重试。".to_string())?;
            if !fmeta.is_file() || fmeta.file_type().is_symlink() {
                return Err("更新缓存已变化，请刷新后重试。".to_string());
            }
            fs::remove_file(&path).map_err(|_| "更新缓存已变化，请刷新后重试。".to_string())?;
            deleted.push(id);
        }
        Ok(deleted)
    }

    pub async fn package_for_install(
        &self,
        candidate: &Candidate,
        details: &Map<String, Value>,
        installed_dir: &Path,
    ) -> Result<InstallPackage, (String, Option<String>)> {
        let asset = candidate
            .asset
            .as_ref()
            .ok_or_else(|| ("请先检查更新。".to_string(), None))?;
        let directory = self.inner.lock().unwrap().directory.clone();
        let archive = directory.join(cache_name(&candidate.version, &asset.sha256, &candidate.format));

        if valid_cached_file(&archive, asset.size, &asset.sha256) {
            let mut cached_extra = details.clone();
            cached_extra.insert("received".to_string(), json!(asset.size));
            cached_extra.insert("total".to_string(), json!(asset.size));
            cached_extra.insert("cached".to_string(), Value::Bool(true));
            self.set_state("downloading", cached_extra);
            return Ok(InstallPackage::FullArchive(archive));
        }

        if candidate.format == "zip"
            && !candidate.manual_install
            && asset.delta.is_some()
            && installed_dir.is_dir()
        {
            if fs::create_dir_all(&directory).is_ok() {
                let mut start_extra = details.clone();
                start_extra.insert("received".to_string(), json!(0));
                start_extra.insert("total".to_string(), json!(0));
                start_extra.insert("incremental".to_string(), Value::Bool(true));
                self.set_state("downloading", start_extra);

                if let Ok(inc) = crate::delta::assemble_incremental_package(
                    asset,
                    installed_dir,
                    &directory,
                    |prog| {
                        let mut extra = details.clone();
                        extra.insert("received".to_string(), json!(prog.received));
                        extra.insert("total".to_string(), json!(prog.total));
                        extra.insert("source".to_string(), Value::String(prog.source.to_string()));
                        extra.insert("incremental".to_string(), Value::Bool(true));
                        extra.insert("reusedFiles".to_string(), json!(prog.reused_files));
                        extra.insert("changedFiles".to_string(), json!(prog.changed_files));
                        extra.insert("savedBytes".to_string(), json!(prog.saved_bytes));
                        self.set_state("downloading", extra);
                    },
                )
                .await
                {
                    return Ok(InstallPackage::Incremental(inc));
                }
            }
        }

        self.package_candidate(candidate, details)
            .await
            .map(InstallPackage::FullArchive)
    }

    pub async fn package_candidate(
        &self,
        candidate: &Candidate,
        details: &Map<String, Value>,
    ) -> Result<PathBuf, (String, Option<String>)> {
        let asset = candidate
            .asset
            .as_ref()
            .ok_or_else(|| ("请先检查更新。".to_string(), None))?;
        let directory = self.inner.lock().unwrap().directory.clone();

        let mut start_extra = details.clone();
        start_extra.insert("received".to_string(), json!(0));
        start_extra.insert("total".to_string(), json!(asset.size));
        self.set_state("downloading", start_extra);

        tokio::fs::create_dir_all(&directory)
            .await
            .map_err(|e| (format!("无法创建更新缓存目录：{e}"), None))?;

        let archive = directory.join(cache_name(&candidate.version, &asset.sha256, &candidate.format));
        if valid_cached_file(&archive, asset.size, &asset.sha256) {
            let mut cached_extra = details.clone();
            cached_extra.insert("received".to_string(), json!(asset.size));
            cached_extra.insert("total".to_string(), json!(asset.size));
            cached_extra.insert("cached".to_string(), Value::Bool(true));
            self.set_state("downloading", cached_extra);
            return Ok(archive);
        }

        let basename = archive
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_string();
        if self.inner.lock().unwrap().cache_handoffs.contains(&basename) {
            return Err(("请等待应用更新完成后再删除缓存。".to_string(), None));
        }
        let _ = tokio::fs::remove_file(&archive).await;

        let staging = directory.join(format!("download-{}", Uuid::new_v4().simple()));
        tokio::fs::create_dir_all(&staging)
            .await
            .map_err(|e| (format!("无法创建下载临时目录：{e}"), None))?;
        let tmp_file = staging.join("package.tmp");

        let dl_res = download_to_file_with_mirror(&asset.url, asset.size, &tmp_file, |received, source| {
            let mut extra = details.clone();
            extra.insert("received".to_string(), json!(received));
            extra.insert("total".to_string(), json!(asset.size));
            extra.insert("source".to_string(), Value::String(source.to_string()));
            self.set_state("downloading", extra);
        })
        .await;

        let cleanup_staging = || {
            let _ = fs::remove_dir_all(&staging);
        };

        let (actual_size, actual_sha) = match dl_res {
            Ok(v) => v,
            Err((msg, src)) => {
                cleanup_staging();
                return Err((msg, src));
            }
        };
        if actual_size != asset.size || actual_sha != asset.sha256 {
            cleanup_staging();
            return Err(("更新包校验失败，已取消安装。".to_string(), None));
        }
        if let Err(e) = tokio::fs::rename(&tmp_file, &archive).await {
            cleanup_staging();
            return Err((format!("无法保存更新安装包：{e}"), None));
        }
        cleanup_staging();
        Ok(archive)
    }

    pub async fn download(&self, candidate_id: Option<&str>) -> Result<Value, String> {
        let (candidate, details) = {
            let g = self.inner.lock().unwrap();
            if matches!(
                g.state.get("state").and_then(|v| v.as_str()),
                Some("downloading" | "preparing" | "restarting")
            ) {
                return Ok(g.state.clone());
            }
            let Some(ref cand) = g.candidate else {
                return Err("请先检查更新。".to_string());
            };
            if cand.asset.is_none()
                || g.checking
                || g.skipping
                || candidate_id != Some(cand.id.as_str())
            {
                return Err("请先检查更新。".to_string());
            }
            (
                cand.clone(),
                Self::candidate_details(cand, g.install_dir_protected),
            )
        };
        self.set_state("preparing", details.clone());
        match self.package_candidate(&candidate, &details).await {
            Ok(archive) => {
                let mut done_extra = details;
                done_extra.insert(
                    "path".to_string(),
                    Value::String(archive.to_string_lossy().into_owned()),
                );
                Ok(self.set_state("downloaded", done_extra))
            }
            Err((msg, source)) => {
                let mut err_extra = details;
                err_extra.insert("message".to_string(), Value::String(msg));
                if let Some(s) = source {
                    err_extra.insert("source".to_string(), Value::String(s));
                }
                Ok(self.set_state("error", err_extra))
            }
        }
    }

    pub fn current_candidate(&self) -> Option<(Candidate, Map<String, Value>, bool)> {
        let g = self.inner.lock().unwrap();
        let cand = g.candidate.clone()?;
        let details = Self::candidate_details(&cand, g.install_dir_protected);
        Some((cand, details, g.install_dir_protected))
    }

    pub fn mark_cache_handoff(&self, archive: &Path) {
        if let Some(name) = archive.file_name().and_then(|s| s.to_str()) {
            self.inner
                .lock()
                .unwrap()
                .cache_handoffs
                .insert(name.to_string());
        }
    }
}

fn valid_cached_file(file: &Path, expected_size: u64, expected_sha: &str) -> bool {
    let Ok(meta) = fs::symlink_metadata(file) else {
        return false;
    };
    if !meta.is_file() || meta.file_type().is_symlink() || meta.len() != expected_size {
        return false;
    }
    let Ok(bytes) = fs::read(file) else {
        return false;
    };
    let mut hasher = Sha256::new();
    hasher.update(&bytes);
    format!("{:x}", hasher.finalize()) == expected_sha
}

pub async fn download_bytes_with_mirror(
    url: &str,
    limit: usize,
    timeout: Duration,
) -> Result<(Vec<u8>, &'static str), (String, Option<String>)> {
    let bytes = transfer_bytes(url, limit, false, timeout).await?;
    Ok((bytes, "ok"))
}

async fn transfer_bytes(
    url: &str,
    limit: usize,
    catalogue: bool,
    timeout: Duration,
) -> Result<Vec<u8>, (String, Option<String>)> {
    if catalogue {
        allowed_catalogue_url(url).map_err(|m| (m, None))?;
    } else {
        allowed_url(url).map_err(|m| (m, None))?;
    }
    let client = reqwest::Client::builder()
        .redirect(Policy::none())
        .timeout(timeout)
        .user_agent("Codex-Mobile-Bridge")
        .build()
        .map_err(|e| (format!("网络初始化失败：{e}"), None))?;

    let accept = if url == RELEASES_URL || catalogue {
        "application/vnd.github+json"
    } else {
        "application/octet-stream"
    };

    if catalogue {
        let resp = client
            .get(url)
            .header("Accept", accept)
            .send()
            .await
            .map_err(|_| ("无法获取更新，请检查网络后重试。".to_string(), None))?;
        if resp.status().as_u16() != 200 {
            return Err(("无法获取更新，请检查网络后重试。".to_string(), None));
        }
        let bytes = resp
            .bytes()
            .await
            .map_err(|_| ("无法获取更新，请检查网络后重试。".to_string(), None))?;
        if bytes.len() > limit {
            return Err(("更新下载超出大小限制。".to_string(), None));
        }
        return Ok(bytes.to_vec());
    }

    let mirror = format!("{MIRROR_PREFIX}{url}");
    let attempts = [
        ("official", url, Duration::from_secs(12)),
        ("mirror", &mirror, Duration::from_secs(25)),
    ];
    let mut last_err = ("无法获取更新，请检查网络后重试。".to_string(), None);

    for (idx, (label, target, connect_wait)) in attempts.iter().enumerate() {
        let validated = allowed_mirror_url(target).map_err(|m| (m, None))?;
        let mut attempt_client = reqwest::Client::builder()
            .redirect(Policy::limited(5))
            .connect_timeout(*connect_wait)
            .timeout(timeout)
            .user_agent("Codex-Mobile-Bridge")
            .build()
            .map_err(|e| (format!("网络初始化失败：{e}"), Some(label.to_string())))?;
        let _ = &mut attempt_client;
        match attempt_client.get(&validated).header("Accept", accept).send().await {
            Ok(resp) => {
                if !resp.status().is_success() {
                    let code = resp.status().as_u16();
                    if *label == "official" && idx == 0 && matches!(code, 403 | 429 | 500 | 502 | 503 | 504) {
                        last_err = (format!("更新服务返回 {code}。"), Some(label.to_string()));
                        continue;
                    }
                    return Err((
                        "无法获取更新，请检查网络后重试。".to_string(),
                        Some(label.to_string()),
                    ));
                }
                match resp.bytes().await {
                    Ok(bytes) => {
                        if bytes.len() > limit {
                            return Err(("更新下载超出大小限制。".to_string(), Some(label.to_string())));
                        }
                        return Ok(bytes.to_vec());
                    }
                    Err(e) => {
                        let msg = if e.is_timeout() {
                            "更新下载超时，请检查网络后重试。"
                        } else {
                            "无法获取更新，请检查网络后重试。"
                        };
                        last_err = (msg.to_string(), Some(label.to_string()));
                    }
                }
            }
            Err(e) => {
                let msg = if e.is_timeout() {
                    "更新下载超时，请检查网络后重试。"
                } else {
                    "无法获取更新，请检查网络后重试。"
                };
                last_err = (msg.to_string(), Some(label.to_string()));
            }
        }
    }
    Err(last_err)
}

async fn download_to_file_with_mirror<F>(
    url: &str,
    limit: u64,
    dest_file: &Path,
    mut on_progress: F,
) -> Result<(u64, String), (String, Option<String>)>
where
    F: FnMut(u64, &str),
{
    allowed_url(url).map_err(|m| (m, None))?;
    let mirror = format!("{MIRROR_PREFIX}{url}");
    let attempts = [
        ("official", url, Duration::from_secs(12), Duration::from_secs(20)),
        ("mirror", &mirror, Duration::from_secs(25), Duration::from_secs(45)),
    ];
    let mut last_err = ("无法获取更新，请检查网络后重试。".to_string(), None);

    for (idx, (label, target, connect_wait, stall_wait)) in attempts.iter().enumerate() {
        let validated = allowed_mirror_url(target).map_err(|m| (m, None))?;
        let client = reqwest::Client::builder()
            .redirect(Policy::limited(5))
            .connect_timeout(*connect_wait)
            .timeout(Duration::from_secs(15 * 60))
            .user_agent("Codex-Mobile-Bridge")
            .build()
            .map_err(|e| (format!("网络初始化失败：{e}"), Some(label.to_string())))?;

        let _ = tokio::fs::remove_file(dest_file).await;
        let resp = match client
            .get(&validated)
            .header("Accept", "application/octet-stream")
            .send()
            .await
        {
            Ok(r) => r,
            Err(e) => {
                let msg = if e.is_timeout() {
                    "更新下载超时，请检查网络后重试。"
                } else {
                    "无法获取更新，请检查网络后重试。"
                };
                last_err = (msg.to_string(), Some(label.to_string()));
                if idx == 0 {
                    continue;
                }
                break;
            }
        };
        if !resp.status().is_success() {
            let code = resp.status().as_u16();
            if *label == "official" && idx == 0 && matches!(code, 403 | 429 | 500 | 502 | 503 | 504) {
                last_err = (format!("更新服务返回 {code}。"), Some(label.to_string()));
                continue;
            }
            return Err((
                "无法获取更新，请检查网络后重试。".to_string(),
                Some(label.to_string()),
            ));
        }

        let mut file = tokio::fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(dest_file)
            .await
            .map_err(|e| (format!("无法写入更新缓存：{e}"), Some(label.to_string())))?;

        let mut resp = resp;
        let mut size = 0u64;
        let mut hasher = Sha256::new();
        let mut last_emit = Instant::now();
        on_progress(0, label);
        let mut failed: Option<String> = None;

        loop {
            match tokio::time::timeout(*stall_wait, resp.chunk()).await {
                Ok(Ok(Some(chunk))) => {
                    size += chunk.len() as u64;
                    if size > limit {
                        failed = Some("更新下载超出大小限制。".to_string());
                        break;
                    }
                    if let Err(e) = file.write_all(&chunk).await {
                        failed = Some(format!("写入更新缓存失败：{e}"));
                        break;
                    }
                    hasher.update(&chunk);
                    if last_emit.elapsed() >= Duration::from_millis(120) || size >= limit {
                        last_emit = Instant::now();
                        on_progress(size, label);
                    }
                }
                Ok(Ok(None)) => break,
                Ok(Err(_)) => {
                    failed = Some("无法获取更新，请检查网络后重试。".to_string());
                    break;
                }
                Err(_) => {
                    failed = Some("更新下载超时，请检查网络后重试。".to_string());
                    break;
                }
            }
        }
        drop(file);
        if let Some(msg) = failed {
            let _ = tokio::fs::remove_file(dest_file).await;
            if msg == "更新下载超出大小限制。" {
                return Err((msg, Some(label.to_string())));
            }
            last_err = (msg, Some(label.to_string()));
            if idx == 0 {
                continue;
            }
            break;
        }
        on_progress(size, label);
        let hex = format!("{:x}", hasher.finalize());
        return Ok((size, hex));
    }
    Err(last_err)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_versions_and_enforces_source_allowlist() {
        assert!(parse_version("2.2.3-preview.3").unwrap() > parse_version("2.2.3-preview.2").unwrap());
        assert!(parse_version("2.2.3").unwrap() > parse_version("2.2.3-rc.9").unwrap());
        assert!(parse_version("2.2.3-01").is_err());

        assert!(allowed_url(RELEASES_URL).is_ok());
        assert!(allowed_catalogue_url("https://api.github.com/repos/v-hiker/codex-mobile-bridge/releases?per_page=100&page=2").is_ok());
        assert!(allowed_catalogue_url("https://api.github.com/repos/v-hiker/codex-mobile-bridge/releases?per_page=100&page=0").is_err());
        assert!(allowed_mirror_url("https://gh-proxy.com/https://github.com/v-hiker/codex-mobile-bridge/releases/download/v2.2.3/Codex-Mobile-Bridge-2.2.3-Windows-x64.zip").is_ok());
        assert!(allowed_mirror_url("https://gh-proxy.com/https://evil.test/foo.zip").is_err());
    }

    #[test]
    fn parses_cache_identities_strictly() {
        let valid = format!("verified-2.2.3-preview.3-win32-x64-{}.exe", "a".repeat(64));
        let parsed = parse_cache_identity(&valid).expect("valid cache id");
        assert_eq!(parsed.version, "2.2.3-preview.3");
        assert_eq!(parsed.format, "exe");
        assert_eq!(parsed.sha256, "a".repeat(64));
        assert!(parse_cache_identity("../evil.zip").is_none());
    }

    #[test]
    fn parses_embedded_update_public_key() {
        assert!(decode_pem_public_key(PUBLIC_KEY_PEM).is_ok());
    }
}
