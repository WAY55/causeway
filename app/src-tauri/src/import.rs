//! 主机导入：读回 `export.rs` 写出的快照，解析成预览，再由命令决定采纳哪些。
//!
//! 与导出对称的设计：
//!
//! * **格式自描述**：只认 `format = causeway.hosts`，版本高于当前支持的直接拒绝，
//!   而不是“能解析多少算多少”——半份数据比没有更危险。
//! * **口令无法还原**：导出件里只有单向哈希，导入只能把主机配置带回来，
//!   口令状态一律置为「未保存」，界面必须提示用户重新输入。
//!   哈希本身留在文件里不写进 hosts.json（那里只允许有 `has_password` 标记）。
//! * **冲突交给用户选**：同名称 + 同地址 + 同用户 + 同端口视为同一台机器，
//!   由 `ConflictMode` 决定跳过 / 覆盖 / 导入为副本；重名（但地址不同）自动加后缀。
//!
//! 解析严格、应用宽松：单条坏了只丢这一条（进 `rejected`），不会让整份文件失败。

use std::collections::HashSet;
use std::fs;
use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::error::{AppError, AppResult};
use crate::export::{FORMAT, VERSION};
use crate::groups;
use crate::model::{AuthKind, Host};
use crate::perm::PermissionRule;

/// 16 MB 足够装下几千台主机；再大基本是选错文件了
const MAX_BYTES: u64 = 16 * 1024 * 1024;

