//! 主机导出：把用户选中的主机写成一份自描述的 JSON 快照。
//!
//! 设计要点：
//!
//! * **范围由前端算，后端只认真实主机 id**。界面上是「全部 / 按分组 / 手动勾选」
//!   三种挑法，落到这里统一是一串 id；不存在的 id 跳过并记日志，不整体失败。
//! * **默认一个敏感项都不带**。口令（连单向哈希/密文也不写）与私钥都不进文件，
//!   导出的是一份纯配置快照。两项敏感信息分别由一次显式勾选决定：
//!     - `include_password`：「导出明文密码」，口令以**明文**写成 `hosts[].password`。
//!       文件被拷走就等于口令泄露，文末 `passwordFormat.reversible = true` 明示这一点，
//!       界面必须把「明文」写在勾选项旁边而不是藏在帮助里。
//!     - `include_private_key`：「导出私钥」，把私钥**内容**读进 `hosts[].privateKey`。
//!       不是本机路径——换台机器导入后导入器会把它落成 `keys/<id>.pem` 并直接可用。
//!       私钥文件读不到（被删、权限不足、不是文本）时跳过并计数，不整体失败。
//! * **格式自描述**：`format` + `version` 让将来的导入器认版本，不靠文件名猜。
//!   v2 起口令为可选明文；v1 的 `passwordHash` 仍能被导入器识别（仅提示，不还原）。

use std::collections::HashSet;
use std::path::Path;

use serde::Serialize;
use serde_json::{json, Value};

use crate::error::AppResult;
use crate::model::Host;
use crate::{log_info, log_warn, secret, store};

/// 格式标识。只在「这份文件是什么」这个意义上用，不参与任何路径计算。
pub const FORMAT: &str = "causeway.hosts";
/// v2：默认不含口令/私钥；可选明文口令与明文私钥（v1 只写单向哈希与私钥路径）
pub const VERSION: u32 = 2;

