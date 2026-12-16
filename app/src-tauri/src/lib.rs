mod autostart;
mod commands;
mod error;
mod export;
mod groups;
mod import;
mod keys;
mod lock;
mod log;
mod mcp;
mod model;
mod paths;
mod perm;
mod secret;
mod session;
mod snippet;
mod ssh;
mod state;
mod store;
mod webview_guard;
mod windows;
mod zmodem;

use std::sync::Arc;

use tauri::Manager;

use crate::model::RuntimeInfo;
use crate::state::AppState;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    webview_guard::init();
    webview_guard::spawn_watchdog();
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let dir = paths::ensure_data_dir()?;
            let handle = app.handle().clone();
            let state = Arc::new(AppState::new(handle));

            {
                let hosts = store::load_hosts();
                let groups = store::load_groups();
                let settings = store::load_settings();
                let history = store::load_history();
                let snippets = store::load_snippets();
                let ui = store::load_ui();
                log_info!(
                    "数据目录 {}，载入 {} 台主机 / {} 个分组 / {} 条历史 / {} 条常用",
                    dir.display(),
                    hosts.len(),
                    groups.paths().len(),
                    history.len(),
                    snippets.len()
                );
                *state.hosts.lock().unwrap() = hosts;
                *state.groups.lock().unwrap() = groups;
                *state.settings.lock().unwrap() = settings;
                *state.history.lock().unwrap() = history;
                *state.snippets.lock().unwrap() = snippets;
                *state.ui.lock().unwrap() = ui;
            }

            app.manage(state.clone());

            // 软件锁：启用状态下启动即锁定，界面先出锁屏。
            // 口令哈希读不到（密钥环条目被删、系统换了用户）时按未启用处理并告警——
            // 锁死在没有钥匙的门后比"这次没锁"糟糕得多。
            if state.settings.lock().unwrap().app_lock.enabled {
                if lock::has_password() {
                    state
                        .locked
                        .store(true, std::sync::atomic::Ordering::SeqCst);
                    log_info!("软件锁已启用，启动即锁定");
                } else {
                    log_warn!("软件锁已启用但密钥环里没有解锁口令，本次按未启用处理");
                }
            }

            // 「随软件启动自动监听」沿用上次保存的开关；enabled 只表示上次是否在跑，
            // 真正的开关是 autoStart，避免手动停止一次就把下次自启也关掉。
            let settings = state.settings.lock().unwrap().clone();
            let mut mcp_running = false;
            let mut running_port = settings.mcp.port;
            if settings.mcp.auto_start {
                match commands::ensure_mcp_started(&state) {
                    Ok(status) => {
                        mcp_running = true;
                        running_port = status.port;
                    }
                    Err(e) => log_warn!("MCP 自动启动失败: {e}"),
                }
            }

            let runtime = RuntimeInfo {
                version: env!("CARGO_PKG_VERSION").to_string(),
                pid: std::process::id(),
                mcp_enabled: mcp_running,
                mcp_port: running_port,
                mcp_token: state.settings.lock().unwrap().mcp.token.clone(),
                data_dir: dir.to_string_lossy().to_string(),
                started_at: chrono::Local::now().to_rfc3339(),
            };
            if let Err(e) = store::write_runtime(&runtime) {
                log_warn!("写入 runtime.json 失败: {e}");
            }

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_hosts,
            commands::save_host,
            commands::duplicate_host,
            commands::unlock_host,
            commands::delete_host,
            commands::export_hosts,
            commands::import_encrypted,
            commands::import_preview,
            commands::import_hosts,
            commands::groups_get,
            commands::group_create,
            commands::group_rename,
            commands::group_delete,
            commands::group_move,
            commands::test_connection,
            commands::test_host,
            commands::get_settings,
            commands::save_settings,
            commands::lock_state,
            commands::lock_set_password,
            commands::lock_set_enabled,
            commands::lock_set_idle,
            commands::lock_set_shortcut,
            commands::lock_now,
            commands::lock_unlock,
            commands::startup_state,
            commands::startup_set,
            commands::shell_open,
            commands::shell_write,
            commands::shell_pending,
            commands::shell_resize,
            commands::shell_close,
            commands::session_list,
            commands::session_rename,
            commands::session_replay,
            windows::detached_open,
            windows::detached_set_sessions,
            windows::detached_list,
            windows::detached_fold,
            windows::detached_hover_main,
            windows::set_tabbar_hit,
            windows::drag_begin,
            windows::drag_end,
            windows::drag_over,
            windows::cursor_window,
            windows::sessions_move,
            commands::exec_command,
            commands::sftp_list,
            commands::sftp_read,
            commands::sftp_write,
            commands::sftp_mkdir,
            commands::sftp_remove,
            commands::sftp_upload,
            commands::sftp_download,
            commands::sftp_close,
            commands::files_home,
            commands::files_list,
            commands::files_read,
            commands::files_write,
            commands::files_mkdir,
            commands::files_remove,
            commands::files_rename,
            commands::files_chmod,
            commands::files_upload,
            commands::files_download,
            commands::files_sudo_state,
            commands::files_sudo_start,
            commands::files_sudo_stop,
            commands::tunnel_start,
            commands::tunnel_stop,
            commands::tunnel_list,
            commands::history_list,
            commands::history_push,
            commands::history_remove,
            commands::history_clear,
            commands::snippet_list,
            commands::snippet_save,
            commands::snippet_delete,
            commands::snippet_touch,
            commands::ui_get,
            commands::ui_save,
            commands::mcp_status,
            commands::mcp_start,
            commands::mcp_stop,
            commands::mcp_set_autostart,
            commands::mcp_config,
            commands::mcp_confirm,
            commands::permission_defaults,
            commands::app_info,
            commands::page_ready,
            zmodem::zmodem_open_read,
            zmodem::zmodem_read_chunk,
            zmodem::zmodem_open_write,
            zmodem::zmodem_write_chunk,
            zmodem::zmodem_close_handle,
        ])
        .run(tauri::generate_context!())
        .expect("Causeway 启动失败");
}
