use std::fs;
use std::path::Path;

use serde_json::Value;

use crate::error::{AppError, AppResult};
use crate::model::{HistoryEntry, Host, RuntimeInfo, Settings, Snippet};
use crate::paths;
use crate::{log_error, log_info};

/// 原子写：先写 .tmp 再替换，避免半截文件
fn write_atomic(path: &Path, content: &str) -> AppResult<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension("tmp");
    fs::write(&tmp, content)?;
    if path.exists() {
        // Windows 上 rename 不能覆盖已存在文件
        fs::remove_file(path)?;
    }
    fs::rename(&tmp, path)?;
    Ok(())
}

pub fn load_hosts() -> Vec<Host> {
    let path = paths::hosts_path();
    if !path.exists() {
        return Vec::new();
    }
    let raw = match fs::read_to_string(&path) {
        Ok(v) => v,
        Err(e) => {
            log_error!("读取 hosts.json 失败: {e}");
            return Vec::new();
        }
    };
    match serde_json::from_str::<Vec<Host>>(&raw) {
        Ok(mut list) => {
            for h in list.iter_mut() {
                if h.id.trim().is_empty() {
                    h.id = uuid::Uuid::new_v4().to_string();
                }
            }
            list
        }
        Err(e) => {
            // 损坏时隔离原文件，绝不清空覆盖
            let stamp = chrono::Local::now().format("%Y%m%d-%H%M%S");
            let quarantine = path.with_file_name(format!("hosts.json.corrupt-{stamp}"));
            let _ = fs::rename(&path, &quarantine);
            log_error!("hosts.json 解析失败（{e}），已隔离为 {}", quarantine.display());
            Vec::new()
        }
    }
}

pub fn save_hosts(hosts: &[Host]) -> AppResult<()> {
    let json = serde_json::to_string_pretty(hosts)?;
    write_atomic(&paths::hosts_path(), &json)?;
    log_info!("已保存 {} 台主机", hosts.len());
    Ok(())
}

pub fn load_settings() -> Settings {
    let path = paths::settings_path();
    if !path.exists() {
        return Settings::default();
    }
    match fs::read_to_string(&path) {
        Ok(raw) => serde_json::from_str::<Settings>(&raw).unwrap_or_else(|e| {
            log_error!("config.json 解析失败（{e}），使用默认配置");
            Settings::default()
        }),
        Err(e) => {
            log_error!("读取 config.json 失败: {e}");
            Settings::default()
        }
    }
}

pub fn save_settings(settings: &Settings) -> AppResult<()> {
    let json = serde_json::to_string_pretty(settings)?;
    write_atomic(&paths::settings_path(), &json)
}

pub fn write_runtime(info: &RuntimeInfo) -> AppResult<()> {
    let json = serde_json::to_string_pretty(info)?;
    write_atomic(&paths::runtime_path(), &json)
}

// ------------------------------------------------------------ 历史命令 / 常用命令

fn load_json<T: serde::de::DeserializeOwned + Default>(path: std::path::PathBuf, what: &str) -> T {
    if !path.exists() {
        return T::default();
    }
    match fs::read_to_string(&path) {
        Ok(raw) => serde_json::from_str(&raw).unwrap_or_else(|e| {
            log_error!("{what} 解析失败（{e}），使用空列表");
            T::default()
        }),
        Err(e) => {
            log_error!("读取 {what} 失败: {e}");
            T::default()
        }
    }
}

fn save_json<T: serde::Serialize>(path: std::path::PathBuf, value: &T) -> AppResult<()> {
    let json = serde_json::to_string_pretty(value)?;
    write_atomic(&path, &json)
}

pub fn load_history() -> Vec<HistoryEntry> {
    load_json(paths::history_path(), "history.json")
}

pub fn save_history(history: &[HistoryEntry]) -> AppResult<()> {
    save_json(paths::history_path(), &history)
}

pub fn load_snippets() -> Vec<Snippet> {
    load_json(paths::snippets_path(), "snippets.json")
}

pub fn save_snippets(snippets: &[Snippet]) -> AppResult<()> {
    save_json(paths::snippets_path(), &snippets)
}

pub fn load_ui() -> Value {
    load_json(paths::ui_path(), "ui.json")
}

pub fn save_ui(ui: &Value) -> AppResult<()> {
    save_json(paths::ui_path(), ui)
}

pub fn find_host(hosts: &[Host], id: &str) -> AppResult<Host> {
    hosts
        .iter()
        .find(|h| h.id == id)
        .cloned()
        .ok_or_else(|| AppError::new(format!("未找到主机 {id}")))
}
