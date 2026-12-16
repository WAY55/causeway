use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::{json, Value};
use tauri::{Emitter, State};

use crate::autostart::AutostartState;
use crate::export::ExportReport;
use crate::import::{ConflictMode, ImportReport, Preview};
use crate::groups::{self, GroupBook};
use crate::mcp;
use crate::mcp::tools::target_for;
use crate::model::{HistoryEntry, Host, LockState, SessionInfo, Settings, Snippet, TunnelInfo};
use crate::session;
use crate::ssh::elevated;
use crate::ssh::svc::{self, SftpOp};
use crate::state::AppState;
use crate::{lock, log_error, log_info, log_warn, paths, secret, store};

async fn blocking<T, F>(f: F) -> Result<T, String>
where
    F: FnOnce() -> Result<T, String> + Send + 'static,
    T: Send + 'static,
{
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| e.to_string())?
}

fn local_state(state: &State<'_, Arc<AppState>>) -> Arc<AppState> {
    state.inner().clone()
}

// ------------------------------------------------------------------ 主机

#[tauri::command]
pub fn get_hosts(state: State<'_, Arc<AppState>>) -> Vec<Host> {
    state.hosts.lock().unwrap().clone()
}

#[tauri::command]
pub fn save_host(
    state: State<'_, Arc<AppState>>,
    mut host: Host,
    password: Option<String>,
) -> Result<Host, String> {
    if host.name.trim().is_empty() || host.host.trim().is_empty() {
        return Err("名称与地址不能为空".to_string());
    }
    if host.id.trim().is_empty() {
        host.id = uuid::Uuid::new_v4().to_string();
    }
    // 口令的去向完全由「记住用户名和密码」决定：
    //   勾选  → 只写系统密钥环（hosts.json 里只留 has_password 标记）
    //   不勾选 → 密钥环里的旧口令一并删掉，本次输入仅留在内存里供测试/后续工具用
    match password.filter(|p| !p.is_empty()) {
        Some(pw) if host.remember_credentials => {
            secret::set(&host.id, &pw).map_err(|e| e.to_string())?;
            host.has_password = true;
        }
        Some(pw) => {
            secret::delete(&host.id).ok();
            host.has_password = false;
            state.unlocked.lock().unwrap().insert(host.id.clone(), pw);
        }
        None if !host.remember_credentials => {
            secret::delete(&host.id).ok();
            host.has_password = false;
        }
        None => {}
    }
    let mut hosts = state.hosts.lock().unwrap();
    match hosts.iter_mut().find(|h| h.id == host.id) {
        Some(existing) => *existing = host.clone(),
        None => hosts.push(host.clone()),
    }
    store::save_hosts(&hosts).map_err(|e| e.to_string())?;
    Ok(host)
}

/// 复制主机：生成新 id 与不重名的副本名称，其余配置（含权限）原样保留。
/// 已保存到密钥环的口令会按新 id 复制一份，让副本即开即用；
/// 读取/写入密钥环失败不阻断复制，只是副本需要重新输入口令。
#[tauri::command]
pub fn duplicate_host(
    state: State<'_, Arc<AppState>>,
    host_id: String,
) -> Result<Host, String> {
    let source = {
        let hosts = state.hosts.lock().unwrap();
        hosts
            .iter()
            .find(|h| h.id == host_id)
            .cloned()
            .ok_or_else(|| format!("未找到主机 {host_id}"))?
    };

    let mut copy = source.clone();
    copy.id = uuid::Uuid::new_v4().to_string();
    {
        let hosts = state.hosts.lock().unwrap();
        copy.name = duplicate_name(&hosts, &source.name);
    }
    // 口令标记先清掉，只有真的复制成功才置回来，避免出现「有标记、无口令」的假状态
    copy.has_password = false;
    if source.has_password {
        match secret::get(&source.id) {
            Ok(Some(pw)) => match secret::set(&copy.id, &pw) {
                Ok(()) => copy.has_password = true,
                Err(e) => log_warn!("复制主机口令失败（副本需重新输入）: {e}"),
            },
            Ok(None) => log_warn!("原主机标记了已保存口令但密钥环里读不到，副本需重新输入"),
            Err(e) => log_warn!("读取原主机口令失败（副本需重新输入）: {e}"),
        }
    }
    // 「不记住口令」的主机本次运行可能临时解锁过，把这份内存口令也带过去
    let temp_pw = {
        let unlocked = state.unlocked.lock().unwrap();
        unlocked.get(&host_id).cloned()
    };
    if let Some(pw) = temp_pw {
        state.unlocked.lock().unwrap().insert(copy.id.clone(), pw);
    }

    let mut hosts = state.hosts.lock().unwrap();
    hosts.push(copy.clone());
    store::save_hosts(&hosts).map_err(|e| e.to_string())?;
    log_info!("已复制主机 {} → {}", source.name, copy.name);
    Ok(copy)
}

/// 副本名字：「原名 副本」，重名时依次追加 2、3 …
fn duplicate_name(hosts: &[Host], source_name: &str) -> String {
    let base = format!("{} 副本", source_name.trim());
    let mut candidate = base.clone();
    let mut seq = 2;
    while hosts.iter().any(|h| h.name == candidate) {
        candidate = format!("{base} {seq}");
        seq += 1;
    }
    candidate
}

/// 临时记下口令：只在本次运行的内存里，不写密钥环也不落盘。
/// 「不记住用户名和密码」的主机每次连接都要重新输入，这里保证
/// 同一条连接派生出的 SFTP / 命令 / 隧道不用反复问。
#[tauri::command]
pub fn unlock_host(
    state: State<'_, Arc<AppState>>,
    host_id: String,
    password: String,
) -> Result<(), String> {
    if password.is_empty() {
        return Err("口令不能为空".to_string());
    }
    state
        .unlocked
        .lock()
        .unwrap()
        .insert(host_id, password);
    Ok(())
}

#[tauri::command]
pub fn delete_host(state: State<'_, Arc<AppState>>, host_id: String) -> Result<(), String> {
    let key_path = {
        let mut hosts = state.hosts.lock().unwrap();
        // 先记下私钥路径：跟着导入落地到 keys/ 的私钥要一并清掉（用户自己的私钥不碰）
        let key_path = hosts
            .iter()
            .find(|h| h.id == host_id)
            .map(|h| h.private_key_path.clone())
            .unwrap_or_default();
        hosts.retain(|h| h.id != host_id);
        store::save_hosts(&hosts).map_err(|e| e.to_string())?;
        key_path
    };
    crate::keys::remove_managed(&key_path);
    secret::delete(&host_id).ok();
    let state = local_state(&state);
    state.unlocked.lock().unwrap().remove(&host_id);
    session::close_host(&state, &host_id);
    state.sftps.lock().unwrap().remove(&host_id);
    // 主机没了，它名下的提权 root shell 也要断：否则 root 会话一直挂在远端
    state.elevated.lock().unwrap().remove(&host_id);
    // 主机没了，它名下的隧道也要停：否则本地端口一直占着，列表里留孤儿
    let stopped = stop_host_tunnels(&state, &host_id);
    if stopped > 0 {
        log_info!("删除主机时停止了 {stopped} 条隧道");
    }
    Ok(())
}

// ------------------------------------------------------------------ 主机导出

