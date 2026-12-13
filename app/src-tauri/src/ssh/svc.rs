use std::collections::VecDeque;
use std::fs;
use std::io::{self, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, UNIX_EPOCH};

use base64::Engine;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};

use crate::error::{exists_error, AppError, AppResult};
use crate::model::{ExecResult, SftpEntry};
use crate::ssh::conn::{open_session, Target};
use crate::{log_error, log_info};

fn b64(bytes: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

/// 申请 pty 时声明的终端类型。
///
/// 它同时是前端的颜色能力依据（`SessionInfo.term` → `src/theme.ts::detectTerminal`）：
/// 改这里就等于告诉远端「本终端支持 256 色」，前端会据此决定要不要上扩展色板，
/// 因此两边要一起改，别只改一边。
pub const PTY_TERM: &str = "xterm-256color";

// ---------------------------------------------------------------- 一次性命令

pub fn exec(
    target: &Target,
    command: &str,
    timeout_ms: u64,
    max_bytes: usize,
) -> AppResult<ExecResult> {
    let started = Instant::now();
    let session = open_session(target)?;
    let mut channel = session.channel_session()?;
    channel.exec(command)?;
    session.set_blocking(false);
    let mut stderr_channel = channel.stderr();

    let mut stdout = Vec::new();
    let mut stderr = Vec::new();
    let mut out_buf = [0u8; 8192];
    let mut err_buf = [0u8; 8192];
    let mut timed_out = false;
    let mut truncated = false;

    loop {
        if started.elapsed().as_millis() as u64 >= timeout_ms {
            timed_out = true;
            break;
        }
        let mut activity = false;

        match channel.read(&mut out_buf) {
            Ok(0) => {}
            Ok(n) => {
                activity = true;
                if stdout.len() + n <= max_bytes {
                    stdout.extend_from_slice(&out_buf[..n]);
                } else {
                    truncated = true;
                }
            }
            Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {}
            Err(_) => break,
        }

        match stderr_channel.read(&mut err_buf) {
            Ok(0) => {}
            Ok(n) => {
                activity = true;
                if stderr.len() + n <= max_bytes {
                    stderr.extend_from_slice(&err_buf[..n]);
                } else {
                    truncated = true;
                }
            }
            Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {}
            Err(_) => {}
        }

        if channel.eof() && !activity {
            break;
        }
        if !activity {
            thread::sleep(Duration::from_millis(8));
        }
    }

    let exit_code = if timed_out {
        -1
    } else {
        channel.exit_status().unwrap_or(-1)
    };
    channel.send_eof().ok();
    channel.wait_close().ok();
    session.disconnect(None, "", None).ok();

    Ok(ExecResult {
        stdout: String::from_utf8_lossy(&stdout).to_string(),
        stderr: String::from_utf8_lossy(&stderr).to_string(),
        exit_code,
        elapsed_ms: started.elapsed().as_millis() as u64,
        timed_out,
        truncated,
    })
}

// ---------------------------------------------------------------- 交互式终端

pub enum ShellCmd {
    Input(Vec<u8>),
    Resize(u32, u32),
    Close,
}

pub struct ShellHandle {
    pub tx: mpsc::Sender<ShellCmd>,
    /// 已经交给后端、但还没写进 pty 的字节数。
    ///
    /// 非阻塞 SSH 通道的窗口会满：窗口满时 `write` 只写进去一部分，
    /// 剩下的留在队列里等下一轮。前端（ZMODEM 上传）据此做背压，
    /// 否则几 GB 的文件会整块堆在这个队列里。
    pub pending: Arc<AtomicUsize>,
    /// 最近的终端输出（环形，见 `OUTPUT_KEEP`）。
    ///
    /// 终端实例只活在窗口的 JS 里：把标签拖成独立窗口时没法搬 DOM，
    /// 新窗口要重建 xterm，就得靠这段缓冲把「拖出去之前屏幕上的内容」
    /// 补回来，否则拖出去的瞬间就剩一片空白。
    pub output: Arc<Mutex<VecDeque<u8>>>,
}

/// 回放缓冲上限。终端默认滚动 1 万行，80 列 × 1 万行约 800KB，
/// 取 1MB 足够覆盖一屏历史，又不会因为多开会话把内存吃光。
pub const OUTPUT_KEEP: usize = 1024 * 1024;

/// 把一段输出记进回放缓冲，超出上限时从头部裁掉。
///
/// 裁掉的位置可能落在一个多字节字符中间：回放时前端用 TextDecoder 解码，
/// 至多在最老的一行头部出现一个替换字符，比丢掉整段输出划算。
fn remember(output: &Arc<Mutex<VecDeque<u8>>>, chunk: &[u8]) {
    if let Ok(mut buf) = output.lock() {
        buf.extend(chunk.iter().copied());
        let extra = buf.len().saturating_sub(OUTPUT_KEEP);
        if extra > 0 {
            buf.drain(..extra);
        }
    }
}

/// 启动交互式终端线程。
///
/// `on_state` 用于把「已连上 / 已断开」回传给会话注册表；svc 层不直接依赖
/// `AppState`，保持 SSH 能力与界面状态解耦。
pub fn start_shell<F>(
    app: AppHandle,
    session_id: String,
    target: Target,
    cols: u32,
    rows: u32,
    on_state: F,
) -> ShellHandle
where
    F: Fn(&str, &str) + Send + 'static,
{
    let (tx, rx) = mpsc::channel::<ShellCmd>();
    let pending = Arc::new(AtomicUsize::new(0));
    let queue = pending.clone();
    let output = Arc::new(Mutex::new(VecDeque::new()));
    let buffer = output.clone();
    let id = session_id.clone();
    thread::spawn(move || {
        let notify = |status: &str, message: &str| on_state(status, message);
        if let Err(e) = run_shell(
            &app,
            &session_id,
            &target,
            cols,
            rows,
            rx,
            queue,
            buffer,
            &notify,
        ) {
            log_error!("终端 {session_id} 结束: {e}");
            notify("closed", &e.to_string());
            let _ = app.emit(
                "ssh:closed",
                json!({ "sessionId": session_id, "reason": e.to_string() }),
            );
            return;
        }
        notify("closed", "");
        let _ = app.emit(
            "ssh:closed",
            json!({ "sessionId": session_id, "reason": "" }),
        );
    });
    log_info!("终端已启动: {id}");
    ShellHandle {
        tx,
        pending,
        output,
    }
}

fn run_shell(
    app: &AppHandle,
    session_id: &str,
    target: &Target,
    cols: u32,
    rows: u32,
    rx: mpsc::Receiver<ShellCmd>,
    pending: Arc<AtomicUsize>,
    output: Arc<Mutex<VecDeque<u8>>>,
    notify: &dyn Fn(&str, &str),
) -> AppResult<()> {
    let session = open_session(target)?;
    let mut channel = session.channel_session()?;
    channel.request_pty(PTY_TERM, None, Some((cols, rows, 0, 0)))?;
    channel.shell()?;
    session.set_blocking(false);
    notify("open", "");

    let mut buf = [0u8; 8192];
    // 窗口满时写不完的输入留在这里，下一轮接着写。终端键入偶尔丢几个字节
    // 用户看不出来，ZMODEM 的数据块丢一个字节就是坏包，所以必须缓冲。
    let mut outbox: Vec<u8> = Vec::new();
    loop {
        let mut idle = true;
        // 通道窗口满、一个字节都写不进去：本轮要歇一下，否则会原地空转
        let mut stalled = false;

        loop {
            match channel.read(&mut buf) {
                Ok(0) => {
                    // 对端关闭
                    channel.send_eof().ok();
                    channel.wait_close().ok();
                    session.disconnect(None, "", None).ok();
                    return Ok(());
                }
                Ok(n) => {
                    idle = false;
                    // 先记回放缓冲再广播：新窗口 attach 时拿到的快照与
                    // 之后实时收到的数据不会漏掉也不会重复
                    remember(&output, &buf[..n]);
                    let _ = app.emit(
                        "ssh:data",
                        json!({ "sessionId": session_id, "data": b64(&buf[..n]) }),
                    );
                }
                Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => break,
                Err(_) => {
                    channel.send_eof().ok();
                    session.disconnect(None, "", None).ok();
                    return Ok(());
                }
            }
        }

        while let Ok(cmd) = rx.try_recv() {
            idle = false;
            match cmd {
                ShellCmd::Input(data) => outbox.extend_from_slice(&data),
                ShellCmd::Resize(c, r) => {
                    channel.request_pty_size(c, r, None, None).ok();
                }
                ShellCmd::Close => {
                    channel.send_eof().ok();
                    channel.wait_close().ok();
                    session.disconnect(None, "", None).ok();
                    return Ok(());
                }
            }
        }

        if !outbox.is_empty() {
            let mut written = 0;
            while written < outbox.len() {
                match channel.write(&outbox[written..]) {
                    Ok(0) => break,
                    Ok(n) => written += n,
                    Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => break,
                    Err(_) => {
                        channel.send_eof().ok();
                        channel.wait_close().ok();
                        session.disconnect(None, "", None).ok();
                        return Ok(());
                    }
                }
            }
            if written > 0 {
                outbox.drain(..written);
                channel.flush().ok();
            }
            pending.store(outbox.len(), Ordering::Relaxed);
            stalled = written == 0 && !outbox.is_empty();
        }

        if idle {
            thread::sleep(Duration::from_millis(4));
        } else if stalled {
            // 只歇 1ms：写队列卡住时也要让读方向保持吞吐
            thread::sleep(Duration::from_millis(1));
        }
    }
}

// ---------------------------------------------------------------- SFTP

pub enum SftpOp {
    List(String),
    /// 登录用户家目录（`realpath(".")`），文件窗格首次定位用
    Home,
    Read(String),
    /// (路径, 内容, 是否允许覆盖)。`false` 时目标已存在会返回 `EXISTS_MARK` 错误，
    /// 由界面确认后带 `true` 重试——不做静默覆盖（见 `error::exists_error`）。
    Write(String, Vec<u8>, bool),
    /// (本地路径, 远端路径, 是否允许覆盖)
    Upload(String, String, bool),
    /// (远端路径, 本地路径, 是否允许覆盖)
    Download(String, String, bool),
    Mkdir(String),
    Remove(String, bool),
    Rename(String, String),
    /// 八进制权限，例如 0o644
    Chmod(String, u32),
}

#[derive(Clone)]
pub struct SftpHandle {
    pub tx: mpsc::Sender<(SftpOp, mpsc::Sender<AppResult<Value>>)>,
}

pub fn start_sftp(target: Target) -> AppResult<SftpHandle> {
    let (tx, rx) = mpsc::channel::<(SftpOp, mpsc::Sender<AppResult<Value>>)>();
    // 先用一条探测会话确认可用，避免异步失败难以反馈
    drop(open_session(&target)?);

    let worker = target.clone();
    thread::spawn(move || {
        let session = match open_session(&worker) {
            Ok(s) => s,
            Err(e) => {
                while let Ok((_, reply)) = rx.recv() {
                    let _ = reply.send(Err(AppError::new(e.to_string())));
                }
                return;
            }
        };
        let sftp = match session.sftp() {
            Ok(s) => s,
            Err(e) => {
                let msg = format!("{e}");
                while let Ok((_, reply)) = rx.recv() {
                    let _ = reply.send(Err(AppError::new(msg.clone())));
                }
                return;
            }
        };
        while let Ok((op, reply)) = rx.recv() {
            let _ = reply.send(handle_sftp(&sftp, op));
        }
        session.disconnect(None, "", None).ok();
    });
    Ok(SftpHandle { tx })
}

fn to_entry(path: &Path, stat: &ssh2::FileStat) -> SftpEntry {
    let name = path
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| path.to_string_lossy().to_string());
    let perm = stat.perm.unwrap_or(0);
    SftpEntry {
        name,
        path: path.to_string_lossy().to_string(),
        is_dir: stat.is_dir(),
        // S_IFLNK：符号链接在 SFTP 里由 lstat 结果判定，指向的目录不算目录
        is_link: perm & 0o170000 == 0o120000,
        size: stat.size.unwrap_or(0),
        modified: stat.mtime.unwrap_or(0) as u32,
        permissions: perm,
        // SFTP 协议只给数字 uid/gid，拿不到用户名；界面在两处显示口径不同是有意的
        owner: stat.uid.map(|v| v.to_string()).unwrap_or_default(),
        group: stat.gid.map(|v| v.to_string()).unwrap_or_default(),
    }
}

