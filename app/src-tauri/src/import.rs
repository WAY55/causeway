//! 主机导入：读回 `export.rs` 写出的快照，解析成预览，再由命令决定采纳哪些。
//!
//! 与导出对称的设计：
//!
//! * **格式自描述**：只认 `format = causeway.hosts`，版本高于当前支持的直接拒绝，
//!   而不是“能解析多少算多少”——半份数据比没有更危险。
//! * **口令分两种来源**：
//!     - v2 文件可以带**明文** `password`（用户导出时显式勾选），导入时直接交给
//!       `save_password` 回调落进系统密钥环（或本次进程内存），即插即用；
//!     - v1 旧文件只有单向哈希，**无法还原**，只能提示用户重新输入口令。
//!   没有口令的记录一律按「未保存口令」处理，覆盖模式也不会抹掉本机已存的口令。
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
use crate::export::{EncryptionInfo, FORMAT, VERSION};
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
    include_private_key: bool,
    /// v3 加密信封：存在时 `hosts` 为空，真正的内容在解密后的内层文档里
    #[serde(default)]
    encryption: Option<EncryptionInfo>,
    #[serde(default)]
    hosts: Vec<Value>,
}

/// 文件里的一台主机。字段与导出件对应；`id` 不参与导入。
///
/// 口令与私钥都有两种来源：
/// * `password` / `private_key` 是 v2 的**明文**内容（用户导出时显式勾选过），
///   导入时分别交给密钥环与 `keys/` 目录；
/// * `password_hash` / `private_key_path` 来自 v1 旧文件：哈希不可还原，
///   路径在本机多半不存在，只作兼容读取。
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
    /// v1 遗留：本机私钥路径。`None` 表示文件里没有这个字段，
    /// 覆盖导入时不能拿它去抹掉本机已有的路径
    #[serde(default)]
    pub private_key_path: Option<String>,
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
    /// v2：明文口令，导入后立刻进密钥环
    #[serde(default)]
    pub password: Option<String>,
    /// v1 遗留：单向哈希，导入器只用来提示「需要重新输入」
    #[serde(default)]
    pub password_hash: Option<String>,
    /// v2：私钥内容（PEM / OpenSSH 文本），导入时落成 `keys/<id>.pem`
    #[serde(default)]
    pub private_key: Option<String>,
}

/// 文件里这台主机的口令形态，决定界面上是「可导入」还是「要重新输入」
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum PasswordMode {
    None,
    /// v2 明文口令：导入即生效
    Plaintext,
    /// v1 单向哈希：不可还原，导入后必须重新输入
    Hash,
}

impl HostRecord {
    fn password_mode(&self) -> PasswordMode {
        match self.password.as_deref() {
            Some(pw) if !pw.is_empty() => PasswordMode::Plaintext,
            _ if self.password_hash.is_some() => PasswordMode::Hash,
            _ => PasswordMode::None,
        }
    }

    /// 可用的明文口令（空串按「没带」处理，不覆盖本机已存的口令）
    fn plain_password(&self) -> Option<&str> {
        self.password.as_deref().filter(|pw| !pw.is_empty())
    }

    /// 文件里带的私钥内容（空白内容按「没带」处理）
    fn plain_private_key(&self) -> Option<&str> {
        self.private_key.as_deref().filter(|key| !key.trim().is_empty())
    }
}

/// 解析后的整份文件
#[derive(Debug)]
pub struct Loaded {
    pub generator: String,
    pub exported_at: String,
    pub include_password: bool,
    pub include_private_key: bool,
    pub version: u32,
    /// 文件是 v3 加密信封（已用密码解开）
    pub encrypted: bool,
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
    /// 口令形态：none / plaintext（导入即生效）/ hash（旧文件，需重新输入）
    pub password_mode: PasswordMode,
    /// 文件里带了私钥内容，导入后会落成 keys/<id>.pem
    pub has_private_key: bool,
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
    pub include_private_key: bool,
    /// 文件是加密导出件（v3）
    pub encrypted: bool,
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
    /// 用文件里的配置覆盖已有主机（保留本机已存的口令，除非文件带明文口令）
    Replace,
    /// 另存为一台新主机，名称自动加后缀
    Copy,
}

