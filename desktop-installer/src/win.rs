use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;
use std::ffi::c_void;
use std::fs;
use std::os::windows::ffi::OsStrExt;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};
use windows::Win32::Foundation::{CloseHandle, LocalFree, ERROR_CANCELLED, HLOCAL, HWND, MAX_PATH, PROPERTYKEY};
use windows::Win32::Globalization::GetUserDefaultUILanguage;
use windows::Win32::Graphics::Dwm::{DwmSetWindowAttribute, DWMWA_USE_IMMERSIVE_DARK_MODE};
use windows::Win32::Security::Authorization::ConvertSidToStringSidW;
use windows::Win32::Security::{
    DuplicateTokenEx, GetTokenInformation, SecurityImpersonation, TokenElevation, TokenPrimary,
    TokenUser, TOKEN_ADJUST_DEFAULT, TOKEN_ADJUST_SESSIONID, TOKEN_ASSIGN_PRIMARY, TOKEN_DUPLICATE,
    TOKEN_ELEVATION, TOKEN_QUERY, TOKEN_USER,
};
use windows::Win32::Storage::FileSystem::{
    GetDiskFreeSpaceExW, GetFileAttributesW, FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT,
    INVALID_FILE_ATTRIBUTES,
};
use windows::Win32::System::Com::StructuredStorage::{
    PropVariantClear, PROPVARIANT, PROPVARIANT_0, PROPVARIANT_0_0, PROPVARIANT_0_0_0,
};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoTaskMemAlloc, CoTaskMemFree, CoUninitialize, IPersistFile,
    CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED,
};
use windows::Win32::System::Threading::{
    CreateProcessWithTokenW, GetCurrentProcess, OpenProcess, OpenProcessToken,
    LOGON_WITH_PROFILE, PROCESS_CREATION_FLAGS, PROCESS_INFORMATION,
    PROCESS_QUERY_LIMITED_INFORMATION, STARTUPINFOW,
};
use windows::Win32::System::Variant::VT_LPWSTR;
use windows::Win32::UI::Shell::PropertiesSystem::IPropertyStore;
use windows::Win32::UI::Shell::{
    FOLDERID_CommonPrograms, FOLDERID_Desktop, FOLDERID_Programs, FOLDERID_PublicDesktop,
    FOLDERID_RoamingAppData, IShellLinkW, SHChangeNotify, SHCNE_ASSOCCHANGED, SHCNF_IDLIST,
    SHGetKnownFolderPath, SetCurrentProcessExplicitAppUserModelID, ShellExecuteW, ShellLink,
    KF_FLAG_DEFAULT,
};
use windows::Win32::UI::WindowsAndMessaging::{
    GetShellWindow, GetWindowThreadProcessId, MessageBoxW, MB_ICONERROR, MB_ICONINFORMATION,
    MB_OK, SW_SHOWNORMAL,
};
use windows_core::{Interface, GUID, PCWSTR, PWSTR};
use winreg::enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, KEY_READ, KEY_WRITE};
use winreg::{HKEY, RegKey};

pub const APP_NAME: &str = "Codex Mobile Bridge";
pub const APP_EXE_NAME: &str = "Codex Mobile Bridge.exe";
pub const APP_USER_MODEL_ID: &str = "io.github.try2love.codexmobilebridge";
pub const INSTALLER_AUMID: &str = "io.github.try2love.codexmobilebridge.installer";
pub const UNINSTALL_EXE_NAME: &str = "Uninstall Codex Mobile Bridge.exe";
pub const STOP_SCRIPT_BYTES: &str = include_str!("../../desktop/nsis-stop-instances.ps1");

pub const APP_GUID: &str = "36883bea-4af2-555e-ace9-54ede116018b";
pub const UNINSTALL_BASE_HKCU: &str =
    "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall";
pub const UNINSTALL_BASES_HKLM: &[&str] = &[
    "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
    "SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
];

pub const UNINSTALL_KEY_PRIMARY: &str =
    "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\{36883bea-4af2-555e-ace9-54ede116018b}";
pub const UNINSTALL_KEY_INNO: &str =
    "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\{36883bea-4af2-555e-ace9-54ede116018b}_is1";
pub const UNINSTALL_KEY_INNO_DOUBLE_BRACE: &str =
    "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\{36883bea-4af2-555e-ace9-54ede116018b}}_is1";
pub const UNINSTALL_KEY_LEGACY_NSIS: &str =
    "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\36883bea-4af2-555e-ace9-54ede116018b";
