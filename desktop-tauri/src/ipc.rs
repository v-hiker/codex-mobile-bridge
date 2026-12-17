use serde_json::{json, Map, Value};
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use tauri::{AppHandle, Manager, State, Webview};
use url::Url;

use crate::cloud::{
    advertised_web_origin, validate_cloud, web_open_allowed, with_web_address_qr, CachedWebEntry,
};
use crate::cloudflared::{install as install_cloudflared_bin, probe as probe_cloudflared_bin, InstallStatus};
use crate::events::EventTopic;
use crate::i18n::{normalize, translate};
use crate::qr::pairing_image;
use crate::state::{
    apply_window_theme, emit_to_webview, is_authorized_webview_url, publish_language,
    set_login_startup_checked, AppState,
};
use crate::win_system::{open_external_url, open_local_path};

fn authorize(webview: &Webview) -> Result<(), String> {
    if webview.label() != "main" {
        return Err("不允许的界面来源".to_string());
    }
    let url = webview.url().map_err(|_| "不允许的界面来源".to_string())?;
    if !is_authorized_webview_url(&url) {
        return Err("不允许的界面来源".to_string());
    }
    Ok(())
}

fn confirm_yes_no(
    title: &str,
    message: &str,
    detail: &str,
    cancel_label: &str,
    confirm_label: &str,
) -> bool {
    let body = if detail.is_empty() {
        message.to_string()
    } else {
        format!("{message}\n\n{detail}")
    };
    let res = rfd::MessageDialog::new()
        .set_level(rfd::MessageLevel::Warning)
        .set_title(title)
        .set_description(body)
        .set_buttons(rfd::MessageButtons::OkCancelCustom(
            confirm_label.to_string(),
            cancel_label.to_string(),
        ))
        .show();
    matches!(res, rfd::MessageDialogResult::Ok)
        || matches!(res, rfd::MessageDialogResult::Custom(ref s) if s == confirm_label)
}

