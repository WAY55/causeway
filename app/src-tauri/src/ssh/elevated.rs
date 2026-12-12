//! sudo 提权通道：一次认证，常驻一条 root shell。
//!
//! 为什么不复用 SFTP：SFTP 子系统的权限天然是登录用户，协议里没有提权语义。
//! 要 root 只能让远端替我们起一个 root 进程，再把操作作为命令交给它。
//!
//! 协议：写一段脚本，用唯一标记切分「输出」与「退出码」，worker 线程阻塞读到结束标记。
//! 所有路径都经过 POSIX 单引号转义，命令里不拼接任何未转义的用户输入。
//!
//! 安全：sudo 口令只用于这一次认证，用完立即从内存里丢弃；不写密钥环、不落盘。
//! 提权会话按主机常驻，退出（`sudo_stop`）即断开整条 SSH 连接。

use std::io::{self, Read, Write};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc;
use std::sync::OnceLock;
use std::thread;
use std::time::{SystemTime, UNIX_EPOCH};

use base64::Engine;
use serde::Serialize;
use serde_json::{json, Value};
use ssh2::{Channel, Session};

use crate::error::{exists_error, AppError, AppResult};
use crate::model::SftpEntry;
use crate::ssh::conn::{open_session, Target};
use crate::ssh::svc::{local_meta, SftpOp};
use crate::{log_error, log_info};

/// 前端据此判断「该弹 sudo 密码框了」，不要改文案而不改前端。
pub const NEED_PASSWORD: &str = "需要 sudo 密码";

/// 单条命令能带回的最大输出（含 base64 膨胀）。列目录 + 读文件都走这条通道。
const OUTPUT_MAX: usize = 12 * 1024 * 1024;
/// 提权模式读写的文件上限（原文）。base64 后约 1.34 倍，仍在 OUTPUT_MAX 内。
const FILE_MAX: usize = 8 * 1024 * 1024;
/// 提权模式上传 / 下载的上限。超过就提示改用普通模式（SFTP 是流式的）。
pub const TRANSFER_MAX: usize = 8 * 1024 * 1024;

/// 同一进程内唯一即可：标记会出现在远端输出里，绝不能撞上文件名或文件内容。
static CMD_SEQ: AtomicU64 = AtomicU64::new(0);
static CMD_BASE: OnceLock<u64> = OnceLock::new();

fn cmd_id() -> String {
    let base = *CMD_BASE.get_or_init(|| {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos() as u64 & 0xffff_ffff)
            .unwrap_or(0x5eed)
    });
    let seq = CMD_SEQ.fetch_add(1, Ordering::Relaxed);
    format!("{:x}{:x}", base, seq)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ElevationInfo {
    pub user: String,
    pub uid: u32,
    /// nopasswd | password
    pub method: String,
    pub home: String,
}

