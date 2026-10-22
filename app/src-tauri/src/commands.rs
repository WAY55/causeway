use std::sync::Arc;

use serde::Serialize;
use serde_json::{json, Value};
use tauri::State;

use crate::mcp;
use crate::mcp::tools::target_for;
use crate::model::{HistoryEntry, Host, SessionInfo, Settings, Snippet, TunnelInfo};
use crate::session;
use crate::ssh::svc::{self, SftpOp};
use crate::state::AppState;
use crate::{paths, secret, store};

async fn blocking<T, F>(f: F) -> Result<T, String>
where
    F: FnOnce() -> Result<T, String> + Send + 'static,
    T: Send + 'static,
{
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| e.to_string())?
}

fn local_state(state: &State<'_, Arc<AppState>>) -> Arc<AppState> {
    state.inner().clone()
}

// ------------------------------------------------------------------ 主机

#[tauri::command]
pub fn get_hosts(state: State<'_, Arc<AppState>>) -> Vec<Host> {
    state.hosts.lock().unwrap().clone()
}

#[tauri::command]
pub fn save_host(
    state: State<'_, Arc<AppState>>,
    mut host: Host,
    password: Option<String>,
) -> Result<Host, String> {
    if host.name.trim().is_empty() || host.host.trim().is_empty() {
        return Err("名称与地址不能为空".to_string());
    }
    if host.id.trim().is_empty() {
        host.id = uuid::Uuid::new_v4().to_string();
    }
    if let Some(pw) = password.filter(|p| !p.is_empty()) {
        secret::set(&host.id, &pw).map_err(|e| e.to_string())?;
        host.has_password = true;
    }
    let mut hosts = state.hosts.lock().unwrap();
    match hosts.iter_mut().find(|h| h.id == host.id) {
        Some(existing) => *existing = host.clone(),
        None => hosts.push(host.clone()),
    }
    store::save_hosts(&hosts).map_err(|e| e.to_string())?;
    Ok(host)
}

#[tauri::command]
pub fn delete_host(state: State<'_, Arc<AppState>>, host_id: String) -> Result<(), String> {
    {
        let mut hosts = state.hosts.lock().unwrap();
        hosts.retain(|h| h.id != host_id);
        store::save_hosts(&hosts).map_err(|e| e.to_string())?;
    }
    secret::delete(&host_id).ok();
    let state = local_state(&state);
    session::close_host(&state, &host_id);
    state.sftps.lock().unwrap().remove(&host_id);
    Ok(())
}

#[tauri::command]
pub async fn test_connection(
    state: State<'_, Arc<AppState>>,
    host_id: String,
) -> Result<u64, String> {
    let state = local_state(&state);
    let target = target_for(&state, &host_id)?;
    blocking(move || crate::ssh::conn::probe(&target).map_err(|e| e.to_string())).await
}

// ------------------------------------------------------------------ 设置

#[tauri::command]
pub fn get_settings(state: State<'_, Arc<AppState>>) -> Settings {
    state.settings.lock().unwrap().clone()
}

#[tauri::command]
pub fn save_settings(
    state: State<'_, Arc<AppState>>,
    settings: Settings,
) -> Result<Settings, String> {
    store::save_settings(&settings).map_err(|e| e.to_string())?;
    *state.settings.lock().unwrap() = settings.clone();
    Ok(settings)
}

// ------------------------------------------------------------------ 终端会话

#[tauri::command]
pub async fn shell_open(
    state: State<'_, Arc<AppState>>,
    host_id: String,
    cols: u32,
    rows: u32,
    session_id: Option<String>,
    title: Option<String>,
) -> Result<SessionInfo, String> {
    let state = local_state(&state);
    let host = store::find_host(&state.hosts.lock().unwrap(), &host_id).map_err(|e| e.to_string())?;
    let target = target_for(&state, &host_id)?;

    // 会话 id 由前端生成：终端在 invoke 返回前就可能收到数据，
    // 先确定 id 才能保证首屏输出不丢。
    let session_id = session_id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let label = title
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty())
        .unwrap_or_else(|| host.name.clone());
    let info = SessionInfo::new(
        session_id.clone(),
        &host,
        label,
        "shell",
        session::STATUS_CONNECTING,
    );

    let app = state.app.clone();
    let id = session_id.clone();
    let hook_state = state.clone();
    let hook_id = session_id.clone();
    let hook = move |status: &str, message: &str| {
        session::set_status(&hook_state, &hook_id, status, message);
    };

    let handle = blocking(move || Ok(svc::start_shell(app, id, target, cols.max(20), rows.max(5), hook)))
        .await?;

    state.shells.lock().unwrap().insert(session_id.clone(), handle);
    session::register(&state, info.clone());
    Ok(info)
}

