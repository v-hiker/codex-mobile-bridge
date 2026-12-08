use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::ffi::OsString;
use std::net::Ipv4Addr;
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::os::windows::process::CommandExt;
use std::path::Path;
use std::process::Command;
use winreg::enums::{HKEY_CURRENT_USER, KEY_READ, KEY_WRITE};
use winreg::RegKey;
use windows_sys::Win32::Foundation::{
    CloseHandle, GetLastError, ERROR_ALREADY_EXISTS, GENERIC_WRITE, NO_ERROR, STILL_ACTIVE,
};
use windows_sys::Win32::NetworkManagement::IpHelper::{
    GetAdaptersAddresses, GAA_FLAG_SKIP_ANYCAST, GAA_FLAG_SKIP_DNS_SERVER, GAA_FLAG_SKIP_MULTICAST,
    IP_ADAPTER_ADDRESSES_LH,
};
use windows_sys::Win32::Networking::WinSock::{AF_INET, SOCKADDR_IN};
use windows_sys::Win32::Storage::FileSystem::{
    CreateFileW, FlushFileBuffers, WriteFile, FILE_ATTRIBUTE_NORMAL, FILE_SHARE_READ,
    FILE_SHARE_WRITE, OPEN_EXISTING, PIPE_ACCESS_INBOUND,
};
use windows_sys::Win32::System::Pipes::{
    ConnectNamedPipe, CreateNamedPipeW, DisconnectNamedPipe, PIPE_READMODE_BYTE, PIPE_TYPE_BYTE,
    PIPE_UNLIMITED_INSTANCES, PIPE_WAIT,
};
use windows_sys::Win32::System::Threading::{
    CreateMutexW, GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows_sys::Win32::UI::Shell::{SetCurrentProcessExplicitAppUserModelID, ShellExecuteW};
use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

const RUN_KEY_PATH: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
const STARTUP_APPROVED_PATH: &str =
    r"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run";
const LOGIN_ARGUMENT: &str = "--login-startup";

#[derive(Clone, Debug, Serialize)]
pub struct NetworkInterfaceInfo {
    pub id: String,
    pub name: String,
    pub addresses: Vec<String>,
    #[serde(rename = "virtual")]
    pub is_virtual: bool,
}

#[derive(Clone, Debug, Serialize)]
pub struct LoginStartupStatus {
    pub supported: bool,
    pub enabled: bool,
    #[serde(rename = "requiresApproval", skip_serializing_if = "Option::is_none")]
    pub requires_approval: Option<bool>,
}

fn to_wide_null(s: &std::ffi::OsStr) -> Vec<u16> {
    s.encode_wide().chain(std::iter::once(0)).collect()
}

pub fn set_app_user_model_id(app_id: &str) {
    let wide = to_wide_null(std::ffi::OsStr::new(app_id));
    unsafe {
        let _ = SetCurrentProcessExplicitAppUserModelID(wide.as_ptr());
    }
}

pub fn process_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return false;
        }
        let mut code: u32 = 0;
        let ok = GetExitCodeProcess(handle, &mut code);
        CloseHandle(handle);
        ok != 0 && code == STILL_ACTIVE as u32
    }
}

pub fn is_virtual_adapter_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    for needle in [
        "vethernet",
        "vmware",
        "virtualbox",
        "vbox",
        "parallels",
        "wintun",
        "wireguard",
        "tailscale",
        "zerotier",
        "loopback",
        "hyper-v",
        "docker",
        "openvpn",
        "npcap",
        "clash",
        "mihomo",
        "sing-box",
        "easyconnect",
        "sangfor",
        "anyconnect",
        "fortinet",
        "nordlynx",
        "mullvad",
        "bluetooth",
        "wi-fi direct",
    ] {
        if lower.contains(needle) {
            return true;
        }
    }
    // Word-boundary \bwsl\b
    if lower
        .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
        .any(|tok| tok == "wsl")
    {
        return true;
    }
    // ^(?:utun|tun|tap|bridge|vmnet)\d*
    for prefix in ["utun", "tun", "tap", "bridge", "vmnet"] {
        if let Some(rest) = lower.strip_prefix(prefix) {
            if rest.bytes().all(|b| b.is_ascii_digit()) {
                return true;
            }
        }
    }
    false
}

