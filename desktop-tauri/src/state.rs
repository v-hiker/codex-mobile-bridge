use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::fs;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use tauri::{AppHandle, Manager, Theme, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use uuid::Uuid;

use crate::cloud::CachedWebEntry;
use crate::cloudflared::InstallStatus;
use crate::events::{DesktopEvents, EventTopic};
use crate::i18n::{normalize, translate};
use crate::tray::TrayController;
use crate::updater::{
    active_update_handoff, reject_pending_transaction, windows_install_target_writable, Handoff,
    Updater,
};
use crate::win_system::{
    login_startup_status, network_interfaces, set_login_startup, LoginStartupStatus,
};
use crate::worker::{
    run_worker, worker_for, ManagementWorker, SnapshotWorker, WorkerError, WorkerOptions,
};

const APP_TITLE: &str = "Codex 手机网关";

pub struct AppState {
    pub exe_path: PathBuf,
    pub is_packaged: bool,
    pub app_version: String,
    pub resources_dir: PathBuf,
    pub root_dir: PathBuf,
    pub user_data_dir: PathBuf,
    pub data_dir: StdMutex<PathBuf>,
    pub profile_revision: AtomicU64,
    pub language: StdMutex<String>,
    pub connection_secrets: StdMutex<HashMap<String, Map<String, Value>>>,
    pub web_entries: StdMutex<HashMap<String, CachedWebEntry>>,
    pub last_snapshot: StdMutex<Option<Value>>,
    pub login_startup_cache: StdMutex<Option<LoginStartupStatus>>,
    pub install_status: StdMutex<InstallStatus>,
    pub worker_writes: AtomicUsize,
    pub setup_pending: AtomicBool,
    pub install_pending: AtomicBool,
    pub update_confirmation: AtomicBool,
    pub update_starting: AtomicBool,
    pub cache_deleting: AtomicBool,
    pub quitting: AtomicBool,
    pub update_quitting: AtomicBool,
    pub handoff: StdMutex<Option<Handoff>>,
    pub snapshot_worker: SnapshotWorker,
    pub management_worker: ManagementWorker,
    pub events: Arc<DesktopEvents>,
    pub updater: Arc<Updater>,
    pub tray: StdMutex<Option<Arc<TrayController>>>,
    pub publishing_snapshot: AtomicBool,
    pub snapshot_invalidated: AtomicBool,
}

impl AppState {
    pub fn initialize(app: &AppHandle, app_version: String) -> Arc<Self> {
        let exe_path = std::env::current_exe().unwrap_or_else(|_| PathBuf::from("."));
        let exe_dir = exe_path
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| PathBuf::from("."));
        let packaged_gateway = exe_dir
            .join("resources")
            .join("gateway")
            .join("codex-mobile-gateway.exe");
        let is_packaged = packaged_gateway.is_file();

        let root_dir = if is_packaged {
            exe_dir.clone()
        } else {
            find_repo_root(&exe_dir).unwrap_or_else(|| std::env::current_dir().unwrap_or(exe_dir.clone()))
        };
        let resources_dir = if is_packaged {
            exe_dir.join("resources")
        } else {
            root_dir.join("desktop")
        };
        let user_data_dir = resolve_user_data_dir();
        let _ = fs::create_dir_all(&user_data_dir);

        let update_target = exe_dir.clone();
        let initial_handoff = active_update_handoff(&update_target, &app_version, std::process::id());
        let data_dir = load_data_dir(
            &initial_handoff,
            &user_data_dir,
            &resources_dir,
            &root_dir,
            is_packaged,
        );
        let _ = fs::create_dir_all(&data_dir);

        let initial_lang = read_saved_language(&user_data_dir);
        let _ = publish_language(&data_dir, &initial_lang);

        let update_dir = user_data_dir.join("updates");
        crate::updater::clean_download_staging(&update_dir);
        let skip_file = user_data_dir.join("skipped-update.json");

        let pkg_name = read_package_name(&root_dir, is_packaged);
        let supported = is_packaged
            && matches!(
                pkg_name.as_str(),
                "codex-mobile-bridge-desktop" | "codex-mobile-bridge-test"
            );
        let install_supported = supported && pkg_name == "codex-mobile-bridge-desktop";
        let win_protected = !windows_install_target_writable(&update_target);

        let app_for_events = app.clone();
        let events = Arc::new(DesktopEvents::new(Arc::new(move |topics| {
            handle_desktop_event_topics(&app_for_events, topics);
        })));

        let app_for_updater = app.clone();
        let updater = Arc::new(Updater::new(
            app_version.clone(),
            update_dir,
            skip_file,
            supported,
            install_supported,
            win_protected,
            Arc::new(move || {
                if let Some(st) = app_for_updater.try_state::<Arc<AppState>>() {
                    emit_to_webview(
                        &app_for_updater,
                        json!({ "update": st.updater.status() }),
                    );
                }
            }),
        ));

        Arc::new(Self {
            exe_path,
            is_packaged,
            app_version,
            resources_dir,
            root_dir,
            user_data_dir,
            data_dir: StdMutex::new(data_dir),
            profile_revision: AtomicU64::new(0),
            language: StdMutex::new(initial_lang),
            connection_secrets: StdMutex::new(HashMap::new()),
            web_entries: StdMutex::new(HashMap::new()),
            last_snapshot: StdMutex::new(None),
            login_startup_cache: StdMutex::new(None),
            install_status: StdMutex::new(InstallStatus::default()),
            worker_writes: AtomicUsize::new(0),
            setup_pending: AtomicBool::new(false),
            install_pending: AtomicBool::new(false),
            update_confirmation: AtomicBool::new(false),
            update_starting: AtomicBool::new(false),
            cache_deleting: AtomicBool::new(false),
            quitting: AtomicBool::new(false),
            update_quitting: AtomicBool::new(false),
            handoff: StdMutex::new(initial_handoff),
            snapshot_worker: SnapshotWorker::new(),
            management_worker: ManagementWorker::new(),
            events,
            updater,
            tray: StdMutex::new(None),
            publishing_snapshot: AtomicBool::new(false),
            snapshot_invalidated: AtomicBool::new(false),
        })
    }

    pub fn data_dir(&self) -> PathBuf {
        self.data_dir.lock().unwrap().clone()
    }

    pub fn update_target(&self) -> PathBuf {
        self.exe_path
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| self.exe_path.clone())
    }

    pub fn local_worker_options(&self) -> WorkerOptions {
        worker_for(
            self.is_packaged,
            &self.resources_dir,
            &self.root_dir,
            &self.data_dir(),
        )
    }

    pub fn language(&self) -> String {
        self.language.lock().unwrap().clone()
    }

    pub fn update_managed(&self) -> bool {
        let mut guard = self.handoff.lock().unwrap();
        let Some(ref h) = *guard else {
            return false;
        };
        match active_update_handoff(&self.update_target(), &self.app_version, std::process::id()) {
            Some(cur)
                if cur.transaction == h.transaction
                    && cur.token == h.token
                    && cur.data_dir == h.data_dir =>
            {
                true
            }
            _ => {
                *guard = None;
                false
            }
        }
    }

    pub fn read_login_startup(&self, refresh: bool) -> LoginStartupStatus {
        let mut guard = self.login_startup_cache.lock().unwrap();
        if refresh || guard.is_none() {
            *guard = Some(login_startup_status(&self.exe_path, self.is_packaged));
        }
        guard.clone().unwrap()
    }

    pub fn update_result(&self) -> Value {
        let path = self.data_dir().join("desktop-update-result.json");
        fs::read_to_string(path)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or(Value::Null)
    }

    pub fn read_appearance(&self) -> String {
        let path = self.data_dir().join("desktop-appearance.json");
        let parsed = fs::read_to_string(path)
            .ok()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok());
        match parsed
            .as_ref()
            .and_then(|v| v.get("theme"))
            .and_then(|t| t.as_str())
        {
            Some(t @ ("system" | "light" | "dark")) => t.to_string(),
            _ => "system".to_string(),
        }
    }

    pub fn save_appearance(&self, theme: &str) -> Result<String, String> {
        if !matches!(theme, "system" | "light" | "dark") {
            return Err("主题设置无效。".to_string());
        }
        let dir = self.data_dir();
        fs::create_dir_all(&dir).map_err(|e| format!("无法保存主题设置：{e}"))?;
        let file = dir.join("desktop-appearance.json");
        let tmp = dir.join(format!("desktop-appearance.json.{}.tmp", Uuid::new_v4().simple()));
        let body = serde_json::to_string(&json!({ "theme": theme })).map_err(|e| e.to_string())?;
        fs::write(&tmp, body).map_err(|e| format!("无法保存主题设置：{e}"))?;
        let res = fs::rename(&tmp, &file).map_err(|e| format!("无法保存主题设置：{e}"));
        let _ = fs::remove_file(&tmp);
        res?;
        Ok(theme.to_string())
    }

    pub fn save_data_dir(&self, target_dir: &Path) -> Result<(), String> {
        fs::create_dir_all(&self.user_data_dir).map_err(|e| e.to_string())?;
        let file = self.user_data_dir.join("bridge-location.json");
        let tmp = self
            .user_data_dir
            .join(format!("bridge-location.json.{}.tmp", std::process::id()));
        let payload =
            serde_json::to_string(&json!({ "dataDir": target_dir })).map_err(|e| e.to_string())?;
        fs::write(&tmp, payload).map_err(|e| e.to_string())?;
        let res = fs::rename(&tmp, &file).map_err(|e| e.to_string());
        let _ = fs::remove_file(&tmp);
        res
    }

    pub fn publish_language(&self, lang: &str) -> Result<(), String> {
        publish_language(&self.data_dir(), lang)
    }

    pub fn shutdown_and_exit(&self, app: &AppHandle) {
        self.quitting.store(true, Ordering::SeqCst);
        self.events.close();
        self.snapshot_worker.close();
        self.management_worker.close();
        app.exit(0);
    }

    pub async fn worker(&self, action: &str, payload: Option<Value>) -> Result<Value, WorkerError> {
        let mut effective_payload = payload;
        if action == "snapshot" && self.update_quitting.load(Ordering::SeqCst) {
            let mut snap = self
                .last_snapshot
                .lock()
                .unwrap()
                .clone()
                .unwrap_or_else(|| json!({}));
            if let Some(obj) = snap.as_object_mut() {
                obj.insert("update".to_string(), self.updater.status());
            }
            return Ok(snap);
        }
        if self.setup_pending.load(Ordering::SeqCst)
            && (is_password_action(action)
                || is_module_save(action)
                || matches!(action, "save" | "network-settings" | "start" | "stop"))
        {
            return Err(WorkerError::plain("请等待服务器操作完成。"));
        }
        if is_password_action(action) || matches!(action, "start" | "network-settings") {
            let secrets = self.connection_secrets.lock().unwrap().clone();
            let mut map = effective_payload
                .and_then(|v| v.as_object().cloned())
                .unwrap_or_default();
            map.insert(
                "connectionSecrets".to_string(),
                serde_json::to_value(secrets).unwrap_or_else(|_| json!({})),
            );
            effective_payload = Some(Value::Object(map));
        }

        let is_write = is_write_action(action, effective_payload.as_ref());
        if is_write && self.updater.busy() {
            return Err(WorkerError::plain("正在更新应用，请稍候。"));
        }
        if is_write {
            self.worker_writes.fetch_add(1, Ordering::SeqCst);
        }

        let res = self.execute_worker(action, effective_payload).await;
        if is_write {
            self.worker_writes.fetch_sub(1, Ordering::SeqCst);
        }
        res
    }

    async fn execute_worker(
        &self,
        action: &str,
        payload: Option<Value>,
    ) -> Result<Value, WorkerError> {
        let options = self.local_worker_options();
        let revision = self.profile_revision.load(Ordering::SeqCst);
        let account_cmd = is_account_command(action, payload.as_ref());
        let device_list = action == "devices"
            && payload
                .as_ref()
                .and_then(|v| v.as_object())
                .map(|m| {
                    m.len() == 1 && m.get("action").and_then(|a| a.as_str()) == Some("list")
                })
                .unwrap_or(false);

        let raw_val = if action == "snapshot" && !self.updater.busy() {
            self.snapshot_worker.read(&options, "snapshot").await?
        } else if device_list
            && self
                .last_snapshot
                .lock()
                .unwrap()
                .as_ref()
                .and_then(|s| s.get("runtime"))
                .and_then(|r| r.get("running"))
                .and_then(|b| b.as_bool())
                .unwrap_or(false)
            && !self.update_quitting.load(Ordering::SeqCst)
        {
            let fast = self.snapshot_worker.read(&options, "devices").await?;
            if self.profile_revision.load(Ordering::SeqCst) != revision {
                return Err(WorkerError::plain("网关资料目录已变化，请重新打开管理页。"));
            }
            if fast.is_null() {
                run_worker(&options, action, payload).await?
            } else {
                fast
            }
        } else if is_password_action(action)
            || matches!(
                action,
                "cloud"
                    | "accounts"
                    | "account"
                    | "cli-access"
                    | "desktop-sessions"
                    | "start"
                    | "stop"
                    | "network-settings"
                    | "save"
            )
        {
            self.management_worker.call(&options, action, payload).await?
        } else {
            run_worker(&options, action, payload).await?
        };

        if self.profile_revision.load(Ordering::SeqCst) != revision
            && (action == "snapshot"
                || device_list
                || is_module_save(action)
                || is_password_action(action)
                || account_cmd)
        {
            return Err(WorkerError::plain("网关资料目录已变化，请重新打开管理页。"));
        }

        if matches!(action, "snapshot" | "save") {
            let mut obj = raw_val.as_object().cloned().unwrap_or_default();
            if !obj.contains_key("networkInterfaces") || obj.get("networkInterfaces").map(|v| v.is_null()).unwrap_or(true) {
                obj.insert(
                    "networkInterfaces".to_string(),
                    serde_json::to_value(network_interfaces()).unwrap_or_else(|_| json!([])),
                );
            }
            let install_status = self.install_status.lock().unwrap().clone();
            obj.insert(
                "cloudflaredInstall".to_string(),
                serde_json::to_value(install_status).unwrap_or_else(|_| json!({})),
            );
            obj.insert("update".to_string(), self.updater.status());
            obj.insert("updateResult".to_string(), self.update_result());
            obj.insert("updateManaged".to_string(), Value::Bool(self.update_managed()));
            obj.insert(
                "loginStartup".to_string(),
                serde_json::to_value(self.read_login_startup(false)).unwrap_or_else(|_| json!({})),
            );
            let enriched = Value::Object(obj);
            if action == "snapshot" {
                *self.last_snapshot.lock().unwrap() = Some(enriched.clone());
                let pid = enriched
                    .get("runtime")
                    .and_then(|r| r.get("pid"))
                    .and_then(|p| p.as_u64())
                    .map(|p| p as u32);
                self.events.monitor(pid);
            }
            return Ok(enriched);
        }

        Ok(raw_val)
    }

    pub async fn install_update(
        &self,
        app: &AppHandle,
        candidate_id: Option<&str>,
        confirmed: bool,
    ) -> Result<Value, String> {
        if !self.updater.can_install() {
            return Err("此运行方式仅支持下载，请手动安装所选版本。".to_string());
        }
        if self.updater.busy() {
            return Ok(self.updater.status());
        }
        let Some((cand, details, install_dir_protected)) = self.updater.current_candidate() else {
            return Err("请先检查更新。".to_string());
        };
        if candidate_id.is_some() && candidate_id != Some(cand.id.as_str()) {
            return Err("请先检查更新。".to_string());
        }
        if cand.transition.intent != "update"
            && (!confirmed || candidate_id != Some(cand.id.as_str()))
        {
            return Err("请确认所选版本后再安装。".to_string());
        }

        self.updater.set_state("preparing", details.clone());
        if cand.manual_release {
            if let Some(ref page) = cand.release_page {
                let _ = crate::win_system::open_external_url(page);
            }
            return Ok(self.updater.set_state("manual-release", details));
        }

        let target = self.update_target();
        if !(install_dir_protected && cand.manual_install) {
            if !windows_install_target_writable(&target) {
                let msg = "当前安装目录需要管理员权限，无法应用内直接替换。请使用 .exe 安装包完成升级（会弹出管理员确认并自动覆盖原目录）。".to_string();
                let mut err = details.clone();
                err.insert("message".to_string(), Value::String(msg));
                return Ok(self.updater.set_state("error", err));
            }
            reject_pending_transaction(&target)?;
            if let Err(e) = self
                .worker(
                    "update-preflight",
                    Some(json!({ "target": target.to_string_lossy() })),
                )
                .await
            {
                let mut err = details.clone();
                err.insert("message".to_string(), Value::String(e.message));
                return Ok(self.updater.set_state("error", err));
            }
        }

        let pkg = match self
            .updater
            .package_for_install(&cand, &details, &target)
            .await
        {
            Ok(p) => p,
            Err((msg, source)) => {
                let mut err = details;
                err.insert("message".to_string(), Value::String(msg));
                if let Some(s) = source {
                    err.insert("source".to_string(), Value::String(s));
                }
                return Ok(self.updater.set_state("error", err));
            }
        };

        self.updater.set_state("preparing", details.clone());
        let asset_ref = cand.asset.clone();

        let (archive_opt, incremental_opt) = match pkg {
            crate::updater::InstallPackage::FullArchive(p) => (Some(p), None),
            crate::updater::InstallPackage::Incremental(inc) => (None, Some(inc)),
        };

        if cand.manual_install {
            let archive = archive_opt
                .ok_or_else(|| "手动安装必须提供完整安装包路径。".to_string())?;
            let _ = self
                .worker(
                    "update-backup",
                    Some(json!({
                        "target": target.to_string_lossy(),
                        "version": cand.version,
                        "transition": cand.transition,
                        "manualInstall": true
                    })),
                )
                .await
                .map_err(|e| e.message)?;
            let _ = self.save_data_dir(&self.data_dir());
            if archive.extension().and_then(|s| s.to_str()) == Some("zip") {
                let _ = crate::win_system::show_item_in_folder(&archive);
                let mut done = details;
                done.insert(
                    "path".to_string(),
                    Value::String(archive.to_string_lossy().into_owned()),
                );
                return Ok(self.updater.set_state("downloaded", done));
            }
            match crate::win_system::open_local_path(&archive) {
                Ok(()) => {
                    self.updater.mark_cache_handoff(&archive);
                    let mut done = details;
                    done.insert(
                        "path".to_string(),
                        Value::String(archive.to_string_lossy().into_owned()),
                    );
                    return Ok(self.updater.set_state("installer-handoff", done));
                }
                Err(_) => {
                    let _ = crate::win_system::show_item_in_folder(&archive);
                    let mut done = details;
                    done.insert(
                        "path".to_string(),
                        Value::String(archive.to_string_lossy().into_owned()),
                    );
                    return Ok(self.updater.set_state("downloaded", done));
                }
            }
        }

        // ZIP in-app swap (full archive or incremental staged assembly)
        let asset = asset_ref.ok_or_else(|| "更新包校验信息不完整。".to_string())?;
        self.snapshot_worker.close();
        self.management_worker.close();
        let token = Uuid::new_v4().to_string();
        let mut prepare_payload = json!({
            "sha256": asset.sha256,
            "version": cand.version,
            "platform": "win32",
            "arch": "x64",
            "target": target.to_string_lossy(),
            "parentPid": std::process::id(),
            "token": token,
            "transition": cand.transition
        });
        let delta_staging_cleanup = incremental_opt.as_ref().map(|i| i.staging_root.clone());
        if let Some(ref inc) = incremental_opt {
            if let Some(obj) = prepare_payload.as_object_mut() {
                obj.insert(
                    "stagedDir".to_string(),
                    Value::String(inc.staged_dir.to_string_lossy().into_owned()),
                );
                obj.insert(
                    "deltaManifest".to_string(),
                    Value::String(inc.delta_manifest_path.to_string_lossy().into_owned()),
                );
                obj.insert(
                    "deltaSha256".to_string(),
                    Value::String(inc.delta_sha256.clone()),
                );
            }
        } else if let Some(ref archive) = archive_opt {
            if let Some(obj) = prepare_payload.as_object_mut() {
                obj.insert(
                    "archive".to_string(),
                    Value::String(archive.to_string_lossy().into_owned()),
                );
            }
        }
        let prepared_res = self.worker("update-prepare", Some(prepare_payload)).await;
        if let Some(staging_root) = delta_staging_cleanup {
            let _ = fs::remove_dir_all(staging_root);
        }
        let prepared = prepared_res.map_err(|e| e.message)?;

        let _ = self.save_data_dir(&self.data_dir());
        let helper = prepared
            .get("helper")
            .and_then(|v| v.as_str())
            .ok_or_else(|| "无法启动应用更新进程。".to_string())?;
        let plan_path = prepared
            .get("plan")
            .and_then(|v| v.as_str())
            .ok_or_else(|| "无法启动应用更新进程。".to_string())?;
        let tx_dir = Path::new(plan_path)
            .parent()
            .ok_or_else(|| "无法启动应用更新进程。".to_string())?;

        let log_path = self.data_dir().join("desktop-update.log");
        let log_file = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&log_path)
            .map_err(|e| format!("无法打开更新日志：{e}"))?;
        let err_file = log_file.try_clone().map_err(|e| e.to_string())?;

        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        const DETACHED_PROCESS: u32 = 0x0000_0008;
        let cwd = target.parent().unwrap_or(&target);
        let mut child = Command::new(helper)
            .args([
                "update-apply",
                "--data-dir",
                &self.data_dir().to_string_lossy(),
                "--plan",
                plan_path,
            ])
            .current_dir(cwd)
            .env("PYINSTALLER_RESET_ENVIRONMENT", "1")
            .stdin(Stdio::null())
            .stdout(Stdio::from(log_file))
            .stderr(Stdio::from(err_file))
            .creation_flags(CREATE_NO_WINDOW | DETACHED_PROCESS)
            .spawn()
            .map_err(|_| "无法启动应用更新进程。".to_string())?;

        let _ = fs::write(
            tx_dir.join("helper.json"),
            serde_json::to_string(&json!({ "pid": child.id() })).unwrap_or_default(),
        );

        let ready_path = tx_dir.join("ready.json");
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(15);
        while std::time::Instant::now() < deadline {
            if let Ok(Some(_)) = child.try_wait() {
                return Err("无法启动应用更新进程。".to_string());
            }
            if let Ok(raw) = fs::read_to_string(&ready_path) {
                if let Ok(val) = serde_json::from_str::<Value>(&raw) {
                    if val.get("token").and_then(|v| v.as_str()) == Some(token.as_str()) {
                        self.update_quitting.store(true, Ordering::SeqCst);
                        self.quitting.store(true, Ordering::SeqCst);
                        self.events.close();
                        self.snapshot_worker.close();
                        self.updater.set_state("restarting", details);
                        app.exit(0);
                        return Ok(self.updater.status());
                    }
                }
            }
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
        Err("无法启动应用更新进程。".to_string())
    }

    pub fn acknowledge_update(&self) {
        if !self.update_managed() {
            return;
        }
        let Some(handoff) = self.handoff.lock().unwrap().clone() else {
            return;
        };
        if handoff.data_dir != self.data_dir() {
            return;
        }
        let ack_path = handoff.transaction.join("ack.json");
        let payload = serde_json::to_string(&json!({
            "token": handoff.token,
            "version": self.app_version,
            "dataDir": self.data_dir().to_string_lossy()
        }))
        .unwrap_or_default();
        if let Ok(mut f) = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&ack_path)
        {
            use std::io::Write;
            let _ = f.write_all(payload.as_bytes());
        }
    }
}