fn list_dir(sftp: &ssh2::Sftp, dir: &str) -> AppResult<Value> {
    let path = Path::new(dir);
    let listing = sftp
        .readdir(path)
        .map_err(|e| AppError::new(format!("打开目录 {dir} 失败: {e}")))?;
    let mut entries: Vec<SftpEntry> = listing
        .iter()
        .map(|(p, stat)| to_entry(p, stat))
        .collect();
    entries.sort_by(|a, b| match (a.is_dir, b.is_dir) {
        (true, false) => std::cmp::Ordering::Less,
        (false, true) => std::cmp::Ordering::Greater,
        _ => a.name.to_lowercase().cmp(&b.name.to_lowercase()),
    });
    Ok(serde_json::to_value(entries)?)
}

fn read_remote(sftp: &ssh2::Sftp, path: &str, max: usize) -> AppResult<Vec<u8>> {
    let mut file = sftp
        .open(Path::new(path))
        .map_err(|e| AppError::new(format!("打开 {path} 失败: {e}")))?;
    let mut buf = Vec::new();
    let mut chunk = [0u8; 16384];
    loop {
        let n = file.read(&mut chunk)?;
        if n == 0 {
            break;
        }
        if buf.len() + n > max {
            return Err(AppError::new(format!("文件超过 {max} 字节上限")));
        }
        buf.extend_from_slice(&chunk[..n]);
    }
    Ok(buf)
}

