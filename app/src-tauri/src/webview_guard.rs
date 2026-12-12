//! 白屏兜底。
//!
//! 现象：窗口开出来了（有时连窗口都没出来），标题正常、进程也活着，但内容区全白，
//! 而且**日志里什么都没有**。成因不在应用代码：WebView2 的渲染进程在某些受管环境里
//! 起不来——企业安全软件注入、代码完整性（CIG）策略、AppContainer 被拦，都会让
//! `--type=renderer` 子进程直接不出现，主进程却一切正常。
//!
//! 关键约束：Tauri 的 `setup` 挂在 `RuntimeRunEvent::Ready` 上，**晚于**按配置建窗口；
//! 一旦卡在建窗口阶段，任何依赖 `AppHandle` 的提示（对话框插件、前端遮罩）都没机会执行。
//! 所以这里的兜底不能碰 Tauri：
//! * 计时线程在 `run()` 最开头就起，直接看一个原子标志；
//! * 超时后先写日志（日志不依赖 UI），再用裸 `MessageBoxW` 弹原生框。
//!
//! 兼容模式（`--no-sandbox`）不是默认行为，只能由用户在看到原因后选择；重启用
//! `CAUSEWAY_WEBVIEW_RETRIED` 防循环。

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use crate::{log_error, log_info, paths};

/// 页面是否已经完成过一次加载
static PAGE_READY: AtomicBool = AtomicBool::new(false);
/// 进程内启动时刻，用来算"多久才出来"
static START: OnceLock<Instant> = OnceLock::new();

/// 超时阈值。正常机器冷启动 < 2s；给到 15s 是为了避开机械盘 / 首次解压运行时。
const TIMEOUT: Duration = Duration::from_secs(15);

pub fn init() {
    let _ = START.set(Instant::now());
}

/// 由 `Builder::on_page_load` 调用。
pub fn mark_ready() {
    if PAGE_READY.swap(true, Ordering::SeqCst) {
        return; // 后续重载不再刷日志
    }
    let elapsed = START.get().map(|t| t.elapsed().as_millis()).unwrap_or(0);
    log_info!("WebView 页面已加载（{elapsed}ms）");
}

/// 在 `run()` 最开头调用（早于 `tauri::Builder`）。
pub fn spawn_watchdog() {
    std::thread::spawn(|| {
        let Some(start) = START.get() else {
            return;
        };
        while start.elapsed() < TIMEOUT {
            if PAGE_READY.load(Ordering::SeqCst) {
                return;
            }
            std::thread::sleep(Duration::from_millis(250));
        }
        if PAGE_READY.load(Ordering::SeqCst) {
            return;
        }

        let log_path = paths::log_path().display().to_string();
        let retried = std::env::var_os("CAUSEWAY_WEBVIEW_RETRIED").is_some();
        log_error!(
            "界面 {} 秒内未完成加载，疑似 WebView 渲染进程未能启动（白屏）。重试标记={}。日志：{}",
            TIMEOUT.as_secs(),
            retried,
            log_path
        );

        show_help(&log_path, retried);
    });
}

/// 原生提示框。不经过 WebView，也不经过 Tauri —— 这两者正是此刻坏掉的东西。
fn show_help(log_path: &str, retried: bool) {
    let body = format!(
        "窗口已经打开，但页面一直没有渲染出来（白屏）。\n\n\
         常见原因：\n\
         · 企业安全软件或代码完整性策略拦截了 WebView2 的渲染进程\n\
         · WebView2 运行时损坏 / 版本过旧\n\n\
         可以先试一次兼容模式重启（会关闭渲染进程沙箱，仅建议在你信任的机器上使用；\
         不改任何配置）。{retry_hint}\n\n\
         完整日志：{log_path}",
        retry_hint = if retried {
            "\n\n本次已经是兼容模式，说明问题不在渲染沙箱，请把日志发给开发者。"
        } else {
            ""
        }
    );

    #[cfg(windows)]
    {
        // 「确定」= 用兼容模式重启，「取消」= 保持现状（此时点开日志自己看）
        let pressed = message_box(&body, "Causeway 界面未能加载");
        if pressed && !retried {
            relaunch_compat();
        }
    }

    #[cfg(not(windows))]
    {
        let _ = retried;
        let _ = body; // 其他平台只留日志：WebKitGTK / WKWebView 没有等价开关
    }
}

/// 带兼容参数重启自己；`CAUSEWAY_WEBVIEW_RETRIED` 保证最多重启一次。
fn relaunch_compat() {
    if let Ok(exe) = std::env::current_exe() {
        let spawned = std::process::Command::new(exe)
            .env("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", "--no-sandbox")
            .env("CAUSEWAY_WEBVIEW_RETRIED", "1")
            .spawn();
        if spawned.is_err() {
            log_error!("兼容模式重启失败: {spawned:?}");
            return;
        }
        std::process::exit(0);
    }
}

/// 直接调 `MessageBoxW`。
///
/// 为什么不用 dialog 插件：它要 `AppHandle`，而拿不到 `AppHandle` 恰恰是这个故障的一种形态。
/// 这里只依赖 user32，进程还在就一定能弹出来。返回值：`true` = 用户点了「确定」。
#[cfg(windows)]
fn message_box(body: &str, title: &str) -> bool {
    const MB_OKCANCEL: u32 = 0x0000_0001;
    const MB_ICONERROR: u32 = 0x0000_0010;
    const MB_SETFOREGROUND: u32 = 0x0001_0000;
    const IDOK: i32 = 1;

    #[link(name = "user32")]
    extern "system" {
        fn MessageBoxW(hwnd: isize, text: *const u16, caption: *const u16, utype: u32) -> i32;
    }

    let wide = |s: &str| -> Vec<u16> { s.encode_utf16().chain(std::iter::once(0)).collect() };
    let text = wide(body);
    let caption = wide(title);
    // SAFETY: 两个指针都指向以 NUL 结尾的 UTF-16 缓冲区，生命周期覆盖整个调用。
    let result = unsafe {
        MessageBoxW(
            0,
            text.as_ptr(),
            caption.as_ptr(),
            MB_OKCANCEL | MB_ICONERROR | MB_SETFOREGROUND,
        )
    };
    result == IDOK
}
