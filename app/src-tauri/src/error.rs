use serde::{Serialize, Serializer};

#[derive(Debug)]
pub struct AppError(pub String);

impl AppError {
    pub fn new(msg: impl Into<String>) -> Self {
        AppError(msg.into())
    }
}

impl std::fmt::Display for AppError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for AppError {}

impl Serialize for AppError {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(&self.0)
    }
}

impl From<std::io::Error> for AppError {
    fn from(e: std::io::Error) -> Self {
        AppError(e.to_string())
    }
}

impl From<serde_json::Error> for AppError {
    fn from(e: serde_json::Error) -> Self {
        AppError(format!("JSON 解析失败: {e}"))
    }
}

impl From<ssh2::Error> for AppError {
    fn from(e: ssh2::Error) -> Self {
        AppError(format!("SSH 错误: {e}"))
    }
}

impl From<keyring::Error> for AppError {
    fn from(e: keyring::Error) -> Self {
        AppError(format!("密钥环错误: {e}"))
    }
}

pub type AppResult<T> = Result<T, AppError>;

pub fn err<T>(msg: impl Into<String>) -> AppResult<T> {
    Err(AppError::new(msg))
}

/// 「目标已存在」的结构化错误前缀。
///
/// 上传/下载/写入在覆盖前必须先确认，但前端只有 `Result<T, String>` 一条通道，
/// 所以这里把冲突信息编进错误串：`CW_EXISTS|{"side":…,"path":…,"size":…,"modified":…}`。
/// 前端（`src/overwrite.ts`）解析出这段后弹确认框，用户同意后带 `overwrite=true` 重试。
///
/// 这是个**契约**：改前缀或字段名必须两边同改，否则界面会把原始串直接弹给用户。
pub const EXISTS_MARK: &str = "CW_EXISTS|";

/// 构造冲突错误。`side` 取 `remote` / `local`；`modified` 为 Unix 秒（拿不到时为 None）。
pub fn exists_error(side: &str, path: &str, size: u64, modified: Option<u64>) -> AppError {
    let payload = serde_json::json!({
        "side": side,
        "path": path,
        "size": size,
        "modified": modified,
    });
    AppError(format!("{EXISTS_MARK}{payload}"))
}

/// 把冲突错误还原成给 AI / 日志看的一句话（去掉机器标记）。
pub fn exists_hint(message: &str) -> Option<(String, u64)> {
    let rest = message.strip_prefix(EXISTS_MARK)?;
    let value: serde_json::Value = serde_json::from_str(rest).ok()?;
    let path = value.get("path")?.as_str()?.to_string();
    let size = value.get("size").and_then(|v| v.as_u64()).unwrap_or(0);
    Some((path, size))
}
