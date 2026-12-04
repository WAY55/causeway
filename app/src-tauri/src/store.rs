use std::fs;
use std::path::Path;

use serde_json::Value;

use crate::error::{AppError, AppResult};
use crate::groups::GroupBook;
use crate::model::{HistoryEntry, Host, RuntimeInfo, Settings, Snippet};
use crate::paths;
use crate::{log_error, log_info, log_warn};

/// 原子写：先写 .tmp 再替换，避免半截文件。
///
/// `std::fs::rename` 在 Windows 上走 `MoveFileEx(MOVEFILE_REPLACE_EXISTING)`，可以直接
/// 覆盖已存在的目标，不需要先删。先删再改名中间有空窗，崩在那一瞬就两边的文件都没了。
pub(crate) fn write_atomic(path: &Path, content: &str) -> AppResult<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension("tmp");
    fs::write(&tmp, content)?;
    match fs::rename(&tmp, path) {
        Ok(()) => Ok(()),
        Err(rename_err) => {
            // 目标被别的进程占着（杀毒、索引、另一实例）时 rename 会失败。
            // 这时才退回「删了再改名」，并把风险记进日志。
            if !path.exists() {
                return Err(rename_err.into());
            }
            log_warn!(
                "{} 直接替换失败（{rename_err}），退回删除后重命名",
                path.display()
            );
            fs::remove_file(path)?;
            fs::rename(&tmp, path)?;
            Ok(())
        }
    }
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
    let items = match serde_json::from_str::<Value>(&raw) {
        Ok(Value::Array(items)) => items,
        Ok(other) => {
            // 文件能解析但不是数组：整体隔离，绝不清空覆盖
            quarantine(&path, &format!("顶层不是数组，而是 {}", kind_of(&other)));
            return Vec::new();
        }
        Err(e) => {
            quarantine(&path, &e.to_string());
            return Vec::new();
        }
    };

    // 逐条解析：一条记录坏了只丢这一条，不能让它把整份主机列表带走。
    let mut list = Vec::with_capacity(items.len());
    let mut rejected = Vec::new();
    for item in items {
        match serde_json::from_value::<Host>(item.clone()) {
            Ok(mut host) => {
                if host.id.trim().is_empty() {
                    host.id = uuid::Uuid::new_v4().to_string();
                }
                list.push(host);
            }
            Err(e) => {
                log_warn!("跳过一条无法解析的主机记录: {e}");
                rejected.push(item);
            }
        }
    }

    if !rejected.is_empty() {
        // 坏记录单独留一份，方便用户手工修；原文件在下次保存前不动
        let dump = path.with_file_name("hosts.rejected.json");
        match serde_json::to_string_pretty(&rejected) {
            Ok(text) => {
                if let Err(e) = fs::write(&dump, text) {
                    log_warn!("写出 {} 失败: {e}", dump.display());
                }
            }
            Err(e) => log_warn!("序列化被拒记录失败: {e}"),
        }
        log_error!(
            "hosts.json 有 {} 条记录无法解析，已跳过；原始内容见 {}",
            rejected.len(),
            dump.display()
        );
    }

    list
}

fn kind_of(value: &Value) -> &'static str {
    match value {
        Value::Null => "null",
        Value::Bool(_) => "布尔值",
        Value::Number(_) => "数字",
        Value::String(_) => "字符串",
        Value::Array(_) => "数组",
        Value::Object(_) => "对象",
    }
}

/// 损坏时隔离原文件，绝不清空覆盖
fn quarantine(path: &Path, reason: &str) {
    let stamp = chrono::Local::now().format("%Y%m%d-%H%M%S");
    let target = path.with_file_name(format!("hosts.json.corrupt-{stamp}"));
    let _ = fs::rename(path, &target);
    log_error!(
        "hosts.json 解析失败（{reason}），已隔离为 {}",
        target.display()
    );
}

pub fn save_hosts(hosts: &[Host]) -> AppResult<()> {
    let json = serde_json::to_string_pretty(hosts)?;
    write_atomic(&paths::hosts_path(), &json)?;
    log_info!("已保存 {} 台主机", hosts.len());
    Ok(())
}

/// 分组树：文件缺失或损坏都退回「没有显式分组」，界面仍会按主机的 group 字段渲染
pub fn load_groups() -> GroupBook {
    load_json(paths::groups_path(), "groups.json")
}

pub fn save_groups(book: &GroupBook) -> AppResult<()> {
    save_json(paths::groups_path(), book)
}

pub fn load_settings() -> Settings {
    let path = paths::settings_path();
    if !path.exists() {
        return Settings::default();
    }
    let raw = match fs::read_to_string(&path) {
        Ok(v) => v,
        Err(e) => {
            log_error!("读取 config.json 失败: {e}");
            return Settings::default();
        }
    };
    let value: Value = match serde_json::from_str(&raw) {
        Ok(v) => v,
        Err(e) => {
            log_error!("config.json 解析失败（{e}），使用默认配置");
            return Settings::default();
        }
    };

    let (settings, migrated) = migrate_settings(value);
    if migrated {
        match save_settings(&settings) {
            Ok(()) => log_info!("config.json 已升级为权限分级格式"),
            Err(e) => log_warn!("config.json 回写失败: {e}"),
        }
    }
    settings
}

/// 旧配置迁移。
///
/// 1. `writePolicy: confirm|allow|deny` → `permissions.global: askAll|allowAll|askAll`。
///    `deny`（一律拒绝）并入「所有命令均需审批」——同样不会被静默放行，只是从硬拒变成
///    需要用户当场点一下，语义更贴近新的三档模型。
/// 2. 缺少 `mcp.autoStart` 时沿用 `mcp.enabled`，保留老版本「上次在跑就自启」的行为。
///
/// 字段本身不合法时只返回默认值且**不回写**，避免把用户的原文件覆盖掉。
fn migrate_settings(mut value: Value) -> (Settings, bool) {
    let mut migrated = false;

    if let Some(obj) = value.as_object_mut() {
        if let Some(legacy) = obj.remove("writePolicy") {
            migrated = true;
            let level = match legacy.as_str().unwrap_or("confirm") {
                "allow" => "allowAll",
                "deny" => {
                    log_warn!("旧配置 writePolicy=deny 已迁移为「所有命令均需审批」");
                    "askAll"
                }
                _ => "askAll",
            };
            if obj.get("permissions").is_none() {
                obj.insert(
                    "permissions".to_string(),
                    serde_json::json!({ "global": level }),
                );
            }
        }
    }

    let has_auto_start = value.pointer("/mcp/autoStart").is_some();
    let enabled = value
        .pointer("/mcp/enabled")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    let mut settings: Settings = match serde_json::from_value(value) {
        Ok(v) => v,
        Err(e) => {
            log_error!("config.json 字段不合法（{e}），使用默认配置且不回写");
            return (Settings::default(), false);
        }
    };

    if !has_auto_start {
        settings.mcp.auto_start = enabled;
        migrated = true;
    }
    (settings, migrated)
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
}pub fn save_history(history: &[HistoryEntry]) -> AppResult<()> {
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
