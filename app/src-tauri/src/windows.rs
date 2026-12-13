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

use serde::Serialize;
use serde_json::json;
use tauri::{Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder, WindowEvent};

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

struct Detached {
    /// 这个窗口当前显示的会话。窗口内关标签、拖回主窗口时都会同步。
    sessions: Vec<String>,
    last_move: Instant,
    /// 本轮移动是否已经上报过「停稳」
    settled: bool,
}

#[derive(Default)]
pub struct DetachBook {
    windows: HashMap<String, Detached>,
    tabbar: Option<HitRect>,
}

struct DetachState {
    book: DetachBook,
    /// 停稳探测线程只起一次
    watching: AtomicBool,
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
            }),
            seq: AtomicUsize::new(0),
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DetachedView {
    pub label: String,
    pub sessions: Vec<String>,
}

// ---------------------------------------------------------------- 建窗

#[tauri::command]
pub async fn detached_open(
    state: State<'_, Arc<AppState>>,
    session_ids: Vec<String>,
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
        .build()
        .map_err(|e| format!("创建独立窗口失败：{e}"))?;

    let mut sessions: Vec<String> = Vec::new();
    for id in session_ids {
        if !sessions.contains(&id) {
            sessions.push(id);
        }
    }
    {
        let mut hub = state.detach.inner.lock().map_err(|e| e.to_string())?;
        hub.book.windows.insert(
            label.clone(),
            Detached {
                sessions,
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
                    .map(|item| item.sessions)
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
    session_ids: Vec<String>,
) -> Result<(), String> {
    let mut hub = state.detach.inner.lock().map_err(|e| e.to_string())?;
    if let Some(item) = hub.book.windows.get_mut(&label) {
        item.sessions = session_ids;
    }
    Ok(())
}

/// 主窗口用：当前有哪些独立窗口、各自装着哪些会话（决定要不要开始轮询）。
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
            sessions: item.sessions.clone(),
        })
        .collect()
}

/// 把独立窗口的会话「收回」主窗口：先摘记录（避免关窗时连带杀掉会话），
/// 再关窗，最后把会话 id 交回给主窗口重建标签。
///
/// 收编动作统一由主窗口执行（它才有标签栏）：这里直接广播 `detached:folded`，
/// 这样「在独立窗口里点收回」和「把窗口拖到标签栏上松手」走同一条路径。
#[tauri::command]
pub fn detached_fold(state: State<'_, Arc<AppState>>, label: String) -> Vec<String> {
    let ids = {
        let Ok(mut hub) = state.detach.inner.lock() else {
            return Vec::new();
        };
        hub.book
            .windows
            .remove(&label)
            .map(|item| item.sessions)
            .unwrap_or_default()
    };
    if let Some(window) = state.app.get_webview_window(&label) {
        let _ = window.close();
    }
    if !ids.is_empty() {
        let _ = state.app.emit_to(
            "main",
            "detached:folded",
            json!({ "label": label, "sessions": ids }),
        );
    }
    ids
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

/// 松手瞬间光标是不是已经在主窗口外了。
///
/// WebView2 里把标签拖出窗口时，`dragend` 未必伴随 `relatedTarget` 为空的
/// `dragleave`，光靠前端标记会把「拖出窗口」误判成普通取消。松手后立刻问一次
/// 系统光标位置最可靠。留 8 物理像素的余量：贴着窗口边缘松手不算拖出，
/// 免得手滑一下就掉出个新窗口。
#[tauri::command]
pub fn cursor_outside_main(state: State<'_, Arc<AppState>>) -> bool {
    const SLACK: f64 = 8.0;

    let Ok(cursor) = state.app.cursor_position() else {
        return false;
    };
    let Some(main) = state.app.get_webview_window("main") else {
        return false;
    };
    // 最小化 / 隐藏时 outer_position 没意义，判否（不要因为窗口不在就弹窗）
    if main.is_minimized().unwrap_or(false) || !main.is_visible().unwrap_or(true) {
        return false;
    }
    let (Ok(pos), Ok(size)) = (main.outer_position(), main.outer_size()) else {
        return false;
    };
    let left = pos.x as f64 - SLACK;
    let top = pos.y as f64 - SLACK;
    let right = pos.x as f64 + size.width as f64 + SLACK;
    let bottom = pos.y as f64 + size.height as f64 + SLACK;
    cursor.x < left || cursor.x > right || cursor.y < top || cursor.y > bottom
}