pub const LEGACY_INSTALL_KEY: &str = "Software\\36883bea-4af2-555e-ace9-54ede116018b";

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const PKEY_APPUSERMODEL_ID: PROPERTYKEY = PROPERTYKEY {
    fmtid: GUID::from_u128(0x9F4C2855_9F79_4B39_A8D0_E1D42DE1D5F3),
    pid: 5,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InstallScope {
    CurrentUser,
    AllUsers,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ExistingInstall {
    pub dir: PathBuf,
    pub version: Option<String>,
    pub scope: InstallScope,
    pub desktop_shortcut: Option<bool>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StopMode {
    Auto,
    Stop,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StopOutcome {
    Clear,
    CodexLocked,
    ZCodeLocked,
    BothLocked,
    Failed(i32),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ElevateOutcome {
    Launched,
    CancelledByUser,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallManifest {
    pub version: String,
    pub files: Vec<String>,
}

pub fn to_wide_null(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

pub fn path_to_wide_null(p: &Path) -> Vec<u16> {
    p.as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}

pub fn detect_ui_language() -> &'static str {
    let lang_id = unsafe { GetUserDefaultUILanguage() };
    let primary = lang_id & 0x03FF;
    if primary == 0x04 {
        "zh"
    } else {
        "en"
    }
}

pub fn set_process_aumid(aumid: &str) {
    let wide = to_wide_null(aumid);
    unsafe {
        let _ = SetCurrentProcessExplicitAppUserModelID(PCWSTR(wide.as_ptr()));
    }
}

pub fn apply_window_dark_mode(hwnd_raw: isize, dark: bool) {
    if hwnd_raw == 0 {
        return;
    }
    let val: i32 = if dark { 1 } else { 0 };
    unsafe {
        let _ = DwmSetWindowAttribute(
            HWND(hwnd_raw as *mut c_void),
            DWMWA_USE_IMMERSIVE_DARK_MODE,
            (&val as *const i32).cast(),
            std::mem::size_of::<i32>() as u32,
        );
    }
}

pub fn show_native_message(hwnd_raw: isize, title: &str, body: &str, is_error: bool) {
    let wtitle = to_wide_null(title);
    let wbody = to_wide_null(body);
    let flags = if is_error {
        MB_OK | MB_ICONERROR
    } else {
        MB_OK | MB_ICONINFORMATION
    };
    let owner = if hwnd_raw == 0 {
        None
    } else {
        Some(HWND(hwnd_raw as *mut c_void))
    };
    unsafe {
        let _ = MessageBoxW(owner, PCWSTR(wbody.as_ptr()), PCWSTR(wtitle.as_ptr()), flags);
    }
}

pub fn normalize_dir_str(raw: &str) -> Option<PathBuf> {
    let mut s = raw.trim().to_string();
    if s.len() >= 2 && s.starts_with('"') && s.ends_with('"') {
        s = s[1..s.len() - 1].trim().to_string();
    }
    while s.len() > 3 && (s.ends_with('\\') || s.ends_with('/')) {
        s.pop();
    }
    if s.len() < 4 {
        return None;
    }
    Some(PathBuf::from(s))
}

pub fn extract_dir_from_uninstall_string(raw: &str) -> Option<PathBuf> {
    let s = raw.trim();
    if s.is_empty() {
        return None;
    }
    let exe_str = if let Some(rest) = s.strip_prefix('"') {
        match rest.find('"') {
            Some(pos) => &rest[..pos],
            None => rest,
        }
    } else {
        match s.find(' ') {
            Some(pos) => &s[..pos],
            None => s,
        }
    };
    let parent = Path::new(exe_str).parent()?;
    normalize_dir_str(&parent.to_string_lossy())
}

pub(crate) fn matches_uninstall_entry(
    subkey_name: &str,
    display_name: Option<&str>,
    publisher: Option<&str>,
    uninstall_str: Option<&str>,
) -> bool {
    if subkey_name
        .to_ascii_lowercase()
        .contains(&APP_GUID.to_ascii_lowercase())
    {
        return true;
    }
    let dn = display_name.unwrap_or("").trim();
    let dn_match = dn.eq_ignore_ascii_case(APP_NAME)
        || (dn
            .get(..APP_NAME.len())
            .map(|prefix| prefix.eq_ignore_ascii_case(APP_NAME))
            .unwrap_or(false)
            && dn.as_bytes().get(APP_NAME.len()) == Some(&b' '));
    if !dn_match {
        return false;
    }
    let pub_match = publisher
        .unwrap_or("")
        .trim()
        .eq_ignore_ascii_case(APP_NAME);
    let uninst_lower = uninstall_str.unwrap_or("").to_ascii_lowercase();
    let exe_match = uninst_lower.contains("codex mobile bridge")
        || uninst_lower.contains("uninstall codex mobile bridge.exe")
        || uninst_lower.contains("unins000.exe");
    pub_match || exe_match
}

fn read_dir_from_reg_key(key: &RegKey) -> Option<PathBuf> {
    key.get_value::<String, _>("InstallLocation")
        .ok()
        .as_deref()
        .and_then(normalize_dir_str)
        .or_else(|| {
            key.get_value::<String, _>("Inno Setup: App Path")
                .ok()
                .as_deref()
                .and_then(normalize_dir_str)
        })
        .or_else(|| {
            key.get_value::<String, _>("UninstallString")
                .ok()
                .and_then(|u| extract_dir_from_uninstall_string(&u))
        })
}

fn read_existing_from_subkey(key: &RegKey, scope: InstallScope) -> Option<ExistingInstall> {
    let dir = read_dir_from_reg_key(key)?;
    let version: Option<String> = key.get_value("DisplayVersion").ok();
    let desktop_shortcut = key
        .get_value::<u32, _>("CreateDesktopShortcut")
        .ok()
        .map(|v| v != 0)
        .or_else(|| {
            key.get_value::<u32, _>("Inno Setup: Selected Tasks")
                .ok()
                .map(|v| v != 0)
        })
        .or_else(|| {
            key.get_value::<String, _>("Inno Setup: Selected Tasks")
                .ok()
                .map(|tasks| {
                    tasks
                        .split(',')
                        .any(|t| t.trim().eq_ignore_ascii_case("desktopicon"))
                })
        });
    Some(ExistingInstall {
        dir,
        version,
        scope,
        desktop_shortcut,
    })
}

fn collect_installs_from_hive(hive_raw: HKEY, scope: InstallScope, out: &mut Vec<ExistingInstall>) {
    let hive = RegKey::predef(hive_raw);
    let bases: &[&str] = if scope == InstallScope::AllUsers {
        UNINSTALL_BASES_HKLM
    } else {
        std::slice::from_ref(&UNINSTALL_BASE_HKCU)
    };

    for subkey in [
        UNINSTALL_KEY_PRIMARY,
        UNINSTALL_KEY_INNO_DOUBLE_BRACE,
        UNINSTALL_KEY_INNO,
        UNINSTALL_KEY_LEGACY_NSIS,
        "SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\{36883bea-4af2-555e-ace9-54ede116018b}}_is1",
        "SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\{36883bea-4af2-555e-ace9-54ede116018b}_is1",
    ] {
        if let Ok(key) = hive.open_subkey_with_flags(subkey, KEY_READ) {
            if let Some(ex) = read_existing_from_subkey(&key, scope) {
                out.push(ex);
            }
        }
    }

    for base in bases {
        if let Ok(root) = hive.open_subkey_with_flags(base, KEY_READ) {
            for name in root.enum_keys().flatten() {
                if let Ok(key) = root.open_subkey_with_flags(&name, KEY_READ) {
                    let dn: Option<String> = key.get_value("DisplayName").ok();
                    let pb: Option<String> = key.get_value("Publisher").ok();
                    let us: Option<String> = key.get_value("UninstallString").ok();
                    if matches_uninstall_entry(&name, dn.as_deref(), pb.as_deref(), us.as_deref()) {
                        if let Some(ex) = read_existing_from_subkey(&key, scope) {
                            out.push(ex);
                        }
                    }
                }
            }
        }
    }

    if let Ok(key) = hive.open_subkey_with_flags(LEGACY_INSTALL_KEY, KEY_READ) {
        if let Ok(loc) = key.get_value::<String, _>("InstallLocation") {
            if let Some(dir) = normalize_dir_str(&loc) {
                out.push(ExistingInstall {
                    dir,
                    version: None,
                    scope,
                    desktop_shortcut: None,
                });
            }
        }
    }
}

pub fn detect_existing_install() -> Option<ExistingInstall> {
    let mut candidates = Vec::new();
    collect_installs_from_hive(HKEY_CURRENT_USER, InstallScope::CurrentUser, &mut candidates);
    collect_installs_from_hive(HKEY_LOCAL_MACHINE, InstallScope::AllUsers, &mut candidates);
    if candidates.is_empty() {
        return None;
    }
    if let Some(on_disk) = candidates.iter().find(|c| c.dir.join(APP_EXE_NAME).is_file()) {
        return Some(on_disk.clone());
    }
    candidates.into_iter().next()
}

pub fn default_install_dir(scope: InstallScope) -> PathBuf {
    match scope {
        InstallScope::AllUsers => {
            let pf = std::env::var_os("ProgramFiles")
                .map(PathBuf::from)
                .unwrap_or_else(|| PathBuf::from(r"C:\Program Files"));
            pf.join(APP_NAME)
        }
        InstallScope::CurrentUser => {
            let local = std::env::var_os("LOCALAPPDATA")
                .map(PathBuf::from)
                .unwrap_or_else(|| {
                    std::env::var_os("USERPROFILE")
                        .map(|p| PathBuf::from(p).join("AppData").join("Local"))
                        .unwrap_or_else(|| PathBuf::from(r"C:\Users\Public"))
                });
            local.join("Programs").join(APP_NAME)
        }
    }
}

pub fn normalize_picked_dir(picked: &Path) -> PathBuf {
    let trimmed = normalize_dir_str(&picked.to_string_lossy()).unwrap_or_else(|| picked.to_path_buf());
    let leaf_is_app = trimmed
        .file_name()
        .and_then(|n| n.to_str())
        .map(|n| n.eq_ignore_ascii_case(APP_NAME))
        .unwrap_or(false);
    if leaf_is_app || trimmed.join(APP_EXE_NAME).is_file() {
        return trimmed;
    }
    if trimmed.is_dir() {
        if let Ok(mut entries) = fs::read_dir(&trimmed) {
            if entries.next().is_some() {
                return trimmed.join(APP_NAME);
            }
        }
    }
    trimmed
}

pub fn validate_install_dir(dir: &Path) -> Result<(), String> {
    let raw = dir.to_string_lossy();
    let trimmed = raw.trim();
    if trimmed.len() < 4 || trimmed.starts_with("\\\\") {
        return Err("请选择本机磁盘上的有效文件夹路径（不支持根目录或网络共享路径）".to_string());
    }
    let bytes = trimmed.as_bytes();
    if !(bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && bytes[2] == b'\\') {
        return Err("安装路径必须包含盘符根目录（例如 D:\\Programs\\Codex Mobile Bridge）".to_string());
    }
    let norm = normalize_dir_str(trimmed).ok_or_else(|| "安装路径无效".to_string())?;
    let norm_lower = norm.to_string_lossy().to_ascii_lowercase();
    for env_name in ["SystemRoot", "WINDIR", "ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA", "APPDATA"] {
        if let Ok(val) = std::env::var(env_name) {
            if let Some(env_norm) = normalize_dir_str(&val) {
                let env_lower = env_norm.to_string_lossy().to_ascii_lowercase();
                if norm_lower == env_lower {
                    return Err(format!("不能直接安装到系统目录 {val}"));
                }
            }
        }
    }
    // Also disallow Windows subtrees like C:\Windows\System32.
    if let Ok(win_dir) = std::env::var("WINDIR") {
        if let Some(win_norm) = normalize_dir_str(&win_dir) {
            let prefix = format!("{}\\", win_norm.to_string_lossy().to_ascii_lowercase());
            if norm_lower.starts_with(&prefix) {
                return Err("不能将应用程序安装到 Windows 系统目录内".to_string());
            }
        }
    }
    Ok(())
}

pub fn scope_for_dir(dir: &Path) -> InstallScope {
    let lower = dir.to_string_lossy().to_ascii_lowercase();
    for env_name in ["ProgramFiles", "ProgramFiles(x86)", "ProgramData"] {
        if let Ok(val) = std::env::var(env_name) {
            let p = val.trim().trim_end_matches('\\').to_ascii_lowercase();
            if !p.is_empty() && (lower == p || lower.starts_with(&(p + "\\"))) {
                return InstallScope::AllUsers;
            }
        }
    }
    InstallScope::CurrentUser
}

pub fn check_dir_writable(dir: &Path) -> bool {
    let mut probe = Some(dir);
    while let Some(cur) = probe {
        if cur.exists() {
            let probe_file = cur.join(format!(".cmb-write-probe-{}.tmp", std::process::id()));
            return match fs::OpenOptions::new()
                .create_new(true)
                .write(true)
                .open(&probe_file)
            {
                Ok(f) => {
                    drop(f);
                    let _ = fs::remove_file(&probe_file);
                    true
                }
                Err(_) => false,
            };
        }
        probe = cur.parent();
    }
    false
}

pub fn free_disk_bytes(dir: &Path) -> Option<u64> {
    let mut cur = Some(dir);
    let target = loop {
        match cur {
            Some(p) if p.exists() => break p.to_path_buf(),
            Some(p) => cur = p.parent(),
            None => {
                // Fall back to drive root like D:\
                let s = dir.to_string_lossy();
                if s.len() >= 3 && s.as_bytes()[1] == b':' {
                    break PathBuf::from(format!("{}\\", &s[..2]));
                }
                return None;
            }
        }
    };
    let wide = path_to_wide_null(&target);
    let mut avail = 0u64;
    let ok = unsafe {
        GetDiskFreeSpaceExW(PCWSTR(wide.as_ptr()), Some(&mut avail), None, None).is_ok()
    };
    if ok {
        Some(avail)
    } else {
        None
    }
}

pub fn is_process_elevated() -> bool {
    unsafe {
        let mut token = windows::Win32::Foundation::HANDLE::default();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token).is_err() {
            return false;
        }
        let mut elevation = TOKEN_ELEVATION::default();
        let mut ret_len = 0u32;
        let ok = GetTokenInformation(
            token,
            TokenElevation,
            Some((&mut elevation as *mut TOKEN_ELEVATION).cast()),
            std::mem::size_of::<TOKEN_ELEVATION>() as u32,
            &mut ret_len,
        )
        .is_ok();
        let _ = CloseHandle(token);
        ok && elevation.TokenIsElevated != 0
    }
}

fn quote_win_arg(arg: &str) -> String {
    if !arg.is_empty() && !arg.contains([' ', '\t', '"']) {
        return arg.to_string();
    }
    let mut out = String::from("\"");
    let mut backslashes = 0usize;
    for ch in arg.chars() {
        if ch == '\\' {
            backslashes += 1;
        } else if ch == '"' {
            out.push_str(&"\\".repeat(backslashes * 2 + 1));
            out.push('"');
            backslashes = 0;
        } else {
            out.push_str(&"\\".repeat(backslashes));
            backslashes = 0;
            out.push(ch);
        }
    }
    out.push_str(&"\\".repeat(backslashes * 2));
    out.push('"');
    out
}

pub fn relaunch_elevated(hwnd_raw: isize, args: &[String]) -> Result<ElevateOutcome, String> {
    let exe = std::env::current_exe().map_err(|e| format!("current_exe failed: {e}"))?;
    let joined_args = args
        .iter()
        .map(|a| quote_win_arg(a))
        .collect::<Vec<_>>()
        .join(" ");
    let wop = to_wide_null("runas");
    let wexe = path_to_wide_null(&exe);
    let wargs = to_wide_null(&joined_args);
    let owner = if hwnd_raw == 0 {
        None
    } else {
        Some(HWND(hwnd_raw as *mut c_void))
    };
    let hinst = unsafe {
        ShellExecuteW(
            owner,
            PCWSTR(wop.as_ptr()),
            PCWSTR(wexe.as_ptr()),
            PCWSTR(wargs.as_ptr()),
            PCWSTR::null(),
            SW_SHOWNORMAL,
        )
    };
    if (hinst.0 as isize) <= 32 {
        let err = unsafe { windows::Win32::Foundation::GetLastError() };
        if err == ERROR_CANCELLED {
            return Ok(ElevateOutcome::CancelledByUser);
        }
        return Err(format!("请求管理员权限失败（错误码 {}）", err.0));
    }
    Ok(ElevateOutcome::Launched)
}

fn has_target_exe_in_dir(dir: &Path) -> bool {
    dir.join(APP_EXE_NAME).is_file()
        || dir.join("resources\\gateway\\codex-mobile-gateway.exe").is_file()
        || dir.join(APP_NAME).join(APP_EXE_NAME).is_file()
        || dir
            .join(APP_NAME)
            .join("resources\\gateway\\codex-mobile-gateway.exe")
            .is_file()
}

pub fn check_and_stop_instances<F>(
    dirs: &[PathBuf],
    mode: StopMode,
    include_holders: bool,
    mut on_phase: F,
) -> StopOutcome
where
    F: FnMut(&str),
{
    let mut unique = BTreeSet::new();
    let mut ordered = Vec::new();
    for dir in dirs {
        if let Some(norm) = normalize_dir_str(&dir.to_string_lossy()) {
            let key = norm.to_string_lossy().to_ascii_lowercase();
            if unique.insert(key) && has_target_exe_in_dir(&norm) {
                ordered.push(norm.to_string_lossy().into_owned());
            }
        }
    }
    if ordered.is_empty() {
        return StopOutcome::Clear;
    }

    let dirs_joined = ordered.join(";");
    let stamp = format!("{}-{}", std::process::id(), std::time::UNIX_EPOCH.elapsed().map(|d| d.as_millis()).unwrap_or(0));
    let tmp_dir = std::env::temp_dir().join(format!("cmb-stop-{stamp}"));
    if fs::create_dir_all(&tmp_dir).is_err() {
        return StopOutcome::Failed(2);
    }
    let script_path = tmp_dir.join("stop-instances.ps1");
    let status_path = tmp_dir.join("status.txt");
    let exit_path = tmp_dir.join("exit.txt");

    if fs::write(&script_path, STOP_SCRIPT_BYTES.as_bytes()).is_err() {
        let _ = fs::remove_dir_all(&tmp_dir);
        return StopOutcome::Failed(2);
    }

    let mode_str = match mode {
        StopMode::Auto => "auto",
        StopMode::Stop => "stop",
    };

    let mut cmd = Command::new("powershell.exe");
    cmd.creation_flags(CREATE_NO_WINDOW)
        .arg("-NoProfile")
        .arg("-NonInteractive")
        .arg("-ExecutionPolicy")
        .arg("Bypass")
        .arg("-File")
        .arg(&script_path)
        .arg("-Mode")
        .arg(mode_str)
        .arg("-DirsJoined")
        .arg(&dirs_joined)
        .arg("-CallerPid")
        .arg(std::process::id().to_string())
        .arg("-StatusFile")
        .arg(&status_path)
        .arg("-ExitCodeFile")
        .arg(&exit_path);
    if include_holders {
        cmd.arg("-IncludeHolders");
    }

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(_) => {
            let _ = fs::remove_dir_all(&tmp_dir);
            return StopOutcome::Failed(2);
        }
    };

    let start = Instant::now();
    let mut last_phase = String::new();
    let mut child_status = None;
    while start.elapsed() < Duration::from_secs(90) {
        if let Ok(phase_raw) = fs::read_to_string(&status_path) {
            let p = phase_raw.trim();
            if !p.is_empty() && p != last_phase {
                last_phase = p.to_string();
                on_phase(p);
            }
        }
        if exit_path.is_file() {
            if let Ok(raw) = fs::read_to_string(&exit_path) {
                if let Ok(code) = raw.trim().parse::<i32>() {
                    let _ = child.wait();
                    let _ = fs::remove_dir_all(&tmp_dir);
                    return map_stop_code(code);
                }
            }
        }
        if let Ok(Some(st)) = child.try_wait() {
            child_status = st.code();
            break;
        }
        std::thread::sleep(Duration::from_millis(80));
    }

    if let Ok(raw) = fs::read_to_string(&exit_path) {
        if let Ok(code) = raw.trim().parse::<i32>() {
            let _ = fs::remove_dir_all(&tmp_dir);
            return map_stop_code(code);
        }
    }
    let _ = child.kill();
    let _ = fs::remove_dir_all(&tmp_dir);
    map_stop_code(child_status.unwrap_or(2))
}

fn map_stop_code(code: i32) -> StopOutcome {
    match code {
        0 => StopOutcome::Clear,
        20 => StopOutcome::CodexLocked,
        21 => StopOutcome::ZCodeLocked,
        22 => StopOutcome::BothLocked,
        other => StopOutcome::Failed(other),
    }
}

fn known_folder(folder_id: &GUID) -> Option<PathBuf> {
    unsafe {
        let pwstr: PWSTR = SHGetKnownFolderPath(folder_id, KF_FLAG_DEFAULT, None).ok()?;
        let mut len = 0usize;
        while *pwstr.0.add(len) != 0 {
            len += 1;
        }
        let s = String::from_utf16_lossy(std::slice::from_raw_parts(pwstr.0, len));
        CoTaskMemFree(Some(pwstr.0.cast()));
        Some(PathBuf::from(s))
    }
}

pub fn shortcut_paths(scope: InstallScope) -> (Option<PathBuf>, Option<PathBuf>) {
    let programs = match scope {
        InstallScope::CurrentUser => known_folder(&FOLDERID_Programs),
        InstallScope::AllUsers => known_folder(&FOLDERID_CommonPrograms),
    }
    .map(|dir| dir.join(format!("{APP_NAME}.lnk")));

    let desktop = match scope {
        InstallScope::CurrentUser => known_folder(&FOLDERID_Desktop),
        InstallScope::AllUsers => known_folder(&FOLDERID_PublicDesktop),
    }
    .map(|dir| dir.join(format!("{APP_NAME}.lnk")));

    (programs, desktop)
}

pub fn notify_shell_shortcuts_changed() {
    unsafe {
        SHChangeNotify(SHCNE_ASSOCCHANGED, SHCNF_IDLIST, None, None);
    }
}

pub fn create_shortcut(
    lnk_path: &Path,
    target_exe: &Path,
    working_dir: &Path,
    description: &str,
    aumid: &str,
) -> Result<(), String> {
    if let Some(parent) = lnk_path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("failed to create shortcut dir {}: {e}", parent.display()))?;
    }
    unsafe {
        let hr_init = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        let need_uninit = hr_init.is_ok();
        let res = (|| -> Result<(), String> {
            let link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER)
                .map_err(|e| format!("CoCreateInstance(ShellLink) failed: {e}"))?;

            let wtarget = path_to_wide_null(target_exe);
            link.SetPath(PCWSTR(wtarget.as_ptr()))
                .map_err(|e| format!("IShellLinkW::SetPath failed: {e}"))?;

            let wdir = path_to_wide_null(working_dir);
            link.SetWorkingDirectory(PCWSTR(wdir.as_ptr()))
                .map_err(|e| format!("IShellLinkW::SetWorkingDirectory failed: {e}"))?;

            let wdesc = to_wide_null(description);
            link.SetDescription(PCWSTR(wdesc.as_ptr()))
                .map_err(|e| format!("IShellLinkW::SetDescription failed: {e}"))?;

            link.SetIconLocation(PCWSTR(wtarget.as_ptr()), 0)
                .map_err(|e| format!("IShellLinkW::SetIconLocation failed: {e}"))?;

            let store: IPropertyStore = link
                .cast()
                .map_err(|e| format!("QI(IPropertyStore) failed: {e}"))?;

            let wide_aumid = to_wide_null(aumid);
            let byte_len = wide_aumid.len() * std::mem::size_of::<u16>();
            let alloc = CoTaskMemAlloc(byte_len) as *mut u16;
            if alloc.is_null() {
                return Err("CoTaskMemAlloc failed for AUMID".to_string());
            }
            std::ptr::copy_nonoverlapping(wide_aumid.as_ptr(), alloc, wide_aumid.len());

            let mut pv = PROPVARIANT {
                Anonymous: PROPVARIANT_0 {
                    Anonymous: std::mem::ManuallyDrop::new(PROPVARIANT_0_0 {
                        vt: VT_LPWSTR,
                        wReserved1: 0,
                        wReserved2: 0,
                        wReserved3: 0,
                        Anonymous: PROPVARIANT_0_0_0 {
                            pwszVal: PWSTR(alloc),
                        },
                    }),
                },
            };
            let set_res = store.SetValue(&PKEY_APPUSERMODEL_ID, &pv);
            let _ = PropVariantClear(&mut pv);
            set_res.map_err(|e| format!("IPropertyStore::SetValue(AUMID) failed: {e}"))?;
            store
                .Commit()
                .map_err(|e| format!("IPropertyStore::Commit failed: {e}"))?;

            let persist: IPersistFile = link
                .cast()
                .map_err(|e| format!("QI(IPersistFile) failed: {e}"))?;
            let wlnk = path_to_wide_null(lnk_path);
            persist
                .Save(PCWSTR(wlnk.as_ptr()), true)
                .map_err(|e| format!("IPersistFile::Save({}) failed: {e}", lnk_path.display()))?;
            Ok(())
        })();
        if need_uninit {
            CoUninitialize();
        }
        if res.is_ok() {
            notify_shell_shortcuts_changed();
        }
        res
    }
}

pub fn write_uninstall_registry(
    install_dir: &Path,
    version: &str,
    scope: InstallScope,
    estimated_kb: u32,
    desktop_shortcut: bool,
) -> Result<(), String> {
    let hive_raw = match scope {
        InstallScope::CurrentUser => HKEY_CURRENT_USER,
        InstallScope::AllUsers => HKEY_LOCAL_MACHINE,
    };
    let hive = RegKey::predef(hive_raw);
    let (key, _) = hive
        .create_subkey(UNINSTALL_KEY_PRIMARY)
        .map_err(|e| format!("创建卸载注册表项失败: {e}"))?;

    let dir_str = install_dir.to_string_lossy().into_owned();
    let app_exe = install_dir.join(APP_EXE_NAME);
    let uninst_exe = install_dir.join(UNINSTALL_EXE_NAME);

    key.set_value("DisplayName", &APP_NAME).map_err(|e| e.to_string())?;
    key.set_value("DisplayVersion", &version).map_err(|e| e.to_string())?;
    key.set_value("Publisher", &APP_NAME).map_err(|e| e.to_string())?;
    key.set_value("DisplayIcon", &format!("{},0", app_exe.display()))
        .map_err(|e| e.to_string())?;
    key.set_value("InstallLocation", &dir_str).map_err(|e| e.to_string())?;
    key.set_value("UninstallString", &format!("\"{}\" --uninstall", uninst_exe.display()))
        .map_err(|e| e.to_string())?;
    key.set_value(
        "QuietUninstallString",
        &format!("\"{}\" --uninstall --silent", uninst_exe.display()),
    )
    .map_err(|e| e.to_string())?;
    key.set_value("EstimatedSize", &estimated_kb).map_err(|e| e.to_string())?;
    key.set_value("NoModify", &1u32).map_err(|e| e.to_string())?;
    key.set_value("NoRepair", &1u32).map_err(|e| e.to_string())?;
    key.set_value("CreateDesktopShortcut", &(if desktop_shortcut { 1u32 } else { 0u32 }))
        .map_err(|e| e.to_string())?;
    Ok(())
}

fn delete_matching_uninstall_subkeys(
    hive_raw: HKEY,
    base: &str,
    install_dir: &Path,
    include_primary: bool,
) {
    let hive = RegKey::predef(hive_raw);
    let to_delete: Vec<String> = match hive.open_subkey_with_flags(base, KEY_READ) {
        Ok(root) => root
            .enum_keys()
            .flatten()
            .filter(|name| {
                if !include_primary
                    && name.eq_ignore_ascii_case("{36883bea-4af2-555e-ace9-54ede116018b}")
                {
                    return false;
                }
                if !name
                    .to_ascii_lowercase()
                    .contains(&APP_GUID.to_ascii_lowercase())
                {
                    return false;
                }
                if let Ok(key) = root.open_subkey_with_flags(name, KEY_READ) {
                    if let Some(rec_dir) = read_dir_from_reg_key(&key) {
                        return rec_dir
                            .to_string_lossy()
                            .eq_ignore_ascii_case(&install_dir.to_string_lossy());
                    }
                }
                false
            })
            .collect(),
        Err(_) => Vec::new(),
    };
    if !to_delete.is_empty() {
        if let Ok(root) = hive.open_subkey_with_flags(base, KEY_READ | KEY_WRITE) {
            for name in to_delete {
                let _ = root.delete_subkey_all(name);
            }
        }
    }
}

fn delete_legacy_key_if_matches_dir(hive_raw: HKEY, key_path: &str, install_dir: &Path) {
    let hive = RegKey::predef(hive_raw);
    let should_delete = match hive.open_subkey_with_flags(key_path, KEY_READ | KEY_WRITE) {
        Ok(key) => read_dir_from_reg_key(&key)
            .map(|d| d.to_string_lossy().eq_ignore_ascii_case(&install_dir.to_string_lossy()))
            .unwrap_or(false),
        Err(_) => false,
    };
    if should_delete {
        let _ = hive.delete_subkey_all(key_path);
    }
}

pub fn cleanup_legacy_install_artifacts(install_dir: &Path, scope: InstallScope) {
    for legacy_file in [
        "unins000.exe",
        "unins000.dat",
        "unins000.msg",
        "uninstallerIcon.ico",
    ] {
        let p = install_dir.join(legacy_file);
        if p.is_file() {
            let _ = fs::remove_file(&p);
        }
    }

    delete_matching_uninstall_subkeys(HKEY_CURRENT_USER, UNINSTALL_BASE_HKCU, install_dir, false);
    delete_legacy_key_if_matches_dir(HKEY_CURRENT_USER, LEGACY_INSTALL_KEY, install_dir);
    if scope == InstallScope::AllUsers || is_process_elevated() {
        for base in UNINSTALL_BASES_HKLM {
            delete_matching_uninstall_subkeys(HKEY_LOCAL_MACHINE, base, install_dir, false);
        }
        delete_legacy_key_if_matches_dir(HKEY_LOCAL_MACHINE, LEGACY_INSTALL_KEY, install_dir);
    }
}

pub fn remove_shortcuts(scope: InstallScope) {
    let (programs, desktop) = shortcut_paths(scope);
    let mut removed = false;
    for candidate in [programs, desktop].into_iter().flatten() {
        if candidate.is_file() && fs::remove_file(&candidate).is_ok() {
            removed = true;
        }
    }
    if removed {
        notify_shell_shortcuts_changed();
    }
}

pub fn remove_uninstall_registry(install_dir: &Path, scope: InstallScope) {
    delete_matching_uninstall_subkeys(HKEY_CURRENT_USER, UNINSTALL_BASE_HKCU, install_dir, true);
    delete_legacy_key_if_matches_dir(HKEY_CURRENT_USER, LEGACY_INSTALL_KEY, install_dir);
    if scope == InstallScope::AllUsers || is_process_elevated() {
        for base in UNINSTALL_BASES_HKLM {
            delete_matching_uninstall_subkeys(HKEY_LOCAL_MACHINE, base, install_dir, true);
        }
        delete_legacy_key_if_matches_dir(HKEY_LOCAL_MACHINE, LEGACY_INSTALL_KEY, install_dir);
    }
}

pub fn gateway_user_data_dir() -> Option<PathBuf> {
    let appdata = std::env::var_os("APPDATA")?;
    let p = PathBuf::from(appdata).join("codex-mobile-bridge-desktop");
    normalize_dir_str(&p.to_string_lossy())
}

pub fn is_safe_gateway_data_dir(dir: &Path) -> bool {
    if dir.join("gateway").join("gateway-control.json").exists() {
        return false;
    }
    let wide = path_to_wide_null(dir);
    let attrs = unsafe { GetFileAttributesW(PCWSTR(wide.as_ptr())) };
    if attrs == INVALID_FILE_ATTRIBUTES {
        return false;
    }
    if (attrs & FILE_ATTRIBUTE_REPARSE_POINT.0) != 0 {
        return false;
    }
    if (attrs & FILE_ATTRIBUTE_DIRECTORY.0) == 0 {
        return false;
    }
    is_safe_gateway_tree_recursive(dir)
}

fn is_safe_gateway_tree_recursive(dir: &Path) -> bool {
    let entries = match fs::read_dir(dir) {
        Ok(it) => it,
        Err(_) => return false,
    };
    for entry in entries {
        let entry = match entry {
            Ok(e) => e,
            Err(_) => return false,
        };
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.eq_ignore_ascii_case("claude-accounts") {
            return false;
        }
        let child = entry.path();
        let wide = path_to_wide_null(&child);
        let attrs = unsafe { GetFileAttributesW(PCWSTR(wide.as_ptr())) };
        if attrs == INVALID_FILE_ATTRIBUTES {
            return false;
        }
        if (attrs & FILE_ATTRIBUTE_REPARSE_POINT.0) != 0 {
            return false;
        }
        if (attrs & FILE_ATTRIBUTE_DIRECTORY.0) != 0 && !is_safe_gateway_tree_recursive(&child) {
            return false;
        }
    }
    true
}

pub fn manifest_path(install_dir: &Path) -> PathBuf {
    install_dir
        .join("resources")
        .join("installer")
        .join("install-manifest.json")
}

pub fn write_install_manifest(install_dir: &Path, version: &str, files: &[String]) -> Result<(), String> {
    let path = manifest_path(install_dir);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let manifest = InstallManifest {
        version: version.to_string(),
        files: files.to_vec(),
    };
    let json = serde_json::to_string_pretty(&manifest).map_err(|e| e.to_string())?;
    fs::write(&path, json).map_err(|e| format!("写入 install-manifest.json 失败: {e}"))?;
    Ok(())
}

pub fn uninstall_installed_files<F>(install_dir: &Path, mut on_progress: F) -> Result<(), String>
where
    F: FnMut(usize, usize, &str),
{
    let self_exe = std::env::current_exe().ok();
    let mpath = manifest_path(install_dir);
    let mut targets: Vec<PathBuf> = Vec::new();
    let mut dirs_to_prune: BTreeSet<PathBuf> = BTreeSet::new();

    if let Ok(raw) = fs::read_to_string(&mpath) {
        if let Ok(manifest) = serde_json::from_str::<InstallManifest>(&raw) {
            for rel in manifest.files {
                if let Ok(clean_rel) = crate::payload::validate_rel_path(&rel) {
                    let full = install_dir.join(&clean_rel);
                    if let Some(parent) = full.parent() {
                        let mut cur = parent.to_path_buf();
                        while cur != install_dir && cur.starts_with(install_dir) {
                            dirs_to_prune.insert(cur.clone());
                            match cur.parent() {
                                Some(p) => cur = p.to_path_buf(),
                                None => break,
                            }
                        }
                    }
                    targets.push(full);
                }
            }
            targets.push(mpath.clone());
            if let Some(parent) = mpath.parent() {
                dirs_to_prune.insert(parent.to_path_buf());
                if let Some(res_dir) = parent.parent() {
                    dirs_to_prune.insert(res_dir.to_path_buf());
                }
            }
        }
    }

    if targets.is_empty() {
        // Fallback when install-manifest.json is absent: remove known product files/dirs only.
        for known_file in [APP_EXE_NAME, "WebView2Loader.dll", "unins000.exe", "unins000.dat", "unins000.msg", "uninstallerIcon.ico"] {
            let p = install_dir.join(known_file);
            if p.is_file() {
                targets.push(p);
            }
        }
        let resources_dir = install_dir.join("resources");
        if resources_dir.is_dir() {
            collect_files_recursive(&resources_dir, &mut targets, &mut dirs_to_prune);
            dirs_to_prune.insert(resources_dir);
        }
    }

    let total = targets.len().max(1);
    for (idx, file_path) in targets.iter().enumerate() {
        if let Some(ref self_path) = self_exe {
            if file_path.to_string_lossy().eq_ignore_ascii_case(&self_path.to_string_lossy()) {
                continue;
            }
        }
        if file_path.is_file() {
            fs::remove_file(file_path)
                .map_err(|e| format!("无法删除文件 {}: {e}", file_path.display()))?;
        }
        let label = file_path
            .strip_prefix(install_dir)
            .unwrap_or(file_path)
            .to_string_lossy();
        on_progress(idx + 1, total, &label);
    }

    // Remove deepest empty directories first.
    let mut sorted_dirs: Vec<PathBuf> = dirs_to_prune.into_iter().collect();
    sorted_dirs.sort_by(|a, b| b.as_os_str().len().cmp(&a.as_os_str().len()));
    for dir in sorted_dirs {
        let _ = fs::remove_dir(&dir);
    }
    Ok(())
}

fn collect_files_recursive(dir: &Path, files: &mut Vec<PathBuf>, dirs: &mut BTreeSet<PathBuf>) {
    dirs.insert(dir.to_path_buf());
    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_dir() {
                collect_files_recursive(&p, files, dirs);
            } else if p.is_file() {
                files.push(p);
            }
        }
    }
}

