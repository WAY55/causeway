//! 随导入落地的私钥。
//!
//! 导出件里带的是私钥**内容**（用户勾了「导出私钥」），导入时没法直接当成路径用，
//! 所以统一落到数据目录的 `keys/<主机 id>.pem`，再把 `hosts.json` 的
//! `private_key_path` 指过去——换台机器导入后就能直接连接，不必再手工挑文件。
//!
//! 落盘规则：
//! * 文件名只用主机 id（uuid），不接受文件里给出的任何路径，避免被写到目录之外；
//! * Unix 上权限收紧到 0600；Windows 依赖用户配置目录本身的 ACL；
//! * 删除主机时只清理 `keys/` 目录下的文件（用户自己挑的私钥一律不碰）。

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use crate::error::AppResult;
use crate::paths;

/// 导入件里私钥内容的上限：正常的 OpenSSH / PEM 私钥都远小于这个数
pub const MAX_KEY_BYTES: usize = 64 * 1024;

pub fn dir() -> PathBuf {
    paths::data_dir().join("keys")
}

/// 把私钥内容写成 `keys/<host_id>.pem`，返回可写进 `private_key_path` 的路径。
pub fn save(host_id: &str, content: &str) -> AppResult<PathBuf> {
    let dir = dir();
    fs::create_dir_all(&dir)?;
    let path = dir.join(format!("{host_id}.pem"));
    write_private(&path, content)?;
    Ok(path)
}

fn write_private(path: &Path, content: &str) -> std::io::Result<()> {
    // 先删后排：`mode` 只在新建时生效，覆盖旧文件会继承旧权限
    let _ = fs::remove_file(path);
    let mut file = options().open(path)?;
    file.write_all(content.as_bytes())?;
    file.flush()?;
    tighten(path)?;
    Ok(())
}

#[cfg(unix)]
fn options() -> fs::OpenOptions {
    use std::os::unix::fs::OpenOptionsExt;
    let mut options = fs::OpenOptions::new();
    options.write(true).create(true).truncate(true).mode(0o600);
    options
}

#[cfg(not(unix))]
fn options() -> fs::OpenOptions {
    let mut options = fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    options
}

#[cfg(unix)]
fn tighten(path: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, fs::Permissions::from_mode(0o600))
}

#[cfg(not(unix))]
fn tighten(_path: &Path) -> std::io::Result<()> {
    Ok(())
}

/// 这个路径是不是本模块管的（`keys/` 目录下）。删除主机时据此决定要不要删文件。
pub fn is_managed(path: &str) -> bool {
    if path.trim().is_empty() {
        return false;
    }
    let dir = dir();
    Path::new(path)
        .parent()
        .map(|parent| parent == dir)
        .unwrap_or(false)
}

/// 删除主机时清理跟着导入落地的私钥；用户自己挑的私钥不动。
pub fn remove_managed(path: &str) {
    if is_managed(path) {
        let _ = fs::remove_file(path);
    }
}
