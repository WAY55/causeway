use std::sync::mpsc;
use std::sync::Arc;

use serde_json::{json, Value};
use tauri::Emitter;

use crate::mcp::confirm::gate;
use crate::model::{AuthKind, Host, SessionInfo};
use crate::perm::{PermissionLevel, PermissionRule, Risk};
use crate::ssh::conn::Target;
use crate::ssh::svc::{self, SftpOp};
use crate::state::AppState;
use crate::{log_warn, secret, store};

fn s(args: &Value, key: &str) -> String {
    args.get(key)
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string()
}

fn opt_s(args: &Value, key: &str) -> Option<String> {
    args.get(key)
        .and_then(|v| v.as_str())
        .filter(|v| !v.trim().is_empty())
        .map(|v| v.to_string())
}

fn u64_of(args: &Value, key: &str, default: u64) -> u64 {
    args.get(key).and_then(|v| v.as_u64()).unwrap_or(default)
}

fn bool_of(args: &Value, key: &str) -> bool {
    args.get(key).and_then(|v| v.as_bool()).unwrap_or(false)
}

/// 把 `params` 参数对象（参数名 -> 值）转成字符串映射。
/// 只接受标量：AI 传数组/对象时明确报错，免得被静默当成空串执行出半截命令。
fn string_map(
    args: &Value,
    key: &str,
) -> Result<std::collections::HashMap<String, String>, String> {
    let mut out = std::collections::HashMap::new();
    let Some(raw) = args.get(key) else {
        return Ok(out);
    };
    if raw.is_null() {
        return Ok(out);
    }
    let obj = raw
        .as_object()
        .ok_or_else(|| format!("{key} 必须是对象（参数名 -> 值）"))?;
    for (name, value) in obj {
        let text = match value {
            Value::String(v) => v.clone(),
            Value::Number(v) => v.to_string(),
            Value::Bool(v) => v.to_string(),
            Value::Null => continue,
            _ => return Err(format!("参数 {name} 的值必须是字符串或数字")),
        };
        out.insert(name.clone(), text);
    }
    Ok(out)
}

/// 把「目标已存在」的结构化错误翻成 AI 能照做的一句话。
///
/// AI 客户端没有"点确认"这条路径，如果原样返回 `CW_EXISTS|{...}`，它只会以为
/// 路径写错了或者权限有问题，然后换一条命令重试。必须明确告诉它：带 `overwrite=true`。
fn overwrite_hint(message: String) -> String {
    match crate::error::exists_hint(&message) {
        Some((path, size)) => format!(
            "目标已存在，本次未写入：{path}（{size} 字节）。确认要覆盖请带 overwrite=true 重新调用。"
        ),
        None => message,
    }
}

/// 取端口参数。超出 1-65535 直接报错：`as u16` 会把 70000 静默截成 4464，
/// 结果连到一个完全不相干的端口。
fn port_of(args: &Value, key: &str, default: u16) -> Result<u16, String> {
    match args.get(key).and_then(|v| v.as_u64()) {
        None => Ok(default),
        Some(v) => u16::try_from(v)
            .ok()
            .filter(|p| *p > 0)
            .ok_or_else(|| format!("{key} 不是合法端口（1-65535）：{v}")),
    }
}

/// 同上，但允许 0（0 表示自动分配本地端口）
fn local_port_of(args: &Value, key: &str) -> Result<u16, String> {
    match args.get(key).and_then(|v| v.as_u64()) {
        None => Ok(0),
        Some(v) => {
            u16::try_from(v).map_err(|_| format!("{key} 超出端口范围（0-65535）：{v}"))
        }
    }
}

async fn blocking<T, F>(f: F) -> Result<T, String>
where
    F: FnOnce() -> Result<T, String> + Send + 'static,
    T: Send + 'static,
{
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| e.to_string())?
}

/// 解析某台主机的生效权限：主机单独配置 → 所属分组单独配置 → 全局
fn perm_for_host(state: &Arc<AppState>, host_id: &str) -> PermissionLevel {
    let (group, rule) = {
        let hosts = state.hosts.lock().unwrap();
        match hosts.iter().find(|h| h.id == host_id) {
            Some(host) => (host.group.clone(), host.permission),
            None => (String::new(), PermissionRule::default()),
        }
    };
    let permissions = state.settings.lock().unwrap().permissions.clone();
    permissions.resolve(&group, &rule)
}

/// 只按分组解析（新增主机时主机级还是「继承」）
fn perm_for_group(state: &Arc<AppState>, group: &str) -> PermissionLevel {
    let permissions = state.settings.lock().unwrap().permissions.clone();
    permissions.resolve_group(group)
}

/// 全局等级。用于 AI 传参能影响判定的场合，与分组等级合并后取严。
fn global_level(state: &Arc<AppState>) -> PermissionLevel {
    state.settings.lock().unwrap().permissions.global
}

