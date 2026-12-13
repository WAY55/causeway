//! 独立窗口（把会话标签从主窗口拆成真正的 OS 窗口）。
//!
//! 关键事实：xterm 实例活在某个窗口的 JS 里，没法跨窗口搬运。所以「拖出去」
//! 的真实动作是 —— 主窗口销毁自己的本地终端，新窗口按同一份后端会话重建终端，
//! 再用 `session_replay` 把缓冲回放上去。SSH 连接挂在后端，始终不断。
//!
//! 本模块只负责窗口这一层：
//!   * 建窗 / 记录「哪个窗口现在持有哪些会话」；
//!   * 窗口被用户直接关掉时，把它还持有的会话一起关掉（连窗口都没了，
//!     会话就没有显示的地方了）；
//!   * 「拖着窗口回到主窗口标签栏」的判定。
//!
//! 后端没有窗口路由：`ssh:data` / `session:status` 本来就广播给所有窗口，
//! 没有对应终端的窗口会忽略。这样多窗口不需要改任何数据通道。

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::json;
use tauri::{Emitter, Manager, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};

use crate::session;
use crate::state::AppState;

/// 窗口停稳判定：最后一次 Moved 之后多久算「松手」。
///
/// 拖动窗口时系统会连续发 Moved，停下来（或松手）就不再发。280ms 是
/// 「手已经离开标题栏」与「拖到一半卡了一下」之间的折中。
const SETTLE_AFTER: Duration = Duration::from_millis(280);

/// 主窗口标签栏在屏幕上的矩形，单位是主窗口 webview 的 CSS 像素。
/// 由主窗口自己测量后上报（只有它知道标签栏在页面里的位置）。
#[derive(Clone, Copy, Debug)]
struct HitRect {
    x: f64,
    y: f64,
    w: f64,
    h: f64,
}

/// 搬运的单位是**标签**，不是散装会话 id。
///
/// 只传 id 列表的话，目标窗口只能「一会话一标签」：分屏被拆成两个标签、
/// 分组名丢失、顺序也回不来。这里把结构与分组名一起带过去，
/// `sessions` 的顺序就是主屏与第二屏的顺序。
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TabSpec {
    pub sessions: Vec<String>,
    /// row = 左右并排，column = 上下堆叠
    #[serde(default)]
    pub split: Option<String>,
    /// 分组名：分组 id 只在各自窗口里有效，跨窗口只认名字
    #[serde(default)]
    pub group: Option<String>,
    /// 该分组是否开着命令同步
    #[serde(default)]
    pub sync: bool,
}

impl TabSpec {
    /// 去重、丢掉空标签，顺带把空白分组名归一成「没有分组」
    fn normalized(mut self) -> Option<TabSpec> {
        let mut sessions: Vec<String> = Vec::new();
        for id in self.sessions {
            if !id.is_empty() && !sessions.contains(&id) {
                sessions.push(id);
            }
        }
        if sessions.is_empty() {
            return None;
        }
        self.sessions = sessions;
        self.split = match self.split.as_deref() {
            Some("column") => Some("column".into()),
            Some("row") => Some("row".into()),
            _ => None,
        };
        self.group = self.group.map(|name| name.trim().to_string()).filter(|name| !name.is_empty());
        Some(self)
    }

    fn all_sessions(&self) -> impl Iterator<Item = &String> {
        self.sessions.iter()
    }
}

struct Detached {
    /// 这个窗口当前显示的标签。窗口内关标签、拖回主窗口时都会同步。
    tabs: Vec<TabSpec>,
    last_move: Instant,
    /// 本轮移动是否已经上报过「停稳」
    settled: bool,
}

/// 正在进行中的标签拖拽。
///
/// 关掉 OLE 拖放处理器之后，标签拖拽只活在源窗口的 webview 里：拖到别的窗口上，
/// 那个窗口收不到任何 drag 事件。所以跨窗口落点只能由后端按**系统光标位置**判定，
/// 这条记录就是「现在有一次拖拽」的全局标记。
struct DragMark {
    /// 发起拖拽的窗口 label
    source: String,
    since: Instant,
}