/// Lists non-loopback/non-link-local IPv4 interfaces sorted identically to desktop/features/connections/network.cjs.
pub fn network_interfaces() -> Vec<NetworkInterfaceInfo> {
    let flags = GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST | GAA_FLAG_SKIP_DNS_SERVER;
    let mut size: u32 = 16384;
    let mut buf: Vec<u8> = vec![0; size as usize];

    for _ in 0..4 {
        let rc = unsafe {
            GetAdaptersAddresses(
                AF_INET as u32,
                flags,
                std::ptr::null_mut(),
                buf.as_mut_ptr() as *mut IP_ADAPTER_ADDRESSES_LH,
                &mut size,
            )
        };
        if rc == NO_ERROR {
            break;
        }
        buf.resize(size as usize, 0);
    }

    let mut grouped: BTreeMap<String, (BTreeSet<String>, bool)> = BTreeMap::new();
    let mut ptr = buf.as_ptr() as *const IP_ADAPTER_ADDRESSES_LH;
    unsafe {
        if ptr.is_null() || size == 0 {
            return Vec::new();
        }
        while !ptr.is_null() {
            let adapter = &*ptr;
            if !adapter.FriendlyName.is_null() {
                let name = wide_ptr_to_string(adapter.FriendlyName);
                let mut unicast = adapter.FirstUnicastAddress;
                while !unicast.is_null() {
                    let addr = (*unicast).Address;
                    if !addr.lpSockaddr.is_null() && (*addr.lpSockaddr).sa_family == AF_INET {
                        let sin = &*(addr.lpSockaddr as *const SOCKADDR_IN);
                        let octets = sin.sin_addr.S_un.S_addr.to_ne_bytes();
                        let ip = Ipv4Addr::from(octets);
                        if !ip.is_loopback() && !ip.is_link_local() && !ip.is_unspecified() {
                            let entry = grouped
                                .entry(name.clone())
                                .or_insert_with(|| (BTreeSet::new(), is_virtual_adapter_name(&name)));
                            entry.0.insert(ip.to_string());
                        }
                    }
                    unicast = (*unicast).Next;
                }
            }
            ptr = adapter.Next;
        }
    }

    let mut rows: Vec<NetworkInterfaceInfo> = grouped
        .into_iter()
        .map(|(name, (addrs, is_virtual))| NetworkInterfaceInfo {
            id: name.clone(),
            name,
            addresses: addrs.into_iter().collect(),
            is_virtual,
        })
        .collect();
    rows.sort_by(|a, b| a.is_virtual.cmp(&b.is_virtual).then_with(|| a.name.cmp(&b.name)));
    rows
}

unsafe fn wide_ptr_to_string(ptr: *const u16) -> String {
    let mut len = 0usize;
    while *ptr.add(len) != 0 {
        len += 1;
    }
    OsString::from_wide(std::slice::from_raw_parts(ptr, len))
        .to_string_lossy()
        .into_owned()
}

pub fn system_uses_dark_theme() -> bool {
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    if let Ok(key) = hkcu.open_subkey_with_flags(
        r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize",
        KEY_READ,
    ) {
        if let Ok(val) = key.get_value::<u32, _>("AppsUseLightTheme") {
            return val == 0;
        }
    }
    false
}

fn run_entry_name(is_packaged: bool) -> &'static str {
    if is_packaged {
        "Codex Mobile Bridge"
    } else {
        "Codex Mobile Bridge Development"
    }
}

fn expected_run_command(exe_path: &Path) -> String {
    format!("\"{}\" {}", exe_path.display(), LOGIN_ARGUMENT)
}