fn is_module_save(action: &str) -> bool {
    matches!(
        action,
        "auth-settings" | "startup-settings" | "notification-settings"
    )
}

fn is_password_action(action: &str) -> bool {
    matches!(action, "change-password" | "retry-password-start")
}

pub fn is_account_command(action: &str, payload: Option<&Value>) -> bool {
    action == "accounts"
        || action == "cli-access"
        || (action == "desktop-sessions"
            && payload
                .and_then(|v| v.get("action"))
                .and_then(|a| a.as_str())
                == Some("accounts"))
}

fn is_write_action(action: &str, payload: Option<&Value>) -> bool {
    if is_password_action(action) || is_module_save(action) {
        return true;
    }
    let sub = payload
        .and_then(|v| v.get("action"))
        .and_then(|a| a.as_str())
        .unwrap_or("");
    if action == "cloud" && !matches!(sub, "status" | "capabilities" | "sponsorship" | "devices") {
        return true;
    }
    if action == "cli-access" && sub != "list" {
        return true;
    }
    if action == "network-adaptation" && sub != "status" {
        return true;
    }
    if matches!(action, "harness" | "desktop-sessions") && !matches!(sub, "status" | "clients" | "detect") {
        return true;
    }
    matches!(
        action,
        "server-setup"
            | "connection-credentials"
            | "save"
            | "network-settings"
            | "start"
            | "stop"
            | "devices"
            | "notification-watches"
            | "webhook-endpoint"
            | "transfer-settings"
    )
}

