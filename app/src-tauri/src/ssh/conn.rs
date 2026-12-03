use std::fs;
use std::io::Read;
use std::net::{TcpStream, ToSocketAddrs};
use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::Duration;

use sha2::{Digest, Sha256};
use ssh2::Session;

use crate::error::{AppError, AppResult};
use crate::paths;
use crate::{log_info, log_warn};

#[derive(Debug, Clone)]
pub struct Target {
    pub host: String,
    pub port: u16,
    pub username: String,
    pub password: Option<String>,
    pub private_key_path: Option<String>,
    pub timeout_ms: u64,
}

fn resolve(host: &str, port: u16, timeout_ms: u64) -> AppResult<std::net::SocketAddr> {
    (host, port)
        .to_socket_addrs()
        .map_err(|e| AppError::new(format!("无法解析 {host}:{port} — {e}")))?
        .next()
        .ok_or_else(|| AppError::new(format!("{host}:{port} 无可用地址")))
        .map(|addr| {
            let _ = timeout_ms;
            addr
        })
}

fn fingerprint(key: &[u8]) -> String {
    let digest = Sha256::digest(key);
    hex::encode(digest)
}

/// known_hosts 是「读-改-写」的共享文件：多个连接同时首连会互相覆盖。
/// 用一把进程内的锁把整段括起来；写入本身再走原子替换（见 `store::write_atomic`）。
static KNOWN_HOSTS_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

fn known_hosts_guard() -> MutexGuard<'static, ()> {
    // 锁中毒说明上一次写入时有人 panic 了，文件仍是完整的（原子替换），继续用即可
    KNOWN_HOSTS_LOCK
        .get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

/// known_hosts 采用极简格式：`host:port sha256:<hex>`，逐行比对。
/// 未知主机首次连接即写入（TOFU）；不一致立即拒绝（fail-closed）。
///
/// 同一台主机允许记录多条（服务器换了主机密钥类型时，会协商到另一种密钥）：
/// 只要其中任意一条与本次协商到的密钥一致就放行，全部不一致才拒绝。
fn verify_host_key(session: &Session, host: &str, port: u16) -> AppResult<()> {
    // 整段读-改-写都要在锁里，否则并发首连会互相覆盖
    let _guard = known_hosts_guard();
    let (key, _kind) = session
        .host_key()
        .ok_or_else(|| AppError::new("服务器未提供主机密钥"))?;
    let actual = format!("sha256:{}", fingerprint(key));
    let id = format!("{host}:{port}");
    let path = paths::known_hosts_path();

    let mut lines: Vec<String> = Vec::new();
    let mut recorded: Vec<String> = Vec::new();
    if path.exists() {
        let raw = fs::read_to_string(&path)
            .map_err(|e| AppError::new(format!("known_hosts 无法读取（拒绝连接）: {e}")))?;
        for line in raw.lines() {
            let line = line.trim();
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            let mut parts = line.split_whitespace();
            let (Some(h), Some(fp)) = (parts.next(), parts.next()) else {
                // 无法解析的行一律拒绝连接，避免静默降级
                return Err(AppError::new("known_hosts 内容无法解析，已拒绝连接"));
            };
            if h == id {
                recorded.push(fp.to_string());
            }
            lines.push(line.to_string());
        }
    }

    if !recorded.is_empty() {
        if recorded.iter().any(|fp| *fp == actual) {
            return Ok(());
        }
        log_warn!("主机密钥不匹配: {id}（记录 {recorded:?}，实际 {actual}）");
        return Err(AppError::new(format!(
            "主机密钥与记录不一致（{id}）。\n\
             记录值：{}\n本次协商：{actual}\n\
             这可能是中间人攻击；也可能是刚升级过 Causeway —— 加密后端换成 OpenSSL 后\
             会改用另一种主机密钥类型（旧记录多为 RSA，新的可能是 ECDSA / Ed25519）。\n\
             确认服务器身份无误后，删除 {} 中该行再重连。",
            recorded.join(" / "),
            path.display()
        )));
    }

    lines.push(format!("{id} {actual}"));
    // 原子替换：写到写一半被打断不会留下截断的 known_hosts（那会让以后所有连接被拒）
    let mut content = lines.join("\n");
    content.push('\n');
    crate::store::write_atomic(&path, &content)
        .map_err(|e| AppError::new(format!("known_hosts 写入失败: {e}")))?;
    log_info!("已记录新主机密钥: {id}");
    Ok(())
}

