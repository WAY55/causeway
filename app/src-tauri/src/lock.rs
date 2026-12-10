//! 软件锁：解锁口令的存取与校验。
//!
//! 与主机登录口令不同，解锁口令**不需要被拿回来**（校验只需重算一遍），
//! 所以进密钥环的不是明文而是一段加盐迭代哈希：
//!
//! ```text
//! v1$<迭代次数>$<salt-hex>$<hash-hex>
//! ```
//!
//! 这样即使密钥环被整份导出，也拿不到原口令。算法是 SHA-256 迭代，
//! 强度不如 Argon2/PBKDF2-HMAC，但配合系统密钥环（Windows 凭据管理器 /
//! Keychain / Secret Service）自身的访问控制已经够用——软件锁防的是
//! 「别人走到你工位上动你的终端」，不是磁盘加密。
//!
//! 本模块不碰 `AppState`，纯计算 + 密钥环读写，便于单测。

use rand::RngCore;
use sha2::{Digest, Sha256};

use crate::error::AppResult;
use crate::{log_warn, secret};

/// 密钥环里的账号名。主机口令用主机 id 作账号，这里用固定串，
/// 不会和 UUID 形式的主机 id 撞上。
const ACCOUNT: &str = "app-lock";

/// 迭代次数：本机实测约 60–90ms，用户不觉得卡，暴力试错的成本被抬高 5 个数量级。
/// 导出主机时写进文件的密码哈希也用它（见 `export.rs`），两处保持同一强度。
pub const ITERATIONS: u32 = 120_000;
const SALT_LEN: usize = 16;
const VERSION: &str = "v1";

/// 解锁口令长度限制（按字符数，不是字节数）
pub const MIN_LEN: usize = 4;
pub const MAX_LEN: usize = 128;

/// 连续失败多少轮之后开始冷却
pub const FREE_ATTEMPTS: u32 = 5;

/// 是否已经设过解锁口令。密钥环读失败一律当作「没有」：
/// 宁可让软件锁退化成不可用，也不能因为读不到条目就把用户永久关在门外。
pub fn has_password() -> bool {
    match secret::get(ACCOUNT) {
        Ok(Some(value)) => !value.trim().is_empty(),
        Ok(None) => false,
        Err(e) => {
            log_warn!("读取软件锁口令失败: {e}");
            false
        }
    }
}

/// 口令 → `v1$iter$salt$hash`
pub fn format_verifier(password: &str, iterations: u32, salt: &[u8]) -> String {
    let hash = derive(password, salt, iterations);
    format!(
        "{VERSION}${iterations}${}${}",
        hex::encode(salt),
        hex::encode(hash)
    )
}

/// 校验口令与存下来的哈希是否匹配。格式不认识、算法升级前的老值都返回 false。
pub fn check_verifier(password: &str, stored: &str) -> bool {
    let mut parts = stored.split('$');
    if parts.next() != Some(VERSION) {
        return false;
    }
    let iterations: u32 = match parts.next().and_then(|v| v.parse().ok()) {
        Some(v) if v > 0 => v,
        _ => return false,
    };
    let salt = match parts.next().map(hex::decode) {
        Some(Ok(v)) if !v.is_empty() => v,
        _ => return false,
    };
    let expected = match parts.next().map(hex::decode) {
        Some(Ok(v)) if !v.is_empty() => v,
        _ => return false,
    };
    // 多余的 $ 段说明存的东西被改过，直接判失败
    if parts.next().is_some() {
        return false;
    }
    constant_time_eq(&derive(password, &salt, iterations), &expected)
}

/// 把新口令写成哈希存进密钥环
pub fn set_password(password: &str) -> AppResult<()> {
    let mut salt = [0u8; SALT_LEN];
    rand::thread_rng().fill_bytes(&mut salt);
    let verifier = format_verifier(password, ITERATIONS, &salt);
    secret::set(ACCOUNT, &verifier)
}

/// 用存下来的哈希校验口令；没设过口令时返回 false（不是错误）
pub fn verify(password: &str) -> AppResult<bool> {
    match secret::get(ACCOUNT)? {
        Some(stored) => Ok(check_verifier(password, &stored)),
        None => Ok(false),
    }
}