fn find_repo_root(start: &Path) -> Option<PathBuf> {
    let mut cur = Some(start);
    while let Some(dir) = cur {
        if dir.join("desktop.py").is_file() && dir.join("package.json").is_file() {
            return Some(dir.to_path_buf());
        }
        cur = dir.parent();
    }
    None
}

pub fn resolve_user_data_dir() -> PathBuf {
    if let Ok(explicit) = std::env::var("CMB_DATA_DIR") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed).join("desktop-runtime");
        }
    }
    std::env::var_os("APPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."))
        .join("codex-mobile-bridge-desktop")
}

fn load_data_dir(
    handoff: &Option<Handoff>,
    user_data_dir: &Path,
    resources_dir: &Path,
    root_dir: &Path,
    is_packaged: bool,
) -> PathBuf {
    if let Some(ref h) = handoff {
        return h.data_dir.clone();
    }
    if std::env::var_os("CMB_UPDATE_TRANSACTION").is_none()
        && std::env::var_os("CMB_UPDATE_TOKEN").is_none()
    {
        if let Ok(upd) = std::env::var("CMB_UPDATE_DATA_DIR") {
            let trimmed = upd.trim();
            if !trimmed.is_empty() {
                return PathBuf::from(trimmed);
            }
        }
    }
    if let Ok(explicit) = std::env::var("CMB_DATA_DIR") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    let saved_file = user_data_dir.join("bridge-location.json");
    if let Ok(raw) = fs::read_to_string(&saved_file) {
        if let Ok(val) = serde_json::from_str::<Value>(&raw) {
            if let Some(cand) = val.get("dataDir").and_then(|v| v.as_str()) {
                if !cand.trim().is_empty() {
                    return PathBuf::from(cand);
                }
            }
        }
    }
    let local_txt = resources_dir.join("bridge-data-dir.txt");
    if is_packaged {
        if let Ok(txt) = fs::read_to_string(local_txt) {
            let trimmed = txt.trim();
            if !trimmed.is_empty() {
                return PathBuf::from(trimmed);
            }
        }
        return user_data_dir.join("gateway");
    }
    root_dir.join(".local")
}

