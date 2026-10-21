# Causeway

> **改造中**：项目正在从 C++/Qt 迁移到 **Tauri**（Rust + TypeScript），实现位于 [`app/`](app/README.md)。
> 迁移完成后 `native/` 将被移除。下文描述的是旧实现的构建方式，仅作参照保留。

Causeway 是一个 Windows 桌面 SSH 工作台：主机管理、终端、批量命令、SFTP 与端口转发集中在一处，并内置本地 MCP（Model Context Protocol）服务，供 opencode 等 AI 客户端调用。
旧实现为原生 C++17 + Qt Widgets，编译产物为单个可执行文件目录（onedir），运行时不依赖 Python。

## 功能

- 主机管理：新增/编辑/删除、分组、标签、备注、连接超时；口令使用 Windows DPAPI 按当前用户加密落盘。
- 终端：PTY 交互式 shell（`xterm-256color`），支持滚动、复制粘贴、窗口尺寸同步、VT100/ANSI 子集渲染。
- 命令：一次性非交互执行，展示 stdout/stderr、退出码、耗时、超时与截断标记。
- SFTP：目录浏览、上传、下载、新建目录、递归删除。
- 隧道：本地端口转发（`127.0.0.1:本地 -> 目标主机:端口`），每个连接独立 SSH 通道。
- MCP 服务：随界面启动的内置 HTTP 服务（Streamable HTTP），默认 `http://127.0.0.1:39217/mcp`；
  在「设置」页勾选启用、设置端口并保存，关闭窗口即停止。
- 写操作确认：MCP 触发的增删改、执行命令、传文件等按策略在窗口内弹窗确认（确认/拒绝/超时自动拒绝）。

## 环境要求

| 组件 | 版本/路径示例 |
| --- | --- |
| Visual Studio Build Tools | 2022（MSVC 14.4x，含 Windows 10/11 SDK） |
| Qt | 5.15.2 msvc2019_64 |
| vcpkg | 已安装 `libssh2:x64-windows`（依赖 openssl、zlib） |
| CMake | 3.20+ |
| Inno Setup | 6.x（仅打包安装包时需要，winget install JRSoftware.InnoSetup） |

## 编译

```powershell
# 一次完成配置、编译与 onedir 部署
powershell -ExecutionPolicy Bypass -File native\build.ps1

# 或手动执行
cmake -S native -B native\build -G "Visual Studio 17 2022" -A x64 `
  -DCMAKE_TOOLCHAIN_FILE=D:/vcpkg/scripts/buildsystems/vcpkg.cmake `
  -DVCPKG_TARGET_TRIPLET=x64-windows `
  -DCMAKE_PREFIX_PATH=D:/Qt/5.15.2/msvc2019_64
cmake --build native\build --config Release
powershell -ExecutionPolicy Bypass -File native\deploy.ps1
```

产物：`dist\Causeway\Causeway.exe`（onedir，包含 Qt 运行库、`platforms\qwindows.dll`、VC 运行库、`libssh2`/OpenSSL/zlib）。

> 本机 Qt 安装不含 `windeployqt`，因此 `native\deploy.ps1` 显式复制所需 DLL 与插件。

## 打包安装程序

安装包用 Inno Setup 6 生成（一次性安装工具）：

```powershell
winget install JRSoftware.InnoSetup

# 编译 + 部署 + 打包（版本号取自 CMakeLists.txt 的 project VERSION）
powershell -ExecutionPolicy Bypass -File native\package.ps1

# 已编译过、只想重新打包
powershell -ExecutionPolicy Bypass -File native\package.ps1 -SkipBuild
```

产物：`dist\installer\Causeway-Setup-<版本>.exe`（约 10.4 MB，脚本会打印 SHA256）。

| 项目 | 说明 |
| --- | --- |
| 安装位置 | `%LOCALAPPDATA%\Programs\Causeway`，仅当前用户、不弹 UAC |
| 快捷方式 | 开始菜单（含“卸载”）；桌面快捷方式为可选任务 |
| 可选任务 | 桌面快捷方式、登录时自动启动（写 `HKCU\...\Run`） |
| 安装界面 | 简体中文（`native\assets\ChineseSimplified.isl` 覆盖 Inno 默认消息） |
| 用户数据 | `%APPDATA%\ssh-mcp` 不随卸载删除，卸载时会另行询问 |

静默安装 / 卸载：

```powershell
.\dist\installer\Causeway-Setup-1.0.0.exe /VERYSILENT /SUPPRESSMSGBOXES /NORESTART /TASKS="desktopicon,autostart"
& "$env:LOCALAPPDATA\Programs\Causeway\unins000.exe" /VERYSILENT /SUPPRESSMSGBOXES
```

图标由 `native\assets\make-icon.ps1` 生成（`causeway.ico` 多尺寸 + `appicon.png` 供 Qt 使用），
exe 的图标与版本信息由 `native\assets\causeway.rc.in` 经 CMake `configure_file` 注入。

## 运行

直接运行 `dist\Causeway\Causeway.exe`（或安装后从开始菜单启动）。窗口标题为 `Causeway`。

数据目录默认 `%APPDATA%\ssh-mcp`，可用环境变量 `CAUSEWAY_HOME` 覆盖（为兼容旧用法仍接受 `SSHMCP_HOME`）：

| 文件 | 说明 |
| --- | --- |
| `hosts.json` | 主机清单（口令为 `dpapi:` 密文） |
| `known_hosts` | 主机密钥（TOFU，首次连接写入，变更即拒绝） |
| `config.json` | 写策略、超时、MCP 开关/端口/令牌 |
| `runtime.json` | 运行期注册信息（端口、令牌、PID） |
| `logs/causeway.log` | 运行日志 |

## 接入 opencode

设置页可一键复制配置片段，合并到项目的 `opencode.json`（或全局配置）：

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "ssh": {
      "type": "remote",
      "url": "http://127.0.0.1:39217/mcp",
      "headers": { "Authorization": "Bearer <令牌>" },
      "oauth": false,
      "enabled": true,
      "timeout": 120000
    }
  }
}
```