/// 把选中的主机写成一份 JSON 快照。
///
/// `host_ids` 由界面按「全部 / 分组 / 手动勾选」算好后传进来——后端不解析范围语义，
/// 只保证「文件里的主机 = 传进来的这些 id」，避免两边各有一套分组规则、越改越不一致。
///
/// 默认什么都不带：口令（连哈希也不写）与私钥都不进文件。
/// `include_password` 是用户显式勾选的「导出明文密码」——写进去的是**明文**，
/// 文件流出即口令泄露，所以只在用户明确要求时才做（见 `export.rs`）。
/// `include_private_key` 是「导出私钥」：把私钥**内容**读进文件，导入时会落成
/// `keys/<id>.pem`，换台机器也能直接用。
#[tauri::command]
pub async fn export_hosts(
    state: State<'_, Arc<AppState>>,
    path: String,
    host_ids: Vec<String>,
    include_password: bool,
    include_private_key: bool,
    password: Option<String>,
) -> Result<ExportReport, String> {
    // 锁屏是界面门禁：导出会把口令带到数据目录之外，锁着的时候不该放行
    if state.is_locked() {
        return Err("软件已锁定，解锁后再导出".to_string());
    }
    let path = path.trim().to_string();
    if path.is_empty() {
        return Err("请选择导出位置".to_string());
    }
    let password = password.filter(|pw| !pw.is_empty());
    let hosts = state.hosts.lock().unwrap().clone();
    let selected = crate::export::pick_hosts(&hosts, &host_ids);
    if selected.is_empty() {
        return Err("没有选中任何主机".to_string());
    }
    // 勾了口令/私钥就要逐台读密钥环与私钥文件，几十上百台会明显卡手——
    // 放到阻塞线程池里做，别把界面一起卡住（同步命令在 Tauri 里跑在主线程上）。
    blocking(move || {
        crate::export::export_to_file(
            std::path::Path::new(&path),
            &selected,
            include_password,
            include_private_key,
            password.as_deref(),
        )
        .map_err(|e| e.to_string())
    })
    .await
}

// ------------------------------------------------------------------ 主机导入

/// 只读探测文件是不是加密导出件：是的话界面先弹密码框再调 `import_preview`。
#[tauri::command]
pub fn import_encrypted(state: State<'_, Arc<AppState>>, path: String) -> Result<bool, String> {
    if state.is_locked() {
        return Err("软件已锁定，解锁后再导入".to_string());
    }
    let path = path.trim();
    if path.is_empty() {
        return Err("请选择要导入的文件".to_string());
    }
    crate::import::is_encrypted(std::path::Path::new(path)).map_err(|e| e.to_string())
}

/// 读一遍导出件，返回预览：能导入哪些、哪些与现有主机重复、哪些条目坏了。
///
/// 只读文件，不动任何状态——界面据此让用户挑，再调 `import_hosts` 真正写入。
#[tauri::command]
pub fn import_preview(
    state: State<'_, Arc<AppState>>,
    path: String,
    password: Option<String>,
) -> Result<Preview, String> {
    if state.is_locked() {
        return Err("软件已锁定，解锁后再导入".to_string());
    }
    let path = path.trim();
    if path.is_empty() {
        return Err("请选择要导入的文件".to_string());
    }
    let existing = state.hosts.lock().unwrap().clone();
    crate::import::preview(std::path::Path::new(path), &existing, password.as_deref())
        .map_err(|e| e.to_string())
}

/// 把预览里勾选的条目并入主机库。
///
/// 口令按文件里的形态处理：
/// * v2 明文口令（用户导出时显式勾选过）→ 直接交给密钥环；主机不记住口令的只放本次内存；
/// * v1 只有不可还原的哈希 → 一律按「未保存口令」处理，连接时重新输入；
/// * 文件没带口令 → 覆盖模式保持本机已存的口令不动。
#[tauri::command]
pub async fn import_hosts(
    state: State<'_, Arc<AppState>>,
    path: String,
    indexes: Vec<usize>,
    mode: ConflictMode,
    password: Option<String>,
) -> Result<ImportReport, String> {
    if state.is_locked() {
        return Err("软件已锁定，解锁后再导入".to_string());
    }
    let path = path.trim().to_string();
    if path.is_empty() {
        return Err("请选择要导入的文件".to_string());
    }
    if indexes.is_empty() {
        return Err("没有选中任何主机".to_string());
    }

    // 文件里可能带明文口令：逐台写密钥环，几十上百台会明显卡手，
    // 和导出一样丢到阻塞线程池里做。
    let state = local_state(&state);
    blocking(move || {
        let path = std::path::Path::new(&path);
        let loaded = crate::import::load(path, password.as_deref()).map_err(|e| e.to_string())?;
        // 先在副本上算，成功落盘后再替换运行时状态：写盘失败时内存不该先变
        let mut next = state.hosts.lock().unwrap().clone();
        // 口令落点与 `save_host` 保持一致：记住口令 -> 系统密钥环；不记住 -> 本次进程内存。
        // 导入的主机 id 是新生成的，不会撞上库里已有的密钥环条目。
        let report = crate::import::apply(
            &mut next,
            &loaded,
            &indexes,
            mode,
            |host, password| {
                if host.remember_credentials {
                    match secret::set(&host.id, password) {
                        Ok(()) => crate::import::PasswordStore::Keyring,
                        Err(e) => {
                            log_warn!("导入主机 {} 时写入口令失败: {e}", host.name);
                            crate::import::PasswordStore::Failed
                        }
                    }
                } else {
                    secret::delete(&host.id).ok();
                    state
                        .unlocked
                        .lock()
                        .unwrap()
                        .insert(host.id.clone(), password.to_string());
                    crate::import::PasswordStore::Memory
                }
            },
            // 文件里带了私钥内容：落到数据目录的 keys/ 下，并改写主机的私钥路径
            |host, private_key| match crate::keys::save(&host.id, private_key) {
                Ok(path) => {
                    host.private_key_path = path.to_string_lossy().into_owned();
                    true
                }
                Err(e) => {
                    log_warn!("导入主机 {} 时写入私钥失败: {e}", host.name);
                    false
                }
            },
        );
        if report.added == 0 && report.replaced == 0 {
            // 全是「已存在，跳过」时也别写盘，只把结果如实告诉界面
            return Ok(report);
        }
        store::save_hosts(&next).map_err(|e| e.to_string())?;
        *state.hosts.lock().unwrap() = next;

        // 导入的主机可能带来新分组：补登记到 groups.json，左侧树才看得到
        let book = {
            let mut book = state.groups.lock().unwrap().clone();
            if sync_groups_with_hosts(&state, &mut book) {
                Some(book)
            } else {
                None
            }
        };
        if let Some(book) = book {
            commit_groups(&state, book)?;
        }

        log_info!(
            "导入主机：新增 {}，覆盖 {}，跳过 {}，改名 {}，带口令 {}（失败 {}），带私钥 {}（失败 {}）",
            report.added,
            report.replaced,
            report.skipped,
            report.renamed,
            report.with_password,
            report.password_failed,
            report.with_key,
            report.key_failed
        );
        Ok(report)
    })
    .await
}

// ------------------------------------------------------------------ 分组
/// 分组树只有一份 `order`（父路径 → 子分组顺序）。增删改名的判定都在
/// `groups.rs`，这里负责把「主机所属分组」与「分组级权限规则」一并搬过去，
/// 三者要么一起改、要么都不动（先算好新书，再依次落盘）。

fn group_snapshot(state: &Arc<AppState>) -> GroupBook {
    state.groups.lock().unwrap().clone()
}