#[derive(Clone)]
pub struct ElevatedHandle {
    pub tx: mpsc::Sender<(SftpOp, mpsc::Sender<AppResult<Value>>)>,
    /// 建立时确认过的身份信息，界面据此显示「root（sudo）」徽标
    pub info: ElevationInfo,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum SudoMode {
    NoPassword,
    Password,
}

/// 建立提权通道。返回时已经确认「root shell 活着且 uid = 0」，
/// 这样前端的切换动作要么立刻成功、要么拿到明确原因。
pub fn start_elevated(
    target: Target,
    password: Option<String>,
) -> AppResult<(ElevatedHandle, ElevationInfo)> {
    let (tx, rx) = mpsc::channel::<(SftpOp, mpsc::Sender<AppResult<Value>>)>();
    let (ready_tx, ready_rx) = mpsc::channel::<AppResult<ElevationInfo>>();
    let notify = ready_tx.clone();

    thread::spawn(move || {
        if let Err(e) = startup(&target, password.as_deref(), &rx, &ready_tx) {
            log_error!("提权通道结束: {e}");
            // 已经 send 过 Ok 的话这次会失败（接收方只取一次），忽略即可
            let _ = notify.send(Err(AppError::new(e.to_string())));
        }
    });

    let info = ready_rx
        .recv()
        .map_err(|_| AppError::new("提权通道启动失败（线程已退出）"))??;
    log_info!("提权通道已建立: {} ({})", info.user, info.method);
    Ok((
        ElevatedHandle {
            tx,
            info: info.clone(),
        },
        info,
    ))
}

fn startup(
    target: &Target,
    password: Option<&str>,
    rx: &mpsc::Receiver<(SftpOp, mpsc::Sender<AppResult<Value>>)>,
    ready: &mpsc::Sender<AppResult<ElevationInfo>>,
) -> AppResult<()> {
    let session = open_session(target)?;

    let mode = match exec_once(&session, "sudo -n true") {
        Ok((_, 0)) => SudoMode::NoPassword,
        Ok((probe, _)) => {
            let hint = probe.trim();
            if hint.contains("command not found") || hint.contains("not found") {
                return Err(AppError::new("远端没有 sudo，无法提权（可继续用当前用户浏览）"));
            }
            match password {
                Some(pw) if !pw.is_empty() => SudoMode::Password,
                _ => return Err(AppError::new(NEED_PASSWORD)),
            }
        }
        Err(e) => return Err(e),
    };

    let (mut ch, mut acc) = open_root_shell(&session, mode, password)?;

    let (uid_text, rc) = run(&mut ch, &mut acc, "id -u")?;
    if rc != 0 {
        return Err(AppError::new(format!("提权失败：{uid_text}")));
    }
    let uid: u32 = uid_text.trim().parse().unwrap_or(0);
    if uid != 0 {
        return Err(AppError::new(format!(
            "提权失败：当前 uid = {uid}，不是 root（检查 sudoers 配置）"
        )));
    }

    let (user, _) = run(&mut ch, &mut acc, "id -un")?;
    let (home, _) = run(&mut ch, &mut acc, "printf '%s' \"$HOME\"")?;
    let home = if home.trim().is_empty() {
        "/root".to_string()
    } else {
        home.trim().to_string()
    };

    let info = ElevationInfo {
        user: user.trim().to_string(),
        uid,
        method: match mode {
            SudoMode::NoPassword => "nopasswd".to_string(),
            SudoMode::Password => "password".to_string(),
        },
        home,
    };
    // 接收方已经放弃（窗口关了）就别再干活了
    ready
        .send(Ok(info))
        .map_err(|_| AppError::new("提权通道无人接收"))?;

    while let Ok((op, reply)) = rx.recv() {
        let result = handle_op(&mut ch, &mut acc, op);
        let dead = result.is_err() && channel_dead(&ch);
        let _ = reply.send(result);
        if dead {
            break;
        }
    }

    ch.write_all(b"exit\n").ok();
    ch.send_eof().ok();
    ch.wait_close().ok();
    session.disconnect(None, "", None).ok();
    Ok(())
}

/// 通道是否已收到远端 EOF（`eof()` 只读状态，不会阻塞）
fn channel_dead(ch: &Channel) -> bool {
    ch.eof()
}

/// 在当前 SSH 连接上启动 root shell。
///
/// `-i` 保留 `sudo -i` 的登录环境语义，`/bin/sh -s` 让 shell 非交互地从 stdin 读脚本，
/// 避免交互式 shell 把提示符写进输出。个别 sudoers 不允许 `-i` 带命令，退一步用普通 shell。
fn open_root_shell(
    session: &Session,
    mode: SudoMode,
    password: Option<&str>,
) -> AppResult<(Channel, Vec<u8>)> {
    let variants: [&str; 2] = match mode {
        SudoMode::NoPassword => {
            ["sudo -n -i /bin/sh -s 2>&1", "sudo -n /bin/sh -s 2>&1"]
        }
        SudoMode::Password => [
            "sudo -S -p '' -i /bin/sh -s 2>&1",
            "sudo -S -p '' /bin/sh -s 2>&1",
        ],
    };

    let mut last = AppError::new("提权通道启动失败");
    for line in variants {
        let mut ch = session.channel_session()?;
        if let Err(e) = ch.exec(line) {
            last = AppError::new(format!("启动 root shell 失败: {e}"));
            continue;
        }
        // 口令必须在脚本之前写入：sudo 先从 stdin 取第一行，剩余留给 shell
        if mode == SudoMode::Password {
            if let Some(pw) = password {
                let _ = ch.write_all(pw.as_bytes());
                let _ = ch.write_all(b"\n");
                let _ = ch.flush();
            }
        }
        let _ = ch.write_all(b"printf '%s\\n' '__CW_READY__'\n");
        let _ = ch.flush();

        let mut acc: Vec<u8> = Vec::new();
        match read_until_marker(&mut ch, &mut acc, "__CW_READY__") {
            // READY 之前的内容是 motd / profile / sudo 警告，全部丢弃
            Ok(()) => return Ok((ch, acc)),
            Err(e) => {
                last = e;
                ch.send_eof().ok();
                ch.wait_close().ok();
            }
        }
    }
    Err(last)
}

fn exec_once(session: &Session, cmd: &str) -> AppResult<(String, i32)> {
    let mut ch = session.channel_session()?;
    ch.exec(&format!("{cmd} 2>&1"))?;
    let mut out = Vec::new();
    ch.read_to_end(&mut out)?;
    let code = ch.exit_status().unwrap_or(-1);
    ch.wait_close().ok();
    Ok((String::from_utf8_lossy(&out).to_string(), code))
}

/* ------------------------------------------------------------------ 协议 */

fn write_and_flush(ch: &mut Channel, text: &str) -> AppResult<()> {
    ch.write_all(text.as_bytes())?;
    ch.flush()?;
    Ok(())
}

fn read_more(ch: &mut Channel, acc: &mut Vec<u8>) -> AppResult<()> {
    let mut buf = [0u8; 16384];
    loop {
        match ch.read(&mut buf) {
            Ok(0) => return Err(eof_error(acc)),
            Ok(n) => {
                acc.extend_from_slice(&buf[..n]);
                return Ok(());
            }
            Err(ref e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(AppError::new(format!("读取提权通道失败: {e}"))),
        }
    }
}

fn eof_error(acc: &[u8]) -> AppError {
    let text = String::from_utf8_lossy(acc).trim().to_string();
    if text.is_empty() {
        return AppError::new("提权会话已断开（sudo 认证失败或被拒绝）");
    }
    let tail: String = text
        .chars()
        .rev()
        .take(400)
        .collect::<Vec<char>>()
        .into_iter()
        .rev()
        .collect();
    AppError::new(format!("提权会话已断开：{}", tail.trim()))
}

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || haystack.len() < needle.len() {
        return None;
    }
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

/// 读到标记所在行为止，并把「标记 + 行尾」从缓冲区丢掉；之前的内容留在 `acc` 里。
fn read_until_marker(ch: &mut Channel, acc: &mut Vec<u8>, marker: &str) -> AppResult<()> {
    loop {
        if let Some(pos) = find_subslice(acc, marker.as_bytes()) {
            let mut end = pos + marker.len();
            while end < acc.len() && acc[end] != b'\n' {
                end += 1;
            }
            if end < acc.len() {
                end += 1;
            }
            acc.drain(..end);
            return Ok(());
        }
        if acc.len() > OUTPUT_MAX {
            return Err(AppError::new("远端输出超过上限"));
        }
        read_more(ch, acc)?;
    }
}

/// 执行一段 shell 脚本，返回 (stdout+stderr, 退出码)。
fn run(ch: &mut Channel, acc: &mut Vec<u8>, body: &str) -> AppResult<(String, i32)> {
    let id = cmd_id();
    let begin = format!("__CW_B_{id}__");
    let end = format!("__CW_RC_{id}__");
    // 先把上一轮残留清干净：正常情况下不会有，但中断后保住一致性
    acc.clear();
    let script = format!(
        "printf '%s\\n' '{begin}'\n( {body}\n) 2>&1\nprintf '%s%s\\n' '{end}' \"$?\"\n"
    );
    write_and_flush(ch, &script)?;

    read_until_marker(ch, acc, &begin)?;

    let mut payload: Vec<u8> = Vec::new();
    let code: i32 = loop {
        if let Some(pos) = find_subslice(acc, end.as_bytes()) {
            payload.extend_from_slice(&acc[..pos]);
            let rest_start = pos + end.len();
            if let Some(nl) = acc[rest_start..].iter().position(|b| *b == b'\n') {
                let digits = String::from_utf8_lossy(&acc[rest_start..rest_start + nl])
                    .trim()
                    .to_string();
                acc.drain(..rest_start + nl + 1);
                break digits.parse().unwrap_or(-1);
            }
            read_more(ch, acc)?;
            continue;
        }
        // 还没见到结束标记：把确定不属于标记前缀的部分搬走，避免缓冲区无限增长
        let keep = end.len().saturating_sub(1);
        if acc.len() > keep {
            let take = acc.len() - keep;
            payload.extend_from_slice(&acc[..take]);
            acc.drain(..take);
        }
        if payload.len() > OUTPUT_MAX {
            return Err(AppError::new("远端输出超过上限"));
        }
        read_more(ch, acc)?;
    };

    Ok((String::from_utf8_lossy(&payload).to_string(), code))
}

/* ------------------------------------------------------------------ 命令构造 */

/// POSIX 单引号转义：单引号内除 `'` 外一切原样，`'` 写成 `'\''`。
fn quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

/// 远端目标是否已存在（提权通道没有 SFTP 的 `stat`，只能用 shell 探一次）。
///
/// `stat -c` 在 GNU 与 busybox 上都有；真拿不到大小时退化成"存在但未知大小"，
/// 仍然会弹确认，不会因此放过一次覆盖。
fn remote_probe(
    ch: &mut Channel,
    acc: &mut Vec<u8>,
    path: &str,
) -> AppResult<Option<(u64, Option<u64>)>> {
    let body = format!(
        "if [ -e {p} ]; then stat -c '%s %Y' {p} 2>/dev/null || echo 0 0; fi",
        p = quote(path)
    );
    let (payload, code) = run(ch, acc, &body)?;
    if code != 0 {
        return Err(AppError::new(format!("检查 {path} 是否存在失败")));
    }
    let text = payload.trim();
    if text.is_empty() {
        return Ok(None);
    }
    let mut parts = text.split_whitespace();
    let size = parts.next().and_then(|v| v.parse().ok()).unwrap_or(0);
    let modified = parts.next().and_then(|v| v.parse().ok());
    Ok(Some((size, modified)))
}

const FIND_FMT: &str = r"%f\0%y\0%s\0%T@\0%m\0%u\0%g\0%l\0";

fn dir_of(path: &str) -> String {
    if path == "/" {
        "/".to_string()
    } else {
        path.trim_end_matches('/').to_string()
    }
}

fn join(dir: &str, name: &str) -> String {
    let base = dir_of(dir);
    if base == "/" {
        format!("/{name}")
    } else {
        format!("{base}/{name}")
    }
}

fn list_body(dir: &str) -> String {
    let q = quote(dir);
    let fmt = quote(FIND_FMT);
    // GNU find 优先（NUL 分隔，任意文件名都安全）；没有就退回 ls 解析
    format!(
        "LC_ALL=C find {q} -mindepth 1 -maxdepth 1 -printf {fmt} 2>/dev/null || LC_ALL=C ls -ln --time-style=+%s -A -- {q}"
    )
}

fn type_bits(kind: &[u8]) -> u32 {
    match kind.first().copied() {
        Some(b'd') => 0o040000,
        Some(b'l') => 0o120000,
        Some(b'p') => 0o010000,
        Some(b's') => 0o140000,
        Some(b'b') => 0o060000,
        Some(b'c') => 0o020000,
        _ => 0o100000,
    }
}

fn parse_epoch(text: &str) -> u32 {
    text.split('.')
        .next()
        .and_then(|v| v.parse::<u64>().ok())
        .map(|v| v.min(u32::MAX as u64) as u32)
        .unwrap_or(0)
}

fn parse_octal(text: &str) -> u32 {
    u32::from_str_radix(text.trim(), 8).unwrap_or(0)
}

fn sort_entries(entries: &mut [SftpEntry]) {
    entries.sort_by(|a, b| match (a.is_dir, b.is_dir) {
        (true, false) => std::cmp::Ordering::Less,
        (false, true) => std::cmp::Ordering::Greater,
        _ => a.name.to_lowercase().cmp(&b.name.to_lowercase()),
    });
}

fn parse_find(payload: &[u8], dir: &str) -> Vec<SftpEntry> {
    let fields: Vec<&[u8]> = payload.split(|b| *b == 0).collect();
    let text = |idx: usize| -> String {
        fields
            .get(idx)
            .map(|raw| String::from_utf8_lossy(raw).to_string())
            .unwrap_or_default()
    };
    let mut entries = Vec::new();
    let mut i = 0;
    // 每条记录 8 个字段；末尾的 NUL 会split出一个空字段，循环条件自然跳过
    while i + 8 <= fields.len() {
        let name = text(i);
        if name.is_empty() {
            i += 8;
            continue;
        }
        let kind = fields[i + 1];
        let perm = parse_octal(&text(i + 4));
        entries.push(SftpEntry {
            name: name.clone(),
            path: join(dir, &name),
            is_dir: kind.first() == Some(&b'd'),
            is_link: kind.first() == Some(&b'l'),
            size: text(i + 2).parse::<u64>().unwrap_or(0),
            modified: parse_epoch(&text(i + 3)),
            permissions: type_bits(kind) | perm,
            owner: text(i + 5),
            group: text(i + 6),
        });
        i += 8;
    }
    entries
}

/// `ls -ln` 的字段切分：前 6 个是定宽字段，剩下整段是文件名（允许含空格）。
struct LsFields<'a> {
    rest: &'a str,
}

impl<'a> LsFields<'a> {
    fn next(&mut self) -> Option<&'a str> {
        self.rest = self.rest.trim_start();
        if self.rest.is_empty() {
            return None;
        }
        let end = self.rest.find(char::is_whitespace).unwrap_or(self.rest.len());
        let token = &self.rest[..end];
        self.rest = &self.rest[end..];
        Some(token)
    }

