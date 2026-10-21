use std::sync::Arc;
use std::time::Duration;

use serde_json::json;
use tauri::Emitter;

use crate::model::WritePolicy;
use crate::state::AppState;

/// 写操作闸门：政策 allow 直接放行，deny 直接拒绝，
/// confirm 则在窗口内弹确认框并等待用户决定（超时自动拒绝）。
pub async fn gate(state: &Arc<AppState>, tool: &str, summary: &str) -> Result<(), String> {
    let policy = state.settings.lock().unwrap().write_policy;
    match policy {
        WritePolicy::Allow => Ok(()),
        WritePolicy::Deny => Err("当前写策略为 deny，已拒绝该操作".to_string()),
        WritePolicy::Confirm => {
            let id = uuid::Uuid::new_v4().to_string();
            let (tx, rx) = tokio::sync::oneshot::channel::<bool>();
            state.pending.lock().unwrap().insert(id.clone(), tx);
            let _ = state.app.emit(
                "mcp:confirm",
                json!({ "id": id, "tool": tool, "summary": summary }),
            );
            match tokio::time::timeout(Duration::from_secs(120), rx).await {
                Ok(Ok(true)) => Ok(()),
                Ok(Ok(false)) => Err("操作已被用户拒绝".to_string()),
                Ok(Err(_)) => Err("确认通道已关闭".to_string()),
                Err(_) => {
                    state.pending.lock().unwrap().remove(&id);
                    Err("等待确认超时，已自动拒绝".to_string())
                }
            }
        }
    }
}