struct OwnedHandle(windows::Win32::Foundation::HANDLE);
impl Drop for OwnedHandle {
    fn drop(&mut self) {
        if !self.0.is_invalid() {
            unsafe {
                let _ = CloseHandle(self.0);
            }
        }
    }
}

fn open_non_elevated_shell_token() -> Option<OwnedHandle> {
    unsafe {
        let shell_hwnd = GetShellWindow();
        if shell_hwnd.0.is_null() {
            return None;
        }
        let mut shell_pid = 0u32;
        GetWindowThreadProcessId(shell_hwnd, Some(&mut shell_pid));
        if shell_pid == 0 {
            return None;
        }
        let shell_proc = OwnedHandle(
            OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, shell_pid).ok()?,
        );
        let mut shell_token_raw = windows::Win32::Foundation::HANDLE::default();
        OpenProcessToken(
            shell_proc.0,
            TOKEN_DUPLICATE | TOKEN_QUERY,
            &mut shell_token_raw,
        )
        .ok()?;
        let shell_token = OwnedHandle(shell_token_raw);

        let mut elevation = TOKEN_ELEVATION::default();
        let mut ret_len = 0u32;
        GetTokenInformation(
            shell_token.0,
            TokenElevation,
            Some((&mut elevation as *mut TOKEN_ELEVATION).cast()),
            std::mem::size_of::<TOKEN_ELEVATION>() as u32,
            &mut ret_len,
        )
        .ok()?;
        if elevation.TokenIsElevated != 0 {
            return None;
        }
        Some(shell_token)
    }
}