/// 明文口令的安置结果，由调用方（命令层）决定去哪里
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PasswordStore {
    /// 已写进系统密钥环，主机标记为「已保存口令」
    Keyring,
    /// 主机不记住口令：只放进本次进程内存，重启后失效
    Memory,
    /// 密钥环写入失败，本次导入不带口令
    Failed,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportReport {
    pub added: usize,
    pub skipped: usize,
    pub replaced: usize,
    /// 因为重名而自动改名的台数（含 split 出来的副本）
    pub renamed: usize,
    /// 跟着文件带进来、并且安置成功的口令条数（密钥环 + 本次内存）
    pub with_password: usize,
    /// 文件里带了明文口令但没能安置（密钥环写入失败）的条数
    pub password_failed: usize,
    /// 跟着文件带进来、并且成功落盘的私钥份数
    pub with_key: usize,
    /// 文件里带了私钥但没能写盘（权限 / 磁盘）的份数
    pub key_failed: usize,
}

fn read_raw(path: &Path) -> AppResult<String> {
    let meta = fs::metadata(path).map_err(|e| AppError::new(format!("打不开文件：{e}")))?;
    if meta.len() > MAX_BYTES {
        return Err(AppError::new("文件超过 16 MB，看起来不是主机导出件"));
    }
    fs::read_to_string(path).map_err(|e| AppError::new(format!("读取文件失败：{e}")))
}

fn check_format(document: &Document) -> AppResult<()> {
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
    Ok(())
}

/// 文件是不是 v3 加密信封（界面据此决定先弹密码框，再调 `import_preview`）。
pub fn is_encrypted(path: &Path) -> AppResult<bool> {
    let raw = read_raw(path)?;
    let value: Value =
        serde_json::from_str(&raw).map_err(|e| AppError::new(format!("不是合法的 JSON：{e}")))?;
    let format = value.get("format").and_then(Value::as_str).unwrap_or("");
    if format.is_empty() {
        return Err(AppError::new(
            "缺少 format 字段，不是 Causeway 的主机导出文件",
        ));
    }
    if format != FORMAT {
        return Err(AppError::new(format!(
            "不是 Causeway 的主机导出文件（format={format}）"
        )));
    }
    Ok(value
        .get("encryption")
        .map(|item| !item.is_null())
        .unwrap_or(false))
}

/// 读文件并解析成记录。`password` 只对 v3 加密信封有意义；
/// 没给密码或密码不对时返回可读的错误（界面据此重试输入）。
pub fn load(path: &Path, password: Option<&str>) -> AppResult<Loaded> {
    let raw = read_raw(path)?;
    let mut document: Document = serde_json::from_str(&raw)
        .map_err(|e| AppError::new(format!("不是合法的 JSON：{e}")))?;
    check_format(&document)?;

    let mut encrypted = false;
    if let Some(info) = document.encryption.as_ref() {
        encrypted = true;
        let password = password
            .filter(|pw| !pw.is_empty())
            .ok_or_else(|| AppError::new("文件已加密，请输入导出时设置的密码"))?;
        let plain = crate::export::decrypt_payload(info, password)?;
        let inner: Document = serde_json::from_str(&plain)
            .map_err(|e| AppError::new(format!("解密后的内容不是合法的主机导出数据：{e}")))?;
        check_format(&inner)?;
        document = inner;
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
        include_private_key: document.include_private_key,
        version: document.version,
        encrypted,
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
    // 空白路径等于没写：留着空串只会在覆盖导入时把本机的路径抹成空
    record.private_key_path = record
        .private_key_path
        .map(|path| path.trim().to_string())
        .filter(|path| !path.is_empty());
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

pub fn preview(path: &Path, existing: &[Host], password: Option<&str>) -> AppResult<Preview> {
    let loaded = load(path, password)?;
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
                password_mode: record.password_mode(),
                has_private_key: record.plain_private_key().is_some(),
                name: record.name,
                host: record.host,
                port: record.port,
                username: record.username,
                group: record.group,
                tags: record.tags,
                production: record.production,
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
        include_private_key: loaded.include_private_key,
        encrypted: loaded.encrypted,
        host_count: hosts.len(),
        hosts,
        rejected,
    })
}

/// 把选中的条目合并进 `hosts`（原地修改，调用方负责落盘）。
///
/// 两个回调都由命令层提供，测试里可以塞只记账的假实现：
/// * `save_password`：明文口令进系统密钥环还是只进本次内存，回报 `PasswordStore`；
/// * `save_key`：把私钥内容落成文件并改好 `private_key_path`，返回是否成功。
pub fn apply(
    hosts: &mut Vec<Host>,
    loaded: &Loaded,
    indexes: &[usize],
    mode: ConflictMode,
    mut save_password: impl FnMut(&mut Host, &str) -> PasswordStore,
    mut save_key: impl FnMut(&mut Host, &str) -> bool,
) -> ImportReport {
    let mut report = ImportReport {
        added: 0,
        skipped: 0,
        replaced: 0,
        renamed: 0,
        with_password: 0,
        password_failed: 0,
        with_key: 0,
        key_failed: 0,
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
                    // 口令状态是本机的：文件没带明文口令时保持原样，别把本机已存的口令抹掉
                    let keep_remember = target.remember_credentials;
                    let keep_has_password = target.has_password;
                    apply_fields(target, record);
                    target.remember_credentials = keep_remember || record.remember_credentials;
                    match record.plain_password() {
                        Some(password) => {
                            let stored = save_password(target, password);
                            target.has_password = stored == PasswordStore::Keyring;
                            match stored {
                                PasswordStore::Failed => report.password_failed += 1,
                                _ => report.with_password += 1,
                            }
                        }
                        None => target.has_password = keep_has_password,
                    }
                    // 私钥：文件带了内容就落地并改写本机路径；没带则保留原路径（见 apply_fields）
                    if let Some(private_key) = record.plain_private_key() {
                        if save_key(target, private_key) {
                            report.with_key += 1;
                        } else {
                            report.key_failed += 1;
                        }
                    }
                    report.replaced += 1;
                    continue;
                }
                ConflictMode::Copy => {}
            }
        }

        let (name, renamed) = unique_name(hosts, &record.name);
        let mut host = build_host(record, name);
        if let Some(password) = record.plain_password() {
            let stored = save_password(&mut host, password);
            host.has_password = stored == PasswordStore::Keyring;
            match stored {
                PasswordStore::Failed => report.password_failed += 1,
                _ => report.with_password += 1,
            }
        }
        if let Some(private_key) = record.plain_private_key() {
            if save_key(&mut host, private_key) {
                report.with_key += 1;
            } else {
                report.key_failed += 1;
            }
        }
        hosts.push(host);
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
        private_key_path: record.private_key_path.clone().unwrap_or_default(),
        group: record.group.clone(),
        tags: record.tags.clone(),
        note: record.note.clone(),
        connect_timeout_ms: record.connect_timeout_ms,
        permission: record.permission.clone(),
        remember_credentials: record.remember_credentials,
        // 口令是否存在由 `apply` 按 `save_password` 的结果决定，这里先按「没有」写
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
    // 文件没带私钥路径时保留本机的：默认导出本来就不含这一项
    if let Some(path) = &record.private_key_path {
        target.private_key_path = path.clone();
    }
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
            private_key_path: None,
            group: group.into(),
            tags: vec![" db ".into(), "".into()],
            note: " 备注 ".into(),
            connect_timeout_ms: 15_000,
            permission: PermissionRule::default(),
            remember_credentials: true,
            production: false,
            password: None,
            password_hash: None,
            private_key: None,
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

    fn loaded(records: Vec<Result<HostRecord, String>>) -> Loaded {
        Loaded {
            generator: "test".into(),
            exported_at: String::new(),
            include_password: true,
            include_private_key: false,
            version: VERSION,
            encrypted: false,
            records,
        }
    }

    /// 假的口令安置：只记录「谁拿到的口令是什么」，全部当作进了密钥环
    fn recorder<'a>(seen: &'a mut Vec<(String, String)>) -> impl FnMut(&mut Host, &str) -> PasswordStore + 'a {
        move |host, password| {
            seen.push((host.name.clone(), password.to_string()));
            if host.remember_credentials {
                PasswordStore::Keyring
            } else {
                PasswordStore::Memory
            }
        }
    }

    /// 假的私钥落地：记下内容，在主机上写一个假路径
    fn keysink<'a>(seen: &'a mut Vec<(String, String)>) -> impl FnMut(&mut Host, &str) -> bool + 'a {
        move |host, key| {
            seen.push((host.name.clone(), key.to_string()));
            host.private_key_path = format!("/data/keys/{}.pem", host.id);
            true
        }
    }

    #[test]
    fn parse_trims_and_clamps() {
        let mut item = record(" 名称 ", " 10.0.0.1 ", 0, " root ", " 生产/华东 ");
        let value = serde_json::to_value(&item).unwrap();
        item = parse_record(value).unwrap();
        assert_eq!(item.name, "名称");
        assert_eq!(item.host, "10.0.0.1");
        assert_eq!(item.port, 22);
        assert_eq!(item.group, "生产/华东");
        assert_eq!(item.tags, vec!["db"]);
        assert_eq!(item.note, "备注");
    }

    #[test]
    fn password_mode_distinguishes_plaintext_and_legacy_hash() {
        let mut item = record("A", "10.0.0.1", 22, "root", "");
        assert_eq!(item.password_mode(), PasswordMode::None);
        item.password_hash = Some("v1$120000$aa$bb".into());
        assert_eq!(item.password_mode(), PasswordMode::Hash);
        item.password = Some("hunter2!".into());
        assert_eq!(item.password_mode(), PasswordMode::Plaintext);
        // 空串等同于没带口令，不能用来覆盖本机已存的口令
        item.password = Some(String::new());
        assert_eq!(item.plain_password(), None);
    }

    #[test]
    fn apply_modes() {
        let mut hosts = vec![existing("生产 Web", "10.0.0.1")];
        let mut stored = Vec::new();
        let report = apply(
            &mut hosts,
            &loaded(vec![
                Ok(record("生产 Web", "10.0.0.1", 22, "root", "生产")),
                Ok(record("新机器", "10.0.0.2", 22, "root", "备份")),
                Err("坏记录".into()),
            ]),
            &[0, 1, 2],
            ConflictMode::Skip,
            recorder(&mut stored),
            |_: &mut Host, _: &str| true,
        );
        assert_eq!(report.added, 1);
        assert_eq!(report.skipped, 2);
        assert_eq!(hosts.len(), 2);
        assert_eq!(hosts[1].name, "新机器");
        // 文件里没带口令 -> 导入的主机也没有口令标记
        assert!(!hosts[1].has_password);
        assert_eq!(hosts[1].group, "备份");
        assert!(stored.is_empty());
    }

    #[test]
    fn plaintext_password_is_saved_on_import() {
        let mut hosts = Vec::new();
        let mut with_pw = record("新机器", "10.0.0.2", 22, "root", "");
        with_pw.password = Some("hunter2!".into());
        let mut stored = Vec::new();
        let report = apply(
            &mut hosts,
            &loaded(vec![Ok(with_pw)]),
            &[0],
            ConflictMode::Skip,
            recorder(&mut stored),
            |_: &mut Host, _: &str| true,
        );
        assert_eq!(report.added, 1);
        assert_eq!(report.with_password, 1);
        assert_eq!(report.password_failed, 0);
        assert_eq!(stored, vec![("新机器".to_string(), "hunter2!".to_string())]);
        assert!(hosts[0].has_password, "记住口令的主机应标记为已保存");
    }

    #[test]
    fn memory_only_password_is_not_marked_as_saved() {
        let mut hosts = Vec::new();
        let mut item = record("临时机", "10.0.0.3", 22, "root", "");
        item.remember_credentials = false;
        item.password = Some("hunter2!".into());
        let mut stored = Vec::new();
        let report = apply(
            &mut hosts,
            &loaded(vec![Ok(item)]),
            &[0],
            ConflictMode::Skip,
            recorder(&mut stored),
            |_: &mut Host, _: &str| true,
        );
        assert_eq!(report.with_password, 1);
        assert!(!hosts[0].has_password, "只进内存的口令不能写 has_password");
        assert_eq!(hosts[0].remember_credentials, false);
    }

    #[test]
    fn keyring_failure_is_reported_and_left_without_password() {
        let mut hosts = Vec::new();
        let mut item = record("新机器", "10.0.0.2", 22, "root", "");
        item.password = Some("hunter2!".into());
        let report = apply(
            &mut hosts,
            &loaded(vec![Ok(item)]),
            &[0],
            ConflictMode::Skip,
            |_: &mut Host, _: &str| PasswordStore::Failed,
            |_: &mut Host, _: &str| true,
        );
        assert_eq!(report.with_password, 0);
        assert_eq!(report.password_failed, 1);
        assert!(!hosts[0].has_password);
    }

    #[test]
    fn replace_keeps_local_password_state() {
        let mut hosts = vec![existing("生产 Web", "10.0.0.1")];
        let mut stored = Vec::new();
        let report = apply(
            &mut hosts,
            &loaded(vec![Ok(record("生产 Web", "10.0.0.1", 22, "root", "新分组"))]),
            &[0],
            ConflictMode::Replace,
            recorder(&mut stored),
            |_: &mut Host, _: &str| true,
        );
        assert_eq!(report.replaced, 1);
        assert_eq!(hosts.len(), 1);
        assert_eq!(hosts[0].group, "新分组");
        assert!(hosts[0].has_password, "本机已存口令不能被导入抹掉");
        assert!(stored.is_empty());
    }

    #[test]
    fn replace_applies_plaintext_password_from_file() {
        let mut hosts = vec![existing("生产 Web", "10.0.0.1")];
        let mut item = record("生产 Web", "10.0.0.1", 22, "root", "新分组");
        item.password = Some("new-secret".into());
        let mut stored = Vec::new();
        let report = apply(
            &mut hosts,
            &loaded(vec![Ok(item)]),
            &[0],
            ConflictMode::Replace,
            recorder(&mut stored),
            |_: &mut Host, _: &str| true,
        );
        assert_eq!(report.replaced, 1);
        assert_eq!(report.with_password, 1);
        assert_eq!(stored, vec![("生产 Web".to_string(), "new-secret".to_string())]);
        assert!(hosts[0].has_password);
    }

    #[test]
    fn replace_keeps_local_key_path_when_file_omits_it() {
        let mut hosts = vec![existing("生产 Web", "10.0.0.1")];
        hosts[0].private_key_path = "/home/me/.ssh/id_ed25519".into();
        let mut stored = Vec::new();
        // 默认导出不含 privateKeyPath：覆盖导入不能把本机的路径抹掉
        apply(
            &mut hosts,
            &loaded(vec![Ok(record("生产 Web", "10.0.0.1", 22, "root", "新分组"))]),
            &[0],
            ConflictMode::Replace,
            recorder(&mut stored),
            |_: &mut Host, _: &str| true,
        );
        assert_eq!(hosts[0].private_key_path, "/home/me/.ssh/id_ed25519");

        // 文件明确带了私钥路径时才跟着文件走
        let mut item = record("生产 Web", "10.0.0.1", 22, "root", "新分组");
        item.private_key_path = Some("/opt/keys/web".into());
        apply(
            &mut hosts,
            &loaded(vec![Ok(item)]),
            &[0],
            ConflictMode::Replace,
            recorder(&mut stored),
            |_: &mut Host, _: &str| true,
        );
        assert_eq!(hosts[0].private_key_path, "/opt/keys/web");
    }

    #[test]
    fn copy_renames_duplicates() {
        let mut hosts = vec![existing("生产 Web", "10.0.0.1")];
        let mut stored = Vec::new();
        let report = apply(
            &mut hosts,
            &loaded(vec![Ok(record("生产 Web", "10.0.0.1", 22, "root", "生产"))]),
            &[0],
            ConflictMode::Copy,
            recorder(&mut stored),
            |_: &mut Host, _: &str| true,
        );
        assert_eq!(report.added, 1);
        assert_eq!(report.renamed, 1);
        assert_eq!(hosts[1].name, "生产 Web（导入）");

        // 再导一次：同名但地址不同 -> 继续加序号而不是覆盖
        let again = apply(
            &mut hosts,
            &loaded(vec![Ok(record("生产 Web", "10.0.0.1", 22, "root", "生产"))]),
            &[0],
            ConflictMode::Copy,
            recorder(&mut stored),
            |_: &mut Host, _: &str| true,
        );
        assert_eq!(again.added, 1);
        assert_eq!(hosts.len(), 3);
        assert!(hosts.iter().any(|h| h.name == "生产 Web（导入 2）"));
    }

    #[test]
    fn private_key_content_is_written_on_import() {
        let mut hosts = Vec::new();
        let mut item = record("新机器", "10.0.0.2", 22, "root", "");
        item.auth = AuthKind::Key;
        item.private_key = Some("-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n".into());
        let mut stored = Vec::new();
        let mut keys = Vec::new();
        let report = apply(
            &mut hosts,
            &loaded(vec![Ok(item)]),
            &[0],
            ConflictMode::Skip,
            recorder(&mut stored),
            keysink(&mut keys),
        );
        assert_eq!(report.added, 1);
        assert_eq!(report.with_key, 1);
        assert_eq!(report.key_failed, 0);
        assert_eq!(keys.len(), 1);
        assert!(keys[0].1.contains("BEGIN OPENSSH PRIVATE KEY"));
        assert_eq!(
            hosts[0].private_key_path,
            format!("/data/keys/{}.pem", hosts[0].id)
        );
    }

    #[test]
    fn failed_key_write_is_counted_and_keeps_no_path() {
        let mut hosts = Vec::new();
        let mut item = record("新机器", "10.0.0.2", 22, "root", "");
        item.private_key = Some("-----BEGIN KEY-----".into());
        let mut stored = Vec::new();
        let report = apply(
            &mut hosts,
            &loaded(vec![Ok(item)]),
            &[0],
            ConflictMode::Skip,
            recorder(&mut stored),
            |_: &mut Host, _: &str| false,
        );
        assert_eq!(report.with_key, 0);
        assert_eq!(report.key_failed, 1);
        assert!(hosts[0].private_key_path.is_empty());
    }

    #[test]
    fn empty_private_key_content_is_ignored() {
        let mut hosts = Vec::new();
        let mut item = record("新机器", "10.0.0.2", 22, "root", "");
        item.private_key = Some("   \n".into());
        let mut stored = Vec::new();
        let mut keys = Vec::new();
        let report = apply(
            &mut hosts,
            &loaded(vec![Ok(item)]),
            &[0],
            ConflictMode::Skip,
            recorder(&mut stored),
            keysink(&mut keys),
        );
        assert_eq!(report.with_key, 0);
        assert!(keys.is_empty());
        assert!(hosts[0].private_key_path.is_empty());
    }

    #[test]
    fn replace_keeps_local_key_path_when_file_has_no_key() {
        let mut hosts = vec![existing("生产 Web", "10.0.0.1")];
        hosts[0].private_key_path = "/home/me/.ssh/id_ed25519".into();
        let mut stored = Vec::new();
        apply(
            &mut hosts,
            &loaded(vec![Ok(record("生产 Web", "10.0.0.1", 22, "root", "新分组"))]),
            &[0],
            ConflictMode::Replace,
            recorder(&mut stored),
            |_: &mut Host, _: &str| true,
        );
        assert_eq!(hosts[0].private_key_path, "/home/me/.ssh/id_ed25519");
    }

    #[test]
    fn duplicate_selection_is_ignored_once() {
        let mut hosts = Vec::new();
        let mut stored = Vec::new();
        let report = apply(
            &mut hosts,
            &loaded(vec![Ok(record("A", "10.0.0.9", 22, "root", ""))]),
            &[0, 0, 0],
            ConflictMode::Skip,
            recorder(&mut stored),
            |_: &mut Host, _: &str| true,
        );
        assert_eq!(report.added, 1);
    }

    #[test]
    fn encrypted_export_requires_password_and_previews_after_decrypt() {
        let dir = std::env::temp_dir().join("cw-import-encrypted");
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("hosts.json");
        let mut host = existing("生产 Web", "10.0.0.1");
        host.has_password = false;
        let report =
            crate::export::export_to_file(&path, &[host], false, false, Some("pw-123")).unwrap();
        assert!(report.encrypted);
        assert!(is_encrypted(&path).unwrap());

        let err = load(&path, None).unwrap_err().to_string();
        assert!(err.contains("已加密"), "{err}");
        let err = load(&path, Some("wrong")).unwrap_err().to_string();
        assert!(err.contains("密码错误"), "{err}");

        let loaded = load(&path, Some("pw-123")).unwrap();
        assert!(loaded.encrypted);
        assert_eq!(loaded.records.len(), 1);
        let preview = preview(&path, &[], Some("pw-123")).unwrap();
        assert!(preview.encrypted);
        assert_eq!(preview.hosts.len(), 1);
        assert_eq!(preview.hosts[0].name, "生产 Web");
    }
}
