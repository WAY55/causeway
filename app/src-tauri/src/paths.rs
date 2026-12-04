use std::path::PathBuf;

/// 数据目录解析顺序：CAUSEWAY_HOME > SSHMCP_HOME > 平台数据目录/Causeway
///
/// 平台差异由 dirs 抹平：
///   Windows  %APPDATA%\Causeway
///   macOS    ~/Library/Application Support/Causeway
///   Linux    ~/.local/share/Causeway
pub fn data_dir() -> PathBuf {
    for key in ["CAUSEWAY_HOME", "SSHMCP_HOME"] {
        if let Ok(v) = std::env::var(key) {
            if !v.trim().is_empty() {
                return PathBuf::from(v);
            }
        }
    }
    dirs::data_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("Causeway")
}

pub fn ensure_data_dir() -> std::io::Result<PathBuf> {
    let dir = data_dir();
    std::fs::create_dir_all(&dir)?;
    std::fs::create_dir_all(dir.join("logs"))?;
    Ok(dir)
}

pub fn hosts_path() -> PathBuf {
    data_dir().join("hosts.json")
}

pub fn settings_path() -> PathBuf {
    data_dir().join("config.json")
}

pub fn runtime_path() -> PathBuf {
    data_dir().join("runtime.json")
}

/// 分组树（父路径 → 子分组顺序）
pub fn groups_path() -> PathBuf {
    data_dir().join("groups.json")
}

/// 历史命令（最近执行的命令，供「历史命令」窗格使用）
pub fn history_path() -> PathBuf {
    data_dir().join("history.json")
}

/// 常用命令（用户收藏的命令片段）
pub fn snippets_path() -> PathBuf {
    data_dir().join("snippets.json")
}

/// 界面状态（主题、窗格布局与尺寸）
pub fn ui_path() -> PathBuf {
    data_dir().join("ui.json")
}

pub fn known_hosts_path() -> PathBuf {
    data_dir().join("known_hosts")
}

pub fn log_path() -> PathBuf {
    data_dir().join("logs").join("causeway.log")
}
