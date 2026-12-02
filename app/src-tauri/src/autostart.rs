//! 开机自启：在系统里登记「登录后自动运行 Causeway」。
//!
//! 这里刻意**不往 config.json 里存开关**：自启是会跑出应用之外的系统状态，
//! 用户可能在任务管理器（Windows）、系统设置的登录项（macOS）或
//! `~/.config/autostart`（Linux）里直接关掉。唯一事实来源只能是系统里的登记项，
//! 否则设置页会拿着配置里那份过期的 `true` 一直骗人。
//!
//! 三端各自的落点：
//!   Windows  HKCU\Software\Microsoft\Windows\CurrentVersion\Run（值名 `Causeway`）
//!   macOS    ~/Library/LaunchAgents/cn.causeway.desktop.plist
//!   Linux    $XDG_CONFIG_HOME/autostart/cn.causeway.desktop
//!
//! 只登机、不带参数：软件本身启动即恢复上次的界面，没有需要额外传给自己的开关。

use serde::Serialize;

/// 自启状态。`enabled` 读的是系统里的真实登记项，与配置文件无关。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AutostartState {
    /// 已经登记且指向当前这个可执行文件
    pub enabled: bool,
    /// 当前平台是否有可用的自启入口
    pub supported: bool,
    /// 系统里已登记的可执行文件路径；空串表示没有任何登记
    pub target: String,
}

/// 读取当前真实状态
pub fn state() -> AutostartState {
    let supported = platform::supported();
    let registered = if supported { platform::registered() } else { None };
    let exe = current_exe();
    let enabled = registered
        .as_deref()
        .map(|value| same_target(value, &exe))
        .unwrap_or(false);
    AutostartState {
        enabled,
        supported,
        // 展示用：去掉命令行引号与 `\\?\` 前缀，前端直接显示这条路径
        target: registered.as_deref().map(clean_target).unwrap_or_default(),
    }
}

/// 打开 / 关闭自启，返回操作后的真实状态（不是请求值）
pub fn set_enabled(enabled: bool) -> Result<AutostartState, String> {
    if !platform::supported() {
        return Err("当前系统没有可用的自启入口".to_string());
    }
    if enabled {
        platform::register(&current_exe())?;
    } else {
        platform::unregister()?;
    }
    Ok(state())
}

/// 当前进程的可执行文件路径
fn current_exe() -> String {
    std::env::current_exe()
        .map(|path| path.to_string_lossy().to_string())
        .unwrap_or_default()
}

/// 只做「是不是同一个文件」的比较：去掉命令行引号与 `\\?\` 长路径前缀。
/// Windows 路径不分大小写、分隔符两种写法等价；其他平台按原样比较。
fn same_target(registered: &str, exe: &str) -> bool {
    let a = clean_target(registered);
    let b = clean_target(exe);
    if a.is_empty() || b.is_empty() {
        return false;
    }
    if cfg!(windows) {
        a.eq_ignore_ascii_case(&b)
    } else {
        a == b
    }
}

