use serde_json::Value;
use std::sync::{Arc, Mutex as StdMutex};
use tauri::image::Image;
use tauri::menu::{MenuBuilder, MenuItemBuilder, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager};

use crate::i18n::translate;
use crate::state::AppState;

const TRAY_ID: &str = "main-tray";

pub const MENU_SHOW: &str = "tray:show";
pub const MENU_OPEN_URL: &str = "tray:open-url";
pub const MENU_COPY_URL: &str = "tray:copy-url";
pub const MENU_STOP_QUIT: &str = "tray:stop-quit";
pub const MENU_QUIT: &str = "tray:quit";

pub fn primary_url(urls: &[String]) -> Option<String> {
    let usable: Vec<String> = urls
        .iter()
        .filter(|raw| {
            url::Url::parse(raw)
                .map(|u| {
                    matches!(u.scheme(), "http" | "https")
                        && u.username().is_empty()
                        && u.password().is_none()
                })
                .unwrap_or(false)
        })
        .cloned()
        .collect();
    if let Some(u) = usable.iter().find(|u| u.starts_with("https:")) {
        return Some(u.clone());
    }
    if let Some(u) = usable.iter().find(|raw| {
        url::Url::parse(raw)
            .ok()
            .and_then(|u| u.host_str().map(str::to_string))
            .map(|h| !matches!(h.as_str(), "127.0.0.1" | "localhost" | "[::1]"))
            .unwrap_or(false)
    }) {
        return Some(u.clone());
    }
    usable.into_iter().next()
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct TraySnapshot {
    running: bool,
    port_occupied: bool,
    url: Option<String>,
}

pub struct TrayController {
    tray: TrayIcon,
    state_snapshot: StdMutex<Option<TraySnapshot>>,
    busy: StdMutex<bool>,
    last_signature: StdMutex<String>,
}

impl TrayController {
    pub fn build(app: &AppHandle, show_window: Arc<dyn Fn(&AppHandle) + Send + Sync>) -> tauri::Result<Arc<Self>> {
        let icon = Self::pick_icon(app);
        let initial_menu = MenuBuilder::new(app)
            .text(MENU_SHOW, "打开控制面板")
            .item(&MenuItemBuilder::with_id("tray:status", "正在读取状态").enabled(false).build(app)?)
            .separator()
            .item(&MenuItemBuilder::with_id(MENU_OPEN_URL, "打开手机访问地址").enabled(false).build(app)?)
            .item(&MenuItemBuilder::with_id(MENU_COPY_URL, "复制手机访问地址").enabled(false).build(app)?)
            .separator()
            .item(&MenuItemBuilder::with_id(MENU_STOP_QUIT, "停止网关并退出").enabled(false).build(app)?)
            .text(MENU_QUIT, "退出控制面板（保留网关）")
            .build()?;

        let show_on_click = Arc::clone(&show_window);
        let tray = TrayIconBuilder::with_id(TRAY_ID)
            .icon(icon)
            .tooltip("Codex 手机网关 · 正在读取状态")
            .menu(&initial_menu)
            .show_menu_on_left_click(false)
            .on_tray_icon_event(move |tray_handle, event| {
                if let TrayIconEvent::DoubleClick {
                    button: MouseButton::Left,
                    ..
                }
                | TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                } = event
                {
                    show_on_click(tray_handle.app_handle());
                }
            })
            .on_menu_event(move |app_handle, event| {
                let id = event.id().as_ref();
                match id {
                    MENU_SHOW => show_window(app_handle),
                    MENU_OPEN_URL => handle_open_or_copy(app_handle, true),
                    MENU_COPY_URL => handle_open_or_copy(app_handle, false),
                    MENU_STOP_QUIT => handle_stop_and_quit(app_handle),
                    MENU_QUIT => {
                        let st = app_handle.state::<Arc<AppState>>();
                        st.shutdown_and_exit(app_handle);
                    }
                    _ => {}
                }
            })
            .build(app)?;

        Ok(Arc::new(Self {
            tray,
            state_snapshot: StdMutex::new(None),
            busy: StdMutex::new(false),
            last_signature: StdMutex::new(String::new()),
        }))
    }

    fn pick_icon(app: &AppHandle) -> Image<'static> {
        let dark = crate::win_system::system_uses_dark_theme();
        let bytes: &[u8] = if dark {
            include_bytes!("../icons/icon-dark.ico")
        } else {
            include_bytes!("../icons/icon.ico")
        };
        if let Ok(img) = Image::from_bytes(bytes) {
            return img.to_owned();
        }
        app.default_window_icon()
            .map(|i| Image::new_owned(i.rgba().to_vec(), i.width(), i.height()))
            .unwrap_or_else(|| Image::new_owned(vec![0, 0, 0, 0], 1, 1))
    }

    pub fn observe(&self, app: &AppHandle, snapshot: Option<&Value>, language: &str) {
        let next = snapshot.map(|val| {
            let running = val
                .get("runtime")
                .and_then(|r| r.get("running"))
                .and_then(|b| b.as_bool())
                .unwrap_or(false);
            let port_occupied = val
                .get("runtime")
                .and_then(|r| r.get("portOccupied"))
                .and_then(|b| b.as_bool())
                .unwrap_or(false);
            let url = if running {
                let urls: Vec<String> = val
                    .get("urls")
                    .and_then(|u| u.as_array())
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|x| x.as_str().map(str::to_string))
                            .collect()
                    })
                    .unwrap_or_default();
                primary_url(&urls)
            } else {
                None
            };
            TraySnapshot {
                running,
                port_occupied,
                url,
            }
        });
        if let Ok(mut guard) = self.state_snapshot.lock() {
            *guard = next;
        }
        self.render(app, language, false);
    }

    pub fn relabel(&self, app: &AppHandle, language: &str) {
        self.render(app, language, true);
    }

    fn set_busy(&self, app: &AppHandle, busy: bool, language: &str) {
        if let Ok(mut g) = self.busy.lock() {
            *g = busy;
        }
        self.render(app, language, false);
    }

    fn render(&self, app: &AppHandle, language: &str, force: bool) {
        let snap = self.state_snapshot.lock().ok().and_then(|g| g.clone());
        let busy = self.busy.lock().map(|g| *g).unwrap_or(false);
        let running = snap.as_ref().map(|s| s.running).unwrap_or(false);
        let port_occupied = snap.as_ref().map(|s| s.port_occupied).unwrap_or(false);
        let url = snap.as_ref().and_then(|s| s.url.clone());

        let status_key = if snap.is_none() {
            "正在读取状态"
        } else if running {
            "网关运行中"
        } else if port_occupied {
            "端口已占用"
        } else {
            "网关未启动"
        };
        let sig = format!("{running}|{url:?}|{status_key}|{busy}|{language}");
        if !force {
            if let Ok(mut last) = self.last_signature.lock() {
                if *last == sig {
                    return;
                }
                *last = sig;
            }
        } else if let Ok(mut last) = self.last_signature.lock() {
            *last = sig;
        }

        let tip = format!(
            "{} · {}",
            translate("Codex 手机网关", language),
            translate(status_key, language)
        );
        let _ = self.tray.set_tooltip(Some(&tip));

        let Ok(status_item) =
            MenuItemBuilder::with_id("tray:status", translate(status_key, language))
                .enabled(false)
                .build(app)
        else {
            return;
        };
        let url_enabled = url.is_some() && !busy;
        let Ok(open_item) =
            MenuItemBuilder::with_id(MENU_OPEN_URL, translate("打开手机访问地址", language))
                .enabled(url_enabled)
                .build(app)
        else {
            return;
        };
        let Ok(copy_item) =
            MenuItemBuilder::with_id(MENU_COPY_URL, translate("复制手机访问地址", language))
                .enabled(url_enabled)
                .build(app)
        else {
            return;
        };
        let Ok(stop_item) =
            MenuItemBuilder::with_id(MENU_STOP_QUIT, translate("停止网关并退出", language))
                .enabled(running && !busy)
                .build(app)
        else {
            return;
        };
        let Ok(quit_item) =
            MenuItemBuilder::with_id(MENU_QUIT, translate("退出控制面板（保留网关）", language))
                .enabled(!busy)
                .build(app)
        else {
            return;
        };
        let Ok(show_item) =
            MenuItemBuilder::with_id(MENU_SHOW, translate("打开控制面板", language)).build(app)
        else {
            return;
        };
        let Ok(sep1) = PredefinedMenuItem::separator(app) else { return };
        let Ok(sep2) = PredefinedMenuItem::separator(app) else { return };

        if let Ok(menu) = MenuBuilder::new(app)
            .item(&show_item)
            .item(&status_item)
            .item(&sep1)
            .item(&open_item)
            .item(&copy_item)
            .item(&sep2)
            .item(&stop_item)
            .item(&quit_item)
            .build()
        {
            let _ = self.tray.set_menu(Some(menu));
        }
    }
}

