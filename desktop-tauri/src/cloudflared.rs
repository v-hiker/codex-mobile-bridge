use reqwest::redirect::Policy;
use serde::Serialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};
use tokio::io::AsyncWriteExt;
use url::Url;
use uuid::Uuid;

const RELEASE_API: &str = "https://api.github.com/repos/cloudflare/cloudflared/releases/latest";
const ASSET_NAME: &str = "cloudflared-windows-amd64.exe";
const MAX_LIMIT: usize = 128 * 1024 * 1024;
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Clone, Debug, Default, Serialize)]
pub struct InstallStatus {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub state: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub received: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
}

pub fn allowed_url(value: &str) -> Result<String, String> {
    let url = Url::parse(value).map_err(|_| "下载地址未通过官方来源检查。".to_string())?;
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
    {
        return Err("下载地址未通过官方来源检查。".to_string());
    }
    let host = url.host_str().unwrap_or("");
    let path = url.path();
    let valid = (host == "api.github.com" && path == "/repos/cloudflare/cloudflared/releases/latest")
        || (host == "github.com"
            && path.starts_with("/cloudflare/cloudflared/releases/download/"))
        || matches!(
            host,
            "release-assets.githubusercontent.com" | "objects.githubusercontent.com"
        );
    if !valid {
        return Err("下载地址未通过官方来源检查。".to_string());
    }
    Ok(url.into())
}

pub fn build_no_redirect_client(timeout: Duration) -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .redirect(Policy::none())
        .timeout(timeout)
        .user_agent("Codex-Mobile-Bridge")
        .build()
        .map_err(|e| format!("无法初始化网络客户端：{e}"))
}

async fn download_with_redirects(
    client: &reqwest::Client,
    mut current_url: String,
    limit: usize,
    mut on_progress: impl FnMut(u64),
) -> Result<(Vec<u8>, String), String> {
    for _hop in 0..6 {
        let validated = allowed_url(&current_url)?;
        let resp = client
            .get(&validated)
            .header(
                "Accept",
                if validated == RELEASE_API {
                    "application/vnd.github+json"
                } else {
                    "application/octet-stream"
                },
            )
            .send()
            .await
            .map_err(|e| {
                if e.is_timeout() {
                    "下载超时，请检查网络后重试，或按官方教程手动安装。".to_string()
                } else {
                    "无法下载官方程序，请检查网络后重试，或按官方教程手动安装。".to_string()
                }
            })?;

        let status = resp.status().as_u16();
        if matches!(status, 301 | 302 | 303 | 307 | 308) {
            let loc = resp
                .headers()
                .get("location")
                .and_then(|v| v.to_str().ok())
                .ok_or_else(|| "官方下载返回了无效跳转。".to_string())?;
            let base = Url::parse(&validated).map_err(|_| "官方下载返回了无效跳转。".to_string())?;
            let next = base
                .join(loc)
                .map_err(|_| "官方下载返回了无效跳转。".to_string())?;
            current_url = next.into();
            continue;
        }
        if !resp.status().is_success() {
            return Err("官方下载失败，请检查网络或按教程手动安装。".to_string());
        }

        let mut buf = Vec::new();
        let mut resp = resp;
        let mut last_emit = Instant::now();
        while let Some(chunk) = resp.chunk().await.map_err(|e| {
            if e.is_timeout() {
                "下载超时，请检查网络后重试，或按官方教程手动安装。".to_string()
            } else {
                "无法下载官方程序，请检查网络后重试，或按官方教程手动安装。".to_string()
            }
        })? {
            if buf.len() + chunk.len() > limit {
                return Err("下载文件大小超出限制。".to_string());
            }
            buf.extend_from_slice(&chunk);
            if last_emit.elapsed() >= Duration::from_millis(100) || buf.len() >= limit {
                last_emit = Instant::now();
                on_progress(buf.len() as u64);
            }
        }
        on_progress(buf.len() as u64);

        let mut hasher = Sha256::new();
        hasher.update(&buf);
        let hex = format!("{:x}", hasher.finalize());
        return Ok((buf, hex));
    }
    Err("官方下载跳转次数过多。".to_string())
}

pub fn probe(executable: &Path) -> Result<String, String> {
    let out = Command::new(executable)
        .arg("--version")
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .map_err(|_| {
            "cloudflared 无法运行，请确认系统版本、程序架构和执行权限，或重新安装。".to_string()
        })?;
    if !out.status.success() {
        return Err(
            "cloudflared 无法运行，请确认系统版本、程序架构和执行权限，或重新安装。".to_string(),
        );
    }
    let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if !text.starts_with("cloudflared version ") || text.len() <= "cloudflared version ".len() {
        return Err(
            "cloudflared 无法运行，请确认系统版本、程序架构和执行权限，或重新安装。".to_string(),
        );
    }
    Ok(text)
}