/// 把「只出现在主机 group 字段里」的分组补进分组树。
///
/// MCP 建主机、手改 hosts.json 都可能留下没有登记顺序的路径；不补进来的话
/// 这些分组在树里看得见，却改名/移动/删除时被判「不存在」。
fn sync_groups_with_hosts(state: &Arc<AppState>, book: &mut GroupBook) -> bool {
    let hosts = state.hosts.lock().unwrap();
    let mut changed = false;
    for host in hosts.iter() {
        let path = groups::normalize(&host.group);
        if !path.is_empty() && book.ensure(&path) {
            changed = true;
        }
    }
    changed
}

fn commit_groups(state: &Arc<AppState>, book: GroupBook) -> Result<GroupBook, String> {
    store::save_groups(&book).map_err(|e| e.to_string())?;
    *state.groups.lock().unwrap() = book.clone();
    Ok(book)
}

fn move_hosts_and_permissions(
    state: &Arc<AppState>,
    old: &str,
    new: &str,
    flatten: bool,
    drop_rules: bool,
) -> Result<usize, String> {
    let changed = {
        let mut hosts = state.hosts.lock().unwrap();
        let changed = groups::rewrite_hosts(&mut hosts, old, new, flatten);
        if changed > 0 {
            store::save_hosts(&hosts).map_err(|e| e.to_string())?;
        }
        changed
    };
    {
        let mut settings = state.settings.lock().unwrap();
        let touched = groups::rewrite_permission_groups(
            &mut settings.permissions.groups,
            old,
            if drop_rules { None } else { Some(new) },
        );
        if touched {
            store::save_settings(&settings).map_err(|e| e.to_string())?;
        }
    }
    Ok(changed)
}

#[tauri::command]
pub fn groups_get(state: State<'_, Arc<AppState>>) -> GroupBook {
    group_snapshot(&state)
}

/// 新建分组。`path` 可以是 `生产/华东` 这样的多级路径，缺的层级一并建出来。
#[tauri::command]
pub fn group_create(state: State<'_, Arc<AppState>>, path: String) -> Result<GroupBook, String> {
    let mut book = group_snapshot(&state);
    sync_groups_with_hosts(&state, &mut book);
    let path = book.create(&path).map_err(|e| e.to_string())?;
    let book = commit_groups(&state, book)?;
    log_info!("已新建分组 {}", path);
    Ok(book)
}

#[tauri::command]
pub fn group_rename(
    state: State<'_, Arc<AppState>>,
    path: String,
    name: String,
) -> Result<GroupBook, String> {
    let path = groups::normalize(&path);
    let mut book = group_snapshot(&state);
    let synced = sync_groups_with_hosts(&state, &mut book);
    let new_path = book.rename(&path, &name).map_err(|e| e.to_string())?;
    if new_path == path {
        // 名字没变：如果顺手补登记了隐式分组，也要落盘
        return if synced { commit_groups(&state, book) } else { Ok(book) };
    }
    move_hosts_and_permissions(&state, &path, &new_path, false, false)?;
    let book = commit_groups(&state, book)?;
    log_info!("分组已重命名：{path} → {new_path}");
    Ok(book)
}

/// 删除分组及其子分组。里面的主机与直接子分组一起落到上一级，
/// 不会因为删掉一层目录就把主机也删了。
#[tauri::command]
pub fn group_delete(state: State<'_, Arc<AppState>>, path: String) -> Result<GroupBook, String> {
    let path = groups::normalize(&path);
    let mut book = group_snapshot(&state);
    sync_groups_with_hosts(&state, &mut book);
    let fallback = book.delete(&path).map_err(|e| e.to_string())?;
    let changed = move_hosts_and_permissions(&state, &path, &fallback, true, true)?;
    let book = commit_groups(&state, book)?;
    log_info!("已删除分组 {path}（{} 台主机移到「{}」）", changed, if fallback.is_empty() { "未分组" } else { &fallback });
    Ok(book)
}

/// 移动分组：`parent` 是目标父路径，`index` 是它在目标层子分组列表里的位置。
#[tauri::command]
pub fn group_move(
    state: State<'_, Arc<AppState>>,
    path: String,
    parent: String,
    index: usize,
) -> Result<GroupBook, String> {
    let path = groups::normalize(&path);
    let mut book = group_snapshot(&state);
    sync_groups_with_hosts(&state, &mut book);
    let new_path = book
        .move_to(&path, &parent, index)
        .map_err(|e| e.to_string())?;
    if new_path != path {
        move_hosts_and_permissions(&state, &path, &new_path, false, false)?;
    }
    let book = commit_groups(&state, book)?;
    log_info!("分组已移动：{path} → {new_path}");
    Ok(book)
}

/// 停掉某主机名下的全部隧道。删除主机时调用，避免端口泄漏。
/// 返回实际停掉的条数（调用方可以据此决定要不要提示）。
pub fn stop_host_tunnels(state: &Arc<AppState>, host_id: &str) -> usize {
    let ids: Vec<String> = {
        let tunnels = state.tunnels.lock().unwrap();
        tunnels
            .iter()
            .filter(|(_, (info, _))| info.host_id == host_id)
            .map(|(id, _)| id.clone())
            .collect()
    };
    if ids.is_empty() {
        return 0;
    }
    let mut tunnels = state.tunnels.lock().unwrap();
    let mut stopped = 0;
    for id in ids {
        if let Some((_, handle)) = tunnels.remove(&id) {
            handle.stop();
            stopped += 1;
        }
    }
    stopped
}

#[tauri::command]
pub async fn test_connection(
    state: State<'_, Arc<AppState>>,
    host_id: String,
) -> Result<u64, String> {
    let state = local_state(&state);
    let target = target_for(&state, &host_id)?;
    blocking(move || crate::ssh::conn::probe(&target).map_err(|e| e.to_string())).await
}

/// 用编辑器里的草稿直接试连，**不落盘**。
///
/// 「测试连接」只是确认配置对不对，不该顺手把主机写进 hosts.json——那样用户
/// 只想试一下再取消，主机已经被存下来了。
#[tauri::command]
pub async fn test_host(host: Host, password: Option<String>) -> Result<u64, String> {
    if host.host.trim().is_empty() {
        return Err("地址不能为空".to_string());
    }
    let typed = password.filter(|p| !p.is_empty());
    // 编辑已有主机且没重输口令时，回落到密钥环里的那份
    let password = match typed {
        Some(pw) => Some(pw),
        None if host.has_password && !host.id.is_empty() => {
            secret::get(&host.id).ok().flatten()
        }
        None => None,
    };
    let target = crate::ssh::conn::Target {
        host: host.host,
        port: if host.port == 0 { 22 } else { host.port },
        username: host.username,
        password: if host.auth == crate::model::AuthKind::Password {
            password
        } else {
            None
        },
        private_key_path: if host.auth == crate::model::AuthKind::Key
            && !host.private_key_path.is_empty()
        {
            Some(host.private_key_path)
        } else {
            None
        },
        timeout_ms: host.connect_timeout_ms,
    };
    blocking(move || crate::ssh::conn::probe(&target).map_err(|e| e.to_string())).await
}

// ------------------------------------------------------------------ 设置

#[tauri::command]
pub fn get_settings(state: State<'_, Arc<AppState>>) -> Settings {
    state.settings.lock().unwrap().clone()
}

