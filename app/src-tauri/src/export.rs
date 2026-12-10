//! 主机导出：把用户选中的主机写成一份自描述的 JSON 快照。
//!
//! 设计要点：
//!
//! * **范围由前端算，后端只认真实主机 id**。界面上是「全部 / 按分组 / 手动勾选」
//!   三种挑法，落到这里统一是一串 id；不存在的 id 跳过并记日志，不整体失败。
//! * **密码只写单向哈希**。导出件会被拷到别处、发给人，明文口令一旦写进去就收不回来；
//!   所以勾了「包含密码」也只写 `v1$iter$salt$hash`（与软件锁同一套加盐迭代
//!   SHA-256 格式），文末还有 `passwordFormat` 说明算法与 `reversible: false`。
//!   拿这份文件**解不回明文，也不能直接用来登录**，这一点后端保证、界面要说清。
//! * **格式自描述**：`format` + `version` 让将来的导入器认版本，不靠文件名猜。

use std::collections::HashSet;
use std::path::Path;

use rand::RngCore;
use serde::Serialize;
use serde_json::{json, Value};

use crate::error::AppResult;
use crate::lock;
use crate::model::Host;
use crate::{log_info, log_warn, secret, store};

/// 格式标识。只在「这份文件是什么」这个意义上用，不参与任何路径计算。
pub const FORMAT: &str = "causeway.hosts";
pub const VERSION: u32 = 1;

/// 哈希串里的算法版本，与 `lock::format_verifier` 写出来的一致
const HASH_VERSION: &str = "v1";
const SALT_LEN: usize = 16;

/// 导出结果。前端据此提示「几台带了哈希、几台口令读不到」。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportReport {
    pub path: String,
    pub count: usize,
    /// 真正写入了口令哈希的台数（勾了「包含密码」且密钥环里读得到）
    pub with_password: usize,
    /// 勾了「包含密码」但密钥环里读不到 / 读到空值的台数
    pub missing_password: usize,
    pub include_password: bool,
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
    password_format: PasswordFormat,
    hosts: Vec<Value>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PasswordFormat {
    /// 仅描述用途；真正的算法细节在 `version` + `iterations` 里
    algorithm: &'static str,
    version: &'static str,
    iterations: u32,
    /// 恒为 false：这是哈希，不是密文。写进文件里，读的人不必猜。
    reversible: bool,
    note: &'static str,
}

/// 口令 → 与软件锁同格式的加盐迭代哈希。每台主机各自一份随机盐，
/// 两台主机用同一个口令也得到不同结果，不能靠比对导出件看出「谁和谁同密码」。
pub fn password_digest(password: &str) -> String {
    let mut salt = [0u8; SALT_LEN];
    rand::thread_rng().fill_bytes(&mut salt);
    lock::format_verifier(password, lock::ITERATIONS, &salt)
}

fn host_json(host: &Host, password_hash: Option<String>) -> Value {
    json!({
        // 不带 id：导出件是「配置快照」，不是 id 备份；重新导入时应当生成新身份
        "name": host.name,
        "host": host.host,
        "port": host.port,
        "username": host.username,
        "auth": host.auth,
        "privateKeyPath": host.private_key_path,
        "group": host.group,
        "tags": host.tags,
        "note": host.note,
        "connectTimeoutMs": host.connect_timeout_ms,
        "permission": host.permission,
        "production": host.production,
        "rememberCredentials": host.remember_credentials,
        "hasPassword": host.has_password,
        "passwordHash": password_hash,
    })
}

/// 组装整份文档。`include_password` 为 false 时不碰密钥环。
fn build_document(
    hosts: &[Host],
    include_password: bool,
) -> (Document, usize, usize) {
    let mut items = Vec::with_capacity(hosts.len());
    let mut with_password = 0usize;
    let mut missing_password = 0usize;

    for host in hosts {
        let hash = if include_password && host.has_password {
            match secret::get(&host.id) {
                Ok(Some(pw)) if !pw.is_empty() => {
                    with_password += 1;
                    Some(password_digest(&pw))
                }
                Ok(_) => {
                    missing_password += 1;
                    log_warn!("主机 {} 标记了已保存口令，但密钥环里读不到，导出时略过", host.name);
                    None
                }
                Err(e) => {
                    missing_password += 1;
                    log_warn!("读取主机 {} 的口令失败，导出时略过: {e}", host.name);
                    None
                }
            }
        } else {
            None
        };
        items.push(host_json(host, hash));
    }

    let document = Document {
        format: FORMAT,
        version: VERSION,
        generator: format!("Causeway {}", env!("CARGO_PKG_VERSION")),
        exported_at: chrono::Local::now().to_rfc3339(),
        host_count: items.len(),
        include_password,
        password_format: PasswordFormat {
            algorithm: "sha256-iterated-salted",
            version: HASH_VERSION,
            iterations: lock::ITERATIONS,
            reversible: false,
            note: "passwordHash 为单向哈希，无法解密或还原明文，也不能直接用于登录",
        },
        hosts: items,
    };
    (document, with_password, missing_password)
}

/// 按给定顺序把主机写进 `path`。写入走原子替换，失败时不留下半截文件。
pub fn export_to_file(
    path: &Path,
    hosts: &[Host],
    include_password: bool,
) -> AppResult<ExportReport> {
    let (document, with_password, missing_password) = build_document(hosts, include_password);
    let text = serde_json::to_string_pretty(&document)?;
    store::write_atomic(path, &text)?;
    log_info!(
        "已导出 {} 台主机到 {}（含 {} 条口令哈希，{} 条读不到）",
        document.host_count,
        path.display(),
        with_password,
        missing_password
    );
    Ok(ExportReport {
        path: path.to_string_lossy().into_owned(),
        count: document.host_count,
        with_password,
        missing_password,
        include_password,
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
            auth: crate::model::AuthKind::Password,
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
    fn digest_is_irreversible_and_verifiable() {
        let digest = password_digest("hunter2!");
        assert!(digest.starts_with("v1$"));
        // 明文不能出现在哈希串里（这条测试防的是「顺手把密码拼进去」的回归）
        assert!(!digest.contains("hunter2"));
        assert!(lock::check_verifier("hunter2!", &digest));
        assert!(!lock::check_verifier("hunter2", &digest));
    }

    #[test]
    fn digest_uses_a_fresh_salt_each_time() {
        let a = password_digest("same-password");
        let b = password_digest("same-password");
        assert_ne!(a, b);
    }

    #[test]
    fn document_never_contains_plaintext() {
        let hosts = vec![host("1", false)];
        let (doc, with_pw, missing) = build_document(&hosts, true);
        assert_eq!(with_pw, 0);
        assert_eq!(missing, 0);
        let text = serde_json::to_string(&doc).unwrap();
        assert!(text.contains("\"reversible\": false"));
        assert!(text.contains("\"format\": \"causeway.hosts\""));
        assert!(text.contains("\"passwordHash\": null"));
    }

    #[test]
    fn pick_hosts_keeps_order_and_dedupes() {
        let hosts = vec![host("1", false), host("2", false), host("3", false)];
        let picked = pick_hosts(&hosts, &["3".into(), "1".into(), "3".into(), "9".into()]);
        assert_eq!(picked.iter().map(|h| h.id.as_str()).collect::<Vec<_>>(), ["3", "1"]);
    }
}