    fn rest(&mut self) -> &'a str {
        let value = self.rest.trim_start();
        self.rest = "";
        value
    }
}

fn parse_ls(payload: &[u8], dir: &str) -> Vec<SftpEntry> {
    let mut entries = Vec::new();
    for line in String::from_utf8_lossy(payload).lines() {
        let mut f = LsFields { rest: line };
        let Some(perm) = f.next() else { continue };
        if perm.len() < 10 || perm.starts_with("total") {
            continue;
        }
        // 跳过 硬链接数 / uid / gid / size
        for _ in 0..3 {
            f.next();
        }
        let Some(size_text) = f.next() else { continue };
        let Some(token) = f.next() else { continue };
        // 时间列：GNU（--time-style=+%s）是纯数字；busybox 是 `Dec 11 12:00`
        let mut modified = 0;
        if token.chars().all(|c| c.is_ascii_digit()) {
            modified = parse_epoch(token);
        } else if token.chars().any(|c| c.is_ascii_alphabetic()) {
            // 月 日 时间/年：吃掉两列
            f.next();
            f.next();
        }
        let raw_name = f.rest();
        if raw_name.is_empty() || raw_name == "." || raw_name == ".." {
            continue;
        }
        // ls -l 会在目录名后附 `/`、可执行/ACL 文件后附 `*`、`+`、`@`
        let name = raw_name
            .trim_end_matches(|c| c == '*' || c == '+' || c == '@')
            .trim_end_matches('/')
            .to_string();
        if name.is_empty() {
            continue;
        }
        let kind = perm.as_bytes()[0];
        let mut mode = 0u32;
        for (idx, ch) in perm.chars().skip(1).take(9).enumerate() {
            if ch == 'r' {
                mode |= 0o400 >> idx;
            } else if ch == 'w' {
                mode |= 0o200 >> idx;
            } else if ch == 'x' || ch == 's' || ch == 't' {
                mode |= 0o100 >> idx;
            }
        }
        entries.push(SftpEntry {
            name: name.clone(),
            path: join(dir, &name),
            is_dir: kind == b'd',
            is_link: kind == b'l',
            size: size_text.parse::<u64>().unwrap_or(0),
            modified,
            permissions: mode | type_bits(&[kind]),
            owner: String::new(),
            group: String::new(),
        });
    }
    entries
}