/// 拖拽标记的保鲜期：源窗口异常退出时收不到 drag:end，靠它自动作废。
const DRAG_STALE_AFTER: Duration = Duration::from_secs(30);

#[derive(Default)]
pub struct DetachBook {
    windows: HashMap<String, Detached>,
    tabbar: Option<HitRect>,
}

struct DetachState {
    book: DetachBook,
    /// 停稳探测线程只起一次
    watching: AtomicBool,
    /// 当前进行中的标签拖拽（跨窗口判定用）
    drag: Option<DragMark>,
}

/// 放在 `AppState` 里。用独立的锁：窗口操作不该和主机库/会话表的锁互相等待。
pub struct DetachHub {
    inner: Mutex<DetachState>,
    seq: AtomicUsize,
}

impl Default for DetachHub {
    fn default() -> Self {
        DetachHub {
            inner: Mutex::new(DetachState {
                book: DetachBook::default(),
                watching: AtomicBool::new(false),
                drag: None,
            }),
            seq: AtomicUsize::new(0),
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DetachedView {
    pub label: String,
    pub tabs: Vec<TabSpec>,
}

// ---------------------------------------------------------------- 建窗

#[tauri::command]
pub async fn detached_open(
    state: State<'_, Arc<AppState>>,
    tabs: Vec<TabSpec>,
) -> Result<String, String> {
    let state = state.inner().clone();
    let app = state.app.clone();

    let seq = state.detach.seq.fetch_add(1, Ordering::Relaxed) + 1;
    let label = format!("detached-{seq}");
    let slot = {
        let hub = state.detach.inner.lock().map_err(|e| e.to_string())?;
        hub.book.windows.len()
    };
    let (x, y) = spawn_position(&app, slot);

    let url = format!("index.html?detached={label}");
    let window = WebviewWindowBuilder::new(&app, &label, WebviewUrl::App(url.into()))
        .title("Causeway · 独立会话")
        .inner_size(980.0, 660.0)
        .min_inner_size(560.0, 380.0)
        .position(x, y)
        // Windows 上这个 handler 会接管 OLE 拖放，网页里的 HTML5 drag & drop
        // 连 dragstart 都不发 —— 标签拖拽（合并分组 / 拖出成窗）全靠它，必须关掉。
        .disable_drag_drop_handler()
        // 终端右键菜单的「粘贴」要读剪贴板：Windows 下不显式开这个开关，
        // WebView2 会为 clipboard-read 弹一次权限框（甚至直接拒绝）。
        .enable_clipboard_access()
        .build()
        .map_err(|e| format!("创建独立窗口失败：{e}"))?;

    let tabs: Vec<TabSpec> = tabs.into_iter().filter_map(TabSpec::normalized).collect();
    {
        let mut hub = state.detach.inner.lock().map_err(|e| e.to_string())?;
        hub.book.windows.insert(
            label.clone(),
            Detached {
                tabs,
                last_move: Instant::now(),
                settled: true,
            },
        );
    }

    // 窗口事件：拖动 → 记时间；被关掉 → 连同里面的会话一起关
    let hook_app = app.clone();
    let hook_label = label.clone();
    window.on_window_event(move |event| match event {
        WindowEvent::Moved(_) => {
            let state = hook_app.state::<Arc<AppState>>();
            if let Ok(mut hub) = state.detach.inner.lock() {
                if let Some(item) = hub.book.windows.get_mut(&hook_label) {
                    item.last_move = Instant::now();
                    item.settled = false;
                }
            };
        }
        WindowEvent::Destroyed => {
            let state = hook_app.state::<Arc<AppState>>();
            let orphans = {
                let mut hub = match state.detach.inner.lock() {
                    Ok(hub) => hub,
                    Err(_) => return,
                };
                hub.book
                    .windows
                    .remove(&hook_label)
                    .map(|item| {
                        item.tabs
                            .iter()
                            .flat_map(|tab| tab.all_sessions().cloned())
                            .collect::<Vec<String>>()
                    })
            };
            // 记录还在 = 用户直接关掉了窗口（不是被「收回主窗口」取的）。
            // 这些会话已经没有显示的地方，跟着窗口一起关掉。
            if let Some(ids) = orphans {
                for id in ids {
                    session::close(&state, &id);
                }
            }
        }
        _ => {}
    });

    ensure_settle_watch(app);
    Ok(label)
}

/// 窗口落点：主窗口右下偏一点，多个窗口依次错开，避免完全重叠。
fn spawn_position(app: &tauri::AppHandle, slot: usize) -> (f64, f64) {
    if let Some(main) = app.get_webview_window("main") {
        let scale = main.scale_factor().unwrap_or(1.0);
        if let (Ok(pos), Ok(size)) = (main.outer_position(), main.outer_size()) {
            let origin_x = pos.x as f64 / scale;
            let origin_y = pos.y as f64 / scale;
            let width = size.width as f64 / scale;
            let step = (slot % 6) as f64 * 26.0;
            // 优先叠在主窗口右下角，并给标题栏留出空隙，拖动时能抓住
            let x = origin_x + 96.0 + step;
            let y = origin_y + 72.0 + step;
            // 别跑到屏幕外：主窗口宽度超过 900 时往左边收一点
            let x = if width > 0.0 && x + 980.0 > origin_x + width {
                (origin_x + width - 980.0).max(24.0)
            } else {
                x
            };
            return (x, y);
        }
    }
    (120.0, 120.0)
}

/// 停稳探测线程：Moved 停下 280ms 后向主窗口报一次 `detached:settle`。
///
/// 松手这件事没有系统事件可用（用户拖的是原生标题栏），只能靠「不再移动」
/// 近似。每 150ms 扫一遍，代价可以忽略。
fn ensure_settle_watch(app: tauri::AppHandle) {
    let state = app.state::<Arc<AppState>>();
    let state = state.inner().clone();
    {
        let hub = match state.detach.inner.lock() {
            Ok(hub) => hub,
            Err(_) => return,
        };
        if hub.watching.swap(true, Ordering::SeqCst) {
            return;
        }
    }

    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_millis(150));
        let mut settled = Vec::new();
        let mut moving = Vec::new();
        if let Ok(mut hub) = state.detach.inner.lock() {
            if hub.book.windows.is_empty() {
                continue;
            }
            for (label, item) in hub.book.windows.iter_mut() {
                if item.settled {
                    continue;
                }
                if item.last_move.elapsed() >= SETTLE_AFTER {
                    item.settled = true;
                    settled.push(label.clone());
                } else {
                    // 还在移动：主窗口据此在拖动期间就亮起「松手收回」的提示，
                    // 而不是等松手后才发现落点是对的
                    moving.push(label.clone());
                }
            }
        }
        for label in moving {
            let _ = state
                .app
                .emit_to("main", "detached:moving", json!({ "label": label }));
        }
        for label in settled {
            let _ = state
                .app
                .emit_to("main", "detached:settle", json!({ "label": label }));
        }
    });
}

