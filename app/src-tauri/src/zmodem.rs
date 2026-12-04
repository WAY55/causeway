//! 终端里 `rz` / `sz` 的本地文件读写。
//!
//! ZMODEM 协议本身在前端跑（zmodem.js，和 SSH 共用同一条 pty 字节流），
//! 后端只负责两头：把本地文件**分块**读给前端、把收到的数据块顺序落盘。
//!
//! 为什么分块而不是一次读整个文件：`sz` 传一个几 GB 的包时，整块读会让
//! webview 进程直接爆内存；分块也能让前端按 pty 队列深度做背压。
//!
//! 句柄表故意放在模块内的静态表里而不是 `AppState`：它只服务于
//! 「一次传输」这种短生命周期，和主机/会话状态没有关系，也就不该跟着
//! 会话注册表一起被序列化或广播。

use std::collections::HashMap;
use std::fs::{File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use base64::Engine;
use serde::Serialize;

use crate::error::{AppError, AppResult};

/// 单次读块的上限。前端按 32 KB 请求，这里只做兜底。
const MAX_CHUNK: u32 = 1024 * 1024;

#[derive(Default)]
struct Pool {
    next: u64,
    read: HashMap<u64, File>,
    write: HashMap<u64, File>,
}

fn pool() -> &'static Mutex<Pool> {
    static POOL: OnceLock<Mutex<Pool>> = OnceLock::new();
    POOL.get_or_init(|| {
        Mutex::new(Pool {
            next: 1,
            ..Pool::default()
        })
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadSource {
    pub handle: u64,
    pub name: String,
    pub size: u64,
    /// epoch 秒；取不到时为 0（ZMODEM 允许不带 mtime）
    pub mtime: i64,
    /// 0o644 之类；Windows 上统一回 0o644
    pub mode: u32,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteTarget {
    pub handle: u64,
    pub path: String,
    pub name: String,
}

#[cfg(unix)]
fn unix_mode(meta: &std::fs::Metadata) -> u32 {
    use std::os::unix::fs::PermissionsExt;
    meta.permissions().mode() & 0o777
}

#[cfg(not(unix))]
fn unix_mode(_meta: &std::fs::Metadata) -> u32 {
    0o644
}

/// 远端给的文件名不可信：只取最后一段、去掉控制字符和 Windows 非法字符。
///
/// 这一步是安全边界——不能让 `sz` 发个 `../../.ssh/authorized_keys` 就把
/// 文件写到下载目录之外。
fn sanitize_name(name: &str) -> String {
    let base = name.rsplit(['/', '\\']).next().unwrap_or("").trim();
    let mut out = String::with_capacity(base.len());
    for ch in base.chars() {
        let bad = ch.is_control() || matches!(ch, '<' | '>' | ':' | '"' | '|' | '?' | '*');
        out.push(if bad { '_' } else { ch });
    }
    // Windows 不接受结尾的空格和点；空名、`.`、`..` 一并兜底
    let trimmed = out.trim_end_matches([' ', '.']).trim_start().to_string();
    if trimmed.is_empty() || trimmed == "." || trimmed == ".." {
        return "download".to_string();
    }
    if trimmed.len() > 180 {
        let mut cut = 180;
        while !trimmed.is_char_boundary(cut) {
            cut -= 1;
        }
        return trimmed[..cut].to_string();
    }
    trimmed
}

/// 建一个新文件，同名时依次试 `名字 (1).ext`、`名字 (2).ext`……
///
/// 用 `create_new` 而不是「先查存在再创建」：后者在极端情况下会覆盖
/// 用户在对话框打开期间刚放进去的同名文件。
fn create_unique(dir: &Path, name: &str) -> AppResult<(File, PathBuf)> {
    let clean = sanitize_name(name);
    let path = Path::new(&clean);
    let stem = path
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "download".to_string());
    let ext = path
        .extension()
        .map(|e| format!(".{}", e.to_string_lossy()))
        .unwrap_or_default();

    for index in 0..1000u32 {
        let candidate = if index == 0 {
            dir.join(&clean)
        } else {
            dir.join(format!("{stem} ({index}){ext}"))
        };
        match OpenOptions::new().write(true).create_new(true).open(&candidate) {
            Ok(file) => return Ok((file, candidate)),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => {
                return Err(AppError::new(format!("无法创建 {}：{e}", candidate.display())));
            }
        }
    }
    Err(AppError::new("同名文件太多，请换一个下载目录"))
}

// ---------------------------------------------------------------- 上传（rz）

#[tauri::command(async)]
pub fn zmodem_open_read(path: String) -> Result<ReadSource, String> {
    let file = File::open(&path).map_err(|e| format!("打不开 {path}：{e}"))?;
    let meta = file.metadata().map_err(|e| e.to_string())?;
    if meta.is_dir() {
        return Err("选中的是目录，rz 只能上传文件".to_string());
    }
    let name = Path::new(&path)
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "file".to_string());
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);

    let source = ReadSource {
        name,
        size: meta.len(),
        mtime,
        mode: unix_mode(&meta),
        handle: 0,
    };

    let mut guard = pool().lock().unwrap();
    let handle = guard.next;
    guard.next += 1;
    guard.read.insert(handle, file);
    Ok(ReadSource { handle, ..source })
}

#[tauri::command(async)]
pub fn zmodem_read_chunk(handle: u64, length: u32) -> Result<Option<String>, String> {
    let mut buf = vec![0u8; length.clamp(1, MAX_CHUNK) as usize];
    let read = {
        let mut guard = pool().lock().unwrap();
        let file = guard.read.get_mut(&handle).ok_or("读取句柄已失效")?;
        file.read(&mut buf).map_err(|e| e.to_string())?
    };
    if read == 0 {
        return Ok(None);
    }
    buf.truncate(read);
    Ok(Some(base64::engine::general_purpose::STANDARD.encode(&buf)))
}

// ---------------------------------------------------------------- 下载（sz）

#[tauri::command(async)]
pub fn zmodem_open_write(dir: String, name: String) -> Result<WriteTarget, String> {
    let dir_path = PathBuf::from(&dir);
    if !dir_path.is_dir() {
        return Err(format!("下载目录不存在：{dir}"));
    }
    let (file, path) = create_unique(&dir_path, &name).map_err(|e| e.to_string())?;
    let final_name = path
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| name.clone());

    let target = WriteTarget {
        name: final_name,
        path: path.to_string_lossy().to_string(),
        handle: 0,
    };

    let mut guard = pool().lock().unwrap();
    let handle = guard.next;
    guard.next += 1;
    guard.write.insert(handle, file);
    Ok(WriteTarget { handle, ..target })
}

#[tauri::command(async)]
pub fn zmodem_write_chunk(handle: u64, data: String) -> Result<u64, String> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data.as_bytes())
        .map_err(|e| format!("数据块解码失败：{e}"))?;
    let mut guard = pool().lock().unwrap();
    let file = guard.write.get_mut(&handle).ok_or("写入句柄已失效")?;
    file.write_all(&bytes).map_err(|e| e.to_string())?;
    Ok(file.metadata().map(|m| m.len()).unwrap_or(0))
}

#[tauri::command(async)]
pub fn zmodem_close_handle(handle: u64) -> Result<(), String> {
    let mut guard = pool().lock().unwrap();
    if let Some(mut file) = guard.write.remove(&handle) {
        // 传完就刷盘：用户下载完往往立刻拷走或关机
        file.flush().ok();
        file.sync_all().ok();
        return Ok(());
    }
    guard.read.remove(&handle);
    Ok(())
}