#[tauri::command]
pub fn shell_write(
    state: State<'_, Arc<AppState>>,
    session_id: String,
    data: String,
) -> Result<(), String> {
    use base64::Engine;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data.as_bytes())
        .map_err(|e| e.to_string())?;
    let shells = state.shells.lock().unwrap();
    let handle = shells.get(&session_id).ok_or("会话不存在")?;
    handle
        .tx
        .send(svc::ShellCmd::Input(bytes))
        .map_err(|_| "会话已关闭".to_string())
}

#[tauri::command]
pub fn shell_resize(
    state: State<'_, Arc<AppState>>,
    session_id: String,
    cols: u32,
    rows: u32,
) -> Result<(), String> {
    let shells = state.shells.lock().unwrap();
    if let Some(handle) = shells.get(&session_id) {
        let _ = handle.tx.send(svc::ShellCmd::Resize(cols, rows));
    }
    Ok(())
}

#[tauri::command]
pub fn shell_close(state: State<'_, Arc<AppState>>, session_id: String) -> Result<(), String> {
    session::close(&local_state(&state), &session_id);
    Ok(())
}

#[tauri::command]
pub fn session_list(state: State<'_, Arc<AppState>>) -> Vec<SessionInfo> {
    session::list(&local_state(&state))
}

#[tauri::command]
pub fn session_rename(
    state: State<'_, Arc<AppState>>,
    session_id: String,
    title: String,
) -> Result<SessionInfo, String> {
    let title = title.trim();
    if title.is_empty() {
        return Err("标题不能为空".to_string());
    }
    let state = local_state(&state);
    let mut sessions = state.sessions.lock().unwrap();
    let info = sessions
        .iter_mut()
        .find(|s| s.id == session_id)
        .ok_or_else(|| "会话不存在".to_string())?;
    info.title = title.to_string();
    Ok(info.clone())
}

// ------------------------------------------------------------------ 命令

#[tauri::command]
pub async fn exec_command(
    state: State<'_, Arc<AppState>>,
    host_id: String,
    command: String,
    timeout_ms: Option<u64>,
) -> Result<Value, String> {
    let state = local_state(&state);
    let target = target_for(&state, &host_id)?;
    let timeout = timeout_ms.unwrap_or_else(|| state.settings.lock().unwrap().exec_timeout_ms);
    blocking(move || {
        svc::exec(&target, &command, timeout, 1024 * 1024)
            .map(|r| json!(r))
            .map_err(|e| e.to_string())
    })
    .await
}

// ------------------------------------------------------------------ SFTP

async fn ensure_sftp(state: &Arc<AppState>, host_id: &str) -> Result<svc::SftpHandle, String> {
    if let Some(h) = state.sftps.lock().unwrap().get(host_id).cloned() {
        return Ok(h);
    }
    let target = target_for(state, host_id)?;
    let created = blocking(move || svc::start_sftp(target).map_err(|e| e.to_string())).await?;
    state
        .sftps
        .lock()
        .unwrap()
        .insert(host_id.to_string(), created.clone());
    Ok(created)
}

async fn sftp_call(state: &Arc<AppState>, host_id: &str, op: SftpOp) -> Result<Value, String> {
    let handle = ensure_sftp(state, host_id).await?;
    let (tx, rx) = std::sync::mpsc::channel();
    handle
        .tx
        .send((op, tx))
        .map_err(|_| "SFTP 会话已关闭".to_string())?;
    blocking(move || {
        rx.recv()
            .map_err(|_| "SFTP 无响应".to_string())?
            .map_err(|e| e.to_string())
    })
    .await
}

#[tauri::command]
pub async fn sftp_list(
    state: State<'_, Arc<AppState>>,
    host_id: String,
    path: String,
) -> Result<Value, String> {
    let state = local_state(&state);
    sftp_call(&state, &host_id, SftpOp::List(path)).await
}