fn handle_open_or_copy(app: &AppHandle, open: bool) {
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let st = handle.state::<Arc<AppState>>().inner().clone();
        let lang = st.language();
        if let Some(ref tray) = *st.tray.lock().unwrap() {
            tray.set_busy(&handle, true, &lang);
        }
        let res: Result<(), String> = async {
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
            let running = snap
                .get("runtime")
                .and_then(|r| r.get("running"))
                .and_then(|b| b.as_bool())
                .unwrap_or(false);
            let url = if running {
                primary_url(&urls)
            } else {
                None
            }
            .ok_or_else(|| "地址不可用".to_string())?;
            if open {
                crate::win_system::open_external_url(&url)?;
            } else {
                let mut cb = arboard::Clipboard::new().map_err(|e| format!("剪贴板不可用：{e}"))?;
                cb.set_text(url).map_err(|e| format!("复制失败：{e}"))?;
            }
            Ok(())
        }
        .await;
        if let Some(ref tray) = *st.tray.lock().unwrap() {
            tray.set_busy(&handle, false, &lang);
        }
        if let Err(err) = res {
            crate::state::show_main_window(&handle);
            let msg = translate(&err, &lang);
            let title = translate("网关操作未完成", &lang);
            rfd::MessageDialog::new()
                .set_level(rfd::MessageLevel::Error)
                .set_title(title)
                .set_description(msg)
                .show();
        }
    });
}

