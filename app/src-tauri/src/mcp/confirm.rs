use std::sync::Arc;
use std::time::Duration;

use serde_json::json;
use tauri::Emitter;

use crate::perm::{decide, Decision, PermissionLevel, Risk};
use crate::state::AppState;
use crate::{log_info, log_warn};

/// 写操作闸门。
///
/// `level` 由调用方按「主机 → 分组 → 全局」解析好传进来（见 `perm::Permissions::resolve`），
/// 这里只做三档判定：allowAll 放行；askAll 一律确认；askBlacklist 看风险归类。
/// 需要确认时在窗口内弹框，用户不处理则 120 秒后自动拒绝（fail-closed）。
pub async fn gate(
    state: &Arc<AppState>,
    level: PermissionLevel,
    tool: &str,
    summary: &str,
    risk: Risk<'_>,
) -> Result<(), String> {
    let blacklist = state.settings.lock().unwrap().permissions.blacklist.clone();
    match decide(level, risk, &blacklist) {
        Decision::Allow => Ok(()),
        Decision::Ask => {
            log_info!("MCP {} 需审批（{}）：{}", tool, level.as_str(), summary);
            let id = uuid::Uuid::new_v4().to_string();
            let (tx, rx) = tokio::sync::oneshot::channel::<bool>();
            state.pending.lock().unwrap().insert(id.clone(), tx);
            let _ = state.app.emit(
                "mcp:confirm",
                json!({
                    "id": id,
                    "tool": tool,
                    "summary": summary,
                    "level": level.as_str(),
                }),
            );
            match tokio::time::timeout(Duration::from_secs(120), rx).await {
                Ok(Ok(true)) => Ok(()),
                Ok(Ok(false)) => Err("操作已被用户拒绝".to_string()),
                Ok(Err(_)) => Err("确认通道已关闭".to_string()),
                Err(_) => {
                    state.pending.lock().unwrap().remove(&id);
                    log_warn!("MCP {} 等待确认超时，已自动拒绝", tool);
                    Err("等待确认超时，已自动拒绝".to_string())
                }
            }
        }
    }
}