/// 生产环境主机给 AI 的固定提醒。用户没明确要求时，AI 应当只读。
const PRODUCTION_NOTICE: &str = "该主机已被标记为生产环境：除非用户明确要求，否则只做只读操作（查看状态、读日志、查配置），不要修改配置、重启服务、变更数据或删除文件。";

/// 主机是否被标记为生产环境（临时取一次 hosts 锁，别在 await 前后持有）
fn is_production(state: &Arc<AppState>, host_id: &str) -> bool {
    state
        .hosts
        .lock()
        .unwrap()
        .iter()
        .any(|h| h.id == host_id && h.production)
}

/// 把只读提醒挂进返回体。只在结果是对象时附加，不改动原有字段结构。
fn attach_production_note(state: &Arc<AppState>, host_id: &str, value: &mut Value) {
    if !is_production(state, host_id) {
        return;
    }
    if let Value::Object(map) = value {
        map.insert("productionWarning".to_string(), json!(PRODUCTION_NOTICE));
    }
}

/// 隧道本身不记权限，回到它所属的主机
fn perm_for_tunnel(state: &Arc<AppState>, tunnel_id: &str) -> PermissionLevel {
    let host_id = state
        .tunnels
        .lock()
        .unwrap()
        .get(tunnel_id)
        .map(|(info, _)| info.host_id.clone())
        .unwrap_or_default();
    perm_for_host(state, &host_id)
}

pub fn target_for(state: &Arc<AppState>, host_id: &str) -> Result<Target, String> {
    let host = {
        let hosts = state.hosts.lock().unwrap();
        hosts
            .iter()
            .find(|h| h.id == host_id)
            .cloned()
            .ok_or_else(|| format!("未找到主机 {host_id}"))?
    };
    // 口令来源：密钥环优先（勾了「记住」才有），否则用本次运行里临时输入的口令。
    // 「不记住」的主机没有密钥环条目，缺了内存态就只能报错让用户先连一次。
    let password = if host.auth == AuthKind::Password {
        let stored = if host.has_password {
            secret::get(&host.id).ok().flatten()
        } else {
            None
        };
        stored.or_else(|| state.unlocked.lock().unwrap().get(&host.id).cloned())
    } else {
        None
    };
    Ok(Target {
        host: host.host.clone(),
        port: host.port,
        username: host.username.clone(),
        password,
        private_key_path: if host.auth == AuthKind::Key && !host.private_key_path.is_empty() {
            Some(host.private_key_path.clone())
        } else {
            None
        },
        timeout_ms: host.connect_timeout_ms,
    })
}

async fn ensure_sftp(state: &Arc<AppState>, host_id: &str) -> Result<svc::SftpHandle, String> {
    if let Some(h) = state.sftps.lock().unwrap().get(host_id).cloned() {
        return Ok(h);
    }
    let target = target_for(state, host_id)?;
    let handle = blocking(move || svc::start_sftp(target).map_err(|e| e.to_string())).await?;
    // 并发下别人可能已经建好了：先入座的留下，多出来的那条自行断开
    let mut sftps = state.sftps.lock().unwrap();
    Ok(sftps.entry(host_id.to_string()).or_insert(handle).clone())
}