fn startup_approved_enabled(name: &str) -> bool {
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let Ok(key) = hkcu.open_subkey_with_flags(STARTUP_APPROVED_PATH, KEY_READ) else {
        return true;
    };
    let Ok(val) = key.get_raw_value(name) else {
        return true;
    };
    if let Some(&first) = val.bytes.first() {
        // Windows Task Manager disables entries with odd values (e.g. 0x03) and enables with 0x02 / 0x00 / even.
        return first % 2 == 0;
    }
    true
}

fn run_value_matches_exe(command: &str, exe_path: &Path) -> bool {
    let trimmed = command.trim();
    if !trimmed.ends_with(LOGIN_ARGUMENT) {
        return false;
    }
    let exe_str = exe_path.to_string_lossy();
    let expected_quoted = expected_run_command(exe_path);
    let expected_unquoted = format!("{exe_str} {LOGIN_ARGUMENT}");
    trimmed.eq_ignore_ascii_case(&expected_quoted) || trimmed.eq_ignore_ascii_case(&expected_unquoted)
}

pub fn login_startup_status(exe_path: &Path, is_packaged: bool) -> LoginStartupStatus {
    let name = run_entry_name(is_packaged);
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let enabled = hkcu
        .open_subkey_with_flags(RUN_KEY_PATH, KEY_READ)
        .ok()
        .and_then(|key| key.get_value::<String, _>(name).ok())
        .map(|cmd| run_value_matches_exe(&cmd, exe_path) && startup_approved_enabled(name))
        .unwrap_or(false);
    LoginStartupStatus {
        supported: true,
        enabled,
        requires_approval: None,
    }
}

pub fn set_login_startup(
    exe_path: &Path,
    is_packaged: bool,
    enabled: bool,
) -> Result<LoginStartupStatus, String> {
    let name = run_entry_name(is_packaged);
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let (key, _) = hkcu
        .create_subkey_with_flags(RUN_KEY_PATH, KEY_WRITE | KEY_READ)
        .map_err(|_| "登录自启设置保存失败，请重试。".to_string())?;
    if enabled {
        let cmd = expected_run_command(exe_path);
        key.set_value(name, &cmd)
            .map_err(|_| "登录自启设置保存失败，请重试。".to_string())?;
        // Ensure Task Manager startup-approved flag isn't left disabled if user explicitly turns it on
        if let Ok((app_key, _)) =
            hkcu.create_subkey_with_flags(STARTUP_APPROVED_PATH, KEY_WRITE | KEY_READ)
        {
            if !startup_approved_enabled(name) {
                let _ = app_key.delete_value(name);
            }
        }
    } else {
        match key.delete_value(name) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return Err("登录自启设置保存失败，请重试。".to_string()),
        }
    }
    let current = login_startup_status(exe_path, is_packaged);
    if current.enabled != enabled {
        return Err("登录自启设置保存失败，请重试。".to_string());
    }
    Ok(current)
}

pub fn open_external_url(url: &str) -> Result<(), String> {
    if !url.starts_with("https://") && !url.starts_with("http://") {
        return Err("地址不可用".to_string());
    }
    shell_execute_open(std::ffi::OsStr::new(url))
}

pub fn open_local_path(path: &Path) -> Result<(), String> {
    shell_execute_open(path.as_os_str())
}

pub fn show_item_in_folder(path: &Path) -> Result<(), String> {
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let arg = format!("/select,\"{}\"", path.display());
    Command::new("explorer.exe")
        .raw_arg(arg)
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .map_err(|e| format!("无法打开文件夹：{e}"))?;
    Ok(())
}

fn shell_execute_open(target: &std::ffi::OsStr) -> Result<(), String> {
    let verb = to_wide_null(std::ffi::OsStr::new("open"));
    let file = to_wide_null(target);
    let res = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            verb.as_ptr(),
            file.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            SW_SHOWNORMAL,
        )
    } as isize;
    if res <= 32 {
        return Err(format!("无法打开目标 (ShellExecute={res})"));
    }
    Ok(())
}

