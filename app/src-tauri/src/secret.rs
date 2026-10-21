use crate::error::{AppError, AppResult};

/// 服务名固定，口令按主机 id 存入系统凭据存储：
///   Windows  Credential Manager
///   macOS    Keychain
///   Linux    Secret Service（GNOME Keyring / KWallet）
const SERVICE: &str = "cn.causeway.desktop";

fn entry(account: &str) -> AppResult<keyring::Entry> {
    keyring::Entry::new(SERVICE, account).map_err(AppError::from)
}

pub fn set(account: &str, password: &str) -> AppResult<()> {
    entry(account)?.set_password(password).map_err(AppError::from)
}

pub fn get(account: &str) -> AppResult<Option<String>> {
    match entry(account)?.get_password() {
        Ok(v) => Ok(Some(v)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(AppError::from(e)),
    }
}

pub fn delete(account: &str) -> AppResult<()> {
    match entry(account)?.delete_password() {
        Ok(()) => Ok(()),
        Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(AppError::from(e)),
    }
}