fn clean_target(value: &str) -> String {
    let text = value.trim().trim_matches('"');
    let text = text.strip_prefix(r"\\?\").unwrap_or(text);
    if cfg!(windows) {
        text.replace('/', "\\")
    } else {
        text.to_string()
    }
}

/* ------------------------------------------------------------------ Windows */

#[cfg(windows)]
mod platform {
    use windows_sys::Win32::Foundation::{ERROR_FILE_NOT_FOUND, ERROR_SUCCESS};
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegCreateKeyExW, RegDeleteValueW, RegOpenKeyExW, RegQueryValueExW,
        RegSetValueExW, HKEY, HKEY_CURRENT_USER, KEY_READ, KEY_SET_VALUE, REG_OPTION_NON_VOLATILE,
        REG_SZ,
    };

    const RUN_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
    const VALUE_NAME: &str = "Causeway";

    pub fn supported() -> bool {
        true
    }

    fn wide(text: &str) -> Vec<u16> {
        text.encode_utf16().chain(std::iter::once(0)).collect()
    }

    /// 读出 Run 项当年的命令行（带引号）
    pub fn registered() -> Option<String> {
        unsafe {
            let mut key: HKEY = std::ptr::null_mut();
            let rc = RegOpenKeyExW(
                HKEY_CURRENT_USER,
                wide(RUN_KEY).as_ptr(),
                0,
                KEY_READ,
                &mut key,
            );
            if rc != ERROR_SUCCESS {
                return None;
            }
            let name = wide(VALUE_NAME);

            // 先问长度，再按长度取内容（REG_SZ 以 UTF-16 存储）
            let mut kind: u32 = 0;
            let mut bytes: u32 = 0;
            let rc = RegQueryValueExW(
                key,
                name.as_ptr(),
                std::ptr::null(),
                &mut kind,
                std::ptr::null_mut(),
                &mut bytes,
            );
            if rc != ERROR_SUCCESS || bytes == 0 {
                RegCloseKey(key);
                return None;
            }
            let mut buf = vec![0u8; bytes as usize];
            let mut got = bytes;
            let rc = RegQueryValueExW(
                key,
                name.as_ptr(),
                std::ptr::null(),
                &mut kind,
                buf.as_mut_ptr(),
                &mut got,
            );
            RegCloseKey(key);
            if rc != ERROR_SUCCESS {
                return None;
            }
            buf.truncate(got as usize);

            let units: Vec<u16> = buf
                .chunks_exact(2)
                .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
                .collect();
            let text = String::from_utf16_lossy(&units);
            let text = text.trim_end_matches('\0').trim().to_string();
            if text.is_empty() {
                None
            } else {
                Some(text)
            }
        }
    }

    /// 写入 Run 项。路径带空格时必须加引号，否则系统按空格切命令行。
    pub fn register(exe: &str) -> Result<(), String> {
        let value = format!("\"{exe}\"");
        let wide_value: Vec<u16> = value.encode_utf16().chain(std::iter::once(0)).collect();
        unsafe {
            let mut key: HKEY = std::ptr::null_mut();
            let mut disposition: u32 = 0;
            let rc = RegCreateKeyExW(
                HKEY_CURRENT_USER,
                wide(RUN_KEY).as_ptr(),
                0,
                std::ptr::null(),
                REG_OPTION_NON_VOLATILE,
                KEY_SET_VALUE,
                std::ptr::null(),
                &mut key,
                &mut disposition,
            );
            if rc != ERROR_SUCCESS {
                return Err(format!("打开自启注册表项失败（错误码 {rc}）"));
            }
            let rc = RegSetValueExW(
                key,
                wide(VALUE_NAME).as_ptr(),
                0,
                REG_SZ,
                wide_value.as_ptr() as *const u8,
                (wide_value.len() * 2) as u32,
            );
            RegCloseKey(key);
            if rc != ERROR_SUCCESS {
                return Err(format!("写入自启项失败（错误码 {rc}）"));
            }
        }
        Ok(())
    }

    pub fn unregister() -> Result<(), String> {
        unsafe {
            let mut key: HKEY = std::ptr::null_mut();
            let rc = RegOpenKeyExW(
                HKEY_CURRENT_USER,
                wide(RUN_KEY).as_ptr(),
                0,
                KEY_SET_VALUE,
                &mut key,
            );
            // 整个 Run 项都不存在，等价于「本来就没开启」
            if rc == ERROR_FILE_NOT_FOUND {
                return Ok(());
            }
            if rc != ERROR_SUCCESS {
                return Err(format!("打开自启注册表项失败（错误码 {rc}）"));
            }
            let rc = RegDeleteValueW(key, wide(VALUE_NAME).as_ptr());
            RegCloseKey(key);
            if rc != ERROR_SUCCESS && rc != ERROR_FILE_NOT_FOUND {
                return Err(format!("删除自启项失败（错误码 {rc}）"));
            }
        }
        Ok(())
    }
}

/* -------------------------------------------------------------------- macOS */

#[cfg(target_os = "macos")]
mod platform {
    use std::fs;
    use std::path::PathBuf;

    const LABEL: &str = "cn.causeway.desktop";

    fn plist_path() -> Option<PathBuf> {
        dirs::home_dir().map(|home| {
            home.join("Library")
                .join("LaunchAgents")
                .join(format!("{LABEL}.plist"))
        })
    }

    pub fn supported() -> bool {
        plist_path().is_some()
    }