fn read_saved_language(user_data_dir: &Path) -> String {
    let lang_file = user_data_dir.join("language.json");
    if let Ok(raw) = fs::read_to_string(lang_file) {
        if let Ok(val) = serde_json::from_str::<Value>(&raw) {
            if let Some(l) = val.get("language").and_then(|v| v.as_str()) {
                return normalize(l);
            }
        }
    }
    let sys_locale = std::env::var("LANG").unwrap_or_else(|_| "zh-CN".to_string());
    normalize(&sys_locale)
}

pub fn publish_language(data_dir: &Path, lang: &str) -> Result<(), String> {
    if !matches!(lang, "en" | "zh-CN") {
        return Err("Unsupported language".to_string());
    }
    fs::create_dir_all(data_dir).map_err(|e| format!("无法保存语言设置：{e}"))?;
    let file = data_dir.join("ui-language.json");
    let tmp = data_dir.join("ui-language.json.tmp");
    let short = if lang == "en" { "en" } else { "zh" };
    let body = serde_json::to_string(&json!({ "language": short })).map_err(|e| e.to_string())?;
    fs::write(&tmp, body).map_err(|e| format!("无法保存语言设置：{e}"))?;
    let res = fs::rename(&tmp, &file).map_err(|e| format!("无法保存语言设置：{e}"));
    let _ = fs::remove_file(&tmp);
    res
}