/// 口令长度是否合法。返回 Err 时前端直接显示这句话。
pub fn validate_password(password: &str) -> Result<(), String> {
    let len = password.chars().count();
    if password.trim().is_empty() {
        return Err("解锁密码不能为空".to_string());
    }
    if len < MIN_LEN {
        return Err(format!("解锁密码至少 {MIN_LEN} 位"));
    }
    if len > MAX_LEN {
        return Err(format!("解锁密码最多 {MAX_LEN} 位"));
    }
    Ok(())
}

/// 连续失败后的冷却秒数：前 `FREE_ATTEMPTS` 次不等待，
/// 之后 30s 起步、每多失败一次翻倍、封顶 300s。
///
/// 这样常见的「手滑打错一两次」不受惩罚，而暴力试错在几分钟内只能试几十个组合。
pub fn cooldown_secs(failures: u32) -> u64 {
    if failures <= FREE_ATTEMPTS {
        return 0;
    }
    let step = failures - FREE_ATTEMPTS - 1;
    (30u64 << step.min(4)).min(300)
}

fn derive(password: &str, salt: &[u8], iterations: u32) -> Vec<u8> {
    let mut out = hash_once(salt, password.as_bytes(), &[]);
    for _ in 1..iterations {
        out = hash_once(salt, password.as_bytes(), &out);
    }
    out
}

fn hash_once(salt: &[u8], password: &[u8], prev: &[u8]) -> Vec<u8> {
    let mut hasher = Sha256::new();
    hasher.update(b"causeway-lock");
    hasher.update(salt);
    hasher.update(password);
    hasher.update(prev);
    hasher.finalize().to_vec()
}

/// 定长比较，不因首个不同字节提前返回（避免按耗时猜前缀）
pub(crate) fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

#[cfg(test)]
mod tests {
    use super::*;

    fn verifier(password: &str) -> String {
        format_verifier(password, 100, b"0123456789abcdef")
    }

    #[test]
    fn round_trip_accepts_only_the_same_password() {
        let stored = verifier("hunter2!");
        assert!(check_verifier("hunter2!", &stored));
        assert!(!check_verifier("hunter2", &stored));
        assert!(!check_verifier("Hunter2!", &stored));
        assert!(!check_verifier("", &stored));
    }

    #[test]
    fn salt_changes_hash() {
        let a = format_verifier("same", 100, b"aaaaaaaaaaaaaaaa");
        let b = format_verifier("same", 100, b"bbbbbbbbbbbbbbbb");
        assert_ne!(a, b);
        assert!(check_verifier("same", &a));
        assert!(check_verifier("same", &b));
    }

    #[test]
    fn malformed_verifiers_are_rejected() {
        assert!(!check_verifier("x", ""));
        assert!(!check_verifier("x", "hunter2"));
        assert!(!check_verifier("x", "v2$100$00$00"));
        assert!(!check_verifier("x", "v1$0$00$00"));
        assert!(!check_verifier("x", "v1$100$zz$00"));
        // 多一段：被改过
        let stored = verifier("x");
        assert!(!check_verifier("x", &format!("{stored}$extra")));
    }

    #[test]
    fn cooldown_kicks_in_after_free_attempts() {
        assert_eq!(cooldown_secs(1), 0);
        assert_eq!(cooldown_secs(FREE_ATTEMPTS), 0);
        assert_eq!(cooldown_secs(FREE_ATTEMPTS + 1), 30);
        assert_eq!(cooldown_secs(FREE_ATTEMPTS + 2), 60);
        assert_eq!(cooldown_secs(FREE_ATTEMPTS + 3), 120);
        // 封顶 300s，不会无限增长
        assert_eq!(cooldown_secs(60), 300);
    }

    #[test]
    fn password_policy() {
        assert!(validate_password("abcd").is_ok());
        assert!(validate_password("abc").is_err());
        assert!(validate_password("    ").is_err());
        assert!(validate_password(&"x".repeat(MAX_LEN + 1)).is_err());
    }
}