// ---------------------------------------------------------------- 归属同步

/// 独立窗口里增删了标签后同步一次归属，保证「收回主窗口」和「关窗口」拿到的是最新的。
#[tauri::command]
pub fn detached_set_sessions(
    state: State<'_, Arc<AppState>>,
    label: String,
    tabs: Vec<TabSpec>,
) -> Result<(), String> {
    let tabs: Vec<TabSpec> = tabs.into_iter().filter_map(TabSpec::normalized).collect();
    let mut hub = state.detach.inner.lock().map_err(|e| e.to_string())?;
    if let Some(item) = hub.book.windows.get_mut(&label) {
        item.tabs = tabs;
    }
    Ok(())
}

/// 主窗口用：当前有哪些独立窗口、各自装着哪些标签（决定要不要开始轮询）。
#[tauri::command]
pub fn detached_list(state: State<'_, Arc<AppState>>) -> Vec<DetachedView> {
    let Ok(hub) = state.detach.inner.lock() else {
        return Vec::new();
    };
    hub.book
        .windows
        .iter()
        .map(|(label, item)| DetachedView {
            label: label.clone(),
            tabs: item.tabs.clone(),
        })
        .collect()
}

/// 把独立窗口的会话「收回」主窗口：先摘记录（避免关窗时连带杀掉会话），
/// 再关窗，最后把会话 id 交回给主窗口重建标签。
///
/// 收编动作统一由主窗口执行（它才有标签栏）：这里直接广播 `detached:folded`，
/// 这样「在独立窗口里点收回」和「把窗口拖到标签栏上松手」走同一条路径。
#[tauri::command]
pub fn detached_fold(state: State<'_, Arc<AppState>>, label: String) -> Vec<TabSpec> {
    let tabs = {
        let Ok(mut hub) = state.detach.inner.lock() else {
            return Vec::new();
        };
        hub.book
            .windows
            .remove(&label)
            .map(|item| item.tabs)
            .unwrap_or_default()
    };
    let has_sessions = tabs.iter().any(|tab| !tab.sessions.is_empty());
    if let Some(window) = state.app.get_webview_window(&label) {
        let _ = window.close();
    }
    if has_sessions {
        let _ = state.app.emit_to(
            "main",
            "detached:folded",
            json!({ "label": label, "tabs": tabs }),
        );
    }
    tabs
}