pub async fn install<F>(data_dir: &Path, mut on_progress: F) -> Result<Value, String>
where
    F: FnMut(InstallStatus) + Send,
{
    on_progress(InstallStatus {
        state: Some("metadata".to_string()),
        message: Some("正在获取 Cloudflare 官方版本…".to_string()),
        ..Default::default()
    });

    let client = build_no_redirect_client(Duration::from_secs(180))?;
    let (meta_bytes, _) =
        download_with_redirects(&client, RELEASE_API.to_string(), 2 * 1024 * 1024, |_| {}).await?;

    let release: Value = serde_json::from_slice(&meta_bytes)
        .map_err(|_| "官方版本缺少 SHA-256 校验信息，请按教程手动安装。".to_string())?;
    let version = release
        .get("tag_name")
        .and_then(|v| v.as_str())
        .filter(|s| {
            !s.is_empty()
                && s.len() <= 80
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'.' || b == b'-')
        })
        .ok_or_else(|| "官方版本缺少 SHA-256 校验信息，请按教程手动安装。".to_string())?;

    let asset = release
        .get("assets")
        .and_then(|v| v.as_array())
        .and_then(|arr| {
            arr.iter()
                .find(|item| item.get("name").and_then(|n| n.as_str()) == Some(ASSET_NAME))
        })
        .ok_or_else(|| "官方版本缺少 SHA-256 校验信息，请按教程手动安装。".to_string())?;

    let digest_str = asset
        .get("digest")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let expected_hex = digest_str
        .strip_prefix("sha256:")
        .filter(|h| h.len() == 64 && h.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
        .ok_or_else(|| "官方版本缺少 SHA-256 校验信息，请按教程手动安装。".to_string())?;

    let expected_size = asset
        .get("size")
        .and_then(|v| v.as_u64())
        .filter(|&s| s > 0 && (s as usize) <= MAX_LIMIT)
        .ok_or_else(|| "下载文件大小超出限制。".to_string())?;

    let expected_url = format!(
        "https://github.com/cloudflare/cloudflared/releases/download/{version}/{ASSET_NAME}"
    );
    if asset.get("browser_download_url").and_then(|v| v.as_str()) != Some(expected_url.as_str()) {
        return Err("下载地址未通过官方来源检查。".to_string());
    }

    let (bytes, actual_hex) = download_with_redirects(
        &client,
        expected_url,
        expected_size as usize,
        |received| {
            on_progress(InstallStatus {
                state: Some("download".to_string()),
                message: Some("正在下载官方程序…".to_string()),
                received: Some(received),
                total: Some(expected_size),
                ..Default::default()
            });
        },
    )
    .await?;

    if bytes.len() as u64 != expected_size || actual_hex != expected_hex {
        return Err("SHA-256 校验失败，已取消安装，请重试或手动下载。".to_string());
    }

    on_progress(InstallStatus {
        state: Some("verify".to_string()),
        message: Some("正在校验并安装 cloudflared…".to_string()),
        ..Default::default()
    });

    let bin_dir = data_dir.join("bin");
    tokio::fs::create_dir_all(&bin_dir)
        .await
        .map_err(|e| format!("无法创建组件目录：{e}"))?;

    let staging: PathBuf = bin_dir.join(format!(".cloudflared-{}", Uuid::new_v4().simple()));
    tokio::fs::create_dir_all(&staging)
        .await
        .map_err(|e| format!("无法创建临时目录：{e}"))?;

    let temp_exe = staging.join("cloudflared.exe");
    let write_res: Result<(String, PathBuf), String> = async {
        let mut f = tokio::fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&temp_exe)
            .await
            .map_err(|e| format!("无法写入组件文件：{e}"))?;
        f.write_all(&bytes)
            .await
            .map_err(|e| format!("无法写入组件文件：{e}"))?;
        f.flush()
            .await
            .map_err(|e| format!("无法刷新组件文件：{e}"))?;
        drop(f);

        let probe_path = temp_exe.clone();
        let verified_version = tokio::task::spawn_blocking(move || probe(&probe_path))
            .await
            .map_err(|e| format!("探测任务失败：{e}"))??;

        let destination = bin_dir.join(format!("cloudflared-{version}-x64"));
        let target = destination.join("cloudflared.exe");
        if destination.exists() {
            let existing = tokio::fs::read(&target)
                .await
                .map_err(|_| "安装目录已有不同程序，请手动选择程序或移走冲突目录。".to_string())?;
            let mut hasher = Sha256::new();
            hasher.update(&existing);
            let existing_hex = format!("{:x}", hasher.finalize());
            if existing_hex != actual_hex {
                return Err("安装目录已有不同程序，请手动选择程序或移走冲突目录。".to_string());
            }
        } else {
            tokio::fs::rename(&staging, &destination)
                .await
                .map_err(|e| format!("无法移动已验证的组件：{e}"))?;
        }
        Ok((verified_version, target))
    }
    .await;

    if staging.exists() {
        let _ = tokio::fs::remove_dir_all(&staging).await;
    }

    let (verified_version, target) = write_res?;
    let target_str = target.to_string_lossy().into_owned();
    on_progress(InstallStatus {
        state: Some("ready".to_string()),
        message: Some("已安装并验证 cloudflared，请保存配置后启动网关。".to_string()),
        path: Some(target_str.clone()),
        version: Some(verified_version.clone()),
        ..Default::default()
    });
    Ok(serde_json::json!({
        "path": target_str,
        "version": verified_version
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn enforces_official_cloudflare_download_allowlist() {
        assert!(allowed_url(RELEASE_API).is_ok());
        assert!(allowed_url(
            "https://github.com/cloudflare/cloudflared/releases/download/2026.2.0/cloudflared-windows-amd64.exe"
        )
        .is_ok());
        assert!(allowed_url("http://github.com/cloudflare/cloudflared/releases/download/x/y").is_err());
        assert!(allowed_url("https://evil.example.com/cloudflared.exe").is_err());
    }
}
