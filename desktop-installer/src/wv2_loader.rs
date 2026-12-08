//! Pure-Rust WebView2 loader shim for non-MSVC Windows toolchains (GNU).
//!
//! On `x86_64-pc-windows-msvc`, `webview2-com-sys` statically links `WebView2LoaderStatic.lib`.
//! On `x86_64-pc-windows-gnu`, `webview2-com-sys` declares `#[link(name = "WebView2Loader.dll")]`,
//! which emits `__imp_*` symbol references that normally pull `WebView2Loader.dll` into the PE
//! import table. Defining both the 5 `extern "system"` functions and their `__imp_<Name>`
//! function-pointer statics satisfies GNU `ld` locally so `Setup.exe` runs with zero external
//! DLLs.

#[cfg(not(target_env = "msvc"))]
mod gnu_loader {
    use std::ffi::c_void;
    use std::fs;
    use std::os::windows::ffi::OsStrExt;
    use std::path::{Path, PathBuf};
    use std::sync::OnceLock;
    use windows::Win32::Foundation::{E_FAIL, E_POINTER, HMODULE};
    use windows::Win32::System::Com::CoTaskMemAlloc;
    use windows::Win32::System::LibraryLoader::{
        GetProcAddress, LoadLibraryExW, LOAD_WITH_ALTERED_SEARCH_PATH,
    };
    use windows_core::{s, HRESULT, PCWSTR, PWSTR};
    use winreg::enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE};
    use winreg::RegKey;

    const WEBVIEW2_CLIENT_GUID: &str = "{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}";
    const EDGE_CLIENT_GUIDS: &[&str] = &[
        "{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}", // Evergreen WebView2 Runtime
        "{56EB18F8-B008-4CBD-B6D2-8C97FE7E9062}", // Edge Stable
        "{2CD8A007-E189-409D-A2C8-9AF4EF3C72AA}", // Edge Beta
        "{0D50BFEC-CD6A-4F9A-964C-C7416E3ACB10}", // Edge Dev
        "{65C35B14-6C1D-4122-AC46-7148CC9D6497}", // Edge Canary
    ];

    const SUBPATH_DLL: &str = "EBWebView\\x64\\EmbeddedBrowserWebView.dll";

    #[derive(Clone, Debug)]
    pub(crate) struct WebView2RuntimeInfo {
        pub version: String,
        pub dll_path: PathBuf,
    }

    type CreateInternalFn = unsafe extern "system" fn(
        check_edge_channel: bool,
        runtime_type: i32,
        user_data_folder: PCWSTR,
        environment_options: *mut c_void,
        handler: *mut c_void,
    ) -> HRESULT;

    static LOADED_RUNTIME: OnceLock<Result<LoadedRuntime, HRESULT>> = OnceLock::new();

    #[derive(Clone)]
    struct LoadedRuntime {
        _module: usize,
        create_fn: CreateInternalFn,
    }

    fn parse_version_tuple(s: &str) -> Option<(u32, u32, u32, u32)> {
        let mut parts = s.trim().split('.');
        let a = parts.next()?.parse::<u32>().ok()?;
        let b = parts.next()?.parse::<u32>().ok()?;
        let c = parts.next()?.parse::<u32>().ok()?;
        let d = parts.next()?.parse::<u32>().ok()?;
        if parts.next().is_some() {
            return None;
        }
        Some((a, b, c, d))
    }

    unsafe fn pcwstr_to_string(ptr: PCWSTR) -> Option<String> {
        if ptr.is_null() {
            return None;
        }
        let mut len = 0usize;
        while *ptr.0.add(len) != 0 {
            len += 1;
        }
        if len == 0 {
            return None;
        }
        let slice = std::slice::from_raw_parts(ptr.0, len);
        Some(String::from_utf16_lossy(slice))
    }

    fn probe_app_dir(location: &Path, preferred_pv: Option<&str>) -> Option<WebView2RuntimeInfo> {
        if let Some(pv) = preferred_pv {
            if !pv.is_empty() && parse_version_tuple(pv).is_some() {
                let candidate = location.join(pv).join(SUBPATH_DLL);
                if candidate.is_file() {
                    return Some(WebView2RuntimeInfo {
                        version: pv.to_string(),
                        dll_path: candidate,
                    });
                }
            }
        }

        let entries = fs::read_dir(location).ok()?;
        let mut versions: Vec<((u32, u32, u32, u32), String, PathBuf)> = Vec::new();
        for entry in entries.flatten() {
            let file_type = match entry.file_type() {
                Ok(ft) => ft,
                Err(_) => continue,
            };
            if !file_type.is_dir() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            if let Some(tuple) = parse_version_tuple(&name) {
                let dll_path = entry.path().join(SUBPATH_DLL);
                if dll_path.is_file() {
                    versions.push((tuple, name, dll_path));
                }
            }
        }
        versions.sort_by(|a, b| b.0.cmp(&a.0));
        versions.into_iter().next().map(|(_, version, dll_path)| WebView2RuntimeInfo {
            version,
            dll_path,
        })
    }

    fn query_registry_clients(guid: &str) -> Vec<(Option<String>, PathBuf)> {
        let mut found = Vec::new();
        let specs = [
            (
                HKEY_LOCAL_MACHINE,
                format!("SOFTWARE\\WOW6432Node\\Microsoft\\EdgeUpdate\\Clients\\{guid}"),
            ),
            (
                HKEY_CURRENT_USER,
                format!("Software\\Microsoft\\EdgeUpdate\\Clients\\{guid}"),
            ),
            (
                HKEY_LOCAL_MACHINE,
                format!("SOFTWARE\\Microsoft\\EdgeUpdate\\Clients\\{guid}"),
            ),
        ];
        for (hive_raw, subkey) in specs {
            let hive = RegKey::predef(hive_raw);
            if let Ok(key) = hive.open_subkey(&subkey) {
                let pv: Option<String> = key.get_value("pv").ok();
                let loc: Option<String> = key.get_value("location").ok();
                if let Some(loc_str) = loc {
                    let trimmed = loc_str.trim();
                    if !trimmed.is_empty() {
                        found.push((pv, PathBuf::from(trimmed)));
                    }
                }
            }
        }
        found
    }

    pub(crate) fn find_webview2_runtime(
        browser_executable_folder: Option<&str>,
    ) -> Option<WebView2RuntimeInfo> {
        if let Some(folder) = browser_executable_folder {
            let base = PathBuf::from(folder);
            let direct = base.join("EmbeddedBrowserWebView.dll");
            if direct.is_file() {
                return Some(WebView2RuntimeInfo {
                    version: "0.0.0.0".to_string(),
                    dll_path: direct,
                });
            }
            let sub = base.join(SUBPATH_DLL);
            if sub.is_file() {
                return Some(WebView2RuntimeInfo {
                    version: "0.0.0.0".to_string(),
                    dll_path: sub,
                });
            }
            if let Some(info) = probe_app_dir(&base, None) {
                return Some(info);
            }
        }

        // First try Evergreen WebView2 Runtime registry keys, then Edge channels.
        for guid in EDGE_CLIENT_GUIDS {
            for (pv, loc) in query_registry_clients(guid) {
                if let Some(info) = probe_app_dir(&loc, pv.as_deref()) {
                    return Some(info);
                }
            }
        }

        // Fallback to standard EdgeWebView Application directories.
        let mut fallback_dirs = Vec::new();
        for env_key in ["ProgramFiles(x86)", "ProgramFiles", "LOCALAPPDATA"] {
            if let Ok(val) = std::env::var(env_key) {
                if !val.trim().is_empty() {
                    fallback_dirs.push(
                        PathBuf::from(val)
                            .join("Microsoft")
                            .join("EdgeWebView")
                            .join("Application"),
                    );
                }
            }
        }
        let _ = WEBVIEW2_CLIENT_GUID;
        for dir in fallback_dirs {
            if let Some(info) = probe_app_dir(&dir, None) {
                return Some(info);
            }
        }

        None
    }

    fn load_embedded_runtime(browser_folder: Option<&str>) -> Result<LoadedRuntime, HRESULT> {
        if browser_folder.is_none() {
            return LOADED_RUNTIME
                .get_or_init(|| load_runtime_uncached(None))
                .clone();
        }
        load_runtime_uncached(browser_folder)
    }

    fn load_runtime_uncached(browser_folder: Option<&str>) -> Result<LoadedRuntime, HRESULT> {
        let info = find_webview2_runtime(browser_folder).ok_or(HRESULT::from_win32(2))?;
        let wide: Vec<u16> = info
            .dll_path
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let module: HMODULE = unsafe {
            LoadLibraryExW(PCWSTR(wide.as_ptr()), None, LOAD_WITH_ALTERED_SEARCH_PATH)
        }
        .map_err(|e| e.code())?;
        let proc_addr =
            unsafe { GetProcAddress(module, s!("CreateWebViewEnvironmentWithOptionsInternal")) }
                .ok_or(E_FAIL)?;
        let create_fn: CreateInternalFn = unsafe { std::mem::transmute(proc_addr) };
        Ok(LoadedRuntime {
            _module: module.0 as usize,
            create_fn,
        })
    }

    #[no_mangle]
    pub unsafe extern "system" fn CreateCoreWebView2EnvironmentWithOptions(
        browser_executable_folder: PCWSTR,
        user_data_folder: PCWSTR,
        environment_options: *mut c_void,
        environment_created_handler: *mut c_void,
    ) -> HRESULT {
        if environment_created_handler.is_null() {
            return E_POINTER;
        }
        let folder = pcwstr_to_string(browser_executable_folder);
        let check_edge_channel = folder.is_none();
        let runtime = match load_embedded_runtime(folder.as_deref()) {
            Ok(rt) => rt,
            Err(hr) => return hr,
        };
        (runtime.create_fn)(
            check_edge_channel,
            0,
            user_data_folder,
            environment_options,
            environment_created_handler,
        )
    }

    #[no_mangle]
    pub unsafe extern "system" fn CreateCoreWebView2Environment(
        environment_created_handler: *mut c_void,
    ) -> HRESULT {
        CreateCoreWebView2EnvironmentWithOptions(
            PCWSTR::null(),
            PCWSTR::null(),
            std::ptr::null_mut(),
            environment_created_handler,
        )
    }

    #[no_mangle]
    pub unsafe extern "system" fn GetAvailableCoreWebView2BrowserVersionString(
        browser_executable_folder: PCWSTR,
        version_info: *mut PWSTR,
    ) -> HRESULT {
        if version_info.is_null() {
            return E_POINTER;
        }
        *version_info = PWSTR::null();
        let folder = pcwstr_to_string(browser_executable_folder);
        let Some(info) = find_webview2_runtime(folder.as_deref()) else {
            return HRESULT::from_win32(2);
        };
        let wide: Vec<u16> = info.version.encode_utf16().chain(std::iter::once(0)).collect();
        let bytes = wide.len() * std::mem::size_of::<u16>();
        let buf = CoTaskMemAlloc(bytes) as *mut u16;
        if buf.is_null() {
            return HRESULT(-2147024882i32); // E_OUTOFMEMORY
        }
        std::ptr::copy_nonoverlapping(wide.as_ptr(), buf, wide.len());
        *version_info = PWSTR(buf);
        HRESULT(0)
    }

    #[no_mangle]
    pub unsafe extern "system" fn GetAvailableCoreWebView2BrowserVersionStringWithOptions(
        browser_executable_folder: PCWSTR,
        _environment_options: *mut c_void,
        version_info: *mut PWSTR,
    ) -> HRESULT {
        GetAvailableCoreWebView2BrowserVersionString(browser_executable_folder, version_info)
    }

    #[no_mangle]
    pub unsafe extern "system" fn CompareBrowserVersions(
        version1: PCWSTR,
        version2: PCWSTR,
        result: *mut i32,
    ) -> HRESULT {
        if result.is_null() || version1.is_null() || version2.is_null() {
            return E_POINTER;
        }
        let Some(s1) = pcwstr_to_string(version1) else {
            return E_FAIL;
        };
        let Some(s2) = pcwstr_to_string(version2) else {
            return E_FAIL;
        };
        let Some(v1) = parse_version_tuple(&s1) else {
            return HRESULT(-2147024809i32); // E_INVALIDARG
        };
        let Some(v2) = parse_version_tuple(&s2) else {
            return HRESULT(-2147024809i32);
        };
        *result = match v1.cmp(&v2) {
            std::cmp::Ordering::Less => -1,
            std::cmp::Ordering::Equal => 0,
            std::cmp::Ordering::Greater => 1,
        };
        HRESULT(0)
    }

    // Satisfy GNU PE `dllimport` `__imp_*` symbol references emitted by `windows_core::link!("webview2loader" ...)`
    #[export_name = "__imp_CreateCoreWebView2EnvironmentWithOptions"]
    #[used]
    static IMP_CREATE_ENV_WITH_OPTIONS: unsafe extern "system" fn(
        PCWSTR,
        PCWSTR,
        *mut c_void,
        *mut c_void,
    ) -> HRESULT = CreateCoreWebView2EnvironmentWithOptions;

    #[export_name = "__imp_CreateCoreWebView2Environment"]
    #[used]
    static IMP_CREATE_ENV: unsafe extern "system" fn(*mut c_void) -> HRESULT =
        CreateCoreWebView2Environment;

    #[export_name = "__imp_GetAvailableCoreWebView2BrowserVersionString"]
    #[used]
    static IMP_GET_VERSION: unsafe extern "system" fn(PCWSTR, *mut PWSTR) -> HRESULT =
        GetAvailableCoreWebView2BrowserVersionString;

    #[export_name = "__imp_GetAvailableCoreWebView2BrowserVersionStringWithOptions"]
    #[used]
    static IMP_GET_VERSION_WITH_OPTIONS: unsafe extern "system" fn(
        PCWSTR,
        *mut c_void,
        *mut PWSTR,
    ) -> HRESULT = GetAvailableCoreWebView2BrowserVersionStringWithOptions;

    #[export_name = "__imp_CompareBrowserVersions"]
    #[used]
    static IMP_COMPARE_VERSIONS: unsafe extern "system" fn(PCWSTR, PCWSTR, *mut i32) -> HRESULT =
        CompareBrowserVersions;

    #[cfg(test)]
    mod tests {
        use super::*;
        use std::sync::{Arc, Mutex};
        use webview2_com_sys::Microsoft::Web::WebView2::Win32::{
            CompareBrowserVersions as SysCompare,
            CreateCoreWebView2EnvironmentWithOptions as SysCreateEnv,
            GetAvailableCoreWebView2BrowserVersionString as SysGetVersion,
            ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler,
            ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler_Impl,
            ICoreWebView2Environment, ICoreWebView2EnvironmentOptions,
        };
        use windows::Win32::System::Com::{
            CoInitializeEx, CoTaskMemFree, CoUninitialize, COINIT_APARTMENTTHREADED,
        };
        use windows::Win32::UI::WindowsAndMessaging::{
            DispatchMessageW, PeekMessageW, TranslateMessage, MSG, PM_REMOVE,
        };
        use windows_core::{implement, w, Ref};

        #[test]
        fn compare_browser_versions_works() {
            unsafe {
                let mut res = 99;
                SysCompare(w!("120.0.1.0"), w!("120.0.1.0"), &mut res).unwrap();
                assert_eq!(res, 0);
                SysCompare(w!("120.0.1.0"), w!("120.0.2.0"), &mut res).unwrap();
                assert_eq!(res, -1);
                SysCompare(w!("158.0.4370.45"), w!("120.0.2.0"), &mut res).unwrap();
                assert_eq!(res, 1);
            }
        }

        #[test]
        fn finds_and_queries_local_webview2_runtime() {
            let info = find_webview2_runtime(None).expect("WebView2 runtime should be detected");
            assert!(info.dll_path.is_file(), "missing {:?}", info.dll_path);
            unsafe {
                let mut ver = PWSTR::null();
                SysGetVersion(PCWSTR::null(), &mut ver).unwrap();
                assert!(!ver.is_null());
                let s = pcwstr_to_string(PCWSTR(ver.0)).unwrap();
                CoTaskMemFree(Some(ver.0 as *const c_void));
                assert_eq!(s, info.version);
            }
        }

        #[implement(ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler)]
        struct TestEnvHandler {
            done: Arc<Mutex<Option<Result<bool, HRESULT>>>>,
        }

        impl ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler_Impl for TestEnvHandler_Impl {
            fn Invoke(
                &self,
                errorcode: HRESULT,
                createdenvironment: Ref<'_, ICoreWebView2Environment>,
            ) -> windows_core::Result<()> {
                let mut guard = self.done.lock().unwrap();
                if errorcode.is_ok() {
                    *guard = Some(Ok(createdenvironment.is_some()));
                } else {
                    *guard = Some(Err(errorcode));
                }
                Ok(())
            }
        }

        #[test]
        fn creates_headless_webview2_environment() {
            let user_data = std::env::temp_dir()
                .join(format!("cmb-wv2-test-{}-{}", std::process::id(), line!()));
            let _ = fs::remove_dir_all(&user_data);
            fs::create_dir_all(&user_data).unwrap();
            let wide_ud: Vec<u16> = user_data
                .as_os_str()
                .encode_wide()
                .chain(std::iter::once(0))
                .collect();

            unsafe {
                let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
                let done: Arc<Mutex<Option<Result<bool, HRESULT>>>> = Arc::new(Mutex::new(None));
                let handler: ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler =
                    TestEnvHandler { done: done.clone() }.into();

                SysCreateEnv(
                    PCWSTR::null(),
                    PCWSTR(wide_ud.as_ptr()),
                    None::<&ICoreWebView2EnvironmentOptions>,
                    &handler,
                )
                .unwrap();

                let start = std::time::Instant::now();
                let mut outcome = None;
                while start.elapsed() < std::time::Duration::from_secs(10) {
                    if let Some(res) = done.lock().unwrap().take() {
                        outcome = Some(res);
                        break;
                    }
                    let mut msg = MSG::default();
                    while PeekMessageW(&mut msg, None, 0, 0, PM_REMOVE).as_bool() {
                        let _ = TranslateMessage(&msg);
                        DispatchMessageW(&msg);
                    }
                    std::thread::sleep(std::time::Duration::from_millis(20));
                }
                CoUninitialize();
                let _ = fs::remove_dir_all(&user_data);
                let res = outcome.expect("timed out waiting for WebView2 environment callback");
                assert_eq!(res, Ok(true));
            }
        }
    }
}