先勾选「启用 MCP 服务」并保存，再重启 opencode；可用 `opencode mcp list` 确认连接成功。

> 会话兼容性：服务端会像标准 MCP 服务一样返回 `Mcp-Session-Id`，但每个请求都是无状态的。
> 客户端在程序重启后沿用旧会话号也照常处理（只在 `logs\causeway.log` 记一条警告），
> 并在响应头换发一个新会话号让客户端自愈，不会出现“缺少有效会话，请先 initialize”这类 4xx 报错。

## MCP 工具（21 个）

- 读取：`ssh_list_hosts`、`ssh_get_host`、`ssh_test_connection`、`ssh_list_sessions`、`ssh_sftp_list`、`ssh_sftp_read`、`ssh_tunnel_list`、`ssh_get_settings`
- 写入：`ssh_add_host`、`ssh_update_host`、`ssh_delete_host`、`ssh_connect`、`ssh_disconnect`、`ssh_exec`、`ssh_sftp_upload`、`ssh_sftp_download`、`ssh_sftp_write`、`ssh_sftp_mkdir`、`ssh_sftp_delete`、`ssh_tunnel_start`、`ssh_tunnel_stop`

写入类工具受 `write_policy` 约束：`confirm`（默认，弹窗）、`allow`（直接执行）、`deny`（只读）。

## 安全模型

- 口令仅以 DPAPI 密文落盘；换账户/换机导致解密失败时保留原密文并提示，不静默清空。
- `known_hosts` 无法解析时拒绝连接（fail-closed）；主机密钥不匹配立即中止。
- MCP 仅监听 `127.0.0.1`，使用 Bearer 令牌鉴权，拒绝非本机 `Origin`，不支持 SSE。
- 主机清单损坏时隔离为 `hosts.json.corrupt-<时间>` 并拒绝覆盖。
- 递归删除拒绝根路径。

## 测试

仓库自带一个基于 paramiko 的假 SSH 服务器（`native/tools/fake_ssh_server.py`，账号 `tester/secret`）：

```powershell
# 可选：固定端口（便于反复测试，避免 known_hosts 记录失效）
$env:FAKE_SSH_PORT="55349"
# 可选：把客户端发来的原始字节以十六进制写入文件，便于排查编码/按键问题
$env:FAKE_SSH_DEBUG_LOG="D:\ssh-mcp\.artifacts\shell_recv.log"

# 启动假服务器（会打印端口），需要 python + paramiko
D:\ssh-mcp\.venv\Scripts\python.exe native\tools\run_fake_ssh.py D:\ssh-mcp\.artifacts\port.txt

# 终端（PTY）自检：读取 CAUSEWAY_HOME 下第一台主机并打开 shell
$env:CAUSEWAY_HOME="D:\ssh-mcp\.tmp-test-home"
native\build\bin\Release\Causeway-selftest.exe
```

假服务器的主机密钥保存在 `.artifacts\fake-ssh-root\host_key`，重启后不变化；若要重测 TOFU，删除该文件与 `CAUSEWAY_HOME\known_hosts`。

## 目录结构

```
native\
  CMakeLists.txt
  build.ps1            编译 + 部署
  deploy.ps1           组装 onedir 目录
  package.ps1          编译 + 部署 + 生成安装包
  installer.iss        Inno Setup 安装包脚本
  assets\              图标（ico/png）、生成脚本、rc 模板、中文语言覆盖
  tools\               测试用假 SSH 服务器
  src\
    core\              路径、设置、DPAPI、主机模型、清单存储、日志
    ssh\               libssh2 封装：连接/主机密钥/exec/SFTP/隧道/PTY
    mcp\               工具集、JSON-RPC、HTTP 服务、写确认
    gui\               主窗口、主机列表/编辑、终端、命令、SFTP、隧道、设置
```

## 已知限制

- 终端实现覆盖常用 VT100/ANSI 子集，不含全部终端特性（如部分鼠标上报模式）。
- 标题栏深色依赖系统支持，部分 Windows 版本仍显示系统默认配色。
- SFTP 上传/下载在 GUI 中为整体完成提示，未提供进度条。