/// Scoped single-instance mutex + wake pipe keyed by sha256(user_data_dir).
pub struct SingleInstanceGuard {
    mutex: windows_sys::Win32::Foundation::HANDLE,
    pipe_name: String,
    pub is_primary: bool,
}

unsafe impl Send for SingleInstanceGuard {}
unsafe impl Sync for SingleInstanceGuard {}

impl Drop for SingleInstanceGuard {
    fn drop(&mut self) {
        if !self.mutex.is_null() {
            unsafe {
                CloseHandle(self.mutex);
            }
        }
    }
}

impl SingleInstanceGuard {
    pub fn acquire(scope_dir: &Path) -> Self {
        let mut hasher = Sha256::new();
        hasher.update(scope_dir.to_string_lossy().to_ascii_lowercase().as_bytes());
        let hex = format!("{:x}", hasher.finalize());
        let tag = &hex[..16];
        let mutex_name = format!("Local\\CodexMobileBridge_{tag}");
        let pipe_name = format!(r"\\.\pipe\cmb-wake-{tag}");
        let wide_mutex = to_wide_null(std::ffi::OsStr::new(&mutex_name));
        let handle = unsafe { CreateMutexW(std::ptr::null(), 0, wide_mutex.as_ptr()) };
        let err = unsafe { GetLastError() };
        let is_primary = !handle.is_null() && err != ERROR_ALREADY_EXISTS;
        Self {
            mutex: handle,
            pipe_name,
            is_primary,
        }
    }

    pub fn notify_primary(&self) {
        let wide = to_wide_null(std::ffi::OsStr::new(&self.pipe_name));
        unsafe {
            let file = CreateFileW(
                wide.as_ptr(),
                GENERIC_WRITE,
                FILE_SHARE_READ | FILE_SHARE_WRITE,
                std::ptr::null(),
                OPEN_EXISTING,
                FILE_ATTRIBUTE_NORMAL,
                std::ptr::null_mut(),
            );
            if file != windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE && !file.is_null() {
                let msg = b"show";
                let mut written = 0u32;
                let _ = WriteFile(file, msg.as_ptr(), msg.len() as u32, &mut written, std::ptr::null_mut());
                let _ = FlushFileBuffers(file);
                CloseHandle(file);
            }
        }
    }

    pub fn spawn_wake_listener<F>(&self, on_wake: F)
    where
        F: Fn() + Send + Sync + 'static,
    {
        let pipe_name = self.pipe_name.clone();
        std::thread::spawn(move || {
            let wide = to_wide_null(std::ffi::OsStr::new(&pipe_name));
            loop {
                let pipe = unsafe {
                    CreateNamedPipeW(
                        wide.as_ptr(),
                        PIPE_ACCESS_INBOUND,
                        PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT,
                        PIPE_UNLIMITED_INSTANCES,
                        0,
                        256,
                        0,
                        std::ptr::null(),
                    )
                };
                if pipe == windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE || pipe.is_null() {
                    std::thread::sleep(std::time::Duration::from_millis(500));
                    continue;
                }
                let connected = unsafe { ConnectNamedPipe(pipe, std::ptr::null_mut()) };
                let last_err = unsafe { GetLastError() };
                if connected != 0 || last_err == 535 {
                    // ERROR_PIPE_CONNECTED (535)
                    on_wake();
                    unsafe {
                        DisconnectNamedPipe(pipe);
                    }
                }
                unsafe {
                    CloseHandle(pipe);
                }
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_virtual_adapters_consistently() {
        assert!(is_virtual_adapter_name("vEthernet (WSL)"));
        assert!(is_virtual_adapter_name("Tailscale"));
        assert!(is_virtual_adapter_name("tun0"));
        assert!(is_virtual_adapter_name("VMware Network Adapter VMnet8"));
        assert!(!is_virtual_adapter_name("WLAN"));
        assert!(!is_virtual_adapter_name("以太网"));
    }

    #[test]
    fn current_process_is_alive() {
        assert!(process_alive(std::process::id()));
        assert!(!process_alive(0));
    }
}