fn token_user_sid_string(token: windows::Win32::Foundation::HANDLE) -> Option<String> {
    unsafe {
        let mut needed = 0u32;
        let _ = GetTokenInformation(token, TokenUser, None, 0, &mut needed);
        if needed == 0 {
            return None;
        }
        let mut buf = vec![0u8; needed as usize];
        GetTokenInformation(
            token,
            TokenUser,
            Some(buf.as_mut_ptr().cast()),
            needed,
            &mut needed,
        )
        .ok()?;
        let user = &*(buf.as_ptr().cast::<TOKEN_USER>());
        let mut pwstr = PWSTR::null();
        ConvertSidToStringSidW(user.User.Sid, &mut pwstr).ok()?;
        let mut len = 0usize;
        while *pwstr.0.add(len) != 0 {
            len += 1;
        }
        let sid = String::from_utf16_lossy(std::slice::from_raw_parts(pwstr.0, len));
        let _ = LocalFree(Some(HLOCAL(pwstr.0.cast())));
        if sid.starts_with("S-1-") {
            Some(sid)
        } else {
            None
        }
    }
}

fn is_reparse_point(path: &Path) -> bool {
    let wide = path_to_wide_null(path);
    let attrs = unsafe { GetFileAttributesW(PCWSTR(wide.as_ptr())) };
    attrs != INVALID_FILE_ATTRIBUTES && (attrs & FILE_ATTRIBUTE_REPARSE_POINT.0) != 0
}