#[tauri::command]
pub fn save_settings(
    state: State<'_, Arc<AppState>>,
    settings: Settings,
) -> Result<Settings, String> {
    // 兜底：启用软件锁必须有可用的解锁口令，否则下次启动会锁死在没有钥匙的门后
    if settings.app_lock.enabled && !lock::has_password() {
        return Err("请先设置解锁密码，再启用软件锁".to_string());
    }
    store::save_settings(&settings).map_err(|e| e.to_string())?;
    *state.settings.lock().unwrap() = settings.clone();
    Ok(settings)
}

// ------------------------------------------------------------------ 软件锁

fn lock_state_of(state: &Arc<AppState>) -> LockState {
    let config = state.settings.lock().unwrap().app_lock.clone();
    let (failures, cooldown_secs) = {
        let guard = state.lock_guard.lock().unwrap();
        let left = guard
            .blocked_until
            .map(|until| until.saturating_duration_since(Instant::now()).as_secs())
            .unwrap_or(0);
        (guard.failures, left)
    };
    LockState {
        enabled: config.enabled,
        locked: state.is_locked(),
        has_password: lock::has_password(),
        idle_minutes: config.idle_minutes,
        shortcut: config.shortcut,
        failures,
        cooldown_secs,
    }
}

/// 口令校验的唯一入口：成功清零计数，失败累计并给出冷却。
///
/// 解锁、关闭软件锁、修改密码三条路都走它——否则「改密码」那条就成了
/// 绕开冷却的旁路，站在机器前的人可以拿它无限试。
fn check_lock_password(state: &Arc<AppState>, password: &str) -> Result<(), String> {
    {
        let guard = state.lock_guard.lock().unwrap();
        if let Some(until) = guard.blocked_until {
            let left = until.saturating_duration_since(Instant::now()).as_secs();
            if left > 0 {
                return Err(format!("尝试过于频繁，请 {left} 秒后再试"));
            }
        }
    }
    if password.is_empty() {
        return Err("请输入解锁密码".to_string());
    }

    match lock::verify(password) {
        Ok(true) => {
            let mut guard = state.lock_guard.lock().unwrap();
            guard.failures = 0;
            guard.blocked_until = None;
            Ok(())
        }
        Ok(false) => {
            let (failures, wait) = {
                let mut guard = state.lock_guard.lock().unwrap();
                guard.failures = guard.failures.saturating_add(1);
                let wait = lock::cooldown_secs(guard.failures);
                guard.blocked_until = if wait > 0 {
                    Some(Instant::now() + Duration::from_secs(wait))
                } else {
                    None
                };
                (guard.failures, wait)
            };
            crate::log_warn!("软件锁解锁失败（连续 {failures} 次）");
            if wait > 0 {
                Err(format!("密码错误，请 {wait} 秒后重试"))
            } else {
                let left = lock::FREE_ATTEMPTS.saturating_sub(failures);
                Err(format!("密码错误，还可尝试 {left} 次"))
            }
        }
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command]
pub fn lock_state(state: State<'_, Arc<AppState>>) -> LockState {
    lock_state_of(&local_state(&state))
}

#[tauri::command]
pub fn lock_set_password(
    state: State<'_, Arc<AppState>>,
    current: Option<String>,
    next: String,
) -> Result<LockState, String> {
    let state = local_state(&state);
    // 改密码要先验旧密码；第一次设置没有旧密码可验
    if lock::has_password() {
        check_lock_password(&state, current.as_deref().unwrap_or(""))?;
    }
    lock::validate_password(&next)?;
    lock::set_password(&next).map_err(|e| e.to_string())?;
    crate::log_info!("解锁密码已更新");
    Ok(lock_state_of(&state))
}

#[tauri::command]
pub fn lock_set_enabled(
    state: State<'_, Arc<AppState>>,
    enabled: bool,
    password: Option<String>,
) -> Result<LockState, String> {
    let state = local_state(&state);
    if enabled && !lock::has_password() {
        return Err("请先设置解锁密码".to_string());
    }
    // 关掉软件锁同样要验密码：否则临时离开座位的人可以直接把锁关了
    if !enabled && lock::has_password() {
        check_lock_password(&state, password.as_deref().unwrap_or(""))?;
    }

    {
        let mut settings = state.settings.lock().unwrap();
        settings.app_lock.enabled = enabled;
        store::save_settings(&settings).map_err(|e| e.to_string())?;
    }

    if !enabled {
        state.locked.store(false, Ordering::SeqCst);
        let mut guard = state.lock_guard.lock().unwrap();
        guard.failures = 0;
        guard.blocked_until = None;
    }
    crate::log_info!("软件锁已{}", if enabled { "启用" } else { "关闭" });
    Ok(lock_state_of(&state))
}

#[tauri::command]
pub fn lock_set_idle(state: State<'_, Arc<AppState>>, minutes: u64) -> Result<LockState, String> {
    let state = local_state(&state);
    let minutes = minutes.min(240);
    let mut settings = state.settings.lock().unwrap();
    settings.app_lock.idle_minutes = minutes;
    store::save_settings(&settings).map_err(|e| e.to_string())?;
    drop(settings);
    Ok(lock_state_of(&state))
}

#[tauri::command]
pub fn lock_set_shortcut(
    state: State<'_, Arc<AppState>>,
    shortcut: String,
) -> Result<LockState, String> {
    let state = local_state(&state);
    let text = normalize_shortcut(&shortcut)?;
    let mut settings = state.settings.lock().unwrap();
    settings.app_lock.shortcut = text;
    store::save_settings(&settings).map_err(|e| e.to_string())?;
    drop(settings);
    Ok(lock_state_of(&state))
}

/// 快捷键只做形状校验（至少「修饰键 + 一个键」），真正的匹配在前端，
/// 因为只有那里拿得到键盘事件。
fn normalize_shortcut(raw: &str) -> Result<String, String> {
    let text = raw.trim();
    if text.is_empty() {
        return Ok(String::new());
    }
    if text.chars().count() > 64 {
        return Err("快捷键太长".to_string());
    }
    let parts: Vec<&str> = text.split('+').map(str::trim).filter(|p| !p.is_empty()).collect();
    if parts.len() < 2 {
        return Err("快捷键需要修饰键加一个按键，例如 Ctrl+Alt+L".to_string());
    }
    Ok(parts.join("+"))
}

/// 立即加锁。只改运行时状态并落一份配置不变；界面遮罩由前端根据返回值渲染。
#[tauri::command]
pub fn lock_now(state: State<'_, Arc<AppState>>) -> Result<LockState, String> {
    let state = local_state(&state);
    if !state.settings.lock().unwrap().app_lock.enabled {
        return Err("软件锁未启用".to_string());
    }
    if !lock::has_password() {
        return Err("还没有设置解锁密码".to_string());
    }
    state.locked.store(true, Ordering::SeqCst);
    crate::log_info!("软件锁已锁定");
    Ok(lock_state_of(&state))
}

#[tauri::command]
pub fn lock_unlock(
    state: State<'_, Arc<AppState>>,
    password: String,
) -> Result<LockState, String> {
    let state = local_state(&state);
    if !state.is_locked() {
        return Ok(lock_state_of(&state));
    }
    check_lock_password(&state, &password)?;
    state.locked.store(false, Ordering::SeqCst);
    crate::log_info!("软件锁已解锁");
    Ok(lock_state_of(&state))
}

// ------------------------------------------------------------------ 开机自启

/// 读系统里真实的自启登记项，不读 config.json：用户可能在系统侧直接关掉。
#[tauri::command]
pub fn startup_state() -> AutostartState {
    crate::autostart::state()
}

/// 打开 / 关闭开机自启。即时生效，返回操作后的真实状态而不是请求值。
#[tauri::command]
pub fn startup_set(enabled: bool) -> Result<AutostartState, String> {
    let state = crate::autostart::set_enabled(enabled)?;
    crate::log_info!("开机自启已{}", if state.enabled { "开启" } else { "关闭" });
    Ok(state)
}

// ------------------------------------------------------------------ 终端会话

#[tauri::command]
pub async fn shell_open(
    state: State<'_, Arc<AppState>>,
    host_id: String,
    cols: u32,
    rows: u32,
    session_id: Option<String>,
    title: Option<String>,
) -> Result<SessionInfo, String> {
    let state = local_state(&state);
    let host = store::find_host(&state.hosts.lock().unwrap(), &host_id).map_err(|e| e.to_string())?;
    let target = target_for(&state, &host_id)?;

    // 会话 id 由前端生成：终端在 invoke 返回前就可能收到数据，
    // 先确定 id 才能保证首屏输出不丢。
    let session_id = session_id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let label = title
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty())
        .unwrap_or_else(|| host.name.clone());
    let info = SessionInfo::new(
        session_id.clone(),
        &host,
        label,
        "shell",
        session::STATUS_CONNECTING,
    );

    let app = state.app.clone();
    let id = session_id.clone();
    let hook_state = state.clone();
    let hook_id = session_id.clone();
    let hook = move |status: &str, message: &str| {
        session::set_status(&hook_state, &hook_id, status, message);
    };

    // 上下都要夹：只有下限时，前端传个荒唐值会让远端 pty 分配一块巨大的画布
    let cols = cols.clamp(20, 1000);
    let rows = rows.clamp(5, 500);
    let handle = blocking(move || Ok(svc::start_shell(app, id, target, cols, rows, hook))).await?;

    state.shells.lock().unwrap().insert(session_id.clone(), handle);
    session::register(&state, info.clone());
    Ok(info)
}