fn remove_recursive(sftp: &ssh2::Sftp, path: &str) -> AppResult<()> {
    if path.trim().is_empty() || path == "/" || path == "." || path == ".." {
        return Err(AppError::new("拒绝删除根路径"));
    }
    let stat = sftp
        .lstat(Path::new(path))
        .map_err(|e| AppError::new(format!("stat {path} 失败: {e}")))?;
    if stat.is_dir() {
        let listing = sftp
            .readdir(Path::new(path))
            .map_err(|e| AppError::new(format!("读取目录 {path} 失败: {e}")))?;
        for (child, _) in listing {
            remove_recursive(sftp, &child.to_string_lossy())?;
        }
        sftp.rmdir(Path::new(path))
            .map_err(|e| AppError::new(format!("删除目录 {path} 失败: {e}")))?;
    } else {
        sftp.unlink(Path::new(path))
            .map_err(|e| AppError::new(format!("删除文件 {path} 失败: {e}")))?;
    }
    Ok(())
}

/// 远端目标已有的元数据。`stat` 失败一律当作"不存在"：真正的失败留给后面的
/// `create` / `open` 用原始错误报出来，避免把"没权限 stat"误报成"文件不存在"。
fn remote_meta(sftp: &ssh2::Sftp, path: &str) -> Option<(u64, Option<u64>)> {
    sftp.stat(Path::new(path))
        .ok()
        .map(|st| (st.size.unwrap_or(0), st.mtime.map(|v| v as u64)))
}