fn has_no_reparse_points(root: &Path) -> bool {
    if !root.exists() || is_reparse_point(root) {
        return false;
    }
    if root.is_file() {
        return true;
    }
    let Ok(entries) = fs::read_dir(root) else {
        return false;
    };
    for entry in entries.flatten() {
        let p = entry.path();
        if is_reparse_point(&p) {
            return false;
        }
        if p.is_dir() && !has_no_reparse_points(&p) {
            return false;
        }
    }
    true
}

fn apply_icacls_grant_and_owner(target: &Path, user_sid: &str, recursive: bool, is_dir: bool) {
    let sid_ref = format!("*{user_sid}");
    let grant_spec = if is_dir {
        format!("*{user_sid}:(OI)(CI)F")
    } else {
        format!("*{user_sid}:F")
    };
    for args in [
        if recursive {
            vec!["/setowner", &sid_ref, "/T", "/C", "/Q"]
        } else {
            vec!["/setowner", &sid_ref, "/C", "/Q"]
        },
        if recursive {
            vec!["/grant", &grant_spec, "/T", "/C", "/Q"]
        } else {
            vec!["/grant", &grant_spec, "/C", "/Q"]
        },
    ] {
        let mut cmd = Command::new("icacls.exe");
        cmd.creation_flags(CREATE_NO_WINDOW).arg(target);
        for a in args {
            cmd.arg(a);
        }
        let _ = cmd.status();
    }
}

