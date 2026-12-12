#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod payload;
mod win;
mod wv2_loader;

use payload::{PayloadFooter, read_footer};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tao::dpi::LogicalSize;
use tao::event::{Event, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoopBuilder, EventLoopProxy};
use tao::platform::windows::{IconExtWindows, WindowExtWindows};
use tao::window::{Icon, Theme, WindowBuilder};
use win::{
    APP_NAME, APP_USER_MODEL_ID, ElevateOutcome, InstallScope, INSTALLER_AUMID, StopMode,
    StopOutcome, UNINSTALL_EXE_NAME, apply_window_dark_mode, check_and_stop_instances,
    check_dir_writable, cleanup_legacy_install_artifacts, create_shortcut, default_install_dir,
    detect_existing_install, detect_ui_language, ensure_exe_max_path_safe, free_disk_bytes,
    gateway_user_data_dir, is_process_elevated, is_safe_gateway_data_dir, launch_installed_app,
    normalize_dir_str, normalize_picked_dir, relaunch_elevated, remove_shortcuts,
    remove_uninstall_registry, schedule_self_delete, scope_for_dir, set_process_aumid,
    shortcut_paths, show_native_message, uninstall_installed_files, validate_install_dir,
    write_install_manifest, write_uninstall_registry,
};
use wry::{RGBA, WebContext, WebViewBuilder};

const APP_VERSION: &str = env!("CMB_APP_VERSION");
const UI_HTML_TEMPLATE: &str = include_str!("../ui/index.html");
const ICON_PNG_B64: &str = include_str!(concat!(env!("OUT_DIR"), "/icon_ui_b64.txt"));

#[derive(Clone, Debug)]
struct CliOptions {
    silent: bool,
    force_uninstall: bool,
    dir: Option<PathBuf>,
    scope: Option<InstallScope>,
    desktop_shortcut: Option<bool>,
    start_menu: bool,
    autostart: bool,
    no_system_registration: bool,
    elevated_rerun: bool,
    stop_holders: bool,
    clean_data: bool,
    lang: Option<String>,
}

impl Default for CliOptions {
    fn default() -> Self {
        Self {
            silent: false,
            force_uninstall: false,
            dir: None,
            scope: None,
            desktop_shortcut: None,
            start_menu: true,
            autostart: false,
            no_system_registration: false,
            elevated_rerun: false,
            stop_holders: false,
            clean_data: false,
            lang: None,
        }
    }
}