fn parse_list(payload: &[u8], dir: &str) -> Vec<SftpEntry> {
    let mut entries = if payload.contains(&0) {
        parse_find(payload, dir)
    } else {
        parse_ls(payload, dir)
    };
    sort_entries(&mut entries);
    entries
}

/* ------------------------------------------------------------------ 操作 */

fn handle_op(ch: &mut Channel, acc: &mut Vec<u8>, op: SftpOp) -> AppResult<Value> {
    match op {
        SftpOp::List(dir) => {
            let (payload, code) = run(ch, acc, &list_body(&dir))?;
            if code != 0 {
                return Err(AppError::new(failure_text(
                    &payload,
                    format!("读取目录 {dir} 失败"),
                )));
            }
            Ok(serde_json::to_value(parse_list(payload.as_bytes(), &dir))?)
        }
        SftpOp::Home => {
            let (payload, code) = run(ch, acc, "printf '%s' \"$HOME\"")?;
            if code != 0 {
                return Err(AppError::new(failure_text(&payload, "读取家目录失败")));
            }
            let home = payload.trim();
            let home = if home.is_empty() { "/root" } else { home };
            Ok(json!({ "path": home }))
        }
        SftpOp::Read(path) => {
            let (payload, code) = run(ch, acc, &format!("base64 < {}", quote(&path)))?;
            if code != 0 {
                return Err(AppError::new(failure_text(
                    &payload,
                    format!("读取 {path} 失败"),
                )));
            }
            let text: String = payload.split_whitespace().collect();
            let data = base64::engine::general_purpose::STANDARD
                .decode(text.as_bytes())
                .map_err(|e| AppError::new(format!("解码 {path} 失败: {e}")))?;
            if data.len() > FILE_MAX {
                return Err(AppError::new(format!(
                    "文件超过 {} MB，提权模式不支持编辑这么大的文件",
                    FILE_MAX / 1024 / 1024
                )));
            }
            Ok(json!({ "path": path, "content": text, "size": data.len() }))
        }
        SftpOp::Write(path, data, overwrite) => {
            if data.len() > FILE_MAX {
                return Err(AppError::new(format!(
                    "文件超过 {} MB，提权模式不支持写入这么大的文件",
                    FILE_MAX / 1024 / 1024
                )));
            }
            if !overwrite {
                if let Some((size, modified)) = remote_probe(ch, acc, &path)? {
                    return Err(exists_error("remote", &path, size, modified));
                }
            }
            let encoded = base64::engine::general_purpose::STANDARD.encode(&data);
            let body = format!(
                "printf '%s' '{encoded}' | base64 -d > {}",
                quote(&path)
            );
            let (payload, code) = run(ch, acc, &body)?;
            if code != 0 {
                return Err(AppError::new(failure_text(
                    &payload,
                    format!("写入 {path} 失败"),
                )));
            }
            Ok(json!({ "path": path, "bytes": data.len() }))
        }
        SftpOp::Upload(local, remote, overwrite) => {
            let data = std::fs::read(&local)?;
            if data.len() > TRANSFER_MAX {
                return Err(AppError::new(format!(
                    "上传超过 {} MB，请切回普通模式（SFTP 支持大文件）",
                    TRANSFER_MAX / 1024 / 1024
                )));
            }
            if !overwrite {
                if let Some((size, modified)) = remote_probe(ch, acc, &remote)? {
                    return Err(exists_error("remote", &remote, size, modified));
                }
            }
            let encoded = base64::engine::general_purpose::STANDARD.encode(&data);
            let body = format!(
                "printf '%s' '{encoded}' | base64 -d > {}",
                quote(&remote)
            );
            let (payload, code) = run(ch, acc, &body)?;
            if code != 0 {
                return Err(AppError::new(failure_text(
                    &payload,
                    format!("上传到 {remote} 失败"),
                )));
            }
            Ok(json!({ "remote": remote, "bytes": data.len() }))
        }
        SftpOp::Download(remote, local, overwrite) => {
            if !overwrite {
                if let Some((size, modified)) = local_meta(&local) {
                    return Err(exists_error("local", &local, size, modified));
                }
            }
            let (payload, code) = run(ch, acc, &format!("base64 < {}", quote(&remote)))?;
            if code != 0 {
                return Err(AppError::new(failure_text(
                    &payload,
                    format!("下载 {remote} 失败"),
                )));
            }
            let text: String = payload.split_whitespace().collect();
            let data = base64::engine::general_purpose::STANDARD
                .decode(text.as_bytes())
                .map_err(|e| AppError::new(format!("解码 {remote} 失败: {e}")))?;
            if data.len() > TRANSFER_MAX {
                return Err(AppError::new(format!(
                    "文件超过 {} MB，请切回普通模式下载",
                    TRANSFER_MAX / 1024 / 1024
                )));
            }
            std::fs::write(&local, &data)?;
            Ok(json!({ "local": local, "bytes": data.len() }))
        }
        SftpOp::Mkdir(path) => {
            let (payload, code) = run(ch, acc, &format!("mkdir -- {}", quote(&path)))?;
            if code != 0 {
                return Err(AppError::new(failure_text(
                    &payload,
                    format!("创建目录 {path} 失败"),
                )));
            }
            Ok(json!({ "path": path }))
        }
        SftpOp::Remove(path, recursive) => {
            let body = if recursive {
                format!("rm -rf -- {}", quote(&path))
            } else {
                format!("rm -f -- {}", quote(&path))
            };
            let (payload, code) = run(ch, acc, &body)?;
            if code != 0 {
                return Err(AppError::new(failure_text(
                    &payload,
                    format!("删除 {path} 失败"),
                )));
            }
            Ok(json!({ "path": path }))
        }
        SftpOp::Rename(from, to) => {
            let body = format!("mv -f -- {} {}", quote(&from), quote(&to));
            let (payload, code) = run(ch, acc, &body)?;
            if code != 0 {
                return Err(AppError::new(failure_text(&payload, "重命名失败")));
            }
            Ok(json!({ "from": from, "to": to }))
        }
        SftpOp::Chmod(path, mode) => {
            if mode > 0o7777 {
                return Err(AppError::new("权限值不合法（应在 0000–7777）"));
            }
            let body = format!("chmod {:o} -- {}", mode, quote(&path));
            let (payload, code) = run(ch, acc, &body)?;
            if code != 0 {
                return Err(AppError::new(failure_text(
                    &payload,
                    format!("修改 {path} 权限失败"),
                )));
            }
            Ok(json!({ "path": path, "mode": mode }))
        }
    }
}

fn failure_text(payload: &str, fallback: impl Into<String>) -> String {
    let text = payload.trim();
    if text.is_empty() {
        fallback.into()
    } else {
        text.to_string()
    }
}