// ---------------------------------------------------------------- 拖回判定

/// 主窗口上报自己标签栏的位置（CSS 像素，相对 webview 视口）。
///
/// 每次渲染标签栏、窗口大小变化都调用一次；传 0 宽/高表示「暂时没有标签栏」。
#[tauri::command]
pub fn set_tabbar_hit(
    state: State<'_, Arc<AppState>>,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> Result<(), String> {
    let mut hub = state.detach.inner.lock().map_err(|e| e.to_string())?;
    hub.book.tabbar = if width > 2.0 && height > 2.0 {
        Some(HitRect {
            x,
            y,
            w: width,
            h: height,
        })
    } else {
        None
    };
    Ok(())
}

/// 光标此刻是不是正落在主窗口标签栏上（且确实存在独立窗口）。
///
/// 传了 `label` 时额外要求光标还在那个独立窗口的标题栏范围内 —— 用户拖动
/// 窗口时指针一定停在标题栏上，这样「把窗口拖到标签栏」与「只是把鼠标挪到
/// 标签栏上」就能区分开，不会因为别的窗口恰好停稳而误收编。
///
/// 主窗口在拖动期间高频轮询这个命令来显示「松手就回来」的提示；
/// 真正的收编动作由 `detached:settle` 触发。
#[tauri::command]
pub fn detached_hover_main(state: State<'_, Arc<AppState>>, label: Option<String>) -> bool {
    let rect = {
        let Ok(hub) = state.detach.inner.lock() else {
            return false;
        };
        if hub.book.windows.is_empty() {
            return false;
        }
        match hub.book.tabbar {
            Some(rect) => rect,
            None => return false,
        }
    };

    let Ok(cursor) = state.app.cursor_position() else {
        return false;
    };

    if let Some(label) = label {
        let Some(window) = state.app.get_webview_window(&label) else {
            return false;
        };
        let (Ok(pos), Ok(size), Ok(scale)) = (
            window.outer_position(),
            window.outer_size(),
            window.scale_factor(),
        ) else {
            return false;
        };
        // 标题栏大约 40 逻辑像素；横向留满整个窗口宽度
        let bar = 40.0 * scale;
        let inside_window = cursor.x >= pos.x as f64
            && cursor.x <= pos.x as f64 + size.width as f64
            && cursor.y >= pos.y as f64
            && cursor.y <= pos.y as f64 + bar;
        if !inside_window {
            return false;
        }
    }

    let Some(main) = state.app.get_webview_window("main") else {
        return false;
    };
    // 主窗口最小化时 inner_position 没有意义，直接判否
    if main.is_minimized().unwrap_or(false) || !main.is_visible().unwrap_or(true) {
        return false;
    }
    let (Ok(inner), Ok(scale)) = (main.inner_position(), main.scale_factor()) else {
        return false;
    };
    let left = inner.x as f64 + rect.x * scale;
    let top = inner.y as f64 + rect.y * scale;
    let right = left + rect.w * scale;
    let bottom = top + rect.h * scale;
    cursor.x >= left && cursor.x <= right && cursor.y >= top && cursor.y <= bottom
}