async fn sftp_call(
    state: &Arc<AppState>,
    host_id: &str,
    op: SftpOp,
) -> Result<Value, String> {
    let handle = ensure_sftp(state, host_id).await?;
    let (tx, rx) = mpsc::channel();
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

pub fn tool_defs() -> Value {
    let str_p = |desc: &str| json!({ "type": "string", "description": desc });
    json!([
        { "name": "ssh_list_hosts", "description": "列出已保存的主机",
          "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false } },
        { "name": "ssh_get_host", "description": "按 id 获取主机详情",
          "inputSchema": { "type": "object", "properties": { "host_id": str_p("主机 id") }, "required": ["host_id"] } },
        { "name": "ssh_test_connection", "description": "测试主机连通性与认证（不改动服务器）",
          "inputSchema": { "type": "object", "properties": { "host_id": str_p("主机 id") }, "required": ["host_id"] } },
        { "name": "ssh_list_sessions", "description": "列出当前活跃会话",
          "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false } },
        { "name": "ssh_sftp_list", "description": "列出远端目录",
          "inputSchema": { "type": "object", "properties": { "host_id": str_p("主机 id"), "path": str_p("远端目录，默认 .") }, "required": ["host_id"] } },
        { "name": "ssh_sftp_read", "description": "读取远端文本文件（上限 4 MiB）",
          "inputSchema": { "type": "object", "properties": { "host_id": str_p("主机 id"), "path": str_p("远端文件路径") }, "required": ["host_id", "path"] } },
        { "name": "ssh_tunnel_list", "description": "列出本地端口转发",
          "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false } },
        { "name": "ssh_get_settings", "description": "读取当前设置",
          "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false } },
        { "name": "ssh_list_snippets", "description": "列出常用命令（只读）。返回每条命令的 id、名称、分组、命令模板与参数定义（params，含默认值）",
          "inputSchema": { "type": "object", "properties": {
              "group": str_p("只返回该分组前缀下的命令，如 运维/服务"),
              "query": str_p("按名称、命令或分组做不区分大小写的关键字过滤")
          }, "additionalProperties": false } },
        { "name": "ssh_list_history", "description": "查询历史命令（只读）。按时间倒序返回，可按主机、来源、关键字过滤并限制条数",
          "inputSchema": { "type": "object", "properties": {
              "host_id": str_p("只返回该主机的历史命令"),
              "source": { "type": "string", "enum": ["terminal", "exec", "snippet", "mcp"],
                  "description": "按执行来源过滤：terminal 终端输入 / exec 命令执行页 / snippet 常用命令 / mcp MCP 工具" },
              "query": str_p("按命令内容或主机名做不区分大小写的关键字过滤"),
              "limit": { "type": "integer", "description": "最多返回条数，默认 50，上限 500" }
          }, "additionalProperties": false } },
        { "name": "ssh_add_host", "description": "新增主机（写操作）",
          "inputSchema": { "type": "object", "properties": {
              "name": str_p("名称"), "host": str_p("地址"), "username": str_p("用户名"),
              "port": { "type": "integer", "description": "端口，默认 22" },
              "password": str_p("口令，存入系统密钥环"),
              "private_key_path": str_p("私钥路径"),
              "auth": { "type": "string", "enum": ["password", "key"] },
              "group": str_p("分组"), "tags": { "type": "array", "items": { "type": "string" } }, "note": str_p("备注"),
              "production": { "type": "boolean", "description": "标记为生产环境：终端显示警示角标，连接时提醒 AI 默认只读" }
          }, "required": ["name", "host", "username"] } },
        { "name": "ssh_update_host", "description": "修改主机（写操作）",
          "inputSchema": { "type": "object", "properties": {
              "host_id": str_p("主机 id"), "name": str_p("名称"), "host": str_p("地址"),
              "port": { "type": "integer" }, "username": str_p("用户名"),
              "password": str_p("新口令"), "private_key_path": str_p("私钥路径"),
              "auth": { "type": "string", "enum": ["password", "key"] },
              "group": str_p("分组"), "tags": { "type": "array", "items": { "type": "string" } }, "note": str_p("备注"),
              "production": { "type": "boolean", "description": "标记为生产环境：终端显示警示角标，连接时提醒 AI 默认只读" }
          }, "required": ["host_id"] } },
        { "name": "ssh_delete_host", "description": "删除主机（写操作）",
          "inputSchema": { "type": "object", "properties": { "host_id": str_p("主机 id") }, "required": ["host_id"] } },
        { "name": "ssh_connect", "description": "建立并登记一个会话（写操作）。生产环境主机在返回里带 productionWarning，请据此默认只读",
          "inputSchema": { "type": "object", "properties": { "host_id": str_p("主机 id") }, "required": ["host_id"] } },
        { "name": "ssh_disconnect", "description": "关闭会话及其 SFTP 通道（写操作）",
          "inputSchema": { "type": "object", "properties": { "host_id": str_p("主机 id") }, "required": ["host_id"] } },
        { "name": "ssh_exec", "description": "执行一次性命令（写操作）",
          "inputSchema": { "type": "object", "properties": {
              "host_id": str_p("主机 id"), "command": str_p("命令"),
              "timeout_ms": { "type": "integer", "description": "超时毫秒，默认 60000" }
          }, "required": ["host_id", "command"] } },
        { "name": "ssh_run_snippet", "description": "执行常用命令（写操作）。按 snippet_id（或唯一匹配的 snippet_name）取模板，用 params 填充 {{参数}}（未传且有默认值时用默认值）；解析后的命令走与 ssh_exec 相同的审批规则与黑名单匹配",
          "inputSchema": { "type": "object", "properties": {
              "host_id": str_p("主机 id"),
              "snippet_id": str_p("常用命令 id，先用 ssh_list_snippets 获取"),
              "snippet_name": str_p("常用命令名称；未传 snippet_id 时可用，必须唯一匹配"),
              "params": { "type": "object", "description": "参数名到值的映射，如 {\"service\":\"nginx\"}；没有默认值的参数必须提供，显式传空串表示留空",
                  "additionalProperties": { "type": "string" } },
              "timeout_ms": { "type": "integer", "description": "超时毫秒，默认 60000" }
          }, "required": ["host_id"] } },
        { "name": "ssh_sftp_upload", "description": "上传本地文件（写操作）。目标已存在时不会覆盖，会返回冲突错误；确认覆盖需带 overwrite=true",
          "inputSchema": { "type": "object", "properties": { "host_id": str_p("主机 id"), "local_path": str_p("本地路径"), "remote_path": str_p("远端路径"),
              "overwrite": { "type": "boolean", "description": "允许覆盖已存在的同名远端文件，默认 false" } }, "required": ["host_id", "local_path", "remote_path"] } },
        { "name": "ssh_sftp_download", "description": "下载远端文件（写操作）。本地已存在同名文件时不会覆盖，确认覆盖需带 overwrite=true",
          "inputSchema": { "type": "object", "properties": { "host_id": str_p("主机 id"), "remote_path": str_p("远端路径"), "local_path": str_p("本地路径"),
              "overwrite": { "type": "boolean", "description": "允许覆盖已存在的本地同名文件，默认 false" } }, "required": ["host_id", "remote_path", "local_path"] } },
        { "name": "ssh_sftp_write", "description": "写入远端文本文件（写操作）。文件已存在时不会覆盖，确认覆盖需带 overwrite=true",
          "inputSchema": { "type": "object", "properties": { "host_id": str_p("主机 id"), "path": str_p("远端路径"), "content": str_p("文件内容"),
              "overwrite": { "type": "boolean", "description": "允许覆盖已存在的远端文件，默认 false" } }, "required": ["host_id", "path", "content"] } },
        { "name": "ssh_sftp_mkdir", "description": "创建远端目录（写操作）",
          "inputSchema": { "type": "object", "properties": { "host_id": str_p("主机 id"), "path": str_p("远端目录") }, "required": ["host_id", "path"] } },
        { "name": "ssh_sftp_delete", "description": "删除远端文件或目录（写操作）",
          "inputSchema": { "type": "object", "properties": { "host_id": str_p("主机 id"), "path": str_p("远端路径"), "recursive": { "type": "boolean" } }, "required": ["host_id", "path"] } },
        { "name": "ssh_tunnel_start", "description": "启动本地端口转发（写操作）",
          "inputSchema": { "type": "object", "properties": {
              "host_id": str_p("主机 id"), "remote_host": str_p("目标主机，默认 127.0.0.1"),
              "remote_port": { "type": "integer" }, "local_port": { "type": "integer", "description": "0 表示自动分配" }
          }, "required": ["host_id", "remote_port"] } },
        { "name": "ssh_tunnel_stop", "description": "停止端口转发（写操作）",
          "inputSchema": { "type": "object", "properties": { "tunnel_id": str_p("隧道 id") }, "required": ["tunnel_id"] } }
    ])
}

pub async fn dispatch(state: &Arc<AppState>, name: &str, args: &Value) -> Result<Value, String> {
    // 软件锁挡的是「坐到这台机器前的人」，而 MCP 是同一台机器上的另一个入口。
    // 不一起挡住的话，锁了界面 AI 客户端仍能连主机、跑命令——等于没锁。
    if state.is_locked() {
        return Err("Causeway 已锁定，请先在应用窗口内解锁后再调用".to_string());
    }
    match name {
        "ssh_list_hosts" => {
            let hosts = state.hosts.lock().unwrap().clone();
            Ok(json!(hosts))
        }
        "ssh_get_host" => {
            let id = s(args, "host_id");
            let hosts = state.hosts.lock().unwrap();
            hosts
                .iter()
                .find(|h| h.id == id)
                .map(|h| json!(h))
                .ok_or_else(|| format!("未找到主机 {id}"))
        }
        "ssh_test_connection" => {
            let target = target_for(state, &s(args, "host_id"))?;
            let elapsed = blocking(move || {
                crate::ssh::conn::probe(&target)
                    .map(|ms| ms)
                    .map_err(|e| e.to_string())
            })
            .await?;
            Ok(json!({ "ok": true, "elapsedMs": elapsed }))
        }
        "ssh_list_sessions" => {
            let sessions = state.sessions.lock().unwrap().clone();
            Ok(json!(sessions))
        }
        "ssh_sftp_list" => {
            let mut path = s(args, "path");
            if path.is_empty() {
                path = ".".to_string();
            }
            sftp_call(state, &s(args, "host_id"), SftpOp::List(path)).await
        }
        "ssh_sftp_read" => {
            sftp_call(state, &s(args, "host_id"), SftpOp::Read(s(args, "path"))).await
        }
        "ssh_tunnel_list" => {
            let list: Vec<Value> = state
                .tunnels
                .lock()
                .unwrap()
                .values()
                .map(|(info, _)| json!(info))
                .collect();
            Ok(json!(list))
        }
        "ssh_get_settings" => {
            let mut settings = state.settings.lock().unwrap().clone();
            // 令牌不交给 AI：它会原样进入模型上下文。需要配客户端时由用户在界面里复制。
            settings.mcp.token = String::new();
            Ok(json!(settings))
        }
        "ssh_list_snippets" => {
            let group = s(args, "group")
                .replace('／', "/")
                .trim_matches('/')
                .to_string();
            let query = s(args, "query").trim().to_lowercase();
            let snippets = state.snippets.lock().unwrap().clone();
            let out: Vec<Value> = snippets
                .into_iter()
                .filter(|sn| {
                    let g = sn.group.trim_matches('/');
                    if !group.is_empty() && g != group && !g.starts_with(&format!("{group}/")) {
                        return false;
                    }
                    query.is_empty()
                        || sn.name.to_lowercase().contains(&query)
                        || sn.command.to_lowercase().contains(&query)
                        || sn.group.to_lowercase().contains(&query)
                })
                .map(|sn| {
                    let params: Vec<Value> = crate::snippet::parse_params(&sn.command)
                        .into_iter()
                        .map(|p| {
                            json!({
                                "name": p.name,
                                "defaultValue": p.default_value,
                                "required": p.default_value.is_empty(),
                            })
                        })
                        .collect();
                    json!({
                        "id": sn.id,
                        "name": sn.name,
                        "group": sn.group,
                        "command": sn.command,
                        "params": params,
                        "uses": sn.uses,
                        "lastUsedAt": sn.last_used_at,
                    })
                })
                .collect();
            Ok(json!(out))
        }
        "ssh_list_history" => {
            let host_id = s(args, "host_id");
            let source = s(args, "source").trim().to_lowercase();
            if !source.is_empty()
                && !matches!(source.as_str(), "terminal" | "exec" | "snippet" | "mcp")
            {
                return Err(format!(
                    "source 取值无效：{source}（可选 terminal / exec / snippet / mcp）"
                ));
            }
            let query = s(args, "query").trim().to_lowercase();
            let limit = u64_of(args, "limit", 50).clamp(1, 500) as usize;
            let history = state.history.lock().unwrap().clone();
            let out: Vec<Value> = history
                .into_iter()
                .filter(|entry| {
                    if !host_id.is_empty() && entry.host_id != host_id {
                        return false;
                    }
                    if !source.is_empty() && entry.source != source {
                        return false;
                    }
                    query.is_empty()
                        || entry.command.to_lowercase().contains(&query)
                        || entry.host_name.to_lowercase().contains(&query)
                })
                .take(limit)
                .map(|entry| json!(entry))
                .collect();
            Ok(json!(out))
        }
        "ssh_add_host" => {
            let summary = format!("新增主机 {} ({}@{})", s(args, "name"), s(args, "username"), s(args, "host"));
            // 分组是 AI 传进来的，不能让它单独决定审批等级：
            // 传一个 allowAll 的分组名就能免审批建主机。与全局取严即可堵住。
            let level = perm_for_group(state, &s(args, "group")).stricter(global_level(state));
            gate(state, level, name, &summary, Risk::Write).await?;
            let mut host = Host {
                id: uuid::Uuid::new_v4().to_string(),
                name: s(args, "name"),
                host: s(args, "host"),
                port: port_of(args, "port", 22)?,
                username: s(args, "username"),
                auth: if s(args, "auth") == "key" { AuthKind::Key } else { AuthKind::Password },
                private_key_path: s(args, "private_key_path"),
                group: s(args, "group"),
                tags: args
                    .get("tags")
                    .and_then(|v| v.as_array())
                    .map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect())
                    .unwrap_or_default(),
                note: s(args, "note"),
                connect_timeout_ms: state.settings.lock().unwrap().connect_timeout_ms,
                // 权限由用户在界面里配，AI 不能自己改
                permission: PermissionRule::default(),
                // AI 建的主机默认记住口令；要不要记住由用户在界面里决定
                remember_credentials: true,
                has_password: false,
                production: args.get("production").and_then(|v| v.as_bool()).unwrap_or(false),
            };
            if let Some(pw) = opt_s(args, "password") {
                secret::set(&host.id, &pw).map_err(|e| e.to_string())?;
                host.has_password = true;
            }
            {
                let mut hosts = state.hosts.lock().unwrap();
                hosts.push(host.clone());
                store::save_hosts(&hosts).map_err(|e| e.to_string())?;
            }
            // 主机库变了要通知界面重新拉取，否则 AI 加完主机客户端列表看不到
            let _ = state.app.emit("hosts:changed", json!({ "action": "add", "id": host.id }));
            Ok(json!(host))
        }
        "ssh_update_host" => {
            let id = s(args, "host_id");
            let summary = format!("修改主机 {id}");
            // 用改前的主机权限判定，避免 AI 顺手把自己的权限调高
            let level = perm_for_host(state, &id);
            gate(state, level, name, &summary, Risk::Write).await?;
            let mut hosts = state.hosts.lock().unwrap();
            let host = hosts
                .iter_mut()
                .find(|h| h.id == id)
                .ok_or_else(|| format!("未找到主机 {id}"))?;
            if let Some(v) = opt_s(args, "name") { host.name = v; }
            if let Some(v) = opt_s(args, "host") { host.host = v; }
            if let Some(v) = opt_s(args, "username") { host.username = v; }
            if args.get("port").is_some() { host.port = port_of(args, "port", 22)?; }
            if let Some(v) = opt_s(args, "private_key_path") { host.private_key_path = v; }
            // 分组决定审批等级：AI 改分组等于给自己换一套门禁，一律拒绝。
            // 真要挪分组请用户在界面里操作。
            if let Some(v) = opt_s(args, "group") {
                if v != host.group {
                    return Err(
                        "MCP 不能修改主机分组（分组决定审批等级），请在应用界面里调整".to_string(),
                    );
                }
            }
            if let Some(v) = opt_s(args, "note") { host.note = v; }
            if let Some(v) = args.get("auth").and_then(|v| v.as_str()) {
                host.auth = if v == "key" { AuthKind::Key } else { AuthKind::Password };
            }
            if let Some(arr) = args.get("tags").and_then(|v| v.as_array()) {
                host.tags = arr.iter().filter_map(|v| v.as_str().map(String::from)).collect();
            }
            // 生产标记只是提示、不参与权限判定，AI 可以改
            if let Some(v) = args.get("production").and_then(|v| v.as_bool()) {
                host.production = v;
            }
            if let Some(pw) = opt_s(args, "password") {
                // 用户选了「不记住」的主机，AI 也不能把口令写进密钥环
                if host.remember_credentials {
                    secret::set(&id, &pw).map_err(|e| e.to_string())?;
                    host.has_password = true;
                } else {
                    state.unlocked.lock().unwrap().insert(id.clone(), pw);
                }
            }
            let updated = host.clone();
            store::save_hosts(&hosts).map_err(|e| e.to_string())?;
            let _ = state.app.emit("hosts:changed", json!({ "action": "update", "id": id }));
            Ok(json!(updated))
        }
        "ssh_delete_host" => {
            let id = s(args, "host_id");
            let level = perm_for_host(state, &id);
            gate(state, level, name, &format!("删除主机 {id}"), Risk::Destructive).await?;
            {
                let mut hosts = state.hosts.lock().unwrap();
                hosts.retain(|h| h.id != id);
                store::save_hosts(&hosts).map_err(|e| e.to_string())?;
            }
            secret::delete(&id).ok();
            state.unlocked.lock().unwrap().remove(&id);
            state.sftps.lock().unwrap().remove(&id);
            crate::session::close_host(state, &id);
            // 隧道也要停，否则本地端口一直占着，tunnel_list 里留下孤儿
            crate::commands::stop_host_tunnels(state, &id);
            let _ = state.app.emit("hosts:changed", json!({ "action": "delete", "id": id }));
            Ok(json!({ "deleted": id }))
        }
        "ssh_connect" => {
            let host_id = s(args, "host_id");
            let level = perm_for_host(state, &host_id);
            gate(state, level, name, &format!("连接主机 {host_id}"), Risk::Write).await?;
            let target = target_for(state, &host_id)?;
            let elapsed = blocking(move || {
                crate::ssh::conn::probe(&target).map_err(|e| e.to_string())
            })
            .await?;
            let host = store::find_host(&state.hosts.lock().unwrap(), &host_id)
                .map_err(|e| e.to_string())?;
            let info = SessionInfo::new(
                uuid::Uuid::new_v4().to_string(),
                &host,
                host.name.clone(),
                "session",
                crate::session::STATUS_OPEN,
            );
            crate::session::register(state, info.clone());
            let mut payload = json!({ "session": info, "elapsedMs": elapsed });
            // 连接时就告知 AI：这台是生产机，默认只读
            attach_production_note(state, &host_id, &mut payload);
            Ok(payload)
        }
        "ssh_disconnect" => {
            let host_id = s(args, "host_id");
            let level = perm_for_host(state, &host_id);
            gate(state, level, name, &format!("断开主机 {host_id}"), Risk::Write).await?;
            state.sftps.lock().unwrap().remove(&host_id);
            // 只关 MCP 自己登记的探测会话；用户终端（kind = "shell"）不能被踢掉
            let closed = crate::session::close_probe_sessions(state, &host_id);
            Ok(json!({ "disconnected": host_id, "closedSessions": closed }))
        }
        "ssh_exec" => {
            let host_id = s(args, "host_id");
            let command = s(args, "command");
            let level = perm_for_host(state, &host_id);
            gate(
                state,
                level,
                name,
                &format!("在 {host_id} 执行：{command}"),
                Risk::Command(&command),
            )
            .await?;
            let target = target_for(state, &host_id)?;
            let timeout = u64_of(args, "timeout_ms", state.settings.lock().unwrap().exec_timeout_ms);
            let exec_command = command.clone();
            let executed = blocking(move || {
                svc::exec(&target, &exec_command, timeout, 1024 * 1024).map_err(|e| e.to_string())
            })
            .await;
            // MCP 执行的命令也要进历史：执行失败同样记一笔，退出码留空。
            // 审批被拒的不会走到这里，所以历史里不会出现「没执行」的命令。
            let exit_code = executed.as_ref().ok().map(|r| r.exit_code);
            let host_name = state
                .hosts
                .lock()
                .unwrap()
                .iter()
                .find(|h| h.id == host_id)
                .map(|h| h.name.clone())
                .unwrap_or_default();
            match crate::commands::record_history(
                state.as_ref(),
                &command,
                &host_id,
                &host_name,
                "mcp",
                exit_code,
            ) {
                // 这条命令不是界面发起的，历史窗格只能靠广播拿到新快照
                Ok(snapshot) => crate::commands::broadcast_history(state.as_ref(), &snapshot),
                Err(e) => log_warn!("记录 MCP 命令历史失败: {e}"),
            }
            let mut payload = json!(executed?);
            attach_production_note(state, &host_id, &mut payload);
            Ok(payload)
        }
        "ssh_run_snippet" => {
            let host_id = s(args, "host_id");
            if host_id.is_empty() {
                return Err("缺少 host_id".to_string());
            }
            let snippet_id = s(args, "snippet_id").trim().to_string();
            let snippet_name = s(args, "snippet_name").trim().to_string();
            if snippet_id.is_empty() && snippet_name.is_empty() {
                return Err("请提供 snippet_id（或 snippet_name）".to_string());
            }
            let snippets = state.snippets.lock().unwrap().clone();
            let sn = if !snippet_id.is_empty() {
                snippets
                    .iter()
                    .find(|item| item.id == snippet_id)
                    .cloned()
                    .ok_or_else(|| {
                        format!("未找到常用命令 {snippet_id}，可先调用 ssh_list_snippets 查看")
                    })?
            } else {
                let matches: Vec<_> = snippets
                    .iter()
                    .filter(|item| item.name == snippet_name)
                    .cloned()
                    .collect();
                match matches.len() {
                    1 => matches.into_iter().next().unwrap(),
                    0 => {
                        return Err(format!(
                            "未找到名称为「{snippet_name}」的常用命令，可先调用 ssh_list_snippets 查看"
                        ))
                    }
                    _ => {
                        return Err(format!(
                            "有 {} 条同名常用命令「{snippet_name}」，请改用 snippet_id 指定",
                            matches.len()
                        ))
                    }
                }
            };
            let params = string_map(args, "params")?;
            let command = crate::snippet::apply_params(&sn.command, &params).map_err(|missing| {
                format!(
                    "常用命令「{}」缺少参数：{}。请通过 params 传入（命令模板：{}）",
                    sn.name,
                    missing.join("、"),
                    sn.command
                )
            })?;
            let level = perm_for_host(state, &host_id);
            gate(
                state,
                level,
                name,
                &format!("通过常用命令「{}」在 {host_id} 执行：{command}", sn.name),
                Risk::Command(&command),
            )
            .await?;
            let target = target_for(state, &host_id)?;
            let timeout = u64_of(args, "timeout_ms", state.settings.lock().unwrap().exec_timeout_ms);
            let exec_command = command.clone();
            let executed = blocking(move || {
                svc::exec(&target, &exec_command, timeout, 1024 * 1024).map_err(|e| e.to_string())
            })
            .await;
            // 与 ssh_exec 一致：失败的执行也记历史，退出码留空（审批被拒走不到这里）
            let exit_code = executed.as_ref().ok().map(|r| r.exit_code);
            let host_name = state
                .hosts
                .lock()
                .unwrap()
                .iter()
                .find(|h| h.id == host_id)
                .map(|h| h.name.clone())
                .unwrap_or_default();
            match crate::commands::record_history(
                state.as_ref(),
                &command,
                &host_id,
                &host_name,
                "mcp",
                exit_code,
            ) {
                Ok(snapshot) => crate::commands::broadcast_history(state.as_ref(), &snapshot),
                Err(e) => log_warn!("记录 MCP 命令历史失败: {e}"),
            }
            // 使用次数 +1，与界面里执行常用命令保持一致
            let snapshot = {
                let mut list = state.snippets.lock().unwrap();
                if let Some(item) = list.iter_mut().find(|item| item.id == sn.id) {
                    item.uses += 1;
                    item.last_used_at = chrono::Utc::now().timestamp_millis();
                }
                list.clone()
            };
            if let Err(e) = store::save_snippets(&snapshot) {
                log_warn!("保存常用命令使用次数失败: {e}");
            }
            let mut payload = json!(executed?);
            if let Some(obj) = payload.as_object_mut() {
                obj.insert("snippetId".to_string(), json!(sn.id));
                obj.insert("snippetName".to_string(), json!(sn.name));
                obj.insert("command".to_string(), json!(command));
            }
            attach_production_note(state, &host_id, &mut payload);
            Ok(payload)
        }
        "ssh_sftp_upload" => {
            let host_id = s(args, "host_id");
            let level = perm_for_host(state, &host_id);
            gate(state, level, name, &format!("上传 {} -> {}", s(args, "local_path"), s(args, "remote_path")), Risk::Transfer).await?;
            let mut payload = sftp_call(state, &host_id, SftpOp::Upload(s(args, "local_path"), s(args, "remote_path"), bool_of(args, "overwrite"))).await.map_err(overwrite_hint)?;
            attach_production_note(state, &host_id, &mut payload);
            Ok(payload)
        }
        "ssh_sftp_download" => {
            let host_id = s(args, "host_id");
            let level = perm_for_host(state, &host_id);
            gate(state, level, name, &format!("下载 {} -> {}", s(args, "remote_path"), s(args, "local_path")), Risk::Transfer).await?;
            let mut payload = sftp_call(state, &host_id, SftpOp::Download(s(args, "remote_path"), s(args, "local_path"), bool_of(args, "overwrite"))).await.map_err(overwrite_hint)?;
            attach_production_note(state, &host_id, &mut payload);
            Ok(payload)
        }
        "ssh_sftp_write" => {
            let host_id = s(args, "host_id");
            let level = perm_for_host(state, &host_id);
            gate(state, level, name, &format!("写入远端文件 {}", s(args, "path")), Risk::Write).await?;
            let data = s(args, "content").into_bytes();
            let mut payload = sftp_call(state, &host_id, SftpOp::Write(s(args, "path"), data, bool_of(args, "overwrite"))).await.map_err(overwrite_hint)?;
            attach_production_note(state, &host_id, &mut payload);
            Ok(payload)
        }
        "ssh_sftp_mkdir" => {
            let host_id = s(args, "host_id");
            let level = perm_for_host(state, &host_id);
            gate(state, level, name, &format!("创建目录 {}", s(args, "path")), Risk::Write).await?;
            let mut payload = sftp_call(state, &host_id, SftpOp::Mkdir(s(args, "path"))).await?;
            attach_production_note(state, &host_id, &mut payload);
            Ok(payload)
        }
        "ssh_sftp_delete" => {
            let host_id = s(args, "host_id");
            let level = perm_for_host(state, &host_id);
            let recursive = args.get("recursive").and_then(|v| v.as_bool()).unwrap_or(false);
            gate(state, level, name, &format!("删除 {}", s(args, "path")), Risk::Destructive).await?;
            let mut payload = sftp_call(state, &host_id, SftpOp::Remove(s(args, "path"), recursive)).await?;
            attach_production_note(state, &host_id, &mut payload);
            Ok(payload)
        }
        "ssh_tunnel_start" => {
            let host_id = s(args, "host_id");
            let level = perm_for_host(state, &host_id);
            let remote_port = port_of(args, "remote_port", 0)?;
            if remote_port == 0 {
                return Err("remote_port 必须指定（1-65535）".to_string());
            }
            let local_port = local_port_of(args, "local_port")?;
            let mut remote_host = s(args, "remote_host");
            if remote_host.is_empty() {
                remote_host = "127.0.0.1".to_string();
            }
            gate(state, level, name, &format!("启动转发 127.0.0.1:{local_port} -> {remote_host}:{remote_port}"), Risk::Write).await?;
            let target = target_for(state, &host_id)?;
            let rh = remote_host.clone();
            let (handle, actual) = blocking(move || {
                svc::start_tunnel(target, local_port, rh, remote_port).map_err(|e| e.to_string())
            })
            .await?;
            let id = uuid::Uuid::new_v4().to_string();
            let info = crate::model::TunnelInfo {
                id: id.clone(),
                host_id,
                bind_addr: format!("127.0.0.1:{actual}"),
                target_host: remote_host,
                target_port: remote_port,
            };
            state
                .tunnels
                .lock()
                .unwrap()
                .insert(id.clone(), (info.clone(), handle));
            Ok(json!(info))
        }
        "ssh_tunnel_stop" => {
            let id = s(args, "tunnel_id");
            let level = perm_for_tunnel(state, &id);
            gate(state, level, name, &format!("停止隧道 {id}"), Risk::Write).await?;
            let removed = state.tunnels.lock().unwrap().remove(&id);
            match removed {
                Some((_, handle)) => {
                    handle.stop();
                    Ok(json!({ "stopped": id }))
                }
                None => Err(format!("未找到隧道 {id}")),
            }
        }
        _ => Err(format!("未知工具 {name}")),
    }
}