fn handle_stop_and_quit(app: &AppHandle) {
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let st = handle.state::<Arc<AppState>>().inner().clone();
        let lang = st.language();
        if let Some(ref tray) = *st.tray.lock().unwrap() {
            tray.set_busy(&handle, true, &lang);
        }
        match st.worker("stop", None).await {
            Ok(_) => {
                st.shutdown_and_exit(&handle);
            }
            Err(e) => {
                if let Some(ref tray) = *st.tray.lock().unwrap() {
                    tray.set_busy(&handle, false, &lang);
                }
                crate::state::show_main_window(&handle);
                rfd::MessageDialog::new()
                    .set_level(rfd::MessageLevel::Error)
                    .set_title(translate("网关操作未完成", &lang))
                    .set_description(translate(&e.message, &lang))
                    .show();
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn primary_url_prefers_https_then_lan_then_loopback() {
        let urls = vec![
            "http://127.0.0.1:8787/".to_string(),
            "http://192.168.0.10:8787/".to_string(),
            "https://node.ts.net/".to_string(),
        ];
        assert_eq!(primary_url(&urls).as_deref(), Some("https://node.ts.net/"));
        assert_eq!(
            primary_url(&urls[..2]).as_deref(),
            Some("http://192.168.0.10:8787/")
        );
        assert_eq!(
            primary_url(&urls[..1]).as_deref(),
            Some("http://127.0.0.1:8787/")
        );
    }
}
