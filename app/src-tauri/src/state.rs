use std::collections::HashMap;
use std::sync::Mutex;

use tauri::AppHandle;

use crate::mcp::ServerHandle;
use crate::model::{Host, SessionInfo, Settings, TunnelInfo};
use crate::ssh::svc::{ShellHandle, SftpHandle, TunnelHandle};

pub struct AppState {
    pub app: AppHandle,
    pub hosts: Mutex<Vec<Host>>,
    pub settings: Mutex<Settings>,
    pub sessions: Mutex<Vec<SessionInfo>>,
    pub shells: Mutex<HashMap<String, ShellHandle>>,
    pub sftps: Mutex<HashMap<String, SftpHandle>>,
    pub tunnels: Mutex<HashMap<String, (TunnelInfo, TunnelHandle)>>,
    pub pending: Mutex<HashMap<String, tokio::sync::oneshot::Sender<bool>>>,
    pub mcp: Mutex<Option<ServerHandle>>,
}

impl AppState {
    pub fn new(app: AppHandle) -> Self {
        AppState {
            app,
            hosts: Mutex::new(Vec::new()),
            settings: Mutex::new(Settings::default()),
            sessions: Mutex::new(Vec::new()),
            shells: Mutex::new(HashMap::new()),
            sftps: Mutex::new(HashMap::new()),
            tunnels: Mutex::new(HashMap::new()),
            pending: Mutex::new(HashMap::new()),
            mcp: Mutex::new(None),
        }
    }
}