fn repair_tree_permissions_with_sid(root: &Path, user_sid: &str) {
    if !root.is_dir() || is_reparse_point(root) || !user_sid.starts_with("S-1-") {
        return;
    }
    if has_no_reparse_points(root) {
        apply_icacls_grant_and_owner(root, user_sid, true, true);
        return;
    }
    apply_icacls_grant_and_owner(root, user_sid, false, true);
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let p = entry.path();
            if is_reparse_point(&p) {
                continue;
            }
            let is_dir = p.is_dir();
            apply_icacls_grant_and_owner(&p, user_sid, false, is_dir);
            if is_dir {
                stack.push(p);
            }
        }
    }
}

pub fn repair_gateway_data_ownership() {
    if !is_process_elevated() {
        return;
    }
    let Some(shell_token) = open_non_elevated_shell_token() else {
        return;
    };
    let Some(user_sid) = token_user_sid_string(shell_token.0) else {
        return;
    };
    let data_dir = unsafe {
        SHGetKnownFolderPath(&FOLDERID_RoamingAppData, KF_FLAG_DEFAULT, Some(shell_token.0))
            .ok()
            .and_then(|pwstr| {
                let mut len = 0usize;
                while *pwstr.0.add(len) != 0 {
                    len += 1;
                }
                let s = String::from_utf16_lossy(std::slice::from_raw_parts(pwstr.0, len));
                CoTaskMemFree(Some(pwstr.0.cast()));
                normalize_dir_str(&PathBuf::from(s).join("codex-mobile-bridge-desktop").to_string_lossy())
            })
    }
    .or_else(gateway_user_data_dir);

    let Some(base) = data_dir else {
        return;
    };
    if !base.is_dir() || is_reparse_point(&base) {
        return;
    }
    apply_icacls_grant_and_owner(&base, &user_sid, false, true);
    for sub in ["gateway", "webview2"] {
        let target = base.join(sub);
        if target.is_dir() {
            repair_tree_permissions_with_sid(&target, &user_sid);
        }
    }
}