/// 本地目标已有的元数据（下载前的覆盖判断用）。提权通道（`elevated.rs`）共用同一口径。
pub(crate) fn local_meta(path: &str) -> Option<(u64, Option<u64>)> {
    let meta = fs::metadata(path).ok()?;
    let modified = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs());
    Some((meta.len(), modified))
}

fn handle_sftp(sftp: &ssh2::Sftp, op: SftpOp) -> AppResult<Value> {
    match op {
        SftpOp::List(dir) => list_dir(sftp, &dir),
        SftpOp::Home => {
            // realpath(".") 由服务端解析，得到登录用户的绝对家目录（避免前端猜 /home/xxx）
            let home = sftp
                .realpath(Path::new("."))
                .map_err(|e| AppError::new(format!("读取家目录失败: {e}")))?;
            Ok(json!({ "path": home.to_string_lossy() }))
        }
        SftpOp::Read(path) => {
            let data = read_remote(sftp, &path, 4 * 1024 * 1024)?;
            Ok(json!({ "path": path, "content": b64(&data), "size": data.len() }))
        }
        SftpOp::Write(path, data, overwrite) => {
            if !overwrite {
                if let Some((size, modified)) = remote_meta(sftp, &path) {
                    return Err(exists_error("remote", &path, size, modified));
                }
            }
            let mut file = sftp
                .create(Path::new(&path))
                .map_err(|e| AppError::new(format!("创建 {path} 失败: {e}")))?;
            file.write_all(&data)?;
            Ok(json!({ "path": path, "bytes": data.len() }))
        }
        SftpOp::Upload(local, remote, overwrite) => {
            let data = fs::read(&local)?;
            if !overwrite {
                if let Some((size, modified)) = remote_meta(sftp, &remote) {
                    return Err(exists_error("remote", &remote, size, modified));
                }
            }
            let mut file = sftp
                .create(Path::new(&remote))
                .map_err(|e| AppError::new(format!("创建 {remote} 失败: {e}")))?;
            file.write_all(&data)?;
            Ok(json!({ "remote": remote, "bytes": data.len() }))
        }
        SftpOp::Download(remote, local, overwrite) => {
            if !overwrite {
                if let Some((size, modified)) = local_meta(&local) {
                    return Err(exists_error("local", &local, size, modified));
                }
            }
            let data = read_remote(sftp, &remote, 256 * 1024 * 1024)?;
            fs::write(&local, &data)?;
            Ok(json!({ "local": local, "bytes": data.len() }))
        }
        SftpOp::Mkdir(path) => {
            sftp.mkdir(Path::new(&path), 0o755)
                .map_err(|e| AppError::new(format!("创建目录 {path} 失败: {e}")))?;
            Ok(json!({ "path": path }))
        }
        SftpOp::Remove(path, recursive) => {
            if recursive {
                remove_recursive(sftp, &path)?;
            } else {
                sftp.unlink(Path::new(&path))
                    .map_err(|e| AppError::new(format!("删除 {path} 失败: {e}")))?;
            }
            Ok(json!({ "path": path }))
        }
        SftpOp::Rename(from, to) => {
            sftp.rename(Path::new(&from), Path::new(&to), None)
                .map_err(|e| AppError::new(format!("重命名失败: {e}")))?;
            Ok(json!({ "from": from, "to": to }))
        }
        SftpOp::Chmod(path, mode) => {
            let attr = ssh2::FileStat {
                size: None,
                uid: None,
                gid: None,
                perm: Some(mode),
                atime: None,
                mtime: None,
            };
            sftp.setstat(Path::new(&path), attr)
                .map_err(|e| AppError::new(format!("修改权限失败: {e}")))?;
            Ok(json!({ "path": path, "mode": mode }))
        }
    }
}