// serde 的默认值要和 `model::Host` 保持一致（那边的函数是私有的，这里复刻一份）
fn default_port() -> u16 {
    22
}
fn default_timeout() -> u64 {
    15_000
}
fn default_true() -> bool {
    true
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Document {
    #[serde(default)]
    format: String,
    #[serde(default)]
    version: u32,
    #[serde(default)]
    generator: String,
    #[serde(default)]
    exported_at: String,
    #[serde(default)]
    include_password: bool,
    #[serde(default)]
    hosts: Vec<Value>,
}

/// 文件里的一台主机。字段与导出件一一对应；`id` / `passwordHash` 不参与导入。
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostRecord {
    pub name: String,
    pub host: String,
    #[serde(default = "default_port")]
    pub port: u16,
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub auth: AuthKind,
    #[serde(default)]
    pub private_key_path: String,
    #[serde(default)]
    pub group: String,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub note: String,
    #[serde(default = "default_timeout")]
    pub connect_timeout_ms: u64,
    #[serde(default)]
    pub permission: PermissionRule,
    #[serde(default = "default_true")]
    pub remember_credentials: bool,
    #[serde(default)]
    pub production: bool,
    /// 文件里标记过「有口令」；实际只剩哈希，导入后必须重新输入
    #[serde(default)]
    pub has_password: bool,
    #[serde(default)]
    pub password_hash: Option<String>,
}

/// 解析后的整份文件
pub struct Loaded {
    pub generator: String,
    pub exported_at: String,
    pub include_password: bool,
    pub version: u32,
    /// 与文件 `hosts[]` 一一对应，下标就是前端勾选时传回来的 index
    pub records: Vec<Result<HostRecord, String>>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewHost {
    pub index: usize,
    pub name: String,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub group: String,
    pub tags: Vec<String>,
    pub production: bool,
    /// 文件里带了口令哈希（不可还原）
    pub has_password_hash: bool,
    /// 库里已有同名称 + 同地址 + 同用户 + 同端口的主机
    pub duplicate: bool,
    /// 库里有同名主机但地址不同，导入时会自动改名
    pub name_taken: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Rejected {
    pub index: usize,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Preview {
    pub path: String,
    pub version: u32,
    pub generator: String,
    pub exported_at: String,
    pub include_password: bool,
    pub host_count: usize,
    pub hosts: Vec<PreviewHost>,
    pub rejected: Vec<Rejected>,
}

/// 冲突处理方式，由界面上三个选项之一传入
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ConflictMode {
    /// 已存在的主机不动
    Skip,
    /// 用文件里的配置覆盖已有主机（保留本机已存的口令）
    Replace,
    /// 另存为一台新主机，名称自动加后缀
    Copy,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportReport {
    pub added: usize,
    pub skipped: usize,
    pub replaced: usize,
    /// 因为重名而自动改名的台数（含 split 出来的副本）
    pub renamed: usize,
}

pub fn load(path: &Path) -> AppResult<Loaded> {
    let meta = fs::metadata(path).map_err(|e| AppError::new(format!("打不开文件：{e}")))?;
    if meta.len() > MAX_BYTES {
        return Err(AppError::new("文件超过 16 MB，看起来不是主机导出件"));
    }
    let raw = fs::read_to_string(path).map_err(|e| AppError::new(format!("读取文件失败：{e}")))?;
    let document: Document = serde_json::from_str(&raw)
        .map_err(|e| AppError::new(format!("不是合法的 JSON：{e}")))?;

    if document.format.is_empty() {
        return Err(AppError::new(
            "缺少 format 字段，不是 Causeway 的主机导出文件",
        ));
    }
    if document.format != FORMAT {
        return Err(AppError::new(format!(
            "不是 Causeway 的主机导出文件（format={}）",
            document.format
        )));
    }
    if document.version > VERSION {
        return Err(AppError::new(format!(
            "文件版本 v{} 比当前支持的 v{VERSION} 新，请升级 Causeway 后再导入",
            document.version
        )));
    }

    let records = document
        .hosts
        .into_iter()
        .enumerate()
        .map(|(index, value)| parse_record(value).map_err(|e| format!("第 {} 条：{e}", index + 1)))
        .collect();

    Ok(Loaded {
        generator: document.generator,
        exported_at: document.exported_at,
        include_password: document.include_password,
        version: document.version,
        records,
    })
}

fn parse_record(value: Value) -> Result<HostRecord, String> {
    let mut record: HostRecord = serde_json::from_value(value).map_err(|e| e.to_string())?;
    record.name = record.name.trim().to_string();
    record.host = record.host.trim().to_string();
    if record.name.is_empty() {
        return Err("缺少名称".to_string());
    }
    if record.host.is_empty() {
        return Err("缺少地址".to_string());
    }
    if record.port == 0 {
        record.port = default_port();
    }
    record.username = record.username.trim().to_string();
    record.private_key_path = record.private_key_path.trim().to_string();
    record.group = groups::normalize(&record.group);
    record.note = record.note.trim().to_string();
    record.tags = record
        .tags
        .into_iter()
        .map(|tag| tag.trim().to_string())
        .filter(|tag| !tag.is_empty())
        .collect();
    // 外部文件里的超时是任意数：夹到与人手输入同量级的区间，避免 0 或天文数字
    record.connect_timeout_ms = record.connect_timeout_ms.clamp(1_000, 600_000);
    Ok(record)
}

fn same_machine(existing: &Host, record: &HostRecord) -> bool {
    existing.host.trim().eq_ignore_ascii_case(&record.host)
        && existing.port == record.port
        && existing.username.trim() == record.username
        && existing.name.trim().eq_ignore_ascii_case(&record.name)
}

pub fn preview(path: &Path, existing: &[Host]) -> AppResult<Preview> {
    let loaded = load(path)?;
    let mut hosts = Vec::new();
    let mut rejected = Vec::new();
    for (index, item) in loaded.records.into_iter().enumerate() {
        match item {
            Ok(record) => hosts.push(PreviewHost {
                index,
                duplicate: existing.iter().any(|host| same_machine(host, &record)),
                name_taken: existing
                    .iter()
                    .any(|host| host.name.trim().eq_ignore_ascii_case(&record.name)),
                name: record.name,
                host: record.host,
                port: record.port,
                username: record.username,
                group: record.group,
                tags: record.tags,
                production: record.production,
                has_password_hash: record.password_hash.is_some(),
            }),
            Err(reason) => rejected.push(Rejected { index, reason }),
        }
    }
    Ok(Preview {
        path: path.to_string_lossy().into_owned(),
        version: loaded.version,
        generator: loaded.generator,
        exported_at: loaded.exported_at,
        include_password: loaded.include_password,
        host_count: hosts.len(),
        hosts,
        rejected,
    })
}

/// 把选中的条目合并进 `hosts`（原地修改，调用方负责落盘）。
pub fn apply(
    hosts: &mut Vec<Host>,
    loaded: &Loaded,
    indexes: &[usize],
    mode: ConflictMode,
) -> ImportReport {
    let mut report = ImportReport {
        added: 0,
        skipped: 0,
        replaced: 0,
        renamed: 0,
    };
    let mut seen = HashSet::new();

    for index in indexes {
        if !seen.insert(*index) {
            continue;
        }
        let record = match loaded.records.get(*index) {
            Some(Ok(record)) => record,
            _ => {
                report.skipped += 1;
                continue;
            }
        };

        let existing_at = hosts.iter().position(|host| same_machine(host, record));
        if let Some(at) = existing_at {
            match mode {
                ConflictMode::Skip => {
                    report.skipped += 1;
                    continue;
                }
                ConflictMode::Replace => {
                    let target = &mut hosts[at];
                    // 口令状态是本机的，不跟着文件走：文件里只有不可还原的哈希
                    let keep_remember = target.remember_credentials;
                    let keep_has_password = target.has_password;
                    apply_fields(target, record);
                    target.remember_credentials = keep_remember || record.remember_credentials;
                    target.has_password = keep_has_password;
                    report.replaced += 1;
                    continue;
                }
                ConflictMode::Copy => {}
            }
        }

        let (name, renamed) = unique_name(hosts, &record.name);
        hosts.push(build_host(record, name));
        report.added += 1;
        if renamed {
            report.renamed += 1;
        }
    }

    report
}

fn build_host(record: &HostRecord, name: String) -> Host {
    Host {
        id: uuid::Uuid::new_v4().to_string(),
        name,
        host: record.host.clone(),
        port: record.port,
        username: record.username.clone(),
        auth: record.auth,
        private_key_path: record.private_key_path.clone(),
        group: record.group.clone(),
        tags: record.tags.clone(),
        note: record.note.clone(),
        connect_timeout_ms: record.connect_timeout_ms,
        permission: record.permission.clone(),
        remember_credentials: record.remember_credentials,
        // 不写 hosts.json 里的口令标记：密钥环里本来就没有这台的条目
        has_password: false,
        production: record.production,
    }
}

fn apply_fields(target: &mut Host, record: &HostRecord) {
    target.name = record.name.clone();
    target.host = record.host.clone();
    target.port = record.port;
    target.username = record.username.clone();
    target.auth = record.auth;
    target.private_key_path = record.private_key_path.clone();
    target.group = record.group.clone();
    target.tags = record.tags.clone();
    target.note = record.note.clone();
    target.connect_timeout_ms = record.connect_timeout_ms;
    target.permission = record.permission.clone();
    target.production = record.production;
}

/// 「原名」被占用时依次尝试 `原名（导入）`、`原名（导入 2）`…
fn unique_name(hosts: &[Host], base: &str) -> (String, bool) {
    if !hosts
        .iter()
        .any(|host| host.name.trim().eq_ignore_ascii_case(base))
    {
        return (base.to_string(), false);
    }
    let mut seq = 1u32;
    loop {
        let candidate = if seq == 1 {
            format!("{base}（导入）")
        } else {
            format!("{base}（导入 {seq}）")
        };
        if !hosts
            .iter()
            .any(|host| host.name.trim().eq_ignore_ascii_case(&candidate))
        {
            return (candidate, true);
        }
        seq += 1;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn record(name: &str, host: &str, port: u16, user: &str, group: &str) -> HostRecord {
        HostRecord {
            name: name.into(),
            host: host.into(),
            port,
            username: user.into(),
            auth: AuthKind::Password,
            private_key_path: String::new(),
            group: group.into(),
            tags: vec![" db ".into(), "".into()],
            note: " 备注 ".into(),
            connect_timeout_ms: 15_000,
            permission: PermissionRule::default(),
            remember_credentials: true,
            production: false,
            has_password: true,
            password_hash: Some("v1$120000$aa$bb".into()),
        }
    }

    fn existing(name: &str, host: &str) -> Host {
        Host {
            id: "id-1".into(),
            name: name.into(),
            host: host.into(),
            port: 22,
            username: "root".into(),
            auth: AuthKind::Password,
            private_key_path: String::new(),
            group: "生产".into(),
            tags: Vec::new(),
            note: String::new(),
            connect_timeout_ms: 15_000,
            permission: PermissionRule::default(),
            remember_credentials: true,
            has_password: true,
            production: false,
        }
    }

    #[test]
    fn parse_trims_and_clamps() {
        let mut record = record(" 名称 ", " 10.0.0.1 ", 0, " root ", " 生产/华东 ");
        let value = serde_json::to_value(&record).unwrap();
        record = parse_record(value).unwrap();
        assert_eq!(record.name, "名称");
        assert_eq!(record.host, "10.0.0.1");
        assert_eq!(record.port, 22);
        assert_eq!(record.group, "生产/华东");
        assert_eq!(record.tags, vec!["db"]);
        assert_eq!(record.note, "备注");
    }

    #[test]
    fn apply_modes() {
        let mut hosts = vec![existing("生产 Web", "10.0.0.1")];
        let loaded = Loaded {
            generator: "test".into(),
            exported_at: String::new(),
            include_password: true,
            version: 1,
            records: vec![
                Ok(record("生产 Web", "10.0.0.1", 22, "root", "生产")),
                Ok(record("新机器", "10.0.0.2", 22, "root", "备份")),
                Err("坏记录".into()),
            ],
        };
        let report = apply(&mut hosts, &loaded, &[0, 1, 2], ConflictMode::Skip);
        assert_eq!(report.added, 1);
        assert_eq!(report.skipped, 2);
        assert_eq!(hosts.len(), 2);
        assert_eq!(hosts[1].name, "新机器");
        // 导入的主机不带口令标记，即便文件里写了 hasPassword
        assert!(!hosts[1].has_password);
        assert_eq!(hosts[1].group, "备份");
    }

    #[test]
    fn replace_keeps_local_password_state() {
        let mut hosts = vec![existing("生产 Web", "10.0.0.1")];
        let loaded = Loaded {
            generator: "test".into(),
            exported_at: String::new(),
            include_password: false,
            version: 1,
            records: vec![Ok(record("生产 Web", "10.0.0.1", 22, "root", "新分组"))],
        };
        let report = apply(&mut hosts, &loaded, &[0], ConflictMode::Replace);
        assert_eq!(report.replaced, 1);
        assert_eq!(hosts.len(), 1);
        assert_eq!(hosts[0].group, "新分组");
        assert!(hosts[0].has_password, "本机已存口令不能被导入抹掉");
    }

    #[test]
    fn copy_renames_duplicates() {
        let mut hosts = vec![existing("生产 Web", "10.0.0.1")];
        let loaded = Loaded {
            generator: "test".into(),
            exported_at: String::new(),
            include_password: false,
            version: 1,
            records: vec![Ok(record("生产 Web", "10.0.0.1", 22, "root", "生产"))],
        };
        let report = apply(&mut hosts, &loaded, &[0], ConflictMode::Copy);
        assert_eq!(report.added, 1);
        assert_eq!(report.renamed, 1);
        assert_eq!(hosts[1].name, "生产 Web（导入）");

        // 再导一次：同名但地址不同 -> 继续加序号而不是覆盖
        let again = apply(&mut hosts, &loaded, &[0], ConflictMode::Copy);
        assert_eq!(again.added, 1);
        assert_eq!(hosts.len(), 3);
        assert!(hosts.iter().any(|h| h.name == "生产 Web（导入 2）"));
    }

    #[test]
    fn duplicate_selection_is_ignored_once() {
        let mut hosts = Vec::new();
        let loaded = Loaded {
            generator: String::new(),
            exported_at: String::new(),
            include_password: false,
            version: 1,
            records: vec![Ok(record("A", "10.0.0.9", 22, "root", ""))],
        };
        let report = apply(&mut hosts, &loaded, &[0, 0, 0], ConflictMode::Skip);
        assert_eq!(report.added, 1);
    }
}