#[tauri::command]
pub async fn bridge_invoke(
    app: AppHandle,
    webview: Webview,
    state: State<'_, Arc<AppState>>,
    channel: String,
    payload: Option<Value>,
    directory: Option<String>,
) -> Result<Value, String> {
    authorize(&webview)?;
    let st = state.inner().clone();

    match channel.as_str() {
        "bridge:language" => Ok(Value::String(st.language())),
        "bridge:set-language" => {
            let val = payload
                .as_ref()
                .and_then(|v| v.as_str())
                .unwrap_or("");
            if !matches!(val, "zh-CN" | "en") {
                return Err("Unsupported language".to_string());
            }
            fs::create_dir_all(&st.user_data_dir).map_err(|e| e.to_string())?;
            st.publish_language(val)?;
            fs::write(
                st.user_data_dir.join("language.json"),
                serde_json::to_string(&json!({ "language": val })).unwrap(),
            )
            .map_err(|e| e.to_string())?;
            *st.language.lock().unwrap() = val.to_string();
            let title = translate("Codex 手机网关", val);
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.set_title(title);
            }
            if let Some(ref tray) = *st.tray.lock().unwrap() {
                tray.relabel(&app, val);
            }
            Ok(Value::String(val.to_string()))
        }
        "bridge:appearance" => {
            let theme_arg = payload.as_ref().and_then(|v| v.as_str());
            if let Some(theme) = theme_arg {
                st.save_appearance(theme)?;
            }
            let active = st.read_appearance();
            if let Some(win) = app.get_webview_window("main") {
                apply_window_theme(&win, &active);
            }
            Ok(json!({ "theme": active }))
        }
        "bridge:check-update" => {
            let ch = payload
                .as_ref()
                .and_then(|v| v.get("channel"))
                .and_then(|c| c.as_str())
                .map(str::to_string);
            st.updater.check(true, ch).await
        }
        "bridge:skip-update" => st.updater.skip(),
        "bridge:update-versions" => {
            let action = payload
                .as_ref()
                .and_then(|v| v.get("action"))
                .and_then(|a| a.as_str())
                .unwrap_or("");
            if action == "list" {
                return st.updater.list_versions().await;
            }
            if action != "select" {
                return Err("更新版本请求无效。".to_string());
            }
            if st.updater.busy()
                || st.update_starting.load(Ordering::SeqCst)
                || st.update_confirmation.load(Ordering::SeqCst)
                || st.cache_deleting.load(Ordering::SeqCst)
                || st.update_managed()
            {
                return Err("请等待当前操作完成后再更新。".to_string());
            }
            let id = payload
                .as_ref()
                .and_then(|v| v.get("id"))
                .and_then(|x| x.as_str())
                .unwrap_or("");
            st.updater.select_version(id).await
        }
        "bridge:download-update" => {
            if st.updater.busy()
                || st.update_starting.load(Ordering::SeqCst)
                || st.update_confirmation.load(Ordering::SeqCst)
                || st.cache_deleting.load(Ordering::SeqCst)
                || st.update_managed()
            {
                return Err("请等待当前操作完成后再更新。".to_string());
            }
            let cand_id = payload
                .as_ref()
                .and_then(|v| v.get("candidateId"))
                .and_then(|c| c.as_str());
            let cur_id = st
                .updater
                .status()
                .get("candidateId")
                .and_then(|c| c.as_str())
                .map(str::to_string);
            if cand_id.is_none() || cand_id != cur_id.as_deref() {
                return Err("请先检查更新。".to_string());
            }
            st.update_starting.store(true, Ordering::SeqCst);
            let res = st.updater.download(cand_id).await;
            st.update_starting.store(false, Ordering::SeqCst);
            res
        }
        "bridge:update-cache" => {
            let action = payload
                .as_ref()
                .and_then(|v| v.get("action"))
                .and_then(|a| a.as_str())
                .unwrap_or("");
            let in_use = st.updater.busy()
                || st.update_starting.load(Ordering::SeqCst)
                || st.update_confirmation.load(Ordering::SeqCst)
                || st.update_managed();
            if action == "list" {
                return st
                    .updater
                    .cache_status(in_use || st.cache_deleting.load(Ordering::SeqCst));
            }
            if action != "delete" {
                return Err("更新缓存请求无效。".to_string());
            }
            if in_use || st.cache_deleting.load(Ordering::SeqCst) {
                return Err("请等待应用更新完成后再删除缓存。".to_string());
            }
            st.cache_deleting.store(true, Ordering::SeqCst);
            let ids: Vec<String> = payload
                .as_ref()
                .and_then(|v| v.get("ids"))
                .and_then(|a| a.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|x| x.as_str().map(str::to_string))
                        .collect()
                })
                .unwrap_or_default();
            let res: Result<Value, String> = (|| {
                let (selected, size) = st.updater.validate_and_sum_cache(&ids)?;
                let lang = st.language();
                let count_str = selected.len().to_string();
                let size_str = format!("{:.2} MB", size as f64 / 1024.0 / 1024.0);
                let detail = if lang == "en" {
                    format!("Delete {count_str} update packages and free up {size_str}.")
                } else {
                    format!("将删除 {count_str} 个更新包，释放 {size_str}。")
                };
                if !confirm_yes_no(
                    translate("更新下载缓存", &lang),
                    translate("确认删除所选缓存？", &lang),
                    &detail,
                    translate("取消", &lang),
                    translate("删除所选缓存", &lang),
                ) {
                    let mut obj = st
                        .updater
                        .cache_status(false)?
                        .as_object()
                        .cloned()
                        .unwrap_or_default();
                    obj.insert("cancelled".to_string(), Value::Bool(true));
                    return Ok(Value::Object(obj));
                }
                let deleted = st.updater.delete_cache(&selected)?;
                let mut obj = st
                    .updater
                    .cache_status(false)?
                    .as_object()
                    .cloned()
                    .unwrap_or_default();
                obj.insert("deleted".to_string(), json!(deleted));
                Ok(Value::Object(obj))
            })();
            st.cache_deleting.store(false, Ordering::SeqCst);
            res
        }
        "bridge:install-update" => {
            if !st.updater.can_install() {
                return Err("Test 版支持下载和缓存管理，请手动安装所选版本。".to_string());
            }
            let blocked = st.install_pending.load(Ordering::SeqCst)
                || st.worker_writes.load(Ordering::SeqCst) > 0
                || st.setup_pending.load(Ordering::SeqCst)
                || st.cache_deleting.load(Ordering::SeqCst)
                || st.update_managed();
            if blocked
                || st.update_confirmation.load(Ordering::SeqCst)
                || st.update_starting.load(Ordering::SeqCst)
            {
                return Err("请等待当前操作完成后再更新。".to_string());
            }
            let status_val = st.updater.status();
            let cand_id = payload
                .as_ref()
                .and_then(|v| v.get("candidateId"))
                .and_then(|c| c.as_str());
            if cand_id.is_none() || cand_id != status_val.get("candidateId").and_then(|v| v.as_str())
            {
                return Err("请先检查更新。".to_string());
            }
            st.update_starting.store(true, Ordering::SeqCst);
            let res: Result<Value, String> = async {
                let requires_conf = status_val
                    .get("requiresConfirmation")
                    .and_then(|b| b.as_bool())
                    .unwrap_or(false);
                if requires_conf {
                    st.update_confirmation.store(true, Ordering::SeqCst);
                    let lang = st.language();
                    let intent = status_val
                        .get("intent")
                        .and_then(|s| s.as_str())
                        .unwrap_or("update");
                    let cur = status_val
                        .get("current")
                        .and_then(|s| s.as_str())
                        .unwrap_or("");
                    let ver = status_val
                        .get("version")
                        .and_then(|s| s.as_str())
                        .unwrap_or("");
                    let asset_name = status_val
                        .get("assetName")
                        .and_then(|s| s.as_str())
                        .unwrap_or("");
                    let title_key = if intent == "switch-version" {
                        "确认切换到所选版本？"
                    } else if intent == "return-stable" {
                        "确认返回稳定版？"
                    } else {
                        "确认安装预览版？"
                    };
                    let confirm_btn_key = if status_val
                        .get("manualRelease")
                        .and_then(|b| b.as_bool())
                        .unwrap_or(false)
                    {
                        "打开官方发布页"
                    } else if status_val
                        .get("manualInstall")
                        .and_then(|b| b.as_bool())
                        .unwrap_or(false)
                    {
                        if status_val.get("format").and_then(|f| f.as_str()) == Some("exe") {
                            "下载并启动安装程序"
                        } else {
                            "下载所选版本"
                        }
                    } else if intent == "switch-version" {
                        "切换版本并重启"
                    } else if intent == "return-stable" {
                        "返回稳定版并重启"
                    } else {
                        "安装预览版并重启"
                    };
                    let detail = if asset_name.is_empty() {
                        format!("{cur} → {ver}")
                    } else {
                        format!("{cur} → {ver}\n{asset_name}")
                    };
                    let ok = confirm_yes_no(
                        translate("应用更新", &lang),
                        translate(title_key, &lang),
                        &detail,
                        translate("取消", &lang),
                        translate(confirm_btn_key, &lang),
                    );
                    st.update_confirmation.store(false, Ordering::SeqCst);
                    if !ok {
                        return Ok(st.updater.status());
                    }
                }
                let first = st.install_update(&app, cand_id, requires_conf).await?;
                let is_win_blocker = first.get("state").and_then(|s| s.as_str()) == Some("error")
                    && first
                        .get("message")
                        .and_then(|m| m.as_str())
                        .map(|m| m.contains("请先结束任务并正常退出"))
                        .unwrap_or(false);
                if !is_win_blocker {
                    return Ok(first);
                }
                let lang = st.language();
                let blocker_msg = first
                    .get("message")
                    .and_then(|m| m.as_str())
                    .unwrap_or("")
                    .to_string();
                let detail = format!(
                    "{}\n\n{}",
                    translate(&blocker_msg, &lang),
                    translate(
                        "点击“自动停止并继续更新”将先尝试正常退出占用网关的关联程序并释放文件锁，然后自动继续安装更新。请确认其中没有正在执行的任务。",
                        &lang
                    )
                );
                st.update_confirmation.store(true, Ordering::SeqCst);
                let ok = confirm_yes_no(
                    translate("应用更新", &lang),
                    translate("检测到关联实例正在运行，是否自动停止并继续更新？", &lang),
                    &detail,
                    translate("取消", &lang),
                    translate("自动停止并继续更新", &lang),
                );
                st.update_confirmation.store(false, Ordering::SeqCst);
                if !ok {
                    return Ok(first);
                }
                let mut prep = Map::new();
                prep.insert(
                    "message".to_string(),
                    Value::String("正在自动停止关联实例并释放文件锁…".to_string()),
                );
                st.updater.set_state("preparing", prep);
                st.worker(
                    "update-stop-blockers",
                    Some(json!({
                        "target": st.update_target().to_string_lossy(),
                        "force": true
                    })),
                )
                .await
                .map_err(|e| e.message)?;
                st.install_update(&app, cand_id, requires_conf).await
            }
            .await;
            st.update_confirmation.store(false, Ordering::SeqCst);
            st.update_starting.store(false, Ordering::SeqCst);
            res
        }
        "bridge:cloud-status" => {
            let directory = payload.as_ref().and_then(|v| v.as_str()).unwrap_or("");
            let rev = st.profile_revision.load(Ordering::SeqCst);
            if PathBuf::from(directory) != st.data_dir() {
                return Err("网关资料目录已变化，请重新打开管理页。".to_string());
            }
            let val = st
                .worker("cloud-status", None)
                .await
                .map_err(|e| e.message)?;
            if st.profile_revision.load(Ordering::SeqCst) != rev {
                return Err("网关资料目录已变化，请重新打开管理页。".to_string());
            }
            Ok(val)
        }
        "bridge:cloud" => {
            let (req, req_data_dir) = validate_cloud(payload)?;
            if let Some(dir) = req_data_dir {
                if PathBuf::from(&dir) != st.data_dir() {
                    return Err("网关资料目录已变化，请重新打开管理页。".to_string());
                }
            }
            let profile = st.data_dir();
            let rev = st.profile_revision.load(Ordering::SeqCst);
            let origin = req
                .get("origin")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let entry_key = format!("{}\0{}", profile.to_string_lossy(), origin);
            let action = req
                .get("action")
                .and_then(|v| v.as_str())
                .unwrap_or("status")
                .to_string();

            if action == "open-web" {
                let entry = st.web_entries.lock().unwrap().get(&entry_key).cloned();
                let pid = req.get("profile_id").cloned();
                let mut status_req = Map::new();
                status_req.insert("action".to_string(), Value::String("status".to_string()));
                if let Some(p) = pid {
                    status_req.insert("profile_id".to_string(), p);
                }
                let current = st
                    .worker("cloud", Some(Value::Object(status_req)))
                    .await
                    .map_err(|e| e.message)?;
                let still_same_entry = st
                    .web_entries
                    .lock()
                    .unwrap()
                    .get(&entry_key)
                    .map(|e| {
                        entry
                            .as_ref()
                            .map(|prev| prev.web_origin == e.web_origin && prev.profile == e.profile)
                            .unwrap_or(false)
                    })
                    .unwrap_or(false);
                if st.data_dir() != profile
                    || st.profile_revision.load(Ordering::SeqCst) != rev
                    || !still_same_entry
                    || !entry
                        .as_ref()
                        .map(|e| e.profile == profile.to_string_lossy() && web_open_allowed(&req, &current, e))
                        .unwrap_or(false)
                {
                    return Err("Cloud service: web_address_unavailable".to_string());
                }
                open_external_url(&entry.unwrap().web_origin)?;
                return Ok(Value::Null);
            }

            let mut result = st
                .worker("cloud", Some(Value::Object(req.clone())))
                .await
                .map_err(|e| e.message)?;
            if st.data_dir() != profile || st.profile_revision.load(Ordering::SeqCst) != rev {
                return Err("网关资料目录已变化，请重新打开管理页。".to_string());
            }
            if action == "capabilities" {
                let enriched = with_web_address_qr(result);
                if st.data_dir() != profile || st.profile_revision.load(Ordering::SeqCst) != rev {
                    return Err("网关资料目录已变化，请重新打开管理页。".to_string());
                }
                let web_origin = advertised_web_origin(&enriched);
                st.web_entries.lock().unwrap().insert(
                    entry_key,
                    CachedWebEntry {
                        profile: profile.to_string_lossy().into_owned(),
                        origin,
                        web_origin,
                    },
                );
                return Ok(enriched);
            }
            if action == "devices" {
                if let Some(arr) = result.get_mut("devices").and_then(|d| d.as_array_mut()) {
                    for dev in arr {
                        let code = dev
                            .get("pairing_code")
                            .and_then(|c| c.as_str())
                            .map(str::to_string);
                        if let Some(c) = code {
                            if is_valid_cloud_pairing_code(&c) {
                                if let Ok(img) = pairing_image(json!({ "url": c })) {
                                    if let Some(s) = img.get("image").cloned() {
                                        if let Some(obj) = dev.as_object_mut() {
                                            obj.insert("pairing_image".to_string(), s);
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            Ok(result)
        }
        "bridge:tailscale-authorize" => {
            let address = if let Some(dp) = payload.as_ref().and_then(|v| v.get("draftPort")) {
                let res = st
                    .worker("tailscale-setup", Some(json!({ "draftPort": dp })))
                    .await
                    .map_err(|e| e.message)?;
                res.get("authUrl")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string()
            } else {
                let id = payload
                    .as_ref()
                    .and_then(|v| v.get("id"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let snap = st.worker("snapshot", None).await.map_err(|e| e.message)?;
                let has_ts = snap
                    .get("preferences")
                    .and_then(|p| p.get("connections"))
                    .and_then(|c| c.as_array())
                    .map(|arr| {
                        arr.iter().any(|c| {
                            c.get("id").and_then(|v| v.as_str()) == Some(id)
                                && c.get("accessMode").and_then(|v| v.as_str()) == Some("tailscale")
                        })
                    })
                    .unwrap_or(false);
                if !has_ts {
                    return Err("请选择 Tailscale 连接。".to_string());
                }
                let cached_url = snap
                    .get("externalStatus")
                    .and_then(|e| e.get(id))
                    .and_then(|x| x.get("authUrl"))
                    .and_then(|u| u.as_str())
                    .map(str::to_string);
                match cached_url {
                    Some(u) if !u.is_empty() => u,
                    _ => st
                        .worker("tailscale-setup", Some(json!({ "id": id })))
                        .await
                        .map_err(|e| e.message)?
                        .get("authUrl")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string(),
                }
            };
            let parsed = Url::parse(&address).map_err(|_| {
                "请在 Tailscale 客户端完成登录；启动入口后如需额外授权，会在这里提示。".to_string()
            })?;
            if parsed.scheme() != "https"
                || parsed.host_str() != Some("login.tailscale.com")
                || !parsed.username().is_empty()
                || parsed.password().is_some()
                || parsed.port().is_some()
            {
                return Err("Tailscale 授权地址无效，请重新检测。".to_string());
            }
            open_external_url(parsed.as_str())?;
            Ok(json!({ "message": "已打开 Tailscale 授权页面。" }))
        }
        "bridge:read-credentials" => {
            if payload
                .as_ref()
                .and_then(|v| v.get("channel"))
                .and_then(|c| c.as_str())
                == Some("login")
            {
                let obj = payload
                    .as_ref()
                    .and_then(|v| v.as_object())
                    .ok_or_else(|| "设置已变化，请关闭后重新打开。".to_string())?;
                let rev = st.profile_revision.load(Ordering::SeqCst);
                let data_dir_ok = obj
                    .get("dataDir")
                    .and_then(|d| d.as_str())
                    .map(|d| PathBuf::from(d) == st.data_dir())
                    .unwrap_or(false);
                let has_pwd_rev = obj
                    .get("passwordRevision")
                    .and_then(|r| r.as_str())
                    .map(|r| !r.is_empty())
                    .unwrap_or(false);
                if !data_dir_ok || !has_pwd_rev || obj.len() != 3 {
                    return Err("设置已变化，请关闭后重新打开。".to_string());
                }
                let res = st
                    .worker("read-credentials", payload)
                    .await
                    .map_err(|e| e.message)?;
                if st.profile_revision.load(Ordering::SeqCst) != rev {
                    return Err("设置已变化，请关闭后重新打开。".to_string());
                }
                return Ok(res);
            }
            if let Some(id) = payload
                .as_ref()
                .and_then(|v| v.get("id"))
                .and_then(|s| s.as_str())
            {
                if let Some(mem) = st.connection_secrets.lock().unwrap().get(id).cloned() {
                    return Ok(Value::Object(mem));
                }
            }
            st.worker("read-credentials", payload)
                .await
                .map_err(|e| e.message)
        }
        "bridge:connection-credentials" => {
            if st.updater.busy() {
                return Err("正在更新应用，请稍候。".to_string());
            }
            let obj = payload
                .as_ref()
                .and_then(|v| v.as_object())
                .ok_or_else(|| "连接凭据格式不正确".to_string())?;
            let id = obj
                .get("id")
                .and_then(|v| v.as_str())
                .ok_or_else(|| "请先保存连接配置。".to_string())?;
            let snap = st.worker("snapshot", None).await.map_err(|e| e.message)?;
            let exists = snap
                .get("preferences")
                .and_then(|p| p.get("connections"))
                .and_then(|c| c.as_array())
                .map(|arr| {
                    arr.iter()
                        .any(|c| c.get("id").and_then(|x| x.as_str()) == Some(id))
                })
                .unwrap_or(false);
            if !exists {
                return Err("请先保存连接配置。".to_string());
            }
            if obj.get("migrate").and_then(|v| v.as_bool()) == Some(true) {
                if obj.keys().any(|k| !matches!(k.as_str(), "id" | "migrate")) {
                    return Err("连接凭据迁移格式不正确".to_string());
                }
                let prev = st.connection_secrets.lock().unwrap().get(id).cloned();
                let res = st
                    .worker(
                        "connection-credentials",
                        Some(json!({ "id": id, "migrate": true })),
                    )
                    .await
                    .map_err(|e| e.message)?;
                let mut guard = st.connection_secrets.lock().unwrap();
                if guard.get(id).cloned() == prev {
                    guard.remove(id);
                }
                return Ok(res);
            }

            let secrets = obj
                .get("secrets")
                .and_then(|s| s.as_object())
                .ok_or_else(|| "连接凭据格式不正确".to_string())?;
            if secrets.keys().any(|k| {
                !matches!(
                    k.as_str(),
                    "password" | "passphrase" | "tunnelToken" | "clear"
                )
            }) {
                return Err("连接凭据格式不正确".to_string());
            }
            for (k, v) in secrets {
                if k != "clear" {
                    let s = v
                        .as_str()
                        .ok_or_else(|| "连接凭据格式不正确".to_string())?;
                    if s.len() > 16384 || s.contains('\0') {
                        return Err("连接凭据格式不正确".to_string());
                    }
                }
            }

            let remember = obj
                .get("remember")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            if secrets.get("clear").and_then(|v| v.as_bool()) == Some(true) {
                st.worker(
                    "connection-credentials",
                    Some(json!({ "id": id, "secrets": { "clear": true } })),
                )
                .await
                .map_err(|e| e.message)?;
                st.connection_secrets.lock().unwrap().remove(id);
            } else if remember {
                st.worker(
                    "connection-credentials",
                    Some(json!({ "id": id, "secrets": secrets })),
                )
                .await
                .map_err(|e| e.message)?;
                st.connection_secrets.lock().unwrap().remove(id);
            } else {
                let mut guard = st.connection_secrets.lock().unwrap();
                let entry = guard.entry(id.to_string()).or_default();
                for (k, v) in secrets {
                    entry.insert(k.clone(), v.clone());
                }
            }
            let msg = if remember {
                "连接凭据已保存。"
            } else {
                "连接凭据仅保留在本次 App 运行内存中。"
            };
            Ok(json!({ "message": msg }))
        }
        "bridge:copy-server-diagnostics" => {
            let id = payload
                .as_ref()
                .and_then(|v| v.get("id"))
                .cloned()
                .unwrap_or(Value::Null);
            let lang_val = payload
                .as_ref()
                .and_then(|v| v.get("language"))
                .and_then(|v| v.as_str())
                .unwrap_or("zh-CN")
                .to_string();
            let res = st
                .worker(
                    "server-setup",
                    Some(json!({ "id": id, "action": "diagnostics", "language": lang_val })),
                )
                .await
                .map_err(|e| e.message)?;
            let prompt = res
                .get("prompt")
                .and_then(|p| p.as_str())
                .unwrap_or("")
                .to_string();
            set_clipboard_text(&prompt)?;
            let msg = if lang_val == "en" {
                "Read-only server inspection prompt copied."
            } else {
                "服务器只读检查 Prompt 已复制。"
            };
            Ok(json!({ "message": msg }))
        }
        "bridge:server-setup" => {
            let obj = payload
                .as_ref()
                .and_then(|v| v.as_object())
                .ok_or_else(|| "App 仅支持 SSH 连接检查；服务器安装与权限配置请手动完成。".to_string())?;
            let action = obj.get("action").and_then(|v| v.as_str()).unwrap_or("");
            if !matches!(action, "host" | "trust" | "inspect") {
                return Err("App 仅支持 SSH 连接检查；服务器安装与权限配置请手动完成。".to_string());
            }
            if st.updater.busy() {
                return Err("正在更新应用，请稍候。".to_string());
            }
            if st
                .setup_pending
                .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
                .is_err()
            {
                return Err("请等待服务器操作完成。".to_string());
            }
            let id = obj.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let fp = obj.get("fingerprint").cloned().unwrap_or(Value::Null);
            let res: Result<Value, String> = async {
                if action == "trust" {
                    let current = st
                        .worker("server-setup", Some(json!({ "id": id, "action": "host" })))
                        .await
                        .map_err(|e| e.message)?;
                    if current.get("fingerprint") != Some(&fp) {
                        return Err("主机指纹已变化，请重新检查。".to_string());
                    }
                    let lang = st.language();
                    let changed = current
                        .get("changed")
                        .and_then(|c| c.as_bool())
                        .unwrap_or(false);
                    let host = current.get("host").and_then(|h| h.as_str()).unwrap_or("");
                    let port = current.get("port").and_then(|p| p.as_u64()).unwrap_or(22);
                    let fp_str = fp.as_str().unwrap_or("");
                    let msg_key = if changed {
                        "服务器主机指纹已改变"
                    } else {
                        "首次连接此服务器"
                    };
                    let detail = format!(
                        "{host}:{port}\n{fp_str}\n{}",
                        translate("请与服务器管理员或控制台中的主机指纹核对。", &lang)
                    );
                    if !confirm_yes_no(
                        "SSH Host Key",
                        translate(msg_key, &lang),
                        &detail,
                        translate("取消", &lang),
                        translate("信任此服务器", &lang),
                    ) {
                        return Ok(json!({
                            "cancelled": true,
                            "message": translate("未保存主机指纹。", &lang)
                        }));
                    }
                }
                let secrets = st.connection_secrets.lock().unwrap().get(&id).cloned();
                st.worker(
                    "server-setup",
                    Some(json!({
                        "id": id,
                        "action": action,
                        "fingerprint": fp,
                        "secrets": secrets
                    })),
                )
                .await
                .map_err(|e| e.message)
            }
            .await;
            st.setup_pending.store(false, Ordering::SeqCst);
            res
        }
        "bridge:install-cloudflared" => {
            if st.updater.busy() {
                return Err("正在更新应用，请稍候。".to_string());
            }
            if st
                .install_pending
                .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
                .is_err()
            {
                return Err("正在安装 cloudflared，请稍候。".to_string());
            }
            let data_dir = st.data_dir();
            let res: Result<Value, String> = async {
                let snap = st.worker("snapshot", None).await.map_err(|e| e.message)?;
                if snap
                    .get("runtime")
                    .and_then(|r| r.get("running"))
                    .and_then(|b| b.as_bool())
                    .unwrap_or(false)
                {
                    return Err("请先停止网关再安装 cloudflared。".to_string());
                }
                install_cloudflared_bin(&data_dir, |progress| {
                    *st.install_status.lock().unwrap() = progress.clone();
                    emit_to_webview(&app, json!({ "cloudflaredInstall": progress }));
                })
                .await
            }
            .await;
            if let Err(ref msg) = res {
                let err_status = InstallStatus {
                    state: Some("error".to_string()),
                    message: Some(msg.clone()),
                    ..Default::default()
                };
                *st.install_status.lock().unwrap() = err_status.clone();
                emit_to_webview(&app, json!({ "cloudflaredInstall": err_status }));
            }
            st.install_pending.store(false, Ordering::SeqCst);
            res
        }
        "bridge:check-cloudflared" => {
            let snap = st.worker("snapshot", None).await.map_err(|e| e.message)?;
            let passed = payload
                .as_ref()
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let exec_str = passed
                .or_else(|| {
                    snap.get("preferences")
                        .and_then(|p| p.get("cloudflared"))
                        .and_then(|c| c.as_str())
                        .map(str::to_string)
                })
                .unwrap_or_default();
            let exec_path = PathBuf::from(&exec_str);
            if exec_str.is_empty() || !exec_path.is_absolute() {
                return Err("未找到 cloudflared，请点击一键安装，或选择已下载的程序。".to_string());
            }
            let version = tokio::task::spawn_blocking(move || probe_cloudflared_bin(&exec_path))
                .await
                .map_err(|e| e.to_string())??;
            Ok(json!({ "path": exec_str, "version": version }))
        }
        "bridge:pairing" => {
            let grant = st
                .worker("pairing", payload.clone())
                .await
                .map_err(|e| e.message)?;
            let action = payload
                .as_ref()
                .and_then(|v| v.get("action"))
                .and_then(|a| a.as_str())
                .unwrap_or("");
            if action != "create" {
                return Ok(grant);
            }
            let purpose = payload
                .as_ref()
                .and_then(|v| v.get("purpose"))
                .and_then(|p| p.as_str())
                .unwrap_or("");
            let mut enriched_grant = grant.clone();
            if purpose == "history-transfer" {
                if let Some(obj) = enriched_grant.as_object_mut() {
                    if let Some(u) = obj.get("url").and_then(|v| v.as_str()).map(str::to_string) {
                        obj.insert("url".to_string(), Value::String(format!("{u}&transfer=local")));
                    }
                }
            }
            match pairing_image(enriched_grant) {
                Ok(img) => Ok(img),
                Err(err) => {
                    if let Some(id) = grant.get("id").cloned() {
                        let _ = st
                            .worker("pairing", Some(json!({ "action": "revoke", "id": id })))
                            .await;
                    }
                    Err(err)
                }
            }
        }
        "bridge:export-deployment" => {
            let lang_str = payload
                .as_ref()
                .and_then(|v| v.get("language"))
                .and_then(|l| l.as_str())
                .unwrap_or("zh-CN")
                .to_string();
            let filter_name = if lang_str == "en" {
                "Deployment ZIP"
            } else {
                "ZIP 部署包"
            };
            let picked = rfd::FileDialog::new()
                .set_file_name("Codex-deployment.zip")
                .add_filter(filter_name, &["zip"])
                .save_file();
            let Some(dest) = picked else {
                return Ok(Value::Null);
            };
            let bundle = st
                .worker("export-deployment", payload)
                .await
                .map_err(|e| e.message)?;
            let src = bundle
                .get("path")
                .and_then(|p| p.as_str())
                .ok_or_else(|| "无法生成部署包。".to_string())?;
            fs::copy(src, &dest).map_err(|e| format!("无法保存部署包：{e}"))?;
            let msg = if lang_str == "en" {
                format!("Deployment ZIP exported: {}", dest.display())
            } else {
                format!("部署包已导出：{}", dest.display())
            };
            Ok(json!({ "message": msg }))
        }
        "bridge:copy-deployment" => {
            let english = payload
                .as_ref()
                .and_then(|v| v.get("language"))
                .and_then(|l| l.as_str())
                == Some("en");
            let bundle = st
                .worker("deployment", payload)
                .await
                .map_err(|e| e.message)?;
            let manual = bundle
                .get("accessMode")
                .and_then(|m| m.as_str())
                == Some("server");
            let intro = if manual {
                if english {
                    "Manual setup reference. Review the configuration; administrative commands must be run by the user."
                } else {
                    "手动配置参考。请检查以下配置；涉及管理员权限的命令必须由用户自行执行。"
                }
            } else if english {
                "Deploy Codex Mobile Bridge using the configuration below. Check existing services first; do not overwrite existing sites."
            } else {
                "请按以下配置帮我部署 Codex 手机网关的固定入口。先检查已有服务，不要覆盖已有站点。"
            };
            let skip_name = if english {
                "部署说明.md"
            } else {
                "DEPLOYMENT_EN.md"
            };
            let mut body = String::from(intro);
            body.push_str("\n\n");
            if let Some(files) = bundle.get("files").and_then(|f| f.as_object()) {
                let mut parts = Vec::new();
                for (name, content) in files {
                    if name == skip_name {
                        continue;
                    }
                    let txt = content.as_str().unwrap_or("");
                    parts.push(format!("--- {name} ---\n{txt}"));
                }
                body.push_str(&parts.join("\n"));
            }
            set_clipboard_text(&body)?;
            let msg = if manual {
                if english {
                    "Manual setup reference copied. Administrative steps must be performed by the user."
                } else {
                    "手动配置参考已复制；管理员操作请由用户自行完成。"
                }
            } else if english {
                "Deployment instructions and configuration copied. Paste them into your server or NAS Agent."
            } else {
                "部署说明与配置已复制，可粘贴给服务器或 NAS 上的 Agent。"
            };
            Ok(json!({ "message": msg }))
        }
        "bridge:choose" => {
            let kind = payload.as_ref().and_then(|v| v.as_str()).unwrap_or("");
            if !matches!(kind, "folder" | "file" | "data" | "ssh-key") {
                return Err("未知路径类型".to_string());
            }
            let picked = match kind {
                "file" => rfd::FileDialog::new().pick_file(),
                "ssh-key" => {
                    let mut dlg = rfd::FileDialog::new();
                    if let Some(home) = std::env::var_os("USERPROFILE") {
                        let ssh = PathBuf::from(home).join(".ssh");
                        if ssh.is_dir() {
                            dlg = dlg.set_directory(ssh);
                        }
                    }
                    dlg.pick_file()
                }
                _ => rfd::FileDialog::new().pick_folder(),
            };
            let Some(selected) = picked else {
                return Ok(Value::Null);
            };
            if kind == "data" {
                if st.worker_writes.load(Ordering::SeqCst) > 0 {
                    return Err("请等待当前操作完成。".to_string());
                }
                if st.updater.busy() {
                    return Err("正在更新应用，请稍候。".to_string());
                }
                if st.install_pending.load(Ordering::SeqCst) {
                    return Err("正在安装 cloudflared，请完成后再切换数据目录。".to_string());
                }
                if st.setup_pending.load(Ordering::SeqCst) {
                    return Err("请等待服务器操作完成。".to_string());
                }
                *st.install_status.lock().unwrap() = InstallStatus::default();
                st.connection_secrets.lock().unwrap().clear();
                let changed = selected != st.data_dir();
                let lang = st.language();
                let _ = publish_language(&selected, &lang);
                *st.data_dir.lock().unwrap() = selected.clone();
                st.save_data_dir(&selected)?;
                let pref = st.read_appearance();
                if let Some(win) = app.get_webview_window("main") {
                    apply_window_theme(&win, &pref);
                }
                if changed {
                    st.profile_revision.fetch_add(1, Ordering::SeqCst);
                    st.snapshot_worker.close();
                    *st.last_snapshot.lock().unwrap() = None;
                    if let Some(ref tray) = *st.tray.lock().unwrap() {
                        tray.observe(&app, None, &lang);
                    }
                    st.events.follow(&selected);
                }
            }
            Ok(Value::String(selected.to_string_lossy().into_owned()))
        }
        "bridge:open" => {
            let target = payload
                .as_ref()
                .and_then(|v| v.as_str())
                .ok_or_else(|| "地址不可用".to_string())?;
            if let Some(fixed_url) = fixed_external_target(target, &st.language()) {
                open_external_url(&fixed_url)?;
                return Ok(Value::Null);
            }
            if target == "credentials" {
                open_local_path(&st.data_dir().join("首次登录.txt"))?;
                return Ok(Value::Null);
            }
            if target == "data" {
                open_local_path(&st.data_dir())?;
                return Ok(Value::Null);
            }
            let snap = st.worker("snapshot", None).await.map_err(|e| e.message)?;
            let urls: Vec<String> = snap
                .get("urls")
                .and_then(|u| u.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|x| x.as_str().map(str::to_string))
                        .collect()
                })
                .unwrap_or_default();
            if target == "harness" {
                let state = st
                    .worker("harness", Some(json!({ "action": "status" })))
                    .await
                    .map_err(|e| e.message)?;
                let running = state
                    .get("running")
                    .and_then(|r| r.as_bool())
                    .unwrap_or(false);
                let first = urls
                    .first()
                    .ok_or_else(|| "请先启动网关和 Harness".to_string())?;
                if !running {
                    return Err("请先启动网关和 Harness".to_string());
                }
                let joined = Url::parse(first)
                    .and_then(|base| base.join("/harness/"))
                    .map_err(|_| "地址不可用".to_string())?;
                open_external_url(joined.as_str())?;
                return Ok(Value::Null);
            }
            if !urls.iter().any(|u| u == target)
                || (!target.starts_with("http://") && !target.starts_with("https://"))
            {
                return Err("地址不可用".to_string());
            }
            open_external_url(target)?;
            Ok(Value::Null)
        }
        "bridge:copy" => {
            let target = payload
                .as_ref()
                .and_then(|v| v.as_str())
                .ok_or_else(|| "地址不可用".to_string())?;
            let snap = st.worker("snapshot", None).await.map_err(|e| e.message)?;
            let urls_match = snap
                .get("urls")
                .and_then(|u| u.as_array())
                .map(|arr| arr.iter().any(|x| x.as_str() == Some(target)))
                .unwrap_or(false);
            let local_port = target
                .strip_prefix("http://127.0.0.1:")
                .and_then(|p| p.parse::<u16>().ok())
                .map(|p| p > 0)
                .unwrap_or(false);
            if !urls_match && !local_port {
                return Err("地址不可用".to_string());
            }
            set_clipboard_text(target)?;
            Ok(Value::Null)
        }
        "bridge:copy-logs" => {
            let result = st.worker("logs", None).await.map_err(|e| e.message)?;
            let text = result.get("text").and_then(|t| t.as_str()).unwrap_or("");
            if text.is_empty() {
                return Err("暂无运行日志".to_string());
            }
            set_clipboard_text(text)?;
            Ok(json!({ "copied": true }))
        }
        other => {
            let Some(action) = other.strip_prefix("bridge:") else {
                return Err("未知操作".to_string());
            };
            let check_directory = matches!(
                action,
                "auth-settings"
                    | "startup-settings"
                    | "notification-settings"
                    | "save"
                    | "transfer-settings"
                    | "logs"
                    | "test-notification"
                    | "webhook-endpoint"
            ) || crate::state::is_account_command(action, payload.as_ref())
                || (action == "devices"
                    && (directory.is_some()
                        || payload
                            .as_ref()
                            .and_then(|v| v.get("action"))
                            .and_then(|a| a.as_str())
                            != Some("list")));
            if check_directory && directory.as_deref().map(PathBuf::from) != Some(st.data_dir()) {
                return Err("网关资料目录已变化，请重新打开管理页。".to_string());
            }
            if action == "save" {
                let has_pwd_change = payload
                    .as_ref()
                    .and_then(|v| v.get("passwordChange"))
                    .map(|v| !v.is_null() && v != &Value::Bool(false))
                    .unwrap_or(false);
                let has_auth_pwd = payload
                    .as_ref()
                    .and_then(|v| v.get("auth"))
                    .and_then(|a| a.get("password"))
                    .map(|v| !v.is_null() && v != &Value::Bool(false) && v.as_str() != Some(""))
                    .unwrap_or(false);
                if has_pwd_change || has_auth_pwd {
                    return Err("请在登录验证中单独修改密码。".to_string());
                }
            }
            if action == "desktop-sessions" {
                let sub = payload
                    .as_ref()
                    .and_then(|v| v.get("action"))
                    .and_then(|a| a.as_str())
                    .unwrap_or("");
                if sub == "activate-zcode-desktop" {
                    return Err("登录方式未通过验证".to_string());
                }
                if sub == "accounts" {
                    if let Some(op) = payload
                        .as_ref()
                        .and_then(|v| v.get("operation"))
                        .and_then(|o| o.as_str())
                        .filter(|o| o.starts_with("login-"))
                    {
                        if st.updater.busy() {
                            return Err("正在更新应用，请稍候。".to_string());
                        }
                        let provider = payload
                            .as_ref()
                            .and_then(|v| v.get("provider"))
                            .and_then(|p| p.as_str())
                            .unwrap_or("");
                        if provider == "zcode" {
                            return Err("当前版本在 Windows Tauri 模式下暂不支持 ZCode 内部浏览器远控，请使用本地直连或 Electron 构建。".to_string());
                        }
                        if op == "login-open" {
                            if provider != "deepseek" {
                                return Err("登录方式未通过验证".to_string());
                            }
                            let val = st
                                .worker(action, payload.clone())
                                .await
                                .map_err(|e| e.message)?;
                            if directory.as_deref().map(PathBuf::from) != Some(st.data_dir()) {
                                return Err("登录方式未通过验证".to_string());
                            }
                            let url_str = val
                                .get("url")
                                .and_then(|u| u.as_str())
                                .ok_or_else(|| "登录方式未通过验证".to_string())?;
                            if url_str.len() > 8192
                                || url_str.contains('\\')
                                || url_str.contains('#')
                                || url_str.chars().any(|c| c.is_whitespace())
                            {
                                return Err("登录方式未通过验证".to_string());
                            }
                            let parsed = Url::parse(url_str)
                                .map_err(|_| "登录方式未通过验证".to_string())?;
                            if parsed.scheme() != "https"
                                || parsed.host_str() != Some("platform.deepseek.com")
                                || parsed.path() != "/dsh/authorize"
                                || !parsed.username().is_empty()
                                || parsed.password().is_some()
                                || parsed.port().is_some()
                            {
                                return Err("登录方式未通过验证".to_string());
                            }
                            open_external_url(parsed.as_str())
                                .map_err(|_| "无法打开登录页，请重试".to_string())?;
                            return Ok(json!({ "opened": true }));
                        }
                    }
                }
                if sub.starts_with("zcode-official-") {
                    // Preserve ZCode official experimental check cleanly without crashing
                    return Err("当前版本在 Windows Tauri 模式下暂不支持 ZCode 内部浏览器远控，请使用本地直连或 Electron 构建。".to_string());
                }
                if sub == "copy-claude-workspace" {
                    let val = st
                        .worker("desktop-sessions", Some(json!({ "action": "status" })))
                        .await
                        .map_err(|e| e.message)?;
                    let ws = val
                        .get("claudeWorkspace")
                        .and_then(|w| w.as_str())
                        .unwrap_or("");
                    set_clipboard_text(ws)?;
                    return Ok(json!({ "copied": true }));
                }
                if sub == "prepare-claude" {
                    let mut val = st
                        .worker("desktop-sessions", payload)
                        .await
                        .map_err(|e| e.message)?;
                    if let Some(obj) = val.as_object_mut() {
                        if let Some(script) = obj.remove("script") {
                            if let Some(s) = script.as_str() {
                                set_clipboard_text(s)?;
                            }
                        }
                    }
                    return Ok(val);
                }
            }
            if action == "accounts" {
                let sub = payload
                    .as_ref()
                    .and_then(|v| v.get("action"))
                    .and_then(|a| a.as_str())
                    .unwrap_or("");
                if st.updater.busy() && sub != "list" {
                    return Err("正在更新应用，请稍候。".to_string());
                }
                if sub == "scanAuth" {
                    return Err("请通过文件选择器导入登录".to_string());
                }
                if sub == "chooseAuthFile" {
                    let revision = st.profile_revision.load(Ordering::SeqCst);
                    let picked = rfd::FileDialog::new()
                        .add_filter("Codex auth.json", &["json"])
                        .pick_file();
                    if st.profile_revision.load(Ordering::SeqCst) != revision {
                        return Err("网关资料目录已变化，请重新打开管理页。".to_string());
                    }
                    let entry = payload
                        .as_ref()
                        .and_then(|v| v.get("entry"))
                        .and_then(|e| e.as_str())
                        .unwrap_or("desktop");
                    let req = match picked {
                        Some(path) => json!({
                            "action": "scanAuth",
                            "entry": entry,
                            "source": path.to_string_lossy().into_owned(),
                        }),
                        None => json!({ "action": "list", "entry": entry }),
                    };
                    return st.worker("accounts", Some(req)).await.map_err(|e| e.message);
                }
                if matches!(sub, "openLogin" | "copyLoginCode" | "copyLoginLink") {
                    let entry = payload.as_ref().and_then(|v| v.get("entry")).cloned();
                    let list_req = match entry {
                        Some(e) => json!({ "action": "list", "entry": e }),
                        None => json!({ "action": "list" }),
                    };
                    let val = st
                        .worker("accounts", Some(list_req))
                        .await
                        .map_err(|e| e.message)?;
                    let login = val.get("enrollment");
                    let phase = login.and_then(|e| e.get("phase")).and_then(|p| p.as_str());
                    let auth_url = login
                        .and_then(|e| e.get("authUrl"))
                        .and_then(|u| u.as_str())
                        .unwrap_or("");
                    let login_id_mismatch = payload
                        .as_ref()
                        .and_then(|v| v.get("loginId"))
                        .and_then(|id| id.as_str())
                        .map(|expected| login.and_then(|e| e.get("id")).and_then(|i| i.as_str()) != Some(expected))
                        .unwrap_or(false);
                    let parsed =
                        Url::parse(auth_url).map_err(|_| "登录已过期，请重新登录".to_string())?;
                    if phase != Some("waiting")
                        || login_id_mismatch
                        || parsed.scheme() != "https"
                        || !parsed.username().is_empty()
                        || parsed.password().is_some()
                        || parsed.port().is_some()
                        || !matches!(
                            parsed.host_str(),
                            Some("auth.openai.com" | "chatgpt.com" | "auth0.openai.com")
                        )
                    {
                        return Err("登录已过期，请重新登录".to_string());
                    }
                    if sub == "copyLoginCode" {
                        let method = login
                            .and_then(|e| e.get("loginMethod"))
                            .and_then(|m| m.as_str());
                        let user_code = login
                            .and_then(|e| e.get("userCode"))
                            .and_then(|c| c.as_str())
                            .unwrap_or("");
                        if method != Some("chatgptDeviceCode")
                            || !(4..=32).contains(&user_code.len())
                            || !user_code.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
                        {
                            return Err("登录已过期，请重新登录".to_string());
                        }
                        set_clipboard_text(user_code)?;
                    } else if sub == "copyLoginLink" {
                        set_clipboard_text(parsed.as_str())?;
                    } else {
                        open_external_url(parsed.as_str())?;
                    }
                    return Ok(val);
                }
            }
            if matches!(
                action,
                "network-settings" | "change-password" | "retry-password-start"
            ) {
                if let Some(dir) = payload
                    .as_ref()
                    .and_then(|v| v.get("dataDir"))
                    .and_then(|d| d.as_str())
                {
                    if PathBuf::from(dir) != st.data_dir() {
                        return Err("网关资料目录已变化，请重新打开管理页。".to_string());
                    }
                }
            }
            if action == "notification-watches" {
                let sub = payload
                    .as_ref()
                    .and_then(|v| v.get("action"))
                    .and_then(|a| a.as_str())
                    .unwrap_or("");
                if sub == "list" {
                    if let Some(dir) = payload
                        .as_ref()
                        .and_then(|v| v.get("dataDir"))
                        .and_then(|d| d.as_str())
                    {
                        if PathBuf::from(dir) != st.data_dir() {
                            return Err("网关资料目录已变化，请重新打开管理页。".to_string());
                        }
                    }
                }
            }

            let mut worker_payload = payload.clone();
            let startup_login = if action == "startup-settings" {
                payload
                    .as_ref()
                    .and_then(|v| v.get("loginStartup"))
                    .map(|v| {
                        v.as_bool()
                            .ok_or_else(|| "登录自启开关格式错误".to_string())
                    })
                    .transpose()?
            } else {
                None
            };
            if startup_login == Some(true) {
                if let Some(ref mut val) = worker_payload {
                    if let Some(obj) = val.as_object_mut() {
                        obj.insert("autoStart".to_string(), Value::Bool(true));
                    }
                }
            }
            let save_login_startup = if action == "save" {
                payload
                    .as_ref()
                    .and_then(|v| v.get("loginStartup"))
                    .map(|v| {
                        v.as_bool()
                            .ok_or_else(|| "登录自启开关格式错误".to_string())
                    })
                    .transpose()?
            } else {
                None
            };
            if save_login_startup == Some(true) {
                if let Some(ref mut val) = worker_payload {
                    if let Some(obj) = val.as_object_mut() {
                        let prefs = obj.entry("preferences").or_insert_with(|| json!({}));
                        if let Some(pmap) = prefs.as_object_mut() {
                            pmap.insert("autoStart".to_string(), Value::Bool(true));
                        }
                    }
                }
            }

            let worker_arg = if action == "snapshot" {
                None
            } else {
                worker_payload.clone()
            };

            let mut value = match st.worker(action, worker_arg).await {
                Ok(v) => v,
                Err(err) => {
                    if let Some(validation) = err.validation {
                        let mut obj = validation.as_object().cloned().unwrap_or_default();
                        obj.insert("message".to_string(), Value::String(err.message));
                        return Ok(json!({ "validationError": Value::Object(obj) }));
                    }
                    return Err(err.message);
                }
            };

            if action == "network-settings"
                && value.get("applied").and_then(|b| b.as_bool()) == Some(true)
            {
                if let Some(p) = payload.as_ref().and_then(|v| v.as_object()) {
                    if p.get("setting").and_then(|s| s.as_str()) == Some("connection") {
                        if let Some(id) = p.get("id").and_then(|s| s.as_str()) {
                            let remember = p
                                .get("credential")
                                .and_then(|c| c.get("remember"))
                                .and_then(|b| b.as_bool())
                                .unwrap_or(false);
                            if p.get("value").map(|v| v.is_null()).unwrap_or(false) || remember {
                                st.connection_secrets.lock().unwrap().remove(id);
                            } else if let Some(sec) = p
                                .get("credential")
                                .and_then(|c| c.get("secrets"))
                                .and_then(|s| s.as_object())
                            {
                                st.connection_secrets
                                    .lock()
                                    .unwrap()
                                    .insert(id.to_string(), sec.clone());
                            }
                        }
                    }
                }
            }

            if action == "change-password"
                && value
                    .get("confirmation")
                    .map(|v| !v.is_null() && v != &Value::Bool(false))
                    .unwrap_or(false)
            {
                return Ok(value);
            }

            if action == "startup-settings" {
                let res: Result<(), String> = (|| {
                    if let Some(enabled) = startup_login {
                        let cur = st.read_login_startup(false);
                        if cur.enabled != enabled || cur.requires_approval.unwrap_or(false) {
                            let updated = set_login_startup_checked(&st, enabled)?;
                            *st.login_startup_cache.lock().unwrap() = Some(updated);
                        }
                    }
                    if let Some(obj) = value.as_object_mut() {
                        let ls = st.read_login_startup(false);
                        obj.insert(
                            "loginStartup".to_string(),
                            serde_json::to_value(ls).unwrap_or_else(|_| json!({})),
                        );
                    }
                    Ok(())
                })();
                st.events.publish(&[EventTopic::Snapshot]);
                res?;
            }

            if let Some(enabled) = save_login_startup {
                let cur = st.read_login_startup(false);
                if cur.enabled != enabled || cur.requires_approval.unwrap_or(false) {
                    let updated = set_login_startup_checked(&st, enabled)?;
                    *st.login_startup_cache.lock().unwrap() = Some(updated.clone());
                }
                if let Some(obj) = value.as_object_mut() {
                    let ls = st.read_login_startup(false);
                    obj.insert(
                        "loginStartup".to_string(),
                        serde_json::to_value(ls).unwrap_or_else(|_| json!({})),
                    );
                }
            }

            if action == "snapshot" {
                let refresh_login = !st.update_quitting.load(Ordering::SeqCst)
                    && payload
                        .as_ref()
                        .and_then(|v| v.get("refreshLoginStartup"))
                        .and_then(|b| b.as_bool())
                        .unwrap_or(false);
                if refresh_login {
                    let refreshed = st.read_login_startup(true);
                    if let Some(obj) = value.as_object_mut() {
                        obj.insert(
                            "loginStartup".to_string(),
                            serde_json::to_value(refreshed).unwrap_or_else(|_| json!({})),
                        );
                    }
                    *st.last_snapshot.lock().unwrap() = Some(value.clone());
                }
                let lang = st.language();
                if let Some(ref tray) = *st.tray.lock().unwrap() {
                    tray.observe(&app, Some(&value), &lang);
                }
                return Ok(value);
            }

            let notify_watch_mut = action == "notification-watches"
                && payload
                    .as_ref()
                    .and_then(|v| v.get("action"))
                    .and_then(|a| a.as_str())
                    != Some("list");
            let net_adapt_set = action == "network-adaptation"
                && payload
                    .as_ref()
                    .and_then(|v| v.get("action"))
                    .and_then(|a| a.as_str())
                    == Some("set");
            if matches!(
                action,
                "save"
                    | "start"
                    | "stop"
                    | "webhook-endpoint"
                    | "change-password"
                    | "retry-password-start"
                    | "auth-settings"
                    | "notification-settings"
            )
                || notify_watch_mut
                || net_adapt_set
            {
                st.events.publish(&[EventTopic::Snapshot]);
            }

            Ok(value)
        }
    }
}

fn set_clipboard_text(text: &str) -> Result<(), String> {
    let mut cb = arboard::Clipboard::new().map_err(|e| format!("剪贴板不可用：{e}"))?;
    cb.set_text(text.to_string())
        .map_err(|e| format!("复制失败：{e}"))
}

fn fixed_external_target(target: &str, language: &str) -> Option<String> {
    let url = match target {
        "releases" => "https://github.com/v-hiker/codex-mobile-bridge/releases".to_string(),
        "project-home" => "https://github.com/v-hiker/codex-mobile-bridge".to_string(),
        "project-issues" => "https://github.com/v-hiker/codex-mobile-bridge/issues".to_string(),
        "project-pulls" => "https://github.com/v-hiker/codex-mobile-bridge/pulls".to_string(),
        "cloud-server-source" => {
            "https://github.com/mc373906408/codex-mobile-bridge-server".to_string()
        }
        "tailscale-download" => "https://tailscale.com/download".to_string(),
        "tailscale-help" => "https://tailscale.com/docs/how-to/quickstart".to_string(),
        "cloudflare-dashboard" => "https://one.dash.cloudflare.com/".to_string(),
        "cloudflare-domain-help" => {
            "https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/get-started/create-remote-tunnel/"
                .to_string()
        }
        "server-https-help" => "https://caddyserver.com/docs/running".to_string(),
        "server-ssh-help" => {
            "https://man.openbsd.org/sshd_config#AllowTcpForwarding".to_string()
        }
        "cloudflare-help" => {
            "https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/downloads/"
                .to_string()
        }
        "ntfy-help" => "https://docs.ntfy.sh/subscribe/phone/".to_string(),
        "bark-help" => "https://bark.day.app/#/tutorial".to_string(),
        "pushplus-home" => "https://www.pushplus.plus/uc-profile.html".to_string(),
        "pushplus-verify" => "https://www.pushplus.plus/center/real-auth?source=push".to_string(),
        "pushplus-limits" => "https://www.pushplus.plus/doc/guide/use.html".to_string(),
        "setup-lan" | "setup-quick" | "setup-cloudflare" | "setup-server" | "setup-nas"
        | "setup-external" | "setup-tailscale" => {
            let lang = if normalize(language) == "en" {
                "en"
            } else {
                "zh"
            };
            format!(
                "https://try2love.github.io/codex-mobile-bridge/setup.html?lang={lang}#{}",
                &target[6..]
            )
        }
        _ => return None,
    };
    Some(url)
}

fn is_valid_cloud_pairing_code(code: &str) -> bool {
    let Some(rest) = code.strip_prefix("bridge-pair:v1:") else {
        return false;
    };
    let mut parts = rest.split(':');
    let Some(id) = parts.next() else { return false };
    let Some(k) = parts.next() else { return false };
    let Some(t) = parts.next() else { return false };
    if parts.next().is_some() {
        return false;
    }
    crate::cloud::is_uuid_lower(id)
        && k.len() == 64
        && k.bytes().all(|b| matches!(b, b'0'..=b'9' | b'A'..=b'F'))
        && t.len() == 32
        && t.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}