#[tauri::command]
pub fn shell_write(
    state: State<'_, Arc<AppState>>,
    session_id: String,
    data: String,
) -> Result<(), String> {
    use base64::Engine;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data.as_bytes())
        .map_err(|e| e.to_string())?;
    let shells = state.shells.lock().unwrap();
    let handle = shells.get(&session_id).ok_or("会话不存在")?;
    handle
        .tx
        .send(svc::ShellCmd::Input(bytes))
        .map_err(|_| "会话已关闭".to_string())
}

#[tauri::command]
pub fn shell_pending(state: State<'_, Arc<AppState>>, session_id: String) -> Result<u64, String> {
    let shells = state.shells.lock().unwrap();
    let handle = shells.get(&session_id).ok_or("会话不存在")?;
    Ok(handle
        .pending
        .load(std::sync::atomic::Ordering::Relaxed) as u64)
}

/// 取会话最近的一段终端输出（base64），供独立窗口重建 xterm 时回放。
///
/// 只返回缓冲，不改变任何状态：调用方拿到快照后照常监听 `ssh:data`，
/// 快照与实时数据由后端按「先记缓冲、再广播」的顺序保证不漏不重。
#[tauri::command]
pub fn session_replay(state: State<'_, Arc<AppState>>, session_id: String) -> Result<String, String> {
    use base64::Engine;
    let shells = state.shells.lock().unwrap();
    let handle = shells.get(&session_id).ok_or("会话不存在")?;
    let buffer = handle.output.lock().unwrap();
    let bytes: Vec<u8> = buffer.iter().copied().collect();
    Ok(base64::engine::general_purpose::STANDARD.encode(bytes))
}

#[tauri::command]
pub fn shell_resize(
    state: State<'_, Arc<AppState>>,
    session_id: String,
    cols: u32,
    rows: u32,
) -> Result<(), String> {
    let shells = state.shells.lock().unwrap();
    if let Some(handle) = shells.get(&session_id) {
        let _ = handle
            .tx
            .send(svc::ShellCmd::Resize(cols.clamp(20, 1000), rows.clamp(5, 500)));
    }
    Ok(())
}

#[tauri::command]
pub fn shell_close(state: State<'_, Arc<AppState>>, session_id: String) -> Result<(), String> {
    session::close(&local_state(&state), &session_id);
    Ok(())
}

#[tauri::command]
pub fn session_list(state: State<'_, Arc<AppState>>) -> Vec<SessionInfo> {
    session::list(&local_state(&state))
}

#[tauri::command]
pub fn session_rename(
    state: State<'_, Arc<AppState>>,
    session_id: String,
    title: String,
) -> Result<SessionInfo, String> {
    let title = title.trim();
    if title.is_empty() {
        return Err("标题不能为空".to_string());
    }
    let state = local_state(&state);
    let mut sessions = state.sessions.lock().unwrap();
    let info = sessions
        .iter_mut()
        .find(|s| s.id == session_id)
        .ok_or_else(|| "会话不存在".to_string())?;
    info.title = title.to_string();
    Ok(info.clone())
}

// ------------------------------------------------------------------ 命令

#[tauri::command]
pub async fn exec_command(
    state: State<'_, Arc<AppState>>,
    host_id: String,
    command: String,
    timeout_ms: Option<u64>,
) -> Result<Value, String> {
    let state = local_state(&state);
    let target = target_for(&state, &host_id)?;
    let timeout = timeout_ms.unwrap_or_else(|| state.settings.lock().unwrap().exec_timeout_ms);
    blocking(move || {
        svc::exec(&target, &command, timeout, 1024 * 1024)
            .map(|r| json!(r))
            .map_err(|e| e.to_string())
    })
    .await
}

// ------------------------------------------------------------------ SFTP

async fn ensure_sftp(state: &Arc<AppState>, host_id: &str) -> Result<svc::SftpHandle, String> {
    if let Some(h) = state.sftps.lock().unwrap().get(host_id).cloned() {
        return Ok(h);
    }
    let target = target_for(state, host_id)?;
    let created = blocking(move || svc::start_sftp(target).map_err(|e| e.to_string())).await?;
    // 并发下别人可能已经建好了：谁先入座谁留下，后到的那条随作用域结束自行断开，
    // 不要直接 insert——那会把先建好的句柄挤掉，连接泄漏一条。
    let mut sftps = state.sftps.lock().unwrap();
    Ok(sftps.entry(host_id.to_string()).or_insert(created).clone())
}

async fn sftp_call(state: &Arc<AppState>, host_id: &str, op: SftpOp) -> Result<Value, String> {
    let handle = ensure_sftp(state, host_id).await?;
    let (tx, rx) = std::sync::mpsc::channel();
    handle
        .tx
        .send((op, tx))
        .map_err(|_| "SFTP 会话已关闭".to_string())?;
    blocking(move || {
        rx.recv()
            .map_err(|_| "SFTP 无响应".to_string())?
            .map_err(|e| e.to_string())
    })
    .await
}

#[tauri::command]
pub async fn sftp_list(
    state: State<'_, Arc<AppState>>,
    host_id: String,
    path: String,
) -> Result<Value, String> {
    let state = local_state(&state);
    sftp_call(&state, &host_id, SftpOp::List(path)).await
}

