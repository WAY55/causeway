use std::sync::mpsc;
use std::sync::Arc;

use serde_json::{json, Value};

use crate::mcp::confirm::gate;
use crate::model::{AuthKind, Host, SessionInfo};
use crate::ssh::conn::Target;
use crate::ssh::svc::{self, SftpOp};
use crate::state::AppState;
use crate::{secret, store};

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

async fn blocking<T, F>(f: F) -> Result<T, String>
where
    F: FnOnce() -> Result<T, String> + Send + 'static,
    T: Send + 'static,
{
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| e.to_string())?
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
    let password = if host.has_password {
        secret::get(&host.id).ok().flatten()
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
    let handle = blocking(move || svc::start_sftp(&target).map_err(|e| e.to_string())).await?;
    state
        .sftps
        .lock()
        .unwrap()
        .insert(host_id.to_string(), handle.clone());
    Ok(handle)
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
        { "name": "ssh_add_host", "description": "新增主机（写操作）",
          "inputSchema": { "type": "object", "properties": {
              "name": str_p("名称"), "host": str_p("地址"), "username": str_p("用户名"),
              "port": { "type": "integer", "description": "端口，默认 22" },
              "password": str_p("口令，存入系统密钥环"),
              "private_key_path": str_p("私钥路径"),
              "auth": { "type": "string", "enum": ["password", "key"] },
              "group": str_p("分组"), "tags": { "type": "array", "items": { "type": "string" } }, "note": str_p("备注")
          }, "required": ["name", "host", "username"] } },
        { "name": "ssh_update_host", "description": "修改主机（写操作）",
          "inputSchema": { "type": "object", "properties": {
              "host_id": str_p("主机 id"), "name": str_p("名称"), "host": str_p("地址"),
              "port": { "type": "integer" }, "username": str_p("用户名"),
              "password": str_p("新口令"), "private_key_path": str_p("私钥路径"),
              "auth": { "type": "string", "enum": ["password", "key"] },
              "group": str_p("分组"), "tags": { "type": "array", "items": { "type": "string" } }, "note": str_p("备注")
          }, "required": ["host_id"] } },
        { "name": "ssh_delete_host", "description": "删除主机（写操作）",
          "inputSchema": { "type": "object", "properties": { "host_id": str_p("主机 id") }, "required": ["host_id"] } },
        { "name": "ssh_connect", "description": "建立并登记一个会话（写操作）",
          "inputSchema": { "type": "object", "properties": { "host_id": str_p("主机 id") }, "required": ["host_id"] } },
        { "name": "ssh_disconnect", "description": "关闭会话及其 SFTP 通道（写操作）",
          "inputSchema": { "type": "object", "properties": { "host_id": str_p("主机 id") }, "required": ["host_id"] } },
        { "name": "ssh_exec", "description": "执行一次性命令（写操作）",
          "inputSchema": { "type": "object", "properties": {
              "host_id": str_p("主机 id"), "command": str_p("命令"),
              "timeout_ms": { "type": "integer", "description": "超时毫秒，默认 60000" }
          }, "required": ["host_id", "command"] } },
        { "name": "ssh_sftp_upload", "description": "上传本地文件（写操作）",
          "inputSchema": { "type": "object", "properties": { "host_id": str_p("主机 id"), "local_path": str_p("本地路径"), "remote_path": str_p("远端路径") }, "required": ["host_id", "local_path", "remote_path"] } },
        { "name": "ssh_sftp_download", "description": "下载远端文件（写操作）",
          "inputSchema": { "type": "object", "properties": { "host_id": str_p("主机 id"), "remote_path": str_p("远端路径"), "local_path": str_p("本地路径") }, "required": ["host_id", "remote_path", "local_path"] } },
        { "name": "ssh_sftp_write", "description": "写入远端文本文件（写操作）",
          "inputSchema": { "type": "object", "properties": { "host_id": str_p("主机 id"), "path": str_p("远端路径"), "content": str_p("文件内容") }, "required": ["host_id", "path", "content"] } },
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
            let settings = state.settings.lock().unwrap().clone();
            Ok(json!(settings))
        }
        "ssh_add_host" => {
            let summary = format!("新增主机 {} ({}@{})", s(args, "name"), s(args, "username"), s(args, "host"));
            gate(state, name, &summary).await?;
            let mut host = Host {
                id: uuid::Uuid::new_v4().to_string(),
                name: s(args, "name"),
                host: s(args, "host"),
                port: u64_of(args, "port", 22) as u16,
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
                has_password: false,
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
            Ok(json!(host))
        }
        "ssh_update_host" => {
            let id = s(args, "host_id");
            let summary = format!("修改主机 {id}");
            gate(state, name, &summary).await?;
            let mut hosts = state.hosts.lock().unwrap();
            let host = hosts
                .iter_mut()
                .find(|h| h.id == id)
                .ok_or_else(|| format!("未找到主机 {id}"))?;
            if let Some(v) = opt_s(args, "name") { host.name = v; }
            if let Some(v) = opt_s(args, "host") { host.host = v; }
            if let Some(v) = opt_s(args, "username") { host.username = v; }
            if args.get("port").is_some() { host.port = u64_of(args, "port", 22) as u16; }
            if let Some(v) = opt_s(args, "private_key_path") { host.private_key_path = v; }
            if let Some(v) = opt_s(args, "group") { host.group = v; }
            if let Some(v) = opt_s(args, "note") { host.note = v; }
            if let Some(v) = args.get("auth").and_then(|v| v.as_str()) {
                host.auth = if v == "key" { AuthKind::Key } else { AuthKind::Password };
            }
            if let Some(arr) = args.get("tags").and_then(|v| v.as_array()) {
                host.tags = arr.iter().filter_map(|v| v.as_str().map(String::from)).collect();
            }
            if let Some(pw) = opt_s(args, "password") {
                secret::set(&id, &pw).map_err(|e| e.to_string())?;
                host.has_password = true;
            }
            let updated = host.clone();
            store::save_hosts(&hosts).map_err(|e| e.to_string())?;
            Ok(json!(updated))
        }
        "ssh_delete_host" => {
            let id = s(args, "host_id");
            gate(state, name, &format!("删除主机 {id}")).await?;
            {
                let mut hosts = state.hosts.lock().unwrap();
                hosts.retain(|h| h.id != id);
                store::save_hosts(&hosts).map_err(|e| e.to_string())?;
            }
            secret::delete(&id).ok();
            state.sftps.lock().unwrap().remove(&id);
            state.shells.lock().unwrap().remove(&id);
            Ok(json!({ "deleted": id }))
        }
        "ssh_connect" => {
            let host_id = s(args, "host_id");
            gate(state, name, &format!("连接主机 {host_id}")).await?;
            let target = target_for(state, &host_id)?;
            let elapsed = blocking(move || {
                crate::ssh::conn::probe(&target).map_err(|e| e.to_string())
            })
            .await?;
            let host_name = {
                let hosts = state.hosts.lock().unwrap();
                hosts.iter().find(|h| h.id == host_id).map(|h| h.name.clone()).unwrap_or_default()
            };
            let info = SessionInfo {
                id: uuid::Uuid::new_v4().to_string(),
                host_id: host_id.clone(),
                host_name,
                kind: "session".to_string(),
                since: chrono::Local::now().to_rfc3339(),
            };
            {
                let mut sessions = state.sessions.lock().unwrap();
                sessions.retain(|x| x.host_id != host_id);
                sessions.push(info.clone());
            }
            Ok(json!({ "session": info, "elapsedMs": elapsed }))
        }
        "ssh_disconnect" => {
            let host_id = s(args, "host_id");
            gate(state, name, &format!("断开主机 {host_id}")).await?;
            state.sessions.lock().unwrap().retain(|x| x.host_id != host_id);
            state.sftps.lock().unwrap().remove(&host_id);
            if let Some(shell) = state.shells.lock().unwrap().remove(&host_id) {
                let _ = shell.tx.send(svc::ShellCmd::Close);
            }
            Ok(json!({ "disconnected": host_id }))
        }
        "ssh_exec" => {
            let host_id = s(args, "host_id");
            let command = s(args, "command");
            gate(state, name, &format!("在 {host_id} 执行：{command}")).await?;
            let target = target_for(state, &host_id)?;
            let timeout = u64_of(args, "timeout_ms", state.settings.lock().unwrap().exec_timeout_ms);
            let result = blocking(move || {
                svc::exec(&target, &command, timeout, 1024 * 1024).map_err(|e| e.to_string())
            })
            .await?;
            Ok(json!(result))
        }
        "ssh_sftp_upload" => {
            gate(state, name, &format!("上传 {} -> {}", s(args, "local_path"), s(args, "remote_path"))).await?;
            sftp_call(state, &s(args, "host_id"), SftpOp::Upload(s(args, "local_path"), s(args, "remote_path"))).await
        }
        "ssh_sftp_download" => {
            gate(state, name, &format!("下载 {} -> {}", s(args, "remote_path"), s(args, "local_path"))).await?;
            sftp_call(state, &s(args, "host_id"), SftpOp::Download(s(args, "remote_path"), s(args, "local_path"))).await
        }
        "ssh_sftp_write" => {
            gate(state, name, &format!("写入远端文件 {}", s(args, "path"))).await?;
            let data = s(args, "content").into_bytes();
            sftp_call(state, &s(args, "host_id"), SftpOp::Write(s(args, "path"), data)).await
        }
        "ssh_sftp_mkdir" => {
            gate(state, name, &format!("创建目录 {}", s(args, "path"))).await?;
            sftp_call(state, &s(args, "host_id"), SftpOp::Mkdir(s(args, "path"))).await
        }
        "ssh_sftp_delete" => {
            let recursive = args.get("recursive").and_then(|v| v.as_bool()).unwrap_or(false);
            gate(state, name, &format!("删除 {}", s(args, "path"))).await?;
            sftp_call(state, &s(args, "host_id"), SftpOp::Remove(s(args, "path"), recursive)).await
        }
        "ssh_tunnel_start" => {
            let host_id = s(args, "host_id");
            let remote_port = u64_of(args, "remote_port", 0) as u16;
            let local_port = u64_of(args, "local_port", 0) as u16;
            let mut remote_host = s(args, "remote_host");
            if remote_host.is_empty() {
                remote_host = "127.0.0.1".to_string();
            }
            gate(state, name, &format!("启动转发 127.0.0.1:{local_port} -> {remote_host}:{remote_port}")).await?;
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
            gate(state, name, &format!("停止隧道 {id}")).await?;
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
