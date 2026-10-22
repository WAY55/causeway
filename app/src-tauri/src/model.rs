use serde::{Deserialize, Serialize};

fn default_port() -> u16 {
    22
}
fn default_timeout() -> u64 {
    15_000
}
fn default_exec_timeout() -> u64 {
    60_000
}
fn default_mcp_port() -> u16 {
    39217
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AuthKind {
    Password,
    Key,
}

impl Default for AuthKind {
    fn default() -> Self {
        AuthKind::Password
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WritePolicy {
    Confirm,
    Allow,
    Deny,
}

impl Default for WritePolicy {
    fn default() -> Self {
        WritePolicy::Confirm
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Host {
    #[serde(default)]
    pub id: String,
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
    /// 是否已把口令写入系统密钥环（口令本身从不落 hosts.json）
    #[serde(default)]
    pub has_password: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpSettings {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default = "default_mcp_port")]
    pub port: u16,
    #[serde(default)]
    pub token: String,
}

impl Default for McpSettings {
    fn default() -> Self {
        McpSettings {
            enabled: false,
            port: default_mcp_port(),
            token: String::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    #[serde(default)]
    pub write_policy: WritePolicy,
    #[serde(default = "default_exec_timeout")]
    pub exec_timeout_ms: u64,
    #[serde(default = "default_timeout")]
    pub connect_timeout_ms: u64,
    #[serde(default)]
    pub mcp: McpSettings,
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            write_policy: WritePolicy::Confirm,
            exec_timeout_ms: default_exec_timeout(),
            connect_timeout_ms: default_timeout(),
            mcp: McpSettings::default(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeInfo {
    pub version: String,
    pub pid: u32,
    pub mcp_enabled: bool,
    pub mcp_port: u16,
    pub mcp_token: String,
    pub data_dir: String,
    pub started_at: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecResult {
    pub stdout: String,
    pub stderr: String,
    pub exit_code: i32,
    pub elapsed_ms: u64,
    pub timed_out: bool,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SftpEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub size: u64,
    pub modified: u32,
    pub permissions: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionInfo {
    /// 会话 id：每次打开终端都新建一个，同一主机可并存多个会话
    pub id: String,
    pub host_id: String,
    pub host_name: String,
    /// 展示用地址 user@host:port
    pub address: String,
    /// 会话标题，可由用户重命名
    pub title: String,
    /// shell | session
    pub kind: String,
    /// connecting | open | closed
    pub status: String,
    pub since: String,
    /// 结束原因等补充信息
    #[serde(default)]
    pub message: String,
}

impl SessionInfo {
    pub fn new(
        id: String,
        host: &Host,
        title: String,
        kind: &str,
        status: &str,
    ) -> Self {
        SessionInfo {
            id,
            host_id: host.id.clone(),
            host_name: host.name.clone(),
            address: format!("{}@{}:{}", host.username, host.host, host.port),
            title,
            kind: kind.to_string(),
            status: status.to_string(),
            since: chrono::Local::now().to_rfc3339(),
            message: String::new(),
        }
    }
}

/// 历史命令条目。at 为 Unix 毫秒时间戳，前端可直接喂给 Date。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryEntry {
    #[serde(default)]
    pub id: String,
    pub command: String,
    #[serde(default)]
    pub host_id: String,
    #[serde(default)]
    pub host_name: String,
    /// terminal | exec | snippet
    #[serde(default)]
    pub source: String,
    #[serde(default)]
    pub exit_code: Option<i32>,
    #[serde(default)]
    pub at: i64,
}

/// 常用命令（收藏的片段）
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Snippet {
    #[serde(default)]
    pub id: String,
    pub name: String,
    pub command: String,
    #[serde(default)]
    pub group: String,
    #[serde(default)]
    pub uses: u64,
    #[serde(default)]
    pub created_at: i64,
    #[serde(default)]
    pub last_used_at: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TunnelInfo {
    pub id: String,
    pub host_id: String,
    pub bind_addr: String,
    pub target_host: String,
    pub target_port: u16,
}