#[tauri::command]
pub async fn sftp_read(
    state: State<'_, Arc<AppState>>,
    host_id: String,
    path: String,
) -> Result<Value, String> {
    let state = local_state(&state);
    sftp_call(&state, &host_id, SftpOp::Read(path)).await
}

#[tauri::command]
pub async fn sftp_write(
    state: State<'_, Arc<AppState>>,
    host_id: String,
    path: String,
    content: String,
    overwrite: bool,
) -> Result<Value, String> {
    let state = local_state(&state);
    sftp_call(
        &state,
        &host_id,
        SftpOp::Write(path, content.into_bytes(), overwrite),
    )
    .await
}

#[tauri::command]
pub async fn sftp_mkdir(
    state: State<'_, Arc<AppState>>,
    host_id: String,
    path: String,
) -> Result<Value, String> {
    let state = local_state(&state);
    sftp_call(&state, &host_id, SftpOp::Mkdir(path)).await
}

#[tauri::command]
pub async fn sftp_remove(
    state: State<'_, Arc<AppState>>,
    host_id: String,
    path: String,
    recursive: bool,
) -> Result<Value, String> {
    let state = local_state(&state);
    sftp_call(&state, &host_id, SftpOp::Remove(path, recursive)).await
}

#[tauri::command]
pub async fn sftp_upload(
    state: State<'_, Arc<AppState>>,
    host_id: String,
    local_path: String,
    remote_path: String,
    overwrite: bool,
) -> Result<Value, String> {
    let state = local_state(&state);
    sftp_call(
        &state,
        &host_id,
        SftpOp::Upload(local_path, remote_path, overwrite),
    )
    .await
}

#[tauri::command]
pub async fn sftp_download(
    state: State<'_, Arc<AppState>>,
    host_id: String,
    remote_path: String,
    local_path: String,
    overwrite: bool,
) -> Result<Value, String> {
    let state = local_state(&state);
    sftp_call(
        &state,
        &host_id,
        SftpOp::Download(remote_path, local_path, overwrite),
    )
    .await
}

#[tauri::command]
pub fn sftp_close(state: State<'_, Arc<AppState>>, host_id: String) {
    state.sftps.lock().unwrap().remove(&host_id);
}

// ------------------------------------------------------------------ 文件窗格

/// 文件窗格的统一入口：`elevated` 决定走 SFTP（登录用户）还是常驻 root shell。
///
/// 两条通道返回同一个 `SftpEntry` 结构，界面不必关心数据来自哪边；
/// 提权状态按主机存在 `state.elevated` 里，未建立时直接报错而不是静默回落——
/// 静默回落会让用户以为自己在 root 下操作，实际是普通用户。
async fn files_call(
    state: &Arc<AppState>,
    host_id: &str,
    elevated: bool,
    op: SftpOp,
) -> Result<Value, String> {
    if !elevated {
        return sftp_call(state, host_id, op).await;
    }
    let handle = state
        .elevated
        .lock()
        .unwrap()
        .get(host_id)
        .cloned()
        .ok_or_else(|| "提权会话未建立，请先切换为 root".to_string())?;
    let (tx, rx) = std::sync::mpsc::channel();
    handle
        .tx
        .send((op, tx))
        .map_err(|_| "提权会话已关闭".to_string())?;
    blocking(move || {
        rx.recv()
            .map_err(|_| "提权会话无响应".to_string())?
            .map_err(|e| e.to_string())
    })
    .await
}

#[tauri::command]
pub async fn files_home(
    state: State<'_, Arc<AppState>>,
    host_id: String,
    elevated: bool,
) -> Result<Value, String> {
    let state = local_state(&state);
    files_call(&state, &host_id, elevated, SftpOp::Home).await
}

#[tauri::command]
pub async fn files_list(
    state: State<'_, Arc<AppState>>,
    host_id: String,
    path: String,
    elevated: bool,
) -> Result<Value, String> {
    let state = local_state(&state);
    files_call(&state, &host_id, elevated, SftpOp::List(path)).await
}

#[tauri::command]
pub async fn files_read(
    state: State<'_, Arc<AppState>>,
    host_id: String,
    path: String,
    elevated: bool,
) -> Result<Value, String> {
    let state = local_state(&state);
    files_call(&state, &host_id, elevated, SftpOp::Read(path)).await
}

#[tauri::command]
pub async fn files_write(
    state: State<'_, Arc<AppState>>,
    host_id: String,
    path: String,
    content: String,
    elevated: bool,
    overwrite: bool,
) -> Result<Value, String> {
    let state = local_state(&state);
    files_call(
        &state,
        &host_id,
        elevated,
        SftpOp::Write(path, content.into_bytes(), overwrite),
    )
    .await
}

#[tauri::command]
pub async fn files_mkdir(
    state: State<'_, Arc<AppState>>,
    host_id: String,
    path: String,
    elevated: bool,
) -> Result<Value, String> {
    let state = local_state(&state);
    files_call(&state, &host_id, elevated, SftpOp::Mkdir(path)).await
}

#[tauri::command]
pub async fn files_remove(
    state: State<'_, Arc<AppState>>,
    host_id: String,
    path: String,
    recursive: bool,
    elevated: bool,
) -> Result<Value, String> {
    let state = local_state(&state);
    files_call(&state, &host_id, elevated, SftpOp::Remove(path, recursive)).await
}

#[tauri::command]
pub async fn files_rename(
    state: State<'_, Arc<AppState>>,
    host_id: String,
    from: String,
    to: String,
    elevated: bool,
) -> Result<Value, String> {
    let state = local_state(&state);
    files_call(&state, &host_id, elevated, SftpOp::Rename(from, to)).await
}

#[tauri::command]
pub async fn files_chmod(
    state: State<'_, Arc<AppState>>,
    host_id: String,
    path: String,
    mode: u32,
    elevated: bool,
) -> Result<Value, String> {
    let state = local_state(&state);
    files_call(&state, &host_id, elevated, SftpOp::Chmod(path, mode)).await
}

#[tauri::command]
pub async fn files_upload(
    state: State<'_, Arc<AppState>>,
    host_id: String,
    local_path: String,
    remote_path: String,
    elevated: bool,
    overwrite: bool,
) -> Result<Value, String> {
    let state = local_state(&state);
    files_call(
        &state,
        &host_id,
        elevated,
        SftpOp::Upload(local_path, remote_path, overwrite),
    )
    .await
}

#[tauri::command]
pub async fn files_download(
    state: State<'_, Arc<AppState>>,
    host_id: String,
    remote_path: String,
    local_path: String,
    elevated: bool,
    overwrite: bool,
) -> Result<Value, String> {
    let state = local_state(&state);
    files_call(
        &state,
        &host_id,
        elevated,
        SftpOp::Download(remote_path, local_path, overwrite),
    )
    .await
}

#[tauri::command]
pub fn files_sudo_state(
    state: State<'_, Arc<AppState>>,
    host_id: String,
) -> Option<elevated::ElevationInfo> {
    state
        .elevated
        .lock()
        .unwrap()
        .get(&host_id)
        .map(|handle| handle.info.clone())
}

/// 建立提权通道。`password` 为空表示「先试试 NOPASSWD」，失败会返回 "需要 sudo 密码"。
#[tauri::command]
pub async fn files_sudo_start(
    state: State<'_, Arc<AppState>>,
    host_id: String,
    password: Option<String>,
) -> Result<elevated::ElevationInfo, String> {
    let state = local_state(&state);
    // 同一主机只允许一条 root shell：旧的先收掉，避免 sudo 会话泄漏
    state.elevated.lock().unwrap().remove(&host_id);
    let target = target_for(&state, &host_id)?;
    let (handle, info) = blocking(move || {
        elevated::start_elevated(target, password).map_err(|e| e.to_string())
    })
    .await?;
    state.elevated.lock().unwrap().insert(host_id, handle);
    Ok(info)
}