/// 导出结果。前端据此提示「几台带了明文口令/私钥、几台读不到」。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportReport {
    pub path: String,
    pub count: usize,
    /// 真正写入了明文口令的台数（勾了「导出明文密码」且密钥环里读得到）
    pub with_password: usize,
    /// 勾了「导出明文密码」但密钥环里读不到 / 读到空值的台数
    pub missing_password: usize,
    /// 真正把私钥内容写进文件的台数
    pub with_key: usize,
    /// 主机配了私钥但读不到（文件被删 / 权限不足 / 不是文本）的台数
    pub missing_key: usize,
    pub include_password: bool,
    pub include_private_key: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Document {
    format: &'static str,
    version: u32,
    generator: String,
    exported_at: String,
    host_count: usize,
    include_password: bool,
    include_private_key: bool,
    password_format: PasswordFormat,
    hosts: Vec<Value>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PasswordFormat {
    /// `plaintext` / `none`，读文件的人不必去猜 `password` 字段是什么
    algorithm: &'static str,
    /// 只有明文口令才为 true；没有口令时也是 false
    reversible: bool,
    note: &'static str,
}

fn password_format(include_password: bool) -> PasswordFormat {
    if include_password {
        PasswordFormat {
            algorithm: "plaintext",
            reversible: true,
            note: "password 为明文口令，导入时会直接写进系统密钥环；请把导出件当作机密文件保管",
        }
    } else {
        PasswordFormat {
            algorithm: "none",
            reversible: false,
            note: "文件不含任何口令（连哈希也不含），导入后连接时需重新输入",
        }
    }
}

/// 一台主机的导出形态。`password` / `privateKey` 只在对应勾选打开时出现，
/// 其余字段一律是纯配置，不含 id（导出件是配置快照，不是 id 备份）。
fn host_json(host: &Host, password: Option<&str>, private_key: Option<&str>) -> Value {
    let mut value = json!({
        "name": host.name,
        "host": host.host,
        "port": host.port,
        "username": host.username,
        "auth": host.auth,
        "group": host.group,
        "tags": host.tags,
        "note": host.note,
        "connectTimeoutMs": host.connect_timeout_ms,
        "permission": host.permission,
        "production": host.production,
        "rememberCredentials": host.remember_credentials,
    });
    if let Some(password) = password {
        value["password"] = json!(password);
    }
    if let Some(private_key) = private_key {
        value["privateKey"] = json!(private_key);
    }
    value
}

/// 读主机的私钥内容。`Ok(None)` 表示这台主机没配私钥（不是错误），
/// `Err` 表示配了但读不出来——调用方据此计入 `missing_key`。
fn read_private_key(host: &Host) -> Result<Option<String>, String> {
    let path = host.private_key_path.trim();
    if path.is_empty() {
        return Ok(None);
    }
    let meta = std::fs::metadata(path).map_err(|e| format!("读不到私钥文件：{e}"))?;
    if meta.len() > crate::keys::MAX_KEY_BYTES as u64 {
        return Err(format!("文件超过 {} KiB，不像私钥", crate::keys::MAX_KEY_BYTES / 1024));
    }
    let text = std::fs::read_to_string(path).map_err(|e| format!("私钥不是文本或无法读取：{e}"))?;
    if text.trim().is_empty() {
        return Err("私钥文件是空的".to_string());
    }
    Ok(Some(text))
}

/// 各项计数，省得 `build_document` 返回一长串元组
#[derive(Default)]
struct Tally {
    with_password: usize,
    missing_password: usize,
    with_key: usize,
    missing_key: usize,
}

/// 组装整份文档。只有勾了对应选项才会去碰密钥环 / 读私钥文件。
fn build_document(
    hosts: &[Host],
    include_password: bool,
    include_private_key: bool,
) -> (Document, Tally) {
    let mut items = Vec::with_capacity(hosts.len());
    let mut tally = Tally::default();

    for host in hosts {
        let password = if include_password && host.has_password {
            match secret::get(&host.id) {
                Ok(Some(pw)) if !pw.is_empty() => {
                    tally.with_password += 1;
                    Some(pw)
                }
                Ok(_) => {
                    tally.missing_password += 1;
                    log_warn!("主机 {} 标记了已保存口令，但密钥环里读不到，导出时略过", host.name);
                    None
                }
                Err(e) => {
                    tally.missing_password += 1;
                    log_warn!("读取主机 {} 的口令失败，导出时略过: {e}", host.name);
                    None
                }
            }
        } else {
            None
        };
        let private_key = if include_private_key {
            match read_private_key(host) {
                Ok(Some(text)) => {
                    tally.with_key += 1;
                    Some(text)
                }
                Ok(None) => None,
                Err(e) => {
                    tally.missing_key += 1;
                    log_warn!("主机 {} 的私钥没能导出：{e}", host.name);
                    None
                }
            }
        } else {
            None
        };
        items.push(host_json(host, password.as_deref(), private_key.as_deref()));
    }

    let document = Document {
        format: FORMAT,
        version: VERSION,
        generator: format!("Causeway {}", env!("CARGO_PKG_VERSION")),
        exported_at: chrono::Local::now().to_rfc3339(),
        host_count: items.len(),
        include_password,
        include_private_key,
        password_format: password_format(include_password),
        hosts: items,
    };
    (document, tally)
}

/// 按给定顺序把主机写进 `path`。写入走原子替换，失败时不留下半截文件。
pub fn export_to_file(
    path: &Path,
    hosts: &[Host],
    include_password: bool,
    include_private_key: bool,
) -> AppResult<ExportReport> {
    let (document, tally) = build_document(hosts, include_password, include_private_key);
    let text = serde_json::to_string_pretty(&document)?;
    store::write_atomic(path, &text)?;
    log_info!(
        "已导出 {} 台主机到 {}（含 {} 条明文口令 / {} 条读不到，{} 份私钥 / {} 份读不到）",
        document.host_count,
        path.display(),
        tally.with_password,
        tally.missing_password,
        tally.with_key,
        tally.missing_key
    );
    Ok(ExportReport {
        path: path.to_string_lossy().into_owned(),
        count: document.host_count,
        with_password: tally.with_password,
        missing_password: tally.missing_password,
        with_key: tally.with_key,
        missing_key: tally.missing_key,
        include_password,
        include_private_key,
    })
}

/// 按 id 列表挑主机：保留调用方给的顺序，重复 id 只取一次，不存在的跳过。
/// 前端传的是树上看到的顺序，用户核对过的清单和文件里的顺序就能对上。
pub fn pick_hosts(hosts: &[Host], ids: &[String]) -> Vec<Host> {
    let mut seen = HashSet::new();
    let mut picked = Vec::new();
    for id in ids {
        if !seen.insert(id.as_str()) {
            continue;
        }
        match hosts.iter().find(|h| h.id == *id) {
            Some(host) => picked.push(host.clone()),
            None => log_warn!("导出时跳过不存在的主机 id {id}"),
        }
    }
    picked
}

#[cfg(test)]
mod tests {
    use super::*;

    fn host(id: &str, has_password: bool) -> Host {
        Host {
            id: id.to_string(),
            name: format!("机器{id}"),
            host: format!("10.0.0.{id}"),
            port: 22,
            username: "root".to_string(),
            auth: crate::model::AuthKind::Key,
            private_key_path: String::new(),
            group: String::new(),
            tags: Vec::new(),
            note: String::new(),
            connect_timeout_ms: 15_000,
            permission: crate::perm::PermissionRule::default(),
            remember_credentials: true,
            has_password,
            production: false,
        }
    }

    #[test]
    fn host_json_omits_secrets_by_default() {
        let value = host_json(&host("1", true), None, None);
        assert!(value.get("password").is_none(), "默认不能带口令");
        assert!(value.get("privateKey").is_none(), "默认不能带私钥");
        assert!(value.get("privateKeyPath").is_none(), "路径也不再写进文件");
        // 开关打开后两项才出现，且都是原样明文
        let full = host_json(&host("1", true), Some("hunter2!"), Some("-----BEGIN KEY-----"));
        assert_eq!(full["password"], json!("hunter2!"));
        assert_eq!(full["privateKey"], json!("-----BEGIN KEY-----"));
    }

    #[test]
    fn document_never_contains_a_hash() {
        let hosts = vec![host("1", true)];
        let (doc, tally) = build_document(&hosts, false, false);
        assert_eq!(tally.with_password, 0);
        assert_eq!(tally.missing_password, 0);
        assert_eq!(tally.with_key, 0);
        assert_eq!(tally.missing_key, 0);
        assert!(!doc.include_password);
        let text = serde_json::to_string_pretty(&doc).unwrap();
        assert!(text.contains("\"format\": \"causeway.hosts\""));
        assert!(text.contains("\"version\": 2"));
        assert!(text.contains("\"reversible\": false"));
        assert!(text.contains("\"algorithm\": \"none\""));
        // 关掉敏感项时连字段名都不该出现（注意 `"auth": "key"` 是认证方式）
        assert!(!text.contains("passwordHash"));
        assert!(!text.contains("\"password\":"));
        assert!(!text.contains("\"privateKey\":"));
        assert!(!text.contains("privateKeyPath"));
    }

    #[test]
    fn private_key_content_is_read_from_disk() {
        let dir = std::env::temp_dir().join("cw-export-key");
        std::fs::create_dir_all(&dir).unwrap();
        let key_path = dir.join("id_ed25519");
        std::fs::write(&key_path, "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n").unwrap();

        let mut item = host("1", false);
        item.private_key_path = key_path.to_string_lossy().into_owned();
        let (doc, tally) = build_document(&[item], false, true);
        assert_eq!(tally.with_key, 1);
        assert_eq!(tally.missing_key, 0);
        let text = serde_json::to_string_pretty(&doc).unwrap();
        assert!(text.contains("BEGIN OPENSSH PRIVATE KEY"));
        // 路径本身不写进文件：换台机器那个路径没有意义
        assert!(!text.contains("id_ed25519"));
    }

    #[test]
    fn unreadable_private_key_is_counted_not_fatal() {
        let mut item = host("1", false);
        item.private_key_path = "/definitely/not/here/id_ed25519".into();
        let (doc, tally) = build_document(&[item], false, true);
        assert_eq!(tally.with_key, 0);
        assert_eq!(tally.missing_key, 1);
        assert!(!serde_json::to_string(&doc).unwrap().contains("\"privateKey\":"));
    }

    #[test]
    fn document_marks_plaintext_when_requested() {
        let format = password_format(true);
        assert_eq!(format.algorithm, "plaintext");
        assert!(format.reversible);
    }

    #[test]
    fn pick_hosts_keeps_order_and_dedupes() {
        let hosts = vec![host("1", false), host("2", false), host("3", false)];
        let picked = pick_hosts(&hosts, &["3".into(), "1".into(), "3".into(), "9".into()]);
        assert_eq!(picked.iter().map(|h| h.id.as_str()).collect::<Vec<_>>(), ["3", "1"]);
    }
}