fn read_package_name(root_dir: &Path, is_packaged: bool) -> String {
    if is_packaged {
        return "codex-mobile-bridge-desktop".to_string();
    }
    let pkg = root_dir.join("package.json");
    fs::read_to_string(pkg)
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| v.get("name").and_then(|n| n.as_str()).map(str::to_string))
        .unwrap_or_else(|| "codex-mobile-bridge-desktop".to_string())
}

pub fn emit_to_webview(app: &AppHandle, event: Value) {
    let Some(win) = app.get_webview_window("main") else {
        return;
    };
    let Ok(payload) = serde_json::to_string(&event) else {
        return;
    };
    let script = format!("window.__bridgeEmitEvent && window.__bridgeEmitEvent({payload});");
    let _ = win.eval(&script);
}

fn handle_desktop_event_topics(app: &AppHandle, topics: Vec<EventTopic>) {
    let Some(st) = app.try_state::<Arc<AppState>>() else {
        return;
    };
    if st.quitting.load(Ordering::SeqCst) || st.update_quitting.load(Ordering::SeqCst) {
        return;
    }
    if topics.contains(&EventTopic::Directory) {
        if topics.contains(&EventTopic::Pairing) {
            emit_to_webview(app, json!({ "directory": true, "pairing": true }));
        } else {
            emit_to_webview(app, json!({ "directory": true }));
        }
    }
    if topics.contains(&EventTopic::Clients) {
        emit_to_webview(app, json!({ "clients": true }));
    }
    if topics.contains(&EventTopic::Accounts) {
        emit_to_webview(app, json!({ "accounts": true }));
    }
    if topics.contains(&EventTopic::Update) {
        emit_to_webview(app, json!({ "update": st.updater.status() }));
    }
    if topics.contains(&EventTopic::Cloudflared) {
        let status = st.install_status.lock().unwrap().clone();
        emit_to_webview(app, json!({ "cloudflaredInstall": status }));
    }
    if topics.contains(&EventTopic::Snapshot) {
        trigger_snapshot_publish(app.clone());
    }
}