// ---------------------------------------------------------------- 本地端口转发

pub struct TunnelHandle {
    stop: Arc<AtomicBool>,
}

impl TunnelHandle {
    pub fn stop(&self) {
        self.stop.store(true, Ordering::SeqCst);
    }
}

/// 每条转发连接使用独立 SSH 会话：libssh2 会话不可跨线程共享，
/// 换取的是零锁竞争与连接间故障隔离。
pub fn start_tunnel(
    target: Target,
    bind_port: u16,
    remote_host: String,
    remote_port: u16,
) -> AppResult<(TunnelHandle, u16)> {
    let listener = TcpListener::bind(("127.0.0.1", bind_port))
        .map_err(|e| AppError::new(format!("绑定 127.0.0.1:{bind_port} 失败: {e}")))?;
    let actual_port = listener.local_addr()?.port();
    listener.set_nonblocking(true)?;

    let stop = Arc::new(AtomicBool::new(false));
    let flag = stop.clone();
    let remote_log = remote_host.clone();
    thread::spawn(move || {
        loop {
            if flag.load(Ordering::SeqCst) {
                break;
            }
            match listener.accept() {
                Ok((stream, _)) => {
                    let t = target.clone();
                    let rh = remote_host.clone();
                    thread::spawn(move || {
                        if let Err(e) = forward(stream, &t, &rh, remote_port) {
                            log_error!("转发连接异常: {e}");
                        }
                    });
                }
                Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    thread::sleep(Duration::from_millis(30));
                }
                Err(e) => {
                    log_error!("监听中断: {e}");
                    break;
                }
            }
        }
    });

    log_info!("隧道已启动 127.0.0.1:{actual_port} -> {remote_log}:{remote_port}");
    Ok((TunnelHandle { stop }, actual_port))
}

