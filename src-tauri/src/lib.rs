mod app_id;
mod auth;
mod commands;
#[cfg(test)]
mod contract_tests;
mod engine;
mod error;
mod export;
mod history;
#[cfg(test)]
mod mysql_tests;
mod peer;
mod private_fs;
mod probe;
mod profiles;
#[cfg(test)]
mod release_guard;
mod row_reader;
mod row_writer;
mod secrets;
mod session;
#[cfg(test)]
mod sqlite_tests;
#[cfg(test)]
mod ssh_tests;
mod tls;
mod trusted_hosts;
mod tunnel;
pub mod update;
mod update_download;
mod vault;

use std::collections::HashMap;
use std::sync::Mutex;

use tauri::Manager;

use commands::AppState;
use profiles::ProfileStore;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
/// Terminal commands (`--version`, `update`, `--help`); `None` starts the app.
pub fn cli() -> Option<i32> {
    update::cli(&std::env::args().collect::<Vec<_>>())
}

pub fn run() {
    tls::install_default_provider();
    tauri::Builder::default()
        .setup(|app| {
            app_id::set(&app.config().identifier);
            let data_dir = app.path().app_data_dir()?;
            let store = ProfileStore::new(&data_dir)?;
            app.manage(AppState {
                profiles: Mutex::new(store),
                trusted_hosts: std::sync::Arc::new(trusted_hosts::TrustedHosts::new(&data_dir)),
                pending_host_keys: Mutex::new(HashMap::new()),
                sessions: Mutex::new(HashMap::new()),
                tunnels: tokio::sync::Mutex::new(HashMap::new()),
                history: Mutex::new(history::Store::new(&data_dir)),
                lives: Mutex::new(HashMap::new()),
                probes: Mutex::new(commands::RateLimit::for_probes()),
                auth: Mutex::new(auth::Gate::default()),
                auth_flight: tokio::sync::Mutex::new(()),
                unlocks: Mutex::new(commands::RateLimit::for_unlocks()),
                staged: Mutex::new(HashMap::new()),
            });

            // Backend-enforced idle close for production (the UI has its own timer too).
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let mut tick = tokio::time::interval(std::time::Duration::from_secs(30));
                loop {
                    tick.tick().await;
                    let state = handle.state::<AppState>();
                    let _ =
                        commands::reap_idle(&state, std::time::Instant::now(), commands::PROD_IDLE);
                }
            });

            #[cfg(target_os = "macos")]
            if let Some(window) = app.get_webview_window("main") {
                use window_vibrancy::{NSVisualEffectMaterial, apply_vibrancy};
                let _ = apply_vibrancy(&window, NSVisualEffectMaterial::Sidebar, None, None);
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::list_profiles,
            commands::save_profile,
            commands::delete_profile,
            commands::test_connection,
            commands::trust_host_key,
            commands::open_session,
            commands::session_call,
            commands::close_session,
            commands::close_profile_sessions,
            commands::unlock_writes,
            commands::live_start,
            commands::live_stop,
            commands::history_add,
            commands::history_list,
            commands::history_clear,
            commands::saved_list,
            commands::saved_upsert,
            commands::saved_delete,
            commands::export_file,
            commands::export_rows,
            commands::import_stage,
            commands::import_rows,
            commands::app_version,
            commands::check_update,
            commands::download_update,
            commands::platform_info,
            commands::open_release,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Vaaradhi");
}
