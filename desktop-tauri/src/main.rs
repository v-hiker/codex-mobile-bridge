#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod cloud;
mod cloudflared;
mod delta;
mod events;
mod i18n;
mod ipc;
mod qr;
mod state;
mod tray;
mod updater;
mod win_system;
mod worker;

use std::sync::atomic::Ordering;
use std::sync::Arc;
use tauri::{Manager, RunEvent};

use crate::state::{resolve_user_data_dir, show_main_window, AppState};
use crate::tray::TrayController;
use crate::win_system::{set_app_user_model_id, SingleInstanceGuard};

fn main() {
    set_app_user_model_id("io.github.try2love.codexmobilebridge");
    let hidden_launch = std::env::args().any(|a| a == "--login-startup");

    let early_scope = resolve_user_data_dir();
    let _ = std::fs::create_dir_all(&early_scope);
    let instance_guard = Arc::new(SingleInstanceGuard::acquire(&early_scope));
    if !instance_guard.is_primary {
        if !hidden_launch {
            instance_guard.notify_primary();
        }
        return;
    }

    let wake_guard = Arc::clone(&instance_guard);
    let context = tauri::generate_context!();
    let app_version = context.package_info().version.to_string();

    let app = tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![ipc::bridge_invoke])
        .setup(move |app| {
            let handle = app.handle().clone();
            let st = AppState::initialize(&handle, app_version.clone());
            app.manage(Arc::clone(&st));

            let show_handle = handle.clone();
            let tray = TrayController::build(
                &handle,
                Arc::new(move |h| show_main_window(h)),
            )?;
            *st.tray.lock().unwrap() = Some(tray);

            let wake_handle = show_handle.clone();
            let st_wake = Arc::clone(&st);
            wake_guard.spawn_wake_listener(move || {
                if st_wake.quitting.load(Ordering::SeqCst) {
                    return;
                }
                let h = wake_handle.clone();
                let _ = wake_handle.run_on_main_thread(move || show_main_window(&h));
            });

            if !st.update_managed() {
                let opts = st.local_worker_options();
                st.snapshot_worker.prepare(&opts);
                if !hidden_launch {
                    st.management_worker.prepare(&opts);
                }
            }

            st.events.follow(&st.data_dir());

            if hidden_launch {
                // Login-startup launches headless in the tray and auto-starts gateway if configured.
                let st_boot = Arc::clone(&st);
                let h_boot = handle.clone();
                tauri::async_runtime::spawn(async move {
                    let lang = st_boot.language();
                    match st_boot.worker("snapshot", None).await {
                        Ok(snap) => {
                            if let Some(ref tray) = *st_boot.tray.lock().unwrap() {
                                tray.observe(&h_boot, Some(&snap), &lang);
                            }
                            let auto_start = snap
                                .get("preferences")
                                .and_then(|p| p.get("autoStart"))
                                .and_then(|b| b.as_bool())
                                .unwrap_or(false);
                            let running = snap
                                .get("runtime")
                                .and_then(|r| r.get("running"))
                                .and_then(|b| b.as_bool())
                                .unwrap_or(false);
                            let port_busy = snap
                                .get("runtime")
                                .and_then(|r| r.get("portOccupied"))
                                .and_then(|b| b.as_bool())
                                .unwrap_or(false);
                            if auto_start && !st_boot.update_managed() && !running && !port_busy {
                                let _ = st_boot.worker("start", None).await;
                            }
                        }
                        Err(_) => {}
                    }
                    st_boot.acknowledge_update();
                });
            } else {
                show_main_window(&handle);
            }

            if st.updater.can_install() {
                let st_upd = Arc::clone(&st);
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_secs(5)).await;
                    loop {
                        if st_upd.quitting.load(Ordering::SeqCst) {
                            break;
                        }
                        let _ = st_upd.updater.check(false, None).await;
                        tokio::time::sleep(std::time::Duration::from_secs(6 * 60 * 60)).await;
                    }
                });
            }

            Ok(())
        })
        .build(context)
        .expect("Failed to initialize Tauri application");

    app.run(move |app_handle, event| {
        if let RunEvent::ExitRequested { api, .. } = event {
            if let Some(st) = app_handle.try_state::<Arc<AppState>>() {
                if !st.quitting.load(Ordering::SeqCst) {
                    // Destroy the WebView2 window cleanly on close while keeping the tray + gateway alive.
                    api.prevent_exit();
                }
            }
        } else if let RunEvent::Exit = event {
            if let Some(st) = app_handle.try_state::<Arc<AppState>>() {
                st.quitting.store(true, Ordering::SeqCst);
                st.events.close();
                st.snapshot_worker.close();
                st.management_worker.close();
            }
        }
    });
}