#[tauri::command]
pub fn files_sudo_stop(state: State<'_, Arc<AppState>>, host_id: String) {
    // 丢掉 Sender 后 worker 的 recv 立即返回错误，随后自行 `exit` 并断开连接
    state.elevated.lock().unwrap().remove(&host_id);
}

// ------------------------------------------------------------------ 隧道

#[tauri::command]
pub async fn tunnel_start(
    state: State<'_, Arc<AppState>>,
    host_id: String,
    local_port: u16,
    remote_host: String,
    remote_port: u16,
) -> Result<TunnelInfo, String> {
    let state = local_state(&state);
    let target = target_for(&state, &host_id)?;
    let remote = if remote_host.trim().is_empty() {
        "127.0.0.1".to_string()
    } else {
        remote_host
    };
    let rh = remote.clone();
    let (handle, actual) = blocking(move || {
        svc::start_tunnel(target, local_port, rh, remote_port).map_err(|e| e.to_string())
    })
    .await?;
    let info = TunnelInfo {
        id: uuid::Uuid::new_v4().to_string(),
        host_id: host_id.clone(),
        bind_addr: format!("127.0.0.1:{actual}"),
        target_host: remote,
        target_port: remote_port,
    };
    state
        .tunnels
        .lock()
        .unwrap()
        .insert(info.id.clone(), (info.clone(), handle));
    Ok(info)
}

#[tauri::command]
pub fn tunnel_stop(state: State<'_, Arc<AppState>>, tunnel_id: String) -> Result<(), String> {
    match state.tunnels.lock().unwrap().remove(&tunnel_id) {
        Some((_, handle)) => {
            handle.stop();
            Ok(())
        }
        None => Err(format!("未找到隧道 {tunnel_id}")),
    }
}

#[tauri::command]
pub fn tunnel_list(state: State<'_, Arc<AppState>>) -> Vec<TunnelInfo> {
    state
        .tunnels
        .lock()
        .unwrap()
        .values()
        .map(|(info, _)| info.clone())
        .collect()
}

// ------------------------------------------------------------------ 历史命令

const HISTORY_LIMIT: usize = 500;

#[tauri::command]
pub fn history_list(state: State<'_, Arc<AppState>>) -> Vec<HistoryEntry> {
    state.history.lock().unwrap().clone()
}

/// 历史变更广播。
///
/// 只给「没有前端 invoke 回包」的写入方用：MCP 工具执行命令时是后端自己写历史，
/// 前端拿不到那条调用的返回值，只能靠这个事件拿到新快照；
/// 否则历史窗格要等到下一次终端命令的回包才会刷新。
/// 界面自己发起的写入（`history_push` / `history_remove` / `history_clear`）
/// 已经用返回值更新了本地镜像，不必再广播，省一次全量快照的 IPC。
pub fn broadcast_history(state: &AppState, snapshot: &[HistoryEntry]) {
    let _ = state.app.emit("history:changed", snapshot);
}

/// 追加历史的最小单元，界面命令与 MCP 执行共用。
/// 上一条「同命令 + 同主机 + 同来源」时只更新时间与退出码，避免重复刷屏；
/// 来源纳入去重键，MCP 与客户端跑同一条命令也能各自留痕。
pub fn record_history(
    state: &AppState,
    command: &str,
    host_id: &str,
    host_name: &str,
    source: &str,
    exit_code: Option<i32>,
) -> Result<Vec<HistoryEntry>, String> {
    let command = command.trim();
    if command.is_empty() {
        return Ok(state.history.lock().unwrap().clone());
    }
    let now = chrono::Utc::now().timestamp_millis();
    let mut history = state.history.lock().unwrap();

    let same_as_last = history
        .first()
        .map(|f| f.command == command && f.host_id == host_id && f.source == source)
        .unwrap_or(false);

    if same_as_last {
        if let Some(first) = history.first_mut() {
            first.at = now;
            first.exit_code = exit_code;
        }
    } else {
        history.insert(
            0,
            HistoryEntry {
                id: uuid::Uuid::new_v4().to_string(),
                command: command.to_string(),
                host_id: host_id.to_string(),
                host_name: host_name.to_string(),
                source: source.to_string(),
                exit_code,
                at: now,
            },
        );
        history.truncate(HISTORY_LIMIT);
    }

    let snapshot = history.clone();
    drop(history);
    store::save_history(&snapshot).map_err(|e| e.to_string())?;
    Ok(snapshot)
}

#[tauri::command]
pub fn history_push(
    state: State<'_, Arc<AppState>>,
    command: String,
    host_id: Option<String>,
    host_name: Option<String>,
    source: Option<String>,
    exit_code: Option<i32>,
) -> Result<Vec<HistoryEntry>, String> {
    record_history(
        state.inner().as_ref(),
        &command,
        host_id.as_deref().unwrap_or(""),
        host_name.as_deref().unwrap_or(""),
        source.as_deref().unwrap_or("exec"),
        exit_code,
    )
}

#[tauri::command]
pub fn history_remove(state: State<'_, Arc<AppState>>, id: String) -> Result<Vec<HistoryEntry>, String> {
    let mut history = state.history.lock().unwrap();
    history.retain(|h| h.id != id);
    let snapshot = history.clone();
    drop(history);
    store::save_history(&snapshot).map_err(|e| e.to_string())?;
    Ok(snapshot)
}

#[tauri::command]
pub fn history_clear(state: State<'_, Arc<AppState>>) -> Result<(), String> {
    state.history.lock().unwrap().clear();
    store::save_history(&[]).map_err(|e| e.to_string())
}

// ------------------------------------------------------------------ 常用命令

#[tauri::command]
pub fn snippet_list(state: State<'_, Arc<AppState>>) -> Vec<Snippet> {
    state.snippets.lock().unwrap().clone()
}

#[tauri::command]
pub fn snippet_save(state: State<'_, Arc<AppState>>, mut snippet: Snippet) -> Result<Snippet, String> {
    snippet.name = snippet.name.trim().to_string();
    snippet.command = snippet.command.trim().to_string();
    snippet.group = crate::groups::normalize(&snippet.group);
    if snippet.command.is_empty() {
        return Err("命令内容不能为空".to_string());
    }
    if snippet.name.is_empty() {
        snippet.name = snippet.command.chars().take(24).collect();
    }
    let now = chrono::Utc::now().timestamp_millis();
    let mut snippets = state.snippets.lock().unwrap();
    if snippet.id.trim().is_empty() {
        snippet.id = uuid::Uuid::new_v4().to_string();
        snippet.created_at = now;
        snippets.push(snippet.clone());
    } else {
        match snippets.iter_mut().find(|s| s.id == snippet.id) {
            Some(existing) => {
                snippet.created_at = existing.created_at;
                snippet.uses = existing.uses;
                snippet.last_used_at = existing.last_used_at;
                *existing = snippet.clone();
            }
            None => {
                snippet.created_at = now;
                snippets.push(snippet.clone());
            }
        }
    }
    let snapshot = snippets.clone();
    drop(snippets);
    store::save_snippets(&snapshot).map_err(|e| e.to_string())?;
    Ok(snippet)
}

