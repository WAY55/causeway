mod commands;
mod error;
mod log;
mod mcp;
mod model;
mod paths;
mod secret;
mod session;
mod ssh;
mod state;
mod store;

use std::sync::Arc;

use tauri::Manager;

use crate::model::RuntimeInfo;
use crate::state::AppState;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let dir = paths::ensure_data_dir()?;
            let handle = app.handle().clone();
            let state = Arc::new(AppState::new(handle));

            {
                let hosts = store::load_hosts();
                let settings = store::load_settings();
                let history = store::load_history();
                let snippets = store::load_snippets();
                let ui = store::load_ui();
                log_info!(
                    "数据目录 {}，载入 {} 台主机 / {} 条历史 / {} 条常用",
                    dir.display(),
                    hosts.len(),
                    history.len(),
                    snippets.len()
                );
                *state.hosts.lock().unwrap() = hosts;
                *state.settings.lock().unwrap() = settings;
                *state.history.lock().unwrap() = history;
                *state.snippets.lock().unwrap() = snippets;
                *state.ui.lock().unwrap() = ui;
            }

            app.manage(state.clone());

            // 按上次设置自动拉起 MCP 服务
            let settings = state.settings.lock().unwrap().clone();
            let mut running_port = settings.mcp.port;
            if settings.mcp.enabled && !settings.mcp.token.trim().is_empty() {
                match mcp::start(state.clone(), settings.mcp.port) {
                    Ok(handle) => {
                        running_port = handle.port;
                        *state.mcp.lock().unwrap() = Some(handle);
                    }
                    Err(e) => log_warn!("MCP 自动启动失败: {e}"),
                }
            }

            let runtime = RuntimeInfo {
                version: env!("CARGO_PKG_VERSION").to_string(),
                pid: std::process::id(),
                mcp_enabled: settings.mcp.enabled,
                mcp_port: running_port,
                mcp_token: settings.mcp.token.clone(),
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
            commands::delete_host,
            commands::test_connection,
            commands::get_settings,
            commands::save_settings,
            commands::shell_open,
            commands::shell_write,
            commands::shell_resize,
            commands::shell_close,
            commands::session_list,
            commands::session_rename,
            commands::exec_command,
            commands::sftp_list,
            commands::sftp_read,
            commands::sftp_write,
            commands::sftp_mkdir,
            commands::sftp_remove,
            commands::sftp_upload,
            commands::sftp_download,
            commands::sftp_close,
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
            commands::mcp_config,
            commands::mcp_confirm,
            commands::app_info,
        ])
        .run(tauri::generate_context!())
        .expect("Causeway 启动失败");
}