fn authenticate(session: &mut Session, target: &Target) -> AppResult<()> {
    let key = target.private_key_path.clone().unwrap_or_default();
    if !key.trim().is_empty() {
        let key_path = PathBuf::from(&key);
        if !key_path.exists() {
            return Err(AppError::new(format!("私钥不存在: {}", key_path.display())));
        }
        session
            .userauth_pubkey_file(&target.username, None, &key_path, None)
            .map_err(|e| AppError::new(format!("私钥认证失败: {e}")))?;
    } else {
        let password = target
            .password
            .clone()
            .ok_or_else(|| AppError::new("缺少登录口令"))?;
        session
            .userauth_password(&target.username, &password)
            .map_err(|e| AppError::new(format!("口令认证失败: {e}")))?;
    }
    if !session.authenticated() {
        return Err(AppError::new("认证未通过"));
    }
    Ok(())
}

/// 握手失败的提示：`-5 / KEX_FAILURE` 几乎都是「两边没有共同的密钥交换算法」。
///
/// 这条错误以前只显示 libssh2 原文（Unable to exchange encryption keys），
/// 看不出是客户端构建的问题还是服务器太老。Windows 上 libssh2 默认用 WinCNG
/// 后端，不打开 ECDSA 就只提供 diffie-hellman 组，而 OpenSSH 9.9+ 的默认
/// KEX 列表已经没有有限域 DH，于是必然握手失败——把原因直接写进提示里。
fn handshake_error(target: &Target, error: &ssh2::Error) -> AppError {
    if matches!(error.code(), ssh2::ErrorCode::Session(-5)) {
        return AppError::new(format!(
            "SSH 握手失败: {error}\n\
             与 {}:{} 没有共同的密钥交换算法：现代服务器（OpenSSH 9.9+）默认只提供 \
             curve25519 / ecdh / 混合后量子算法，不再提供有限域 DH。\
             自建打包请确认启用了 openssl-on-win32（见 app/.cargo/config.toml 与 \
             src-tauri/Cargo.toml），或在服务器端临时放开 diffie-hellman-group14-sha256。",
            target.host, target.port
        ));
    }
    AppError::new(format!("SSH 握手失败: {error}"))
}

/// 建立一条已完成握手与认证的会话。每个能力（终端 / 命令 / SFTP / 隧道）
/// 各持有一条独立会话，规避 libssh2 会话非线程安全的问题。
pub fn open_session(target: &Target) -> AppResult<Session> {
    let addr = resolve(&target.host, target.port, target.timeout_ms)?;
    let timeout = Duration::from_millis(target.timeout_ms.max(1_000));
    let tcp = TcpStream::connect_timeout(&addr, timeout)
        .map_err(|e| AppError::new(format!("连接 {} 失败: {e}", target.host)))?;
    tcp.set_nodelay(true).ok();

    let mut session = Session::new()?;
    session.set_tcp_stream(tcp);
    session.set_timeout(target.timeout_ms.min(u32::MAX as u64) as u32);
    if let Err(error) = session.handshake() {
        log_warn!("握手失败 {}:{} — {error}", target.host, target.port);
        return Err(handshake_error(target, &error));
    }
    verify_host_key(&session, &target.host, target.port)?;
    authenticate(&mut session, target)?;
    Ok(session)
}

/// 探测连通性：只建连 + 握手 + 认证，立即断开
pub fn probe(target: &Target) -> AppResult<u64> {
    let started = std::time::Instant::now();
    let session = open_session(target)?;
    session.disconnect(None, "", None).ok();
    Ok(started.elapsed().as_millis() as u64)
}

pub fn drain(reader: &mut impl Read, buf: &mut Vec<u8>) -> std::io::Result<usize> {
    let mut chunk = [0u8; 8192];
    let n = reader.read(&mut chunk)?;
    buf.extend_from_slice(&chunk[..n]);
    Ok(n)
}