#[tauri::command]
pub async fn sftp_read(
    state: State<'_, Arc<AppState>>,
    host_id: String,
    path: String,
) -> Result<Value, String> {
    let state = local_state(&state);
    sftp_call(&state, &host_id, SftpOp::Read(path)).await
}

#[tauri::command]
pub async fn sftp_write(
    state: State<'_, Arc<AppState>>,
    host_id: String,
    path: String,
    content: String,
) -> Result<Value, String> {
    let state = local_state(&state);
    sftp_call(&state, &host_id, SftpOp::Write(path, content.into_bytes())).await
}

#[tauri::command]
pub async fn sftp_mkdir(
    state: State<'_, Arc<AppState>>,
    host_id: String,
    path: String,
) -> Result<Value, String> {
    let state = local_state(&state);
    sftp_call(&state, &host_id, SftpOp::Mkdir(path)).await
}

#[tauri::command]
pub async fn sftp_remove(
    state: State<'_, Arc<AppState>>,
    host_id: String,
    path: String,
    recursive: bool,
) -> Result<Value, String> {
    let state = local_state(&state);
    sftp_call(&state, &host_id, SftpOp::Remove(path, recursive)).await
}

#[tauri::command]
pub async fn sftp_upload(
    state: State<'_, Arc<AppState>>,
    host_id: String,
    local_path: String,
    remote_path: String,
) -> Result<Value, String> {
    let state = local_state(&state);
    sftp_call(&state, &host_id, SftpOp::Upload(local_path, remote_path)).await
}

#[tauri::command]
pub async fn sftp_download(
    state: State<'_, Arc<AppState>>,
    host_id: String,
    remote_path: String,
    local_path: String,
) -> Result<Value, String> {
    let state = local_state(&state);
    sftp_call(&state, &host_id, SftpOp::Download(remote_path, local_path)).await
}

#[tauri::command]
pub fn sftp_close(state: State<'_, Arc<AppState>>, host_id: String) {
    state.sftps.lock().unwrap().remove(&host_id);
}

// ------------------------------------------------------------------ 隧道

#[tauri::command]
pub async fn tunnel_start(
    state: State<'_, Arc<AppState>>,
    host_id: String,
    local_port: u16,
    remote_host: String,
    remote_port: u16,
) -> Result<TunnelInfo, String> {
    let state = local_state(&state);
    let target = target_for(&state, &host_id)?;
    let remote = if remote_host.trim().is_empty() {
        "127.0.0.1".to_string()
    } else {
        remote_host
    };
    let rh = remote.clone();
    let (handle, actual) = blocking(move || {
        svc::start_tunnel(target, local_port, rh, remote_port).map_err(|e| e.to_string())
    })
    .await?;
    let info = TunnelInfo {
        id: uuid::Uuid::new_v4().to_string(),
        host_id: host_id.clone(),
        bind_addr: format!("127.0.0.1:{actual}"),
        target_host: remote,
        target_port: remote_port,
    };
    state
        .tunnels
        .lock()
        .unwrap()
        .insert(info.id.clone(), (info.clone(), handle));
    Ok(info)
}

#[tauri::command]
pub fn tunnel_stop(state: State<'_, Arc<AppState>>, tunnel_id: String) -> Result<(), String> {
    match state.tunnels.lock().unwrap().remove(&tunnel_id) {
        Some((_, handle)) => {
            handle.stop();
            Ok(())
        }
        None => Err(format!("未找到隧道 {tunnel_id}")),
    }
}

#[tauri::command]
pub fn tunnel_list(state: State<'_, Arc<AppState>>) -> Vec<TunnelInfo> {
    state
        .tunnels
        .lock()
        .unwrap()
        .values()
        .map(|(info, _)| info.clone())
        .collect()
}

// ------------------------------------------------------------------ 历史命令

const HISTORY_LIMIT: usize = 500;

#[tauri::command]
pub fn history_list(state: State<'_, Arc<AppState>>) -> Vec<HistoryEntry> {
    state.history.lock().unwrap().clone()
}