#[tauri::command]
pub fn snippet_delete(state: State<'_, Arc<AppState>>, id: String) -> Result<Vec<Snippet>, String> {
    let mut snippets = state.snippets.lock().unwrap();
    snippets.retain(|s| s.id != id);
    let snapshot = snippets.clone();
    drop(snippets);
    store::save_snippets(&snapshot).map_err(|e| e.to_string())?;
    Ok(snapshot)
}

/// 使用计数 +1，用于「常用」排序
#[tauri::command]
pub fn snippet_touch(state: State<'_, Arc<AppState>>, id: String) -> Result<Vec<Snippet>, String> {
    let mut snippets = state.snippets.lock().unwrap();
    if let Some(s) = snippets.iter_mut().find(|s| s.id == id) {
        s.uses += 1;
        s.last_used_at = chrono::Utc::now().timestamp_millis();
    }
    let snapshot = snippets.clone();
    drop(snippets);
    store::save_snippets(&snapshot).map_err(|e| e.to_string())?;
    Ok(snapshot)
}

// ------------------------------------------------------------------ 界面状态

#[tauri::command]
pub fn ui_get(state: State<'_, Arc<AppState>>) -> Value {
    state.ui.lock().unwrap().clone()
}

#[tauri::command]
pub fn ui_save(state: State<'_, Arc<AppState>>, ui: Value) -> Result<(), String> {
    store::save_ui(&ui).map_err(|e| e.to_string())?;
    *state.ui.lock().unwrap() = ui;
    Ok(())
}

// ------------------------------------------------------------------ MCP

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpStatus {
    /// 当前是否在监听
    pub enabled: bool,
    /// 是否随软件启动自动监听（持久化）
    pub auto_start: bool,
    pub port: u16,
    pub token: String,
    pub url: String,
}

fn status_of(state: &Arc<AppState>) -> McpStatus {
    let settings = state.settings.lock().unwrap().clone();
    let running = state.mcp.lock().unwrap().is_some();
    let port = state
        .mcp
        .lock()
        .unwrap()
        .as_ref()
        .map(|h| h.port)
        .unwrap_or(settings.mcp.port);
    McpStatus {
        enabled: running,
        auto_start: settings.mcp.auto_start,
        port,
        token: settings.mcp.token.clone(),
        url: format!("http://127.0.0.1:{port}/mcp"),
    }
}

/// 拉起 MCP 监听。启动流程与设置页的「启动」按钮共用，避免两处逻辑漂移：
/// 令牌为空时自动生成，绑定端口以实际结果为准并落盘。
pub fn ensure_mcp_started(state: &Arc<AppState>) -> Result<McpStatus, String> {
    if state.mcp.lock().unwrap().is_some() {
        return Ok(status_of(state));
    }

    let (port, token) = {
        let settings = state.settings.lock().unwrap();
        (settings.mcp.port, settings.mcp.token.clone())
    };
    let token = if token.trim().is_empty() {
        random_token()
    } else {
        token
    };

    let handle = mcp::start(state.clone(), port)?;
    let bound = handle.port;

    {
        let mut settings = state.settings.lock().unwrap();
        settings.mcp.enabled = true;
        settings.mcp.port = bound;
        settings.mcp.token = token.clone();
        // 落盘失败不能静默：下次启动会重新生成 token，客户端里存的旧令牌全部认证失败
        if let Err(e) = store::save_settings(&settings) {
            log_error!("保存 MCP 配置失败（重启后 token 会变，客户端需重新复制）: {e}");
        }
    }
    *state.mcp.lock().unwrap() = Some(handle);

    Ok(McpStatus {
        enabled: true,
        auto_start: state.settings.lock().unwrap().mcp.auto_start,
        port: bound,
        token,
        url: format!("http://127.0.0.1:{bound}/mcp"),
    })
}

#[tauri::command]
pub fn mcp_status(state: State<'_, Arc<AppState>>) -> McpStatus {
    status_of(&local_state(&state))
}

#[tauri::command]
pub async fn mcp_start(state: State<'_, Arc<AppState>>) -> Result<McpStatus, String> {
    ensure_mcp_started(&local_state(&state))
}

#[tauri::command]
pub fn mcp_stop(state: State<'_, Arc<AppState>>) -> Result<(), String> {
    let handle = state.mcp.lock().unwrap().take();
    if let Some(h) = handle {
        h.stop();
    }
    let mut settings = state.settings.lock().unwrap().clone();
    settings.mcp.enabled = false;
    store::save_settings(&settings).ok();
    *state.settings.lock().unwrap() = settings;
    Ok(())
}

/// 只改「随软件启动」开关：本次是否监听不受影响，下次启动按新值决定。
#[tauri::command]
pub fn mcp_set_autostart(state: State<'_, Arc<AppState>>, enabled: bool) -> Result<McpStatus, String> {
    {
        let mut settings = state.settings.lock().unwrap();
        settings.mcp.auto_start = enabled;
        store::save_settings(&settings).map_err(|e| e.to_string())?;
    }
    Ok(status_of(&local_state(&state)))
}

#[tauri::command]
pub fn mcp_config(state: State<'_, Arc<AppState>>) -> String {
    let settings = state.settings.lock().unwrap().clone();
    let port = state
        .mcp
        .lock()
        .unwrap()
        .as_ref()
        .map(|h| h.port)
        .unwrap_or(settings.mcp.port);
    serde_json::to_string_pretty(&json!({
        "$schema": "https://opencode.ai/config.json",
        "mcp": {
            "ssh": {
                "type": "remote",
                "url": format!("http://127.0.0.1:{port}/mcp"),
                "headers": { "Authorization": format!("Bearer {}", settings.mcp.token) },
                "oauth": false,
                "enabled": true,
                "timeout": 120000
            }
        }
    }))
    .unwrap_or_default()
}

/// 黑名单的出厂值：设置页「恢复默认」用，避免前端维护第二份清单
#[tauri::command]
pub fn permission_defaults() -> Vec<String> {
    crate::perm::default_blacklist()
}

#[tauri::command]
pub fn mcp_confirm(state: State<'_, Arc<AppState>>, id: String, allow: bool) -> Result<(), String> {
    if let Some(tx) = state.pending.lock().unwrap().remove(&id) {
        let _ = tx.send(allow);
        Ok(())
    } else {
        Err("确认请求已失效".to_string())
    }
}

// ------------------------------------------------------------------ 杂项

#[tauri::command]
pub fn app_info(state: State<'_, Arc<AppState>>) -> Value {
    json!({
        "version": env!("CARGO_PKG_VERSION"),
        "dataDir": paths::data_dir().to_string_lossy(),
        "logPath": paths::log_path().to_string_lossy(),
        "permission": state.settings.lock().unwrap().permissions.global,
    })
}

/// 前端在首屏渲染完成后调用一次，供白屏兜底判断"页面真的跑起来了"。
///
/// 用前端上报而不是 `Builder::on_page_load`：后者只代表导航发生，
/// 且在 2.12 + GNU 目标上实测会带崩启动（见 webview_guard 注释）；
/// 前者要求 JS 执行到这一行，才说明真的有渲染。
#[tauri::command]
pub fn page_ready() {
    crate::webview_guard::mark_ready();
}

pub fn random_token() -> String {
    use rand::Rng;
    let mut rng = rand::thread_rng();
    let bytes: [u8; 16] = rng.gen();
    hex::encode(bytes)
}