fn trigger_snapshot_publish(app: AppHandle) {
    let Some(st_ref) = app.try_state::<Arc<AppState>>() else {
        return;
    };
    let st = st_ref.inner().clone();
    st.snapshot_invalidated.store(true, Ordering::SeqCst);
    if st
        .publishing_snapshot
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return;
    }
    tauri::async_runtime::spawn(async move {
        loop {
            if !st.snapshot_invalidated.swap(false, Ordering::SeqCst) {
                break;
            }
            if st.quitting.load(Ordering::SeqCst) || st.update_quitting.load(Ordering::SeqCst) {
                break;
            }
            let rev = st.profile_revision.load(Ordering::SeqCst);
            match st.worker("snapshot", None).await {
                Ok(val) => {
                    if rev != st.profile_revision.load(Ordering::SeqCst)
                        || st.quitting.load(Ordering::SeqCst)
                        || st.update_quitting.load(Ordering::SeqCst)
                    {
                        continue;
                    }
                    st.events.snapshot_ready();
                    let lang = st.language();
                    if let Some(ref tray) = *st.tray.lock().unwrap() {
                        tray.observe(&app, Some(&val), &lang);
                    }
                    emit_to_webview(&app, json!({ "snapshot": val }));
                }
                Err(_) => {
                    if rev == st.profile_revision.load(Ordering::SeqCst)
                        && !st.quitting.load(Ordering::SeqCst)
                        && !st.update_quitting.load(Ordering::SeqCst)
                    {
                        let lang = st.language();
                        if let Some(ref tray) = *st.tray.lock().unwrap() {
                            tray.observe(&app, None, &lang);
                        }
                        st.events.retry_snapshot();
                    }
                }
            }
        }
        st.publishing_snapshot.store(false, Ordering::SeqCst);
        if st.snapshot_invalidated.load(Ordering::SeqCst) {
            trigger_snapshot_publish(app);
        }
    });
}

