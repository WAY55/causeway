//! 会话状态机：连接中 → 已连接 → 已断开。
//!
//! 会话 id 与主机 id 解耦，同一主机可以同时存在多个终端会话；
//! 状态变更同时写回 `AppState::sessions` 并向前端广播 `session:status`，
//! 保证窗格、标签页与状态栏读到的是一份数据。

use std::sync::Arc;

use serde_json::json;
use tauri::Emitter;

use crate::model::SessionInfo;
use crate::ssh::svc::ShellCmd;
use crate::state::AppState;

pub const STATUS_CONNECTING: &str = "connecting";
pub const STATUS_OPEN: &str = "open";

/// 更新单个会话状态并向窗口广播。
pub fn set_status(state: &Arc<AppState>, session_id: &str, status: &str, message: &str) {
    let info = {
        let mut sessions = state.sessions.lock().unwrap();
        match sessions.iter_mut().find(|s| s.id == session_id) {
            Some(s) => {
                s.status = status.to_string();
                s.message = message.to_string();
                Some(s.clone())
            }
            None => None,
        }
    };
    if let Some(info) = info {
        let _ = state.app.emit(
            "session:status",
            json!({
                "sessionId": session_id,
                "status": status,
                "message": message,
                "session": info,
            }),
        );
    }
}

/// 登记一个新会话（状态为 connecting）。
pub fn register(state: &Arc<AppState>, info: SessionInfo) {
    let mut sessions = state.sessions.lock().unwrap();
    sessions.retain(|s| s.id != info.id);
    sessions.push(info);
}

pub fn list(state: &Arc<AppState>) -> Vec<SessionInfo> {
    state.sessions.lock().unwrap().clone()
}

/// 关闭一个会话：先从注册表摘除，再通知终端线程退出。
///
/// 会话可能同时挂在多个窗口的标签栏里（标签拖出成独立窗口后两边都认识它），
/// 所以这里要广播 `session:gone`：主动关闭的那一侧已经自己移除了标签，
/// 其余窗口收到后把幽灵标签收掉。没有删掉记录就不算关闭，避免重复广播。
pub fn close(state: &Arc<AppState>, session_id: &str) {
    if let Some(handle) = state.shells.lock().unwrap().remove(session_id) {
        let _ = handle.tx.send(ShellCmd::Close);
    }
    let removed = {
        let mut sessions = state.sessions.lock().unwrap();
        let before = sessions.len();
        sessions.retain(|s| s.id != session_id);
        before != sessions.len()
    };
    if removed {
        let _ = state
            .app
            .emit("session:gone", json!({ "sessionId": session_id }));
    }
}

/// 关闭某主机的全部会话（删除主机时使用）。
pub fn close_host(state: &Arc<AppState>, host_id: &str) {
    let ids: Vec<String> = state
        .sessions
        .lock()
        .unwrap()
        .iter()
        .filter(|s| s.host_id == host_id)
        .map(|s| s.id.clone())
        .collect();
    for id in ids {
        close(state, &id);
    }
}

/// 只关闭 MCP 自己登记的探测会话（kind = "session"）。
///
/// 用户终端是 kind = "shell"，不能跟着一起关——AI 喊一句 disconnect
/// 不该把人家正在跑的终端踢掉。返回关闭的条数。
pub fn close_probe_sessions(state: &Arc<AppState>, host_id: &str) -> usize {
    let ids: Vec<String> = state
        .sessions
        .lock()
        .unwrap()
        .iter()
        .filter(|s| s.host_id == host_id && s.kind == "session")
        .map(|s| s.id.clone())
        .collect();
    let count = ids.len();
    for id in ids {
        close(state, &id);
    }
    count
}
