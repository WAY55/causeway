use std::collections::HashMap;
use std::sync::atomic::AtomicBool;
use std::sync::Mutex;
use std::time::Instant;

use tauri::AppHandle;

use crate::mcp::ServerHandle;
use crate::groups::GroupBook;
use crate::model::{HistoryEntry, Host, SessionInfo, Settings, Snippet, TunnelInfo};
use crate::ssh::svc::{ShellHandle, SftpHandle, TunnelHandle};
use crate::ssh::elevated::ElevatedHandle;
use crate::windows::DetachHub;

/// 解锁口令的失败计数与冷却。
///
/// 放在内存里而不是落盘：重启即清零，既避免「磁盘上的锁死时间」被人改，
/// 也不会因为系统时钟被调而卡住用户。
#[derive(Default)]
pub struct LockGuard {
    pub failures: u32,
    pub blocked_until: Option<Instant>,
}

pub struct AppState {
    pub app: AppHandle,
    pub hosts: Mutex<Vec<Host>>,
    /// 分组树的顺序与空分组；主机自身只保存所属分组的路径
    pub groups: Mutex<GroupBook>,
    pub settings: Mutex<Settings>,
    pub sessions: Mutex<Vec<SessionInfo>>,
    pub shells: Mutex<HashMap<String, ShellHandle>>,
    pub sftps: Mutex<HashMap<String, SftpHandle>>,
    /// 提权通道：按主机常驻一条 root shell。键为 hostId，不跨主机复用。
    pub elevated: Mutex<HashMap<String, ElevatedHandle>>,
    pub tunnels: Mutex<HashMap<String, (TunnelInfo, TunnelHandle)>>,
    pub pending: Mutex<HashMap<String, tokio::sync::oneshot::Sender<bool>>>,
    pub mcp: Mutex<Option<ServerHandle>>,
    /// 「不记住口令」的主机在本次运行里临时用过的口令：只存在内存，
    /// 供同一条连接派生出的 SFTP / 命令 / 隧道复用；退出即消失。
    pub unlocked: Mutex<HashMap<String, String>>,
    /// 软件锁此刻是否锁着。后端的 MCP 工具会据此拒绝调用，
    /// 避免「界面锁了但 AI 客户端还能接着操作」这种绕过。
    pub locked: AtomicBool,
    pub lock_guard: Mutex<LockGuard>,
    /// 历史命令，新的在前
    pub history: Mutex<Vec<HistoryEntry>>,
    pub snippets: Mutex<Vec<Snippet>>,
    /// 界面状态（主题、窗格布局与尺寸），结构由前端定义
    pub ui: Mutex<serde_json::Value>,
    /// 独立窗口 ↔ 会话的归属表，见 `windows.rs`
    pub detach: DetachHub,
}

impl AppState {
    pub fn new(app: AppHandle) -> Self {
        AppState {
            app,
            hosts: Mutex::new(Vec::new()),
            groups: Mutex::new(GroupBook::default()),
            settings: Mutex::new(Settings::default()),
            sessions: Mutex::new(Vec::new()),
            shells: Mutex::new(HashMap::new()),
            sftps: Mutex::new(HashMap::new()),
            elevated: Mutex::new(HashMap::new()),
            tunnels: Mutex::new(HashMap::new()),
            pending: Mutex::new(HashMap::new()),
            mcp: Mutex::new(None),
            unlocked: Mutex::new(HashMap::new()),
            locked: AtomicBool::new(false),
            lock_guard: Mutex::new(LockGuard::default()),
            history: Mutex::new(Vec::new()),
            snippets: Mutex::new(Vec::new()),
            ui: Mutex::new(serde_json::Value::Null),
            detach: DetachHub::default(),
        }
    }

    /// 软件锁当前是否生效（锁着且确实有口令可解）
    pub fn is_locked(&self) -> bool {
        self.locked.load(std::sync::atomic::Ordering::SeqCst)
    }
}