// ---------------------------------------------------------------- 跨窗口拖拽

/// 光标下另一个 Causeway 窗口的 label（main 或 detached-N），不含调用者自己。
///
/// 关掉 OLE 拖放后，标签可以跨窗口拖，但目标窗口收不到 drop 事件 —— 谁被丢中
/// 只能由源窗口在松手时问系统光标位置。多个窗口重叠时按「独立窗口优先、后建
/// 更优先」挑：独立窗口都是在主窗口之后建的，用户拖起来的那块也在最上层，
/// 这个顺序与 z 轴基本一致。
fn window_at_cursor(
    app: &tauri::AppHandle,
    cursor: tauri::PhysicalPosition<f64>,
    skip: &str,
) -> Option<String> {
    let mut best: Option<(u32, String)> = None;
    for (label, window) in app.webview_windows() {
        if label == skip {
            continue;
        }
        if !window.is_visible().unwrap_or(true) || window.is_minimized().unwrap_or(false) {
            continue;
        }
        let (Ok(pos), Ok(size)) = (window.outer_position(), window.outer_size()) else {
            continue;
        };
        let inside = cursor.x >= pos.x as f64
            && cursor.x <= (pos.x + size.width as i32) as f64
            && cursor.y >= pos.y as f64
            && cursor.y <= (pos.y + size.height as i32) as f64;
        if !inside {
            continue;
        }
        let rank = if label == "main" {
            0
        } else {
            // detached-N：序号越大越晚创建，通常也压在上面
            1 + label
                .rsplit('-')
                .next()
                .and_then(|n| n.parse::<u32>().ok())
                .unwrap_or(0)
        };
        match best.as_ref() {
            Some((current, _)) if *current >= rank => {}
            _ => best = Some((rank, label.clone())),
        }
    }
    best.map(|(_, label)| label)
}

/// 标签拖拽开始：记下源窗口，并广播给所有窗口，让它们开始盯着光标。
#[tauri::command]
pub fn drag_begin(
    window: WebviewWindow,
    state: State<'_, Arc<AppState>>,
    session_ids: Vec<String>,
) -> Result<(), String> {
    if session_ids.is_empty() {
        return Ok(());
    }
    let source = window.label().to_string();
    {
        let mut hub = state.detach.inner.lock().map_err(|e| e.to_string())?;
        hub.drag = Some(DragMark {
            source: source.clone(),
            since: Instant::now(),
        });
    }
    let _ = state
        .app
        .emit("sessions:drag", json!({ "active": true, "source": source }));
    Ok(())
}

/// 拖拽结束（松手或 Esc）：清掉标记，所有窗口收起落点提示。
#[tauri::command]
pub fn drag_end(state: State<'_, Arc<AppState>>) {
    if let Ok(mut hub) = state.detach.inner.lock() {
        hub.drag = None;
    }
    let _ = state
        .app
        .emit("sessions:drag", json!({ "active": false, "source": "" }));
}