    pub fn registered() -> Option<String> {
        let text = fs::read_to_string(plist_path()?).ok()?;
        // 只认我们自己写进去的那一个 ProgramArguments 参数
        let start = text.find("<string>")? + "<string>".len();
        let end = text[start..].find("</string>")? + start;
        let exe = xml_unescape(text[start..end].trim());
        if exe.is_empty() {
            None
        } else {
            Some(exe)
        }
    }

    pub fn register(exe: &str) -> Result<(), String> {
        let path = plist_path().ok_or("找不到用户主目录")?;
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let body = format!(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>{LABEL}</string>
    <key>ProgramArguments</key>
    <array>
        <string>{}</string>
    </array>
    <key>RunAtLoad</key>
    <true/>
    <key>ProcessType</key>
    <string>Interactive</string>
</dict>
</plist>
"#,
            xml_escape(exe)
        );
        fs::write(&path, body).map_err(|e| e.to_string())
    }

    pub fn unregister() -> Result<(), String> {
        let path = plist_path().ok_or("找不到用户主目录")?;
        match fs::remove_file(&path) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(e.to_string()),
        }
    }

    fn xml_escape(text: &str) -> String {
        text.replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;")
    }

    fn xml_unescape(text: &str) -> String {
        text.replace("&lt;", "<")
            .replace("&gt;", ">")
            .replace("&amp;", "&")
    }
}

/* -------------------------------------------------------------------- Linux */

#[cfg(all(unix, not(target_os = "macos")))]
mod platform {
    use std::fs;
    use std::path::PathBuf;

    fn entry_path() -> Option<PathBuf> {
        let config = std::env::var_os("XDG_CONFIG_HOME")
            .map(PathBuf::from)
            .filter(|p| !p.as_os_str().is_empty())
            .or_else(|| dirs::home_dir().map(|home| home.join(".config")))?;
        Some(
            config
                .join("autostart")
                .join("cn.causeway.desktop"),
        )
    }

    pub fn supported() -> bool {
        entry_path().is_some()
    }

    pub fn registered() -> Option<String> {
        let text = fs::read_to_string(entry_path()?).ok()?;
        let line = text
            .lines()
            .find(|line| line.trim_start().starts_with("Exec="))?;
        let exec = line.trim_start().trim_start_matches("Exec=").trim();
        let exec = exec.trim_matches('"').trim();
        if exec.is_empty() {
            None
        } else {
            Some(exec.to_string())
        }
    }

    pub fn register(exe: &str) -> Result<(), String> {
        let path = entry_path().ok_or("找不到用户配置目录")?;
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let body = format!(
            "[Desktop Entry]\n\
             Type=Application\n\
             Name=Causeway\n\
             Comment=SSH 工作台\n\
             Exec=\"{exe}\"\n\
             Terminal=false\n\
             X-GNOME-Autostart-enabled=true\n"
        );
        fs::write(&path, body).map_err(|e| e.to_string())
    }

    pub fn unregister() -> Result<(), String> {
        let path = entry_path().ok_or("找不到用户配置目录")?;
        match fs::remove_file(&path) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(e.to_string()),
        }
    }
}

/* --------------------------------------------------------------- 其他平台 */

#[cfg(not(any(windows, unix)))]
mod platform {
    pub fn supported() -> bool {
        false
    }
    pub fn registered() -> Option<String> {
        None
    }
    pub fn register(_exe: &str) -> Result<(), String> {
        Err("当前系统没有可用的自启入口".to_string())
    }
    pub fn unregister() -> Result<(), String> {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quoted_path_matches_bare_path() {
        assert!(same_target(r#""C:\Program Files\Causeway\causeway.exe""#, r"C:\Program Files\Causeway\causeway.exe"));
    }

    #[test]
    fn long_path_prefix_is_ignored() {
        assert!(same_target(r"\\?\C:\Apps\causeway.exe", r"C:\Apps\causeway.exe"));
    }

    #[test]
    fn different_exe_does_not_match() {
        assert!(!same_target(r"C:\Old\causeway.exe", r"C:\Apps\causeway.exe"));
    }

    #[test]
    fn empty_values_never_match() {
        assert!(!same_target("", r"C:\Apps\causeway.exe"));
        assert!(!same_target(r#""""#, r"C:\Apps\causeway.exe"));
    }
}