fn try_launch_via_shell_token(exe: &Path, install_dir: &Path) -> bool {
    unsafe {
        let Some(shell_token) = open_non_elevated_shell_token() else {
            return false;
        };

        let mut primary_token_raw = windows::Win32::Foundation::HANDLE::default();
        if DuplicateTokenEx(
            shell_token.0,
            TOKEN_ASSIGN_PRIMARY
                | TOKEN_DUPLICATE
                | TOKEN_QUERY
                | TOKEN_ADJUST_DEFAULT
                | TOKEN_ADJUST_SESSIONID,
            None,
            SecurityImpersonation,
            TokenPrimary,
            &mut primary_token_raw,
        )
        .is_err()
        {
            return false;
        }
        let primary_token = OwnedHandle(primary_token_raw);

        let wexe = path_to_wide_null(exe);
        let wdir = path_to_wide_null(install_dir);
        let mut cmdline = to_wide_null(&format!("\"{}\"", exe.display()));
        let si = STARTUPINFOW {
            cb: std::mem::size_of::<STARTUPINFOW>() as u32,
            ..Default::default()
        };
        let mut pi = PROCESS_INFORMATION::default();
        if CreateProcessWithTokenW(
            primary_token.0,
            LOGON_WITH_PROFILE,
            PCWSTR(wexe.as_ptr()),
            Some(PWSTR(cmdline.as_mut_ptr())),
            PROCESS_CREATION_FLAGS(0),
            None,
            PCWSTR(wdir.as_ptr()),
            &si,
            &mut pi,
        )
        .is_err()
        {
            return false;
        }
        let _hproc = OwnedHandle(pi.hProcess);
        let _hthread = OwnedHandle(pi.hThread);
        true
    }
}