fn parse_cli(args: &[String]) -> CliOptions {
    let mut opts = CliOptions::default();
    let mut i = 0usize;
    while i < args.len() {
        let arg = &args[i];
        let lower = arg.to_ascii_lowercase();
        if matches!(lower.as_str(), "/verysilent" | "/silent" | "--silent" | "/s") {
            opts.silent = true;
        } else if matches!(lower.as_str(), "/uninstall" | "--uninstall") {
            opts.force_uninstall = true;
        } else if lower == "/currentuser" || lower == "--current-user" {
            opts.scope = Some(InstallScope::CurrentUser);
        } else if lower == "/allusers" || lower == "--all-users" {
            opts.scope = Some(InstallScope::AllUsers);
        } else if matches!(lower.as_str(), "/noicons" | "--no-desktop-icon") {
            opts.desktop_shortcut = Some(false);
        } else if lower == "--desktop-shortcut=0" {
            opts.desktop_shortcut = Some(false);
        } else if lower == "--desktop-shortcut=1" {
            opts.desktop_shortcut = Some(true);
        } else if lower == "--start-menu=0" {
            opts.start_menu = false;
        } else if lower == "--start-menu=1" {
            opts.start_menu = true;
        } else if lower == "--no-system-registration" {
            opts.no_system_registration = true;
        } else if lower == "--elevated" {
            opts.elevated_rerun = true;
        } else if lower == "--autostart" {
            opts.autostart = true;
        } else if lower == "--stop-holders" {
            opts.stop_holders = true;
        } else if lower == "--clean-data" {
            opts.clean_data = true;
        } else if let Some(val) = arg.strip_prefix("/DIR=").or_else(|| arg.strip_prefix("/dir=")) {
            if let Some(p) = normalize_dir_str(val) {
                opts.dir = Some(p);
            }
        } else if let Some(val) = arg.strip_prefix("--dir=") {
            if let Some(p) = normalize_dir_str(val) {
                opts.dir = Some(p);
            }
        } else if let Some(val) = arg.strip_prefix("/D=").or_else(|| arg.strip_prefix("/d=")) {
            if let Some(p) = normalize_dir_str(val) {
                opts.dir = Some(p);
            }
        } else if lower == "--dir" && i + 1 < args.len() {
            i += 1;
            if let Some(p) = normalize_dir_str(&args[i]) {
                opts.dir = Some(p);
            }
        } else if let Some(val) = lower.strip_prefix("--lang=") {
            if val == "zh" || val == "en" {
                opts.lang = Some(val.to_string());
            }
        } else if matches!(lower.as_str(), "/suppressmsgboxes" | "/norestart" | "/sp-") {
            // Accepted for Inno Setup CLI compatibility.
        }
        i += 1;
    }
    opts
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct UiState {
    mode: &'static str,   // "install" | "uninstall"
    stage: &'static str,  // "ready" | "working" | "confirm_holders" | "error" | "done"
    version: String,
    installed_version: Option<String>,
    existing_install: bool,
    install_dir: String,
    free_bytes: Option<u64>,
    required_bytes: u64,
    needs_elevation: bool,
    install_scope: InstallScope,
    desktop_shortcut: bool,
    start_menu: bool,
    pending_clean_data: bool,
    progress: u8,
    indeterminate: bool,
    phase: String,
    phase_message: String,
    detail: String,
    holder_kind: Option<String>,
    error_message: Option<String>,
    done_notice: Option<String>,
    lang: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct IpcCmd {
    cmd: String,
    #[serde(default)]
    lang: Option<String>,
    #[serde(default)]
    desktop_shortcut: Option<bool>,
    #[serde(default)]
    start_menu: Option<bool>,
    #[serde(default)]
    clean_data: Option<bool>,
    #[serde(default)]
    launch: Option<bool>,
}

#[derive(Clone, Debug)]
enum UserEvent {
    PushState,
    BrowseDir,
    RequestElevation { include_holders: bool, clean_data: bool },
    FinishAndExit { launch: bool, self_delete_dir: Option<PathBuf> },
    CloseWindow,
}

#[derive(Clone)]
struct AppContext {
    exe_path: PathBuf,
    footer: Option<PayloadFooter>,
    cli: CliOptions,
    state: Arc<Mutex<UiState>>,
    existing_dirs: Arc<Mutex<Vec<PathBuf>>>,
    detected_existing: Option<win::ExistingInstall>,
}

impl AppContext {
    fn resolve_scope_for_dir(&self, dir: &Path) -> InstallScope {
        if let Some(scope) = self.cli.scope {
            return scope;
        }
        if let Some(ref ex) = self.detected_existing {
            if ex
                .dir
                .to_string_lossy()
                .eq_ignore_ascii_case(&dir.to_string_lossy())
            {
                return ex.scope;
            }
        }
        scope_for_dir(dir)
    }

    fn refresh_dir_metrics(&self, dir: &Path) {
        let free = free_disk_bytes(dir);
        let scope = self.resolve_scope_for_dir(dir);
        let needs_uac = (!check_dir_writable(dir)
            || (!self.cli.no_system_registration && scope == InstallScope::AllUsers))
            && !is_process_elevated();
        let mut st = self.state.lock().unwrap();
        st.install_dir = dir.to_string_lossy().into_owned();
        st.free_bytes = free;
        st.install_scope = scope;
        st.needs_elevation = needs_uac;
    }

    fn run_install(&self, include_holders: bool, proxy: Option<&EventLoopProxy<UserEvent>>) -> Result<(), RunFail> {
        let footer = self
            .footer
            .as_ref()
            .ok_or_else(|| RunFail::Error("未检测到安装包内置程序载荷，请使用原 Setup.exe 运行安装。".to_string()))?;

        let (target_dir, scope, desktop_shortcut, start_menu, no_reg) = {
            let st = self.state.lock().unwrap();
            (
                PathBuf::from(&st.install_dir),
                st.install_scope,
                st.desktop_shortcut,
                st.start_menu,
                self.cli.no_system_registration,
            )
        };

        validate_install_dir(&target_dir).map_err(RunFail::Error)?;
        ensure_exe_max_path_safe(&target_dir).map_err(RunFail::Error)?;

        if (!check_dir_writable(&target_dir) || (!no_reg && scope == InstallScope::AllUsers))
            && !is_process_elevated()
        {
            return Err(RunFail::NeedElevation { include_holders, clean_data: false });
        }
        if !check_dir_writable(&target_dir) {
            return Err(RunFail::Error(format!(
                "即使以管理员身份运行仍无法写入目录：{}",
                target_dir.display()
            )));
        }

        if let Some(avail) = free_disk_bytes(&target_dir) {
            let need = footer.unpacked_bytes + 8 * 1024 * 1024;
            if avail < need {
                return Err(RunFail::Error(format!(
                    "目标磁盘可用空间不足（需要约 {} MB，当前仅剩 {} MB）。",
                    need / (1024 * 1024),
                    avail / (1024 * 1024)
                )));
            }
        }

        // 1. Check and stop running instances
        self.set_progress(true, 4, "checking", "", "", proxy);
        let mut dirs = self.existing_dirs.lock().unwrap().clone();
        if !dirs.iter().any(|d| d.to_string_lossy().eq_ignore_ascii_case(&target_dir.to_string_lossy())) {
            dirs.insert(0, target_dir.clone());
        }
        let stop_mode = if include_holders { StopMode::Stop } else { StopMode::Auto };
        let stop_res = check_and_stop_instances(&dirs, stop_mode, include_holders, |ps_phase| {
            let mapped = if ps_phase.starts_with("STOPPING") { "stopping" } else { "checking" };
            self.set_progress(true, 8, mapped, "", ps_phase, proxy);
        });
        match stop_res {
            StopOutcome::Clear => {}
            StopOutcome::CodexLocked => return Err(RunFail::NeedHolderConfirm("codex")),
            StopOutcome::ZCodeLocked => return Err(RunFail::NeedHolderConfirm("zcode")),
            StopOutcome::BothLocked => return Err(RunFail::NeedHolderConfirm("both")),
            StopOutcome::Failed(code) => {
                return Err(RunFail::Error(format!(
                    "未能安全停止正在运行的旧版程序或占用进程（退出码 {code}），请先手动退出后再重试。"
                )));
            }
        }

        // 2. Verify payload SHA-256 (5% -> 20%)
        self.set_progress(false, 5, "verifying", "", "", proxy);
        let mut last_emit = 0u8;
        payload::verify_payload_sha256(&self.exe_path, footer, |done, total| {
            let pct = 5 + ((done.saturating_mul(15)) / total.max(1)) as u8;
            if pct != last_emit {
                last_emit = pct;
                self.set_progress(false, pct, "verifying", "", "", proxy);
            }
        })
        .map_err(RunFail::Error)?;

        // 3. Extract payload (20% -> 90%)
        self.set_progress(false, 20, "extracting", "", "", proxy);
        last_emit = 20;
        let mut last_detail = std::time::Instant::now();
        let installed_files = payload::extract_payload(&self.exe_path, footer, &target_dir, |done, total, rel| {
            let pct = 20 + ((done.saturating_mul(70)) / total.max(1)) as u8;
            if pct != last_emit || last_detail.elapsed() >= std::time::Duration::from_millis(80) {
                last_emit = pct;
                last_detail = std::time::Instant::now();
                self.set_progress(false, pct, "extracting", "", rel, proxy);
            }
        })
        .map_err(RunFail::Error)?;

        // 4. Write stripped uninstaller stub & install-manifest.json (90% -> 96%)
        self.set_progress(false, 92, "registering", "", UNINSTALL_EXE_NAME, proxy);
        let uninst_path = target_dir.join(UNINSTALL_EXE_NAME);
        payload::write_uninstaller_stub(&self.exe_path, footer, &uninst_path).map_err(RunFail::Error)?;
        write_install_manifest(&target_dir, APP_VERSION, &installed_files).map_err(RunFail::Error)?;

        // 5. System registration & shortcuts unless suppressed by test isolation flag
        if !no_reg {
            let app_exe = target_dir.join(win::APP_EXE_NAME);
            let (programs_lnk, desktop_lnk) = shortcut_paths(scope);
            if start_menu {
                if let Some(lnk) = programs_lnk {
                    create_shortcut(&lnk, &app_exe, &target_dir, APP_NAME, APP_USER_MODEL_ID)
                        .map_err(RunFail::Error)?;
                }
            }
            if desktop_shortcut {
                if let Some(lnk) = desktop_lnk {
                    create_shortcut(&lnk, &app_exe, &target_dir, APP_NAME, APP_USER_MODEL_ID)
                        .map_err(RunFail::Error)?;
                }
            }
            let estimated_kb = ((footer.unpacked_bytes / 1024).min(u32::MAX as u64)) as u32;
            write_uninstall_registry(&target_dir, APP_VERSION, scope, estimated_kb, desktop_shortcut)
                .map_err(RunFail::Error)?;
            cleanup_legacy_install_artifacts(&target_dir, scope);
            win::repair_gateway_data_ownership();
        }

        self.set_progress(false, 100, "registering", "", "", proxy);
        {
            let mut st = self.state.lock().unwrap();
            st.stage = "done";
            st.progress = 100;
            st.indeterminate = false;
            st.detail.clear();
            st.error_message = None;
            st.holder_kind = None;
        }
        emit_state(proxy);
        Ok(())
    }

    fn run_uninstall(
        &self,
        include_holders: bool,
        clean_data: bool,
        proxy: Option<&EventLoopProxy<UserEvent>>,
    ) -> Result<Option<PathBuf>, RunFail> {
        let (target_dir, scope, no_reg, silent) = {
            let st = self.state.lock().unwrap();
            (
                PathBuf::from(&st.install_dir),
                st.install_scope,
                self.cli.no_system_registration,
                self.cli.silent,
            )
        };

        if (!check_dir_writable(&target_dir) || (!no_reg && scope == InstallScope::AllUsers))
            && !is_process_elevated()
        {
            return Err(RunFail::NeedElevation { include_holders, clean_data });
        }
        if !check_dir_writable(&target_dir) {
            return Err(RunFail::Error(format!(
                "无法获取目录写入权限以卸载：{}",
                target_dir.display()
            )));
        }

        // 1. Stop running instances
        self.set_progress(true, 10, "checking", "", "", proxy);
        let stop_mode = if include_holders { StopMode::Stop } else { StopMode::Auto };
        let stop_res = check_and_stop_instances(std::slice::from_ref(&target_dir), stop_mode, include_holders, |ps_phase| {
            let mapped = if ps_phase.starts_with("STOPPING") { "stopping" } else { "checking" };
            self.set_progress(true, 15, mapped, "", ps_phase, proxy);
        });
        match stop_res {
            StopOutcome::Clear => {}
            StopOutcome::CodexLocked => return Err(RunFail::NeedHolderConfirm("codex")),
            StopOutcome::ZCodeLocked => return Err(RunFail::NeedHolderConfirm("zcode")),
            StopOutcome::BothLocked => return Err(RunFail::NeedHolderConfirm("both")),
            StopOutcome::Failed(code) => {
                return Err(RunFail::Error(format!(
                    "未能安全停止正在运行的实例（退出码 {code}），请先手动退出程序后再卸载。"
                )));
            }
        }

        // 2. Remove shortcuts & registry
        if !no_reg {
            remove_shortcuts(scope);
            remove_uninstall_registry(&target_dir, scope);
        }

        // 3. Remove installed files
        self.set_progress(false, 25, "uninstalling", "", "", proxy);
        let mut last_pct = 25u8;
        uninstall_installed_files(&target_dir, |done, total, rel| {
            let pct = 25 + ((done * 65) / total.max(1)) as u8;
            if pct != last_pct {
                last_pct = pct;
                self.set_progress(false, pct, "uninstalling", "", rel, proxy);
            }
        })
        .map_err(RunFail::Error)?;

        // 4. Optional user data cleanup (NEVER in silent mode, always guarded)
        let mut done_notice: Option<String> = None;
        if clean_data && !silent {
            self.set_progress(true, 95, "cleaningData", "", "", proxy);
            if let Some(data_dir) = gateway_user_data_dir() {
                if data_dir.is_dir() {
                    if is_safe_gateway_data_dir(&data_dir) {
                        if let Err(e) = std::fs::remove_dir_all(&data_dir) {
                            done_notice = Some(format!("已跳过清理本地数据目录（{e}），Codex/Agent 数据未受影响。"));
                        } else {
                            done_notice = Some("已安全清理网关本地设置与日志，Codex 和其他 Agent 数据已完整保留。".to_string());
                        }
                    } else {
                        done_notice = Some("检测到共享控制标识、符号链接或 claude-accounts 目录，出于安全考虑已跳过清理本地数据目录。".to_string());
                    }
                }
            }
        }

        {
            let mut st = self.state.lock().unwrap();
            st.stage = "done";
            st.progress = 100;
            st.indeterminate = false;
            st.detail.clear();
            st.error_message = None;
            st.holder_kind = None;
            st.done_notice = done_notice;
        }
        emit_state(proxy);
        Ok(Some(target_dir))
    }

    fn set_progress(
        &self,
        indeterminate: bool,
        progress: u8,
        phase: &str,
        phase_message: &str,
        detail: &str,
        proxy: Option<&EventLoopProxy<UserEvent>>,
    ) {
        {
            let mut st = self.state.lock().unwrap();
            st.stage = "working";
            st.indeterminate = indeterminate;
            st.progress = progress;
            st.phase = phase.to_string();
            st.phase_message = phase_message.to_string();
            st.detail = detail.to_string();
            st.error_message = None;
            st.holder_kind = None;
        }
        emit_state(proxy);
    }
}

enum RunFail {
    Error(String),
    NeedHolderConfirm(&'static str),
    NeedElevation { include_holders: bool, clean_data: bool },
}

fn emit_state(proxy: Option<&EventLoopProxy<UserEvent>>) {
    if let Some(p) = proxy {
        let _ = p.send_event(UserEvent::PushState);
    }
}

fn build_context(exe_path: PathBuf, footer: Option<PayloadFooter>, cli: CliOptions) -> AppContext {
    let existing = detect_existing_install();
    let is_uninstall = cli.force_uninstall || footer.is_none();

    let (install_dir, installed_version, existing_install, desktop_shortcut) = if is_uninstall {
        let exe_dir = exe_path
            .parent()
            .and_then(|p| normalize_dir_str(&p.to_string_lossy()))
            .unwrap_or_else(|| PathBuf::from(r"C:\Program Files\Codex Mobile Bridge"));
        let dir = cli.dir.clone().unwrap_or(exe_dir);
        let ver = existing.as_ref().and_then(|e| e.version.clone());
        (dir, ver, true, false)
    } else {
        let dir = cli
            .dir
            .clone()
            .or_else(|| existing.as_ref().map(|e| e.dir.clone()))
            .unwrap_or_else(|| default_install_dir(cli.scope.unwrap_or(InstallScope::CurrentUser)));
        let desktop_default = cli
            .desktop_shortcut
            .or_else(|| existing.as_ref().and_then(|e| e.desktop_shortcut))
            .unwrap_or(true);
        let ver = existing.as_ref().and_then(|e| e.version.clone());
        (dir, ver, existing.is_some(), desktop_default)
    };

    let mut existing_dirs = Vec::new();
    existing_dirs.push(install_dir.clone());
    if let Some(ref ex) = existing {
        existing_dirs.push(ex.dir.clone());
    }

    let install_scope = cli.scope.unwrap_or_else(|| {
        if let Some(ref ex) = existing {
            if ex
                .dir
                .to_string_lossy()
                .eq_ignore_ascii_case(&install_dir.to_string_lossy())
            {
                return ex.scope;
            }
        }
        scope_for_dir(&install_dir)
    });

    let required_bytes = footer.as_ref().map(|f| f.unpacked_bytes).unwrap_or(0);
    let free_bytes = free_disk_bytes(&install_dir);
    let needs_elevation = (!check_dir_writable(&install_dir)
        || (!cli.no_system_registration && install_scope == InstallScope::AllUsers))
        && !is_process_elevated();
    let lang = cli
        .lang
        .clone()
        .unwrap_or_else(|| detect_ui_language().to_string());

    let ui_state = UiState {
        mode: if is_uninstall { "uninstall" } else { "install" },
        stage: "ready",
        version: APP_VERSION.to_string(),
        installed_version,
        existing_install,
        install_dir: install_dir.to_string_lossy().into_owned(),
        free_bytes,
        required_bytes,
        needs_elevation,
        install_scope,
        desktop_shortcut,
        start_menu: cli.start_menu,
        pending_clean_data: cli.clean_data,
        progress: 0,
        indeterminate: false,
        phase: String::new(),
        phase_message: String::new(),
        detail: String::new(),
        holder_kind: None,
        error_message: None,
        done_notice: None,
        lang,
    };

    AppContext {
        exe_path,
        footer,
        cli,
        state: Arc::new(Mutex::new(ui_state)),
        existing_dirs: Arc::new(Mutex::new(existing_dirs)),
        detected_existing: existing,
    }
}

fn spawn_worker(ctx: AppContext, mode: &'static str, include_holders: bool, clean_data: bool, proxy: EventLoopProxy<UserEvent>) {
    std::thread::spawn(move || {
        let outcome = if mode == "uninstall" {
            ctx.run_uninstall(include_holders, clean_data, Some(&proxy)).map(|_| ())
        } else {
            ctx.run_install(include_holders, Some(&proxy))
        };
        match outcome {
            Ok(()) => {}
            Err(RunFail::NeedHolderConfirm(kind)) => {
                {
                    let mut st = ctx.state.lock().unwrap();
                    st.stage = "confirm_holders";
                    st.indeterminate = false;
                    st.holder_kind = Some(kind.to_string());
                    st.error_message = None;
                }
                emit_state(Some(&proxy));
            }
            Err(RunFail::NeedElevation { include_holders, clean_data }) => {
                let _ = proxy.send_event(UserEvent::RequestElevation {
                    include_holders,
                    clean_data,
                });
            }
            Err(RunFail::Error(msg)) => {
                {
                    let mut st = ctx.state.lock().unwrap();
                    st.stage = "error";
                    st.indeterminate = false;
                    st.error_message = Some(msg);
                    st.holder_kind = None;
                }
                emit_state(Some(&proxy));
            }
        }
    });
}

fn build_elevation_args(ctx: &AppContext, include_holders: bool, clean_data: bool) -> Vec<String> {
    let st = ctx.state.lock().unwrap();
    let mut args = vec![
        "--elevated".to_string(),
        "--autostart".to_string(),
        format!("--dir={}", st.install_dir),
        if st.install_scope == InstallScope::AllUsers {
            "--all-users".to_string()
        } else {
            "--current-user".to_string()
        },
        format!("--desktop-shortcut={}", if st.desktop_shortcut { 1 } else { 0 }),
        format!("--start-menu={}", if st.start_menu { 1 } else { 0 }),
        format!("--lang={}", st.lang),
    ];
    if st.mode == "uninstall" {
        args.push("--uninstall".to_string());
    }
    if include_holders {
        args.push("--stop-holders".to_string());
    }
    if clean_data {
        args.push("--clean-data".to_string());
    }
    if ctx.cli.no_system_registration {
        args.push("--no-system-registration".to_string());
    }
    args
}

fn run_silent(ctx: AppContext) -> i32 {
    let mode = ctx.state.lock().unwrap().mode;
    let res = if mode == "uninstall" {
        ctx.run_uninstall(true, false, None)
    } else {
        ctx.run_install(true, None).map(|_| None)
    };
    match res {
        Ok(self_delete_dir) => {
            if let Some(dir) = self_delete_dir {
                let exe = ctx.exe_path.clone();
                if exe
                    .parent()
                    .map(|p| p.to_string_lossy().eq_ignore_ascii_case(&dir.to_string_lossy()))
                    .unwrap_or(false)
                {
                    schedule_self_delete(&exe, &dir);
                }
            }
            0
        }
        Err(RunFail::NeedElevation { include_holders, clean_data }) => {
            let mut args = build_elevation_args(&ctx, include_holders, clean_data);
            args.push("--silent".to_string());
            match relaunch_elevated(0, &args) {
                Ok(ElevateOutcome::Launched) => 0,
                Ok(ElevateOutcome::CancelledByUser) | Err(_) => 1,
            }
        }
        Err(RunFail::NeedHolderConfirm(_)) | Err(RunFail::Error(_)) => 1,
    }
}

fn run_gui(ctx: AppContext) -> i32 {
    set_process_aumid(INSTALLER_AUMID);

    let event_loop = EventLoopBuilder::<UserEvent>::with_user_event().build();
    let proxy = event_loop.create_proxy();

    let title = format!("{} 安装程序", APP_NAME);
    let icon = Icon::from_resource(1, None).ok();
    let mut wb = WindowBuilder::new()
        .with_title(&title)
        .with_inner_size(LogicalSize::new(560.0, 456.0))
        .with_resizable(false)
        .with_maximizable(false)
        .with_theme(None)
        .with_visible(false);
    if let Some(ref ic) = icon {
        wb = wb.with_window_icon(Some(ic.clone()));
    }
    let window = match wb.build(&event_loop) {
        Ok(w) => w,
        Err(e) => {
            show_native_message(0, APP_NAME, &format!("创建安装窗口失败：{e}"), true);
            return 1;
        }
    };
    if let Some(ref ic) = icon {
        window.set_taskbar_icon(Some(ic.clone()));
    }
    let hwnd_raw = window.hwnd();
    let is_dark = matches!(window.theme(), Theme::Dark);
    apply_window_dark_mode(hwnd_raw, is_dark);

    // Center on primary monitor
    if let Some(monitor) = window.current_monitor() {
        let m_pos = monitor.position();
        let m_size = monitor.size();
        let w_size = window.outer_size();
        let x = m_pos.x + ((m_size.width as i32 - w_size.width as i32) / 2).max(0);
        let y = m_pos.y + ((m_size.height as i32 - w_size.height as i32) / 2).max(0);
        window.set_outer_position(tao::dpi::PhysicalPosition::new(x, y));
    }

    let wv2_temp_dir = std::env::temp_dir().join(format!("cmb-installer-wv2-{}", std::process::id()));
    let _ = std::fs::create_dir_all(&wv2_temp_dir);
    let mut web_context = Some(WebContext::new(Some(wv2_temp_dir.clone())));

    let html = UI_HTML_TEMPLATE.replace("__ICON_PNG_B64__", ICON_PNG_B64.trim());
    let bg_color: RGBA = if is_dark { (16, 16, 18, 255) } else { (245, 245, 247, 255) };

    let ipc_ctx = ctx.clone();
    let ipc_proxy = proxy.clone();
    let webview_res = WebViewBuilder::new_with_web_context(web_context.as_mut().unwrap())
        .with_html(html)
        .with_background_color(bg_color)
        .with_devtools(cfg!(debug_assertions))
        .with_ipc_handler(move |req| {
            let Ok(cmd) = serde_json::from_str::<IpcCmd>(req.body()) else {
                return;
            };
            match cmd.cmd.as_str() {
                "ready" => {
                    emit_state(Some(&ipc_proxy));
                    if ipc_ctx.cli.autostart {
                        let mode = ipc_ctx.state.lock().unwrap().mode;
                        spawn_worker(
                            ipc_ctx.clone(),
                            mode,
                            ipc_ctx.cli.stop_holders,
                            ipc_ctx.cli.clean_data,
                            ipc_proxy.clone(),
                        );
                    }
                }
                "set_lang" => {
                    if let Some(ref lang) = cmd.lang {
                        ipc_ctx.state.lock().unwrap().lang = lang.clone();
                    }
                }
                "set_options" => {
                    let mut st = ipc_ctx.state.lock().unwrap();
                    if let Some(v) = cmd.desktop_shortcut {
                        st.desktop_shortcut = v;
                    }
                    if let Some(v) = cmd.start_menu {
                        st.start_menu = v;
                    }
                }
                "browse_dir" => {
                    let _ = ipc_proxy.send_event(UserEvent::BrowseDir);
                }
                "start_install" => {
                    {
                        let mut st = ipc_ctx.state.lock().unwrap();
                        if let Some(v) = cmd.desktop_shortcut {
                            st.desktop_shortcut = v;
                        }
                        if let Some(v) = cmd.start_menu {
                            st.start_menu = v;
                        }
                        if let Some(ref lang) = cmd.lang {
                            st.lang = lang.clone();
                        }
                    }
                    spawn_worker(ipc_ctx.clone(), "install", false, false, ipc_proxy.clone());
                }
                "start_uninstall" => {
                    let clean = cmd.clean_data.unwrap_or(false);
                    {
                        let mut st = ipc_ctx.state.lock().unwrap();
                        st.pending_clean_data = clean;
                        if let Some(ref lang) = cmd.lang {
                            st.lang = lang.clone();
                        }
                    }
                    spawn_worker(ipc_ctx.clone(), "uninstall", false, clean, ipc_proxy.clone());
                }
                "confirm_stop_holders" => {
                    let (mode, clean_data) = {
                        let st = ipc_ctx.state.lock().unwrap();
                        (st.mode, st.pending_clean_data)
                    };
                    spawn_worker(ipc_ctx.clone(), mode, true, clean_data, ipc_proxy.clone());
                }
                "retry" => {
                    ipc_ctx.state.lock().unwrap().stage = "ready";
                    emit_state(Some(&ipc_proxy));
                }
                "cancel" => {
                    let _ = ipc_proxy.send_event(UserEvent::CloseWindow);
                }
                "finish" => {
                    let (mode, dir) = {
                        let st = ipc_ctx.state.lock().unwrap();
                        (st.mode, PathBuf::from(&st.install_dir))
                    };
                    let self_delete_dir = if mode == "uninstall" { Some(dir) } else { None };
                    let _ = ipc_proxy.send_event(UserEvent::FinishAndExit {
                        launch: mode == "install" && cmd.launch.unwrap_or(true),
                        self_delete_dir,
                    });
                }
                _ => {}
            }
        })
        .build(&window);

    let mut webview = match webview_res {
        Ok(wv) => Some(wv),
        Err(e) => {
            show_native_message(
                hwnd_raw,
                APP_NAME,
                &format!(
                    "无法初始化系统 Edge WebView2 界面（{e}）。\n\n请确认已安装 Microsoft Edge WebView2 Runtime，或使用静默参数运行：\nCodex-Mobile-Bridge-Setup.exe /VERYSILENT /DIR=D:\\Programs\\Codex Mobile Bridge"
                ),
                true,
            );
            drop(web_context);
            let _ = std::fs::remove_dir_all(&wv2_temp_dir);
            return 1;
        }
    };

    window.set_visible(true);
    let _ = window.set_focus();

    let mut pending_exit_code = 0i32;
    let mut exit_launch_dir: Option<PathBuf> = None;
    let mut exit_self_delete_dir: Option<PathBuf> = None;
    let ctx_loop = ctx.clone();

    event_loop.run(move |event, _, control_flow| {
        *control_flow = ControlFlow::Wait;
        match event {
            Event::WindowEvent { event: WindowEvent::CloseRequested, .. } => {
                *control_flow = ControlFlow::Exit;
            }
            Event::WindowEvent { event: WindowEvent::ThemeChanged(theme), .. } => {
                apply_window_dark_mode(window.hwnd(), matches!(theme, Theme::Dark));
            }
            Event::UserEvent(user_event) => match user_event {
                UserEvent::PushState => {
                    if let Some(ref wv) = webview {
                        let json = {
                            let st = ctx_loop.state.lock().unwrap();
                            serde_json::to_string(&*st).unwrap_or_else(|_| "{}".to_string())
                        };
                        let _ = wv.evaluate_script(&format!("window.__installerUpdate({json});"));
                    }
                }
                UserEvent::BrowseDir => {
                    let current = PathBuf::from(&ctx_loop.state.lock().unwrap().install_dir);
                    let mut dialog = rfd::FileDialog::new()
                        .set_parent(&window)
                        .set_title("选择安装目录 / Select Install Folder");
                    if current.exists() {
                        dialog = dialog.set_directory(&current);
                    } else if let Some(parent) = current.parent().filter(|p| p.exists()) {
                        dialog = dialog.set_directory(parent);
                    }
                    if let Some(picked) = dialog.pick_folder() {
                        let normalized = normalize_picked_dir(&picked);
                        if let Err(err) = validate_install_dir(&normalized) {
                            show_native_message(window.hwnd(), APP_NAME, &err, true);
                        } else {
                            ctx_loop.refresh_dir_metrics(&normalized);
                            emit_state(Some(&proxy));
                        }
                    }
                }
                UserEvent::RequestElevation { include_holders, clean_data } => {
                    let args = build_elevation_args(&ctx_loop, include_holders, clean_data);
                    match relaunch_elevated(window.hwnd(), &args) {
                        Ok(ElevateOutcome::Launched) => {
                            *control_flow = ControlFlow::Exit;
                        }
                        Ok(ElevateOutcome::CancelledByUser) => {
                            ctx_loop.state.lock().unwrap().stage = "ready";
                            emit_state(Some(&proxy));
                        }
                        Err(err) => {
                            let mut st = ctx_loop.state.lock().unwrap();
                            st.stage = "error";
                            st.error_message = Some(err);
                            emit_state(Some(&proxy));
                        }
                    }
                }
                UserEvent::FinishAndExit { launch, self_delete_dir } => {
                    if launch {
                        let dir = PathBuf::from(&ctx_loop.state.lock().unwrap().install_dir);
                        exit_launch_dir = Some(dir);
                    }
                    exit_self_delete_dir = self_delete_dir;
                    *control_flow = ControlFlow::Exit;
                }
                UserEvent::CloseWindow => {
                    pending_exit_code = 1;
                    *control_flow = ControlFlow::Exit;
                }
            },
            Event::LoopDestroyed => {
                drop(webview.take());
                drop(web_context.take());
                let _ = std::fs::remove_dir_all(&wv2_temp_dir);

                if let Some(dir) = exit_launch_dir.take() {
                    let _ = launch_installed_app(&dir);
                }
                if let Some(dir) = exit_self_delete_dir.take() {
                    if ctx_loop.exe_path
                        .parent()
                        .map(|p| p.to_string_lossy().eq_ignore_ascii_case(&dir.to_string_lossy()))
                        .unwrap_or(false)
                    {
                        schedule_self_delete(&ctx_loop.exe_path, &dir);
                    }
                }
                if pending_exit_code != 0 {
                    std::process::exit(pending_exit_code);
                }
            }
            _ => {}
        }
    })
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let cli = parse_cli(&args);
    let exe_path = match std::env::current_exe() {
        Ok(p) => p,
        Err(e) => {
            if !cli.silent {
                show_native_message(0, APP_NAME, &format!("无法读取当前可执行文件路径：{e}"), true);
            }
            std::process::exit(1);
        }
    };
    let footer = match read_footer(&exe_path) {
        Ok(f) => f,
        Err(e) => {
            if !cli.silent {
                show_native_message(0, APP_NAME, &format!("安装包文件校验失败：{e}"), true);
            }
            std::process::exit(1);
        }
    };

    let ctx = build_context(exe_path, footer, cli.clone());
    let code = if cli.silent {
        run_silent(ctx)
    } else {
        run_gui(ctx)
    };
    std::process::exit(code);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_inno_and_native_cli_flags() {
        let args: Vec<String> = [
            "/VERYSILENT",
            "/SUPPRESSMSGBOXES",
            "/NORESTART",
            "/SP-",
            "/CURRENTUSER",
            "/NOICONS",
            "/DIR=D:\\Programs\\Codex Mobile Bridge",
            "--no-system-registration",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect();
        let cli = parse_cli(&args);
        assert!(cli.silent);
        assert_eq!(cli.scope, Some(InstallScope::CurrentUser));
        assert_eq!(cli.desktop_shortcut, Some(false));
        assert_eq!(
            cli.dir,
            Some(PathBuf::from(r"D:\Programs\Codex Mobile Bridge"))
        );
        assert!(cli.no_system_registration);
    }
}