/// 非阻塞套接字上的完整写入。
///
/// `write_all` 遇到 `WouldBlock`（发送缓冲区满）会直接返回错误，转发循环把它当成
/// 致命错误就会掐断连接、丢掉这段数据。这里退让重试到写完，并设一个上限避免卡死。
fn write_all_retry<W: Write>(writer: &mut W, data: &[u8]) -> io::Result<()> {
    const DEADLINE: Duration = Duration::from_secs(30);
    let started = Instant::now();
    let mut written = 0;
    while written < data.len() {
        match writer.write(&data[written..]) {
            Ok(0) => {
                return Err(io::Error::new(
                    io::ErrorKind::WriteZero,
                    "写入返回 0 字节",
                ))
            }
            Ok(n) => written += n,
            Err(ref e) if e.kind() == io::ErrorKind::Interrupted => {}
            Err(ref e) if e.kind() == io::ErrorKind::WouldBlock => {
                if started.elapsed() > DEADLINE {
                    return Err(io::Error::new(io::ErrorKind::TimedOut, "写入超时"));
                }
                thread::sleep(Duration::from_millis(2));
            }
            Err(e) => return Err(e),
        }
    }
    Ok(())
}

fn forward(
    mut stream: TcpStream,
    target: &Target,
    remote_host: &str,
    remote_port: u16,
) -> AppResult<()> {
    let session = open_session(target)?;
    let mut channel = session
        .channel_direct_tcpip(remote_host, remote_port, None)
        .map_err(|e| AppError::new(format!("打开转发通道失败: {e}")))?;
    session.set_blocking(false);
    stream.set_nonblocking(true)?;

    let mut buf = [0u8; 16384];
    loop {
        let mut idle = true;

        match channel.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                idle = false;
                if write_all_retry(&mut stream, &buf[..n]).is_err() {
                    break;
                }
            }
            Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {}
            Err(_) => break,
        }

        match stream.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                idle = false;
                // 远端窗口满时同样会 WouldBlock，不能当错误吞掉
                write_all_retry(&mut channel, &buf[..n]).ok();
                channel.flush().ok();
            }
            Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {}
            Err(_) => break,
        }

        if idle {
            thread::sleep(Duration::from_millis(4));
        }
    }
    channel.send_eof().ok();
    channel.wait_close().ok();
    session.disconnect(None, "", None).ok();
    Ok(())
}