/// 这次拖拽的落点是不是我这个窗口（目标窗口轮询它来决定要不要亮提示）。
#[tauri::command]
pub fn drag_over(window: WebviewWindow, state: State<'_, Arc<AppState>>) -> bool {
    {
        let Ok(hub) = state.detach.inner.lock() else {
            return false;
        };
        match &hub.drag {
            Some(mark) if mark.since.elapsed() < DRAG_STALE_AFTER => {
                if mark.source == window.label() {
                    return false;
                }
            }
            _ => return false,
        }
    }
    let Ok(cursor) = state.app.cursor_position() else {
        return false;
    };
    match window_at_cursor(&state.app, cursor, window.label()) {
        Some(label) => label == window.label(),
        None => false,
    }
}

/// 松手瞬间：光标下的另一个窗口是哪个（null = 没有别的窗口，应该拆新窗口）。
#[tauri::command]
pub fn cursor_window(window: WebviewWindow, state: State<'_, Arc<AppState>>) -> Option<String> {
    let cursor = state.app.cursor_position().ok()?;
    window_at_cursor(&state.app, cursor, window.label())
}

/// 把一个窗口里的标签移交给另一个窗口：先改后端归属，再通知目标窗口重建终端，
/// 源窗口随后自己摘标签（不关会话）。
///
/// 归属必须先改：独立窗口被关掉时后端会把「还登记在它名下」的会话一起杀掉，
/// 先摘记录才不会把刚移到别处的会话连坐。
#[tauri::command]
pub fn sessions_move(
    window: WebviewWindow,
    state: State<'_, Arc<AppState>>,
    tabs: Vec<TabSpec>,
    target: String,
) -> Result<(), String> {
    let source = window.label().to_string();
    if target == source {
        return Ok(());
    }
    let tabs: Vec<TabSpec> = tabs.into_iter().filter_map(TabSpec::normalized).collect();
    let mut ids: Vec<String> = Vec::new();
    for tab in &tabs {
        for id in tab.all_sessions() {
            if !ids.contains(id) {
                ids.push(id.clone());
            }
        }
    }
    if ids.is_empty() {
        return Ok(());
    }

    {
        let mut hub = state.detach.inner.lock().map_err(|e| e.to_string())?;
        if target != "main" && !hub.book.windows.contains_key(&target) {
            return Err("目标窗口已经关闭".into());
        }
        if let Some(item) = hub.book.windows.get_mut(&source) {
            // 整标签搬走：把被搬的会话从来源标签里摘掉，空标签一并丢弃
            for tab in item.tabs.iter_mut() {
                tab.sessions.retain(|id| !ids.contains(id));
            }
            item.tabs.retain(|tab| !tab.sessions.is_empty());
        }
        if let Some(item) = hub.book.windows.get_mut(&target) {
            for tab in item.tabs.iter_mut() {
                tab.sessions.retain(|id| !ids.contains(id));
            }
            item.tabs.retain(|tab| !tab.sessions.is_empty());
            item.tabs.extend(tabs.clone());
        }
    }

    // 会话落到哪个窗口，就把哪个窗口抬到前面，否则用户会以为「拖丢了」
    if let Some(win) = state.app.get_webview_window(&target) {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
    let _ = state.app.emit_to(
        &target,
        "sessions:incoming",
        json!({ "from": source, "tabs": tabs }),
    );
    // 源窗口也必须知道这批会话已经不归自己了：目标窗口一接管就开始收 `ssh:data`，
    // 源窗口的标签要是还留着，两个终端会同时往屏幕上刷同一份输出。
    // 前端搬运路径已经先摘过一次标签，这条广播是**权威的那一份**（重复到达无副作用）。
    let _ = state.app.emit_to(
        &source,
        "sessions:departed",
        json!({ "ids": ids.clone(), "target": target }),
    );
    Ok(())
}

