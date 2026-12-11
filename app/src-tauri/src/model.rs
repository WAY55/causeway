use serde::{Deserialize, Serialize};

use crate::perm::{PermissionRule, Permissions};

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
fn default_true() -> bool {
    true
}
fn default_lock_idle() -> u64 {
    15
}
fn default_lock_shortcut() -> String {
    "Ctrl+Alt+L".to_string()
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
    /// 主机级 MCP 权限：默认继承所属分组，可单独配置
    #[serde(default)]
    pub permission: PermissionRule,
    /// 是否记住用户名与口令。为 false 时口令既不进密钥环也不落 hosts.json，
    /// 每次连接都由用户重新输入（旧记录没有该字段，视为 true）。
    #[serde(default = "default_true")]
    pub remember_credentials: bool,
    /// 是否已把口令写入系统密钥环（口令本身从不落 hosts.json）
    #[serde(default)]
    pub has_password: bool,
    /// 生产环境标记。只是提示，不参与权限判定：
    /// 终端右上角显示警示角标，MCP 连接/写操作时提醒 AI 默认只读。
    #[serde(default)]
    pub production: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpSettings {
    /// 本次运行期望的监听状态（点「启动/停止」会改它）
    #[serde(default)]
    pub enabled: bool,
    /// 随软件启动时自动开放监听；与 enabled 独立持久化，下次启动按它拉起
    #[serde(default)]
    pub auto_start: bool,
    #[serde(default = "default_mcp_port")]
    pub port: u16,
    #[serde(default)]
    pub token: String,
}

impl Default for McpSettings {
    fn default() -> Self {
        McpSettings {
            enabled: false,
            auto_start: false,
            port: default_mcp_port(),
            token: String::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    /// MCP 写操作权限：全局 / 分组 / 主机三级
    #[serde(default)]
    pub permissions: Permissions,
    #[serde(default = "default_exec_timeout")]
    pub exec_timeout_ms: u64,
    #[serde(default = "default_timeout")]
    pub connect_timeout_ms: u64,
    #[serde(default)]
    pub mcp: McpSettings,
    /// 软件锁。字段名带 app_ 是为了和 `Mutex::lock` 区分开，
    /// JSON 里仍然叫 `lock`（前端 `settings.lock`）。
    /// 解锁口令本身不在这里：只有加盐哈希进系统密钥环，见 `lock.rs`。
    #[serde(default, rename = "lock")]
    pub app_lock: LockSettings,
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            permissions: Permissions::default(),
            exec_timeout_ms: default_exec_timeout(),
            connect_timeout_ms: default_timeout(),
            mcp: McpSettings::default(),
            app_lock: LockSettings::default(),
        }
    }
}

/// 软件锁配置。出厂关闭：不设口令、不锁界面。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LockSettings {
    /// 是否启用软件锁。启用必须有解锁口令，判断在 commands::lock_set_enabled 里。
    #[serde(default)]
    pub enabled: bool,
    /// 空闲多少分钟后自动加锁；0 = 不启用空闲自动加锁
    #[serde(default = "default_lock_idle")]
    pub idle_minutes: u64,
    /// 立即加锁的快捷键（如 `Ctrl+Alt+L`），空串表示不设
    #[serde(default = "default_lock_shortcut")]
    pub shortcut: String,
}

impl Default for LockSettings {
    fn default() -> Self {
        LockSettings {
            enabled: false,
            idle_minutes: default_lock_idle(),
            shortcut: default_lock_shortcut(),
        }
    }
}

/// 软件锁的运行时视图：配置 + 「此刻锁没锁」+ 试错冷却。
/// 前端拿它渲染设置页、状态栏与锁屏，不用自己拼两份数据。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LockState {
    pub enabled: bool,
    pub locked: bool,
    pub has_password: bool,
    pub idle_minutes: u64,
    pub shortcut: String,
    /// 本次运行连续输错的次数（解锁成功后清零）
    pub failures: u32,
    /// 还要等多少秒才能再试；0 表示可以立刻试
    pub cooldown_secs: u64,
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

/// 文件窗格与 SFTP 工具页共用的一行记录。
///
/// `permissions` 里的高 16 位带有文件类型（与 POSIX `st_mode` 一致），
/// `is_dir` / `is_link` 是给界面直接用的便捷字段；SFTP 与提权通道都按同一口径填。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SftpEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub is_link: bool,
    pub size: u64,
    pub modified: u32,
    pub permissions: u32,
    /// 所有者 / 所属组。SFTP 通道只能拿到数字 uid/gid，提权通道给的是名字。
    pub owner: String,
    pub group: String,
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
    /// 申请 pty 时使用的 TERM，前端据此选终端配色档位（见 `src/theme.ts`）
    #[serde(default)]
    pub term: String,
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
            term: crate::ssh::svc::PTY_TERM.to_string(),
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
    /// terminal | exec | snippet | mcp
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