/// 追加历史。与上一条完全相同时只更新时间，避免重复刷屏。
#[tauri::command]
pub fn history_push(
    state: State<'_, Arc<AppState>>,
    command: String,
    host_id: Option<String>,
    host_name: Option<String>,
    source: Option<String>,
    exit_code: Option<i32>,
) -> Result<Vec<HistoryEntry>, String> {
    let command = command.trim().to_string();
    if command.is_empty() {
        return Ok(state.history.lock().unwrap().clone());
    }
    let now = chrono::Utc::now().timestamp_millis();
    let host = host_id.unwrap_or_default();
    let source = source.unwrap_or_else(|| "exec".to_string());
    let mut history = state.history.lock().unwrap();

    let same_as_last = history
        .first()
        .map(|f| f.command == command && f.host_id == host)
        .unwrap_or(false);

    if same_as_last {
        if let Some(first) = history.first_mut() {
            first.at = now;
            first.exit_code = exit_code;
            first.source = source;
        }
    } else {
        history.insert(
            0,
            HistoryEntry {
                id: uuid::Uuid::new_v4().to_string(),
                command,
                host_id: host,
                host_name: host_name.unwrap_or_default(),
                source,
                exit_code,
                at: now,
            },
        );
        history.truncate(HISTORY_LIMIT);
    }

    let snapshot = history.clone();
    drop(history);
    store::save_history(&snapshot).map_err(|e| e.to_string())?;
    Ok(snapshot)
}

#[tauri::command]
pub fn history_remove(state: State<'_, Arc<AppState>>, id: String) -> Result<Vec<HistoryEntry>, String> {
    let mut history = state.history.lock().unwrap();
    history.retain(|h| h.id != id);
    let snapshot = history.clone();
    drop(history);
    store::save_history(&snapshot).map_err(|e| e.to_string())?;
    Ok(snapshot)
}

#[tauri::command]
pub fn history_clear(state: State<'_, Arc<AppState>>) -> Result<(), String> {
    state.history.lock().unwrap().clear();
    store::save_history(&[]).map_err(|e| e.to_string())
}

// ------------------------------------------------------------------ 常用命令

#[tauri::command]
pub fn snippet_list(state: State<'_, Arc<AppState>>) -> Vec<Snippet> {
    state.snippets.lock().unwrap().clone()
}

#[tauri::command]
pub fn snippet_save(state: State<'_, Arc<AppState>>, mut snippet: Snippet) -> Result<Snippet, String> {
    snippet.name = snippet.name.trim().to_string();
    snippet.command = snippet.command.trim().to_string();
    if snippet.command.is_empty() {
        return Err("命令内容不能为空".to_string());
    }
    if snippet.name.is_empty() {
        snippet.name = snippet.command.chars().take(24).collect();
    }
    let now = chrono::Utc::now().timestamp_millis();
    let mut snippets = state.snippets.lock().unwrap();
    if snippet.id.trim().is_empty() {
        snippet.id = uuid::Uuid::new_v4().to_string();
        snippet.created_at = now;
        snippets.push(snippet.clone());
    } else {
        match snippets.iter_mut().find(|s| s.id == snippet.id) {
            Some(existing) => {
                snippet.created_at = existing.created_at;
                snippet.uses = existing.uses;
                snippet.last_used_at = existing.last_used_at;
                *existing = snippet.clone();
            }
            None => {
                snippet.created_at = now;
                snippets.push(snippet.clone());
            }
        }
    }
    let snapshot = snippets.clone();
    drop(snippets);
    store::save_snippets(&snapshot).map_err(|e| e.to_string())?;
    Ok(snippet)
}

#[tauri::command]
pub fn snippet_delete(state: State<'_, Arc<AppState>>, id: String) -> Result<Vec<Snippet>, String> {
    let mut snippets = state.snippets.lock().unwrap();
    snippets.retain(|s| s.id != id);
    let snapshot = snippets.clone();
    drop(snippets);
    store::save_snippets(&snapshot).map_err(|e| e.to_string())?;
    Ok(snapshot)
}

/// 使用计数 +1，用于「常用」排序
#[tauri::command]
pub fn snippet_touch(state: State<'_, Arc<AppState>>, id: String) -> Result<Vec<Snippet>, String> {
    let mut snippets = state.snippets.lock().unwrap();
    if let Some(s) = snippets.iter_mut().find(|s| s.id == id) {
        s.uses += 1;
        s.last_used_at = chrono::Utc::now().timestamp_millis();
    }
    let snapshot = snippets.clone();
    drop(snippets);
    store::save_snippets(&snapshot).map_err(|e| e.to_string())?;
    Ok(snapshot)
}

// ------------------------------------------------------------------ 界面状态

#[tauri::command]
pub fn ui_get(state: State<'_, Arc<AppState>>) -> Value {
    state.ui.lock().unwrap().clone()
}