pub fn launch_installed_app(install_dir: &Path) -> Result<(), String> {
    let exe = install_dir.join(APP_EXE_NAME);
    if !exe.is_file() {
        return Err(format!("找不到主程序 {}", exe.display()));
    }
    if is_process_elevated() && try_launch_via_shell_token(&exe, install_dir) {
        return Ok(());
    }
    let wop = to_wide_null("open");
    let wexe = path_to_wide_null(&exe);
    let wdir = path_to_wide_null(install_dir);
    let hinst = unsafe {
        ShellExecuteW(
            None,
            PCWSTR(wop.as_ptr()),
            PCWSTR(wexe.as_ptr()),
            PCWSTR::null(),
            PCWSTR(wdir.as_ptr()),
            SW_SHOWNORMAL,
        )
    };
    if (hinst.0 as isize) <= 32 {
        return Err(format!("启动 {} 失败", exe.display()));
    }
    Ok(())
}

pub fn schedule_self_delete(uninstaller_exe: &Path, install_dir: &Path) {
    let exe_str = uninstaller_exe.to_string_lossy().replace('"', "");
    let dir_str = install_dir.to_string_lossy().replace('"', "");
    let stamp = format!(
        "{}-{}",
        std::process::id(),
        std::time::UNIX_EPOCH
            .elapsed()
            .map(|d| d.as_millis())
            .unwrap_or(0)
    );
    let bat_path = std::env::temp_dir().join(format!("cmb-selfdel-{stamp}.cmd"));
    let script = format!(
        "@echo off\r\n\
        for /L %%i in (1,1,20) do (\r\n\
          del /f /q \"{exe_str}\" >nul 2>&1\r\n\
          if not exist \"{exe_str}\" (\r\n\
            rmdir \"{dir_str}\" >nul 2>&1\r\n\
            del /f /q \"%~f0\" >nul 2>&1\r\n\
            exit /b 0\r\n\
          )\r\n\
          ping -n 2 127.0.0.1 >nul\r\n\
        )\r\n\
        del /f /q \"%~f0\" >nul 2>&1\r\n"
    );
    if fs::write(&bat_path, script.as_bytes()).is_ok() {
        let _ = Command::new("cmd.exe")
            .current_dir(std::env::temp_dir())
            .creation_flags(CREATE_NO_WINDOW)
            .args(["/C", &bat_path.to_string_lossy()])
            .spawn();
    }
}

pub fn ensure_exe_max_path_safe(dir: &Path) -> Result<(), String> {
    let probe = dir.join("resources\\gateway\\_internal\\codex-mobile-gateway.exe");
    if probe.as_os_str().encode_wide().count() >= MAX_PATH as usize - 16 {
        return Err("安装目录路径过长，请选择更短的目录路径".to_string());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_dir_from_uninstall_string() {
        assert_eq!(
            extract_dir_from_uninstall_string(r#""D:\Programs\Codex Mobile Bridge\Uninstall Codex Mobile Bridge.exe" --uninstall"#),
            Some(PathBuf::from(r"D:\Programs\Codex Mobile Bridge"))
        );
        assert_eq!(
            extract_dir_from_uninstall_string(r"C:\Apps\CMB\unins000.exe /SILENT"),
            Some(PathBuf::from(r"C:\Apps\CMB"))
        );
    }

    #[test]
    fn normalizes_picked_dir_only_when_non_empty_parent() {
        let tmp = std::env::temp_dir().join(format!("cmb-win-pick-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();

        let empty_dir = tmp.join("EmptyTarget");
        fs::create_dir_all(&empty_dir).unwrap();
        assert_eq!(normalize_picked_dir(&empty_dir), empty_dir);

        let non_empty = tmp.join("Programs");
        fs::create_dir_all(&non_empty).unwrap();
        fs::write(non_empty.join("other.txt"), b"x").unwrap();
        assert_eq!(normalize_picked_dir(&non_empty), non_empty.join(APP_NAME));

        let existing_app_dir = tmp.join("Existing");
        fs::create_dir_all(&existing_app_dir).unwrap();
        fs::write(existing_app_dir.join(APP_EXE_NAME), b"exe").unwrap();
        assert_eq!(normalize_picked_dir(&existing_app_dir), existing_app_dir);

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn validates_install_dir_safety() {
        assert!(validate_install_dir(Path::new(r"D:\Programs\Codex Mobile Bridge")).is_ok());
        assert!(validate_install_dir(Path::new(r"C:\")).is_err());
        assert!(validate_install_dir(Path::new(r"\\server\share\app")).is_err());
        assert!(validate_install_dir(Path::new(r"C:\Windows\Temp\app")).is_err());
    }

    #[test]
    fn enforces_safe_gateway_data_dir_guards() {
        let tmp = std::env::temp_dir().join(format!("cmb-safe-data-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        assert!(!is_safe_gateway_data_dir(&tmp));

        let clean = tmp.join("clean");
        fs::create_dir_all(clean.join("gateway")).unwrap();
        fs::write(clean.join("gateway/logs.txt"), b"ok").unwrap();
        assert!(is_safe_gateway_data_dir(&clean));

        let with_control = tmp.join("with-control");
        fs::create_dir_all(with_control.join("gateway")).unwrap();
        fs::write(with_control.join("gateway/gateway-control.json"), b"{}").unwrap();
        assert!(!is_safe_gateway_data_dir(&with_control));

        let with_claude = tmp.join("with-claude");
        fs::create_dir_all(with_claude.join("nested/claude-accounts")).unwrap();
        assert!(!is_safe_gateway_data_dir(&with_claude));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn matches_single_and_double_brace_inno_and_nsis_keys() {
        assert!(matches_uninstall_entry(
            "{36883bea-4af2-555e-ace9-54ede116018b}_is1",
            None,
            None,
            None
        ));
        assert!(matches_uninstall_entry(
            "{36883bea-4af2-555e-ace9-54ede116018b}}_is1",
            None,
            None,
            None
        ));
        assert!(matches_uninstall_entry(
            "36883bea-4af2-555e-ace9-54ede116018b",
            None,
            None,
            None
        ));
        assert!(matches_uninstall_entry(
            "unrelated-key",
            Some("Codex Mobile Bridge"),
            Some("Codex Mobile Bridge"),
            Some(r#""D:\Programs\Codex Mobile Bridge\unins000.exe""#)
        ));
        assert!(!matches_uninstall_entry(
            "unrelated-key",
            Some("Other Product"),
            Some("Other"),
            Some(r#""C:\Other\unins000.exe""#)
        ));
    }

    #[test]
    fn detects_existing_install_without_panicking() {
        if let Some(ex) = detect_existing_install() {
            assert!(!ex.dir.as_os_str().is_empty());
            println!("Detected existing install in test env: {:?}", ex);
        }
    }

    #[test]
    fn resolves_current_user_sid_and_repairs_temp_tree_without_reparse_points() {
        let mut token = windows::Win32::Foundation::HANDLE::default();
        unsafe {
            OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token).unwrap();
        }
        let _guard = OwnedHandle(token);
        let sid = token_user_sid_string(token).expect("expected current process user SID");
        assert!(sid.starts_with("S-1-"));

        let tmp = std::env::temp_dir().join(format!("cmb-acl-repair-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let sub = tmp.join("gateway").join("desktop-sessions").join("antigravity");
        fs::create_dir_all(&sub).unwrap();
        let endpoint = sub.join("hook-endpoint.json");
        fs::write(&endpoint, b"{}").unwrap();

        assert!(has_no_reparse_points(&tmp));
        repair_tree_permissions_with_sid(&tmp, &sid);
        assert!(endpoint.is_file());

        let _ = fs::remove_dir_all(&tmp);
    }
}
