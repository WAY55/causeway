use std::sync::Arc;

use axum::extract::State as AxumState;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use serde_json::{json, Value};

use crate::mcp::protocol::{self, RpcRequest};
use crate::mcp::tools;
use crate::state::AppState;
use crate::{log_info, log_warn};

fn authorized(state: &Arc<AppState>, headers: &HeaderMap) -> bool {
    let expected = state.settings.lock().unwrap().mcp.token.clone();
    if expected.is_empty() {
        return false;
    }
    match headers.get("authorization").and_then(|v| v.to_str().ok()) {
        Some(v) => v.trim() == format!("Bearer {expected}"),
        None => false,
    }
}

fn json_response(payload: Value, session_id: Option<String>) -> Response {
    let body = Json(payload).into_response();
    match session_id {
        Some(id) => {
            let mut res = body;
            if let Ok(value) = axum::http::HeaderValue::from_str(&id) {
                res.headers_mut()
                    .insert(axum::http::header::HeaderName::from_static("mcp-session-id"), value);
            }
            res
        }
        None => body,
    }
}

async fn handle(
    AxumState(state): AxumState<Arc<AppState>>,
    headers: HeaderMap,
    body: String,
) -> Response {
    if !authorized(&state, &headers) {
        log_warn!("MCP 请求鉴权失败");
        return (StatusCode::UNAUTHORIZED, "invalid token").into_response();
    }

    // 仅接受本机来源，拒绝浏览器跨站访问
    if let Some(origin) = headers.get("origin").and_then(|v| v.to_str().ok()) {
        if !(origin.starts_with("http://127.0.0.1") || origin.starts_with("http://localhost")) {
            return (StatusCode::FORBIDDEN, "origin not allowed").into_response();
        }
    }

    let req: RpcRequest = match serde_json::from_str(&body) {
        Ok(v) => v,
        Err(e) => {
            return json_response(
                protocol::error(Value::Null, -32700, &format!("JSON 解析失败: {e}")),
                None,
            )
        }
    };

    // 通知类消息（无 id）只需 202
    if req.id.is_none() {
        return (StatusCode::ACCEPTED, "").into_response();
    }
    let id = req.id.clone().unwrap_or(Value::Null);

    let outcome: Result<Value, String> = match req.method.as_str() {
        "initialize" => Ok(protocol::initialize_result()),
        "ping" => Ok(json!({})),
        "tools/list" => Ok(json!({ "tools": tools::tool_defs() })),
        "tools/call" => {
            let name = req
                .params
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let args = req
                .params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));
            log_info!("MCP 调用 {name}");
            match tools::dispatch(&state, &name, &args).await {
                Ok(v) => Ok(protocol::tool_ok(v)),
                Err(e) => Ok(protocol::tool_err(&e)),
            }
        }
        other => Err(format!("未知方法 {other}")),
    };

    let payload = match outcome {
        Ok(v) => protocol::ok(id, v),
        Err(e) => protocol::error(id, -32601, &e),
    };
    // 无状态：不校验客户端带来的会话号，每次换发新的
    json_response(payload, Some(uuid::Uuid::new_v4().to_string()))
}

pub struct ServerHandle {
    stop: tokio::sync::oneshot::Sender<()>,
    pub port: u16,
}

impl ServerHandle {
    pub fn stop(self) {
        let _ = self.stop.send(());
    }
}

pub fn start(state: Arc<AppState>, port: u16) -> Result<ServerHandle, String> {
    let std_listener = std::net::TcpListener::bind(("127.0.0.1", port))
        .map_err(|e| format!("绑定 127.0.0.1:{port} 失败: {e}"))?;
    std_listener
        .set_nonblocking(true)
        .map_err(|e| e.to_string())?;
    let actual_port = std_listener.local_addr().map_err(|e| e.to_string())?.port();

    let (tx, rx) = tokio::sync::oneshot::channel::<()>();

    tauri::async_runtime::spawn(async move {
        let listener = match tokio::net::TcpListener::from_std(std_listener) {
            Ok(l) => l,
            Err(e) => {
                log_warn!("MCP 监听失败: {e}");
                return;
            }
        };
        let app = Router::new()
            .route("/mcp", post(handle))
            .with_state(state);
        let server = axum::serve(listener, app).with_graceful_shutdown(async move {
            let _ = rx.await;
        });
        if let Err(e) = server.await {
            log_warn!("MCP 服务退出: {e}");
        }
    });

    log_info!("MCP 服务已监听 http://127.0.0.1:{actual_port}/mcp");
    Ok(ServerHandle {
        stop: tx,
        port: actual_port,
    })
}