#[tauri::command]
pub fn ui_save(state: State<'_, Arc<AppState>>, ui: Value) -> Result<(), String> {
    store::save_ui(&ui).map_err(|e| e.to_string())?;
    *state.ui.lock().unwrap() = ui;
    Ok(())
}

// ------------------------------------------------------------------ MCP

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpStatus {
    pub enabled: bool,
    pub port: u16,
    pub token: String,
    pub url: String,
}

fn status_of(state: &Arc<AppState>) -> McpStatus {
    let settings = state.settings.lock().unwrap().clone();
    let running = state.mcp.lock().unwrap().is_some();
    let port = state
        .mcp
        .lock()
        .unwrap()
        .as_ref()
        .map(|h| h.port)
        .unwrap_or(settings.mcp.port);
    McpStatus {
        enabled: running,
        port,
        token: settings.mcp.token.clone(),
        url: format!("http://127.0.0.1:{port}/mcp"),
    }
}

#[tauri::command]
pub fn mcp_status(state: State<'_, Arc<AppState>>) -> McpStatus {
    status_of(&local_state(&state))
}

#[tauri::command]
pub async fn mcp_start(state: State<'_, Arc<AppState>>) -> Result<McpStatus, String> {
    let state = local_state(&state);
    if state.mcp.lock().unwrap().is_some() {
        return Ok(status_of(&state));
    }

    let (port, token) = {
        let mut settings = state.settings.lock().unwrap().clone();
        if settings.mcp.token.trim().is_empty() {
            settings.mcp.token = random_token();
        }
        (settings.mcp.port, settings.mcp.token.clone())
    };

    let handle = mcp::start(state.clone(), port)?;
    let bound = handle.port;

    let mut settings = state.settings.lock().unwrap().clone();
    settings.mcp.enabled = true;
    settings.mcp.port = bound;
    settings.mcp.token = token.clone();
    store::save_settings(&settings).ok();
    *state.settings.lock().unwrap() = settings;
    *state.mcp.lock().unwrap() = Some(handle);

    Ok(McpStatus {
        enabled: true,
        port: bound,
        token,
        url: format!("http://127.0.0.1:{bound}/mcp"),
    })
}

#[tauri::command]
pub fn mcp_stop(state: State<'_, Arc<AppState>>) -> Result<(), String> {
    let handle = state.mcp.lock().unwrap().take();
    if let Some(h) = handle {
        h.stop();
    }
    let mut settings = state.settings.lock().unwrap().clone();
    settings.mcp.enabled = false;
    store::save_settings(&settings).ok();
    *state.settings.lock().unwrap() = settings;
    Ok(())
}

#[tauri::command]
pub fn mcp_config(state: State<'_, Arc<AppState>>) -> String {
    let settings = state.settings.lock().unwrap().clone();
    let port = state
        .mcp
        .lock()
        .unwrap()
        .as_ref()
        .map(|h| h.port)
        .unwrap_or(settings.mcp.port);
    serde_json::to_string_pretty(&json!({
        "$schema": "https://opencode.ai/config.json",
        "mcp": {
            "ssh": {
                "type": "remote",
                "url": format!("http://127.0.0.1:{port}/mcp"),
                "headers": { "Authorization": format!("Bearer {}", settings.mcp.token) },
                "oauth": false,
                "enabled": true,
                "timeout": 120000
            }
        }
    }))
    .unwrap_or_default()
}

#[tauri::command]
pub fn mcp_confirm(state: State<'_, Arc<AppState>>, id: String, allow: bool) -> Result<(), String> {
    if let Some(tx) = state.pending.lock().unwrap().remove(&id) {
        let _ = tx.send(allow);
        Ok(())
    } else {
        Err("确认请求已失效".to_string())
    }
}

// ------------------------------------------------------------------ 杂项

#[tauri::command]
pub fn app_info(state: State<'_, Arc<AppState>>) -> Value {
    json!({
        "version": env!("CARGO_PKG_VERSION"),
        "dataDir": paths::data_dir().to_string_lossy(),
        "logPath": paths::log_path().to_string_lossy(),
        "writePolicy": state.settings.lock().unwrap().write_policy,
    })
}

pub fn random_token() -> String {
    use rand::Rng;
    let mut rng = rand::thread_rng();
    let bytes: [u8; 16] = rng.gen();
    hex::encode(bytes)
}