pub fn apply_window_theme(win: &WebviewWindow, pref: &str) {
    let theme = match pref {
        "light" => Some(Theme::Light),
        "dark" => Some(Theme::Dark),
        _ => None,
    };
    let _ = win.set_theme(theme);
}

pub fn is_authorized_webview_url(url: &url::Url) -> bool {
    let host = url.host_str().unwrap_or("");
    let path = url.path();
    (host == "tauri.localhost" && path == "/desktop/index.html")
        || (url.scheme() == "tauri" && path == "/desktop/index.html")
}

pub fn show_main_window(app: &AppHandle) {
    let Some(st_ref) = app.try_state::<Arc<AppState>>() else {
        return;
    };
    let st = st_ref.inner().clone();
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
        return;
    }

    let lang = st.language();
    let title = translate(APP_TITLE, &lang);
    let webview_data = st.user_data_dir.join("webview2");
    let _ = fs::create_dir_all(&webview_data);

    let builder = WebviewWindowBuilder::new(
        app,
        "main",
        WebviewUrl::App(PathBuf::from("desktop/index.html")),
    )
    .title(title)
    .inner_size(1120.0, 860.0)
    .min_inner_size(860.0, 640.0)
    .visible(true)
    .center()
    .data_directory(webview_data)
    .initialization_script(include_str!("../bridge-shim.js"))
    .on_navigation(|url| is_authorized_webview_url(url))
    .on_new_window(|_url, _features| tauri::webview::NewWindowResponse::Deny);

    let appearance_pref = st.read_appearance();
    let app_clone = app.clone();
    if let Ok(win) = builder.build() {
        apply_window_theme(&win, &appearance_pref);
        let _ = win.set_focus();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
            if let Some(st2) = app_clone.try_state::<Arc<AppState>>() {
                let _ = st2.worker("snapshot", None).await;
                st2.acknowledge_update();
            }
        });
    }
}

pub fn set_login_startup_checked(st: &AppState, enabled: bool) -> Result<LoginStartupStatus, String> {
    set_login_startup(&st.exe_path, st.is_packaged, enabled)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_authorized_webview_urls_only() {
        assert!(is_authorized_webview_url(
            &url::Url::parse("http://tauri.localhost/desktop/index.html").unwrap()
        ));
        assert!(is_authorized_webview_url(
            &url::Url::parse("https://tauri.localhost/desktop/index.html").unwrap()
        ));
        assert!(!is_authorized_webview_url(
            &url::Url::parse("https://evil.example.com/desktop/index.html").unwrap()
        ));
        assert!(!is_authorized_webview_url(
            &url::Url::parse("http://tauri.localhost/other.html").unwrap()
        ));
    }
}
