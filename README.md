# Causeway

跨平台 SSH 工作台：主机管理、终端、批量命令、SFTP 与端口转发集中在一处，并内置本地
MCP（Model Context Protocol）服务，供 opencode 等 AI 客户端调用。

实现为 **Tauri 2**：Rust 后端 + TypeScript / xterm.js 前端，可编译到 Windows、macOS、Linux。
详细设计（线程模型、新旧实现对照、踩坑记录）见 [`app/README.md`](app/README.md)。

## 功能

- 主机管理：新增/编辑/删除、分组、标签、备注、连接超时；口令存系统密钥环，**不落盘**。
- 终端：远端 PTY（`xterm-256color`），xterm.js 渲染，支持滚动、复制粘贴、窗口尺寸同步。
- 命令：一次性非交互执行，展示 stdout/stderr、退出码、耗时、超时与截断标记。
- SFTP：目录浏览、上传、下载、新建目录、递归删除。
- 隧道：本地端口转发（`127.0.0.1:本地 -> 目标主机:端口`），每个连接独立 SSH 通道。
- MCP 服务：随界面启动的内置 HTTP 服务（Streamable HTTP），默认 `http://127.0.0.1:39217/mcp`；
  在「设置」页勾选启用、设置端口并保存，关闭窗口即停止。
- 写操作确认：MCP 触发的增删改、执行命令、传文件等按策略在窗口内弹窗确认。

## 环境要求

| 平台 | 依赖 |
| --- | --- |
| 通用 | Rust 1.77+、Node 20+ |
| Windows | MSVC 生成工具（含 Windows SDK），或 `stable-x86_64-pc-windows-gnu` + MinGW binutils/gcc；WebView2 运行时（Win11 自带） |
| macOS | Xcode Command Line Tools |
| Linux | `libwebkit2gtk-4.1-dev`、`libssl-dev`、`libayatana-appindicator3-dev` |

## 构建

```powershell
cd app
npm install

.\build.ps1              # 只出 causeway.exe
.\build.ps1 -Bundle      # 出 exe + NSIS 安装程序
.\build.ps1 -Dev         # 开发模式（vite dev server + tauri）
```

或直接用 CLI：

```bash
npx tauri build --target x86_64-pc-windows-gnu --bundles nsis
```

> **必须经 `tauri build` 构建。** 裸 `cargo build --release` 会缺少 `tauri/custom-protocol`
> 特性，产物把 `devUrl` 当页面地址，安装后窗口报「localhost 拒绝连接」。

产物：

| 平台 | 路径（相对 `app/`） |
| --- | --- |
| Windows exe | `src-tauri/target/x86_64-pc-windows-gnu/release/causeway.exe`（5.6 MB） |
| Windows 安装包 | `.../bundle/nsis/Causeway_1.0.1_x64-setup.exe`（1.7 MB，当前用户安装，免 UAC） |
| macOS | `.../bundle/dmg/Causeway_1.0.1_x64.dmg` |
| Linux | `.../bundle/appimage/*.AppImage`、`.../bundle/deb/*.deb` |

## 运行与数据目录

启动后窗口标题为 `Causeway`。数据目录默认 `dirs::data_dir()/Causeway`，可用 `CAUSEWAY_HOME` 覆盖：

| 平台 | 路径 |
| --- | --- |
| Windows | `%APPDATA%\Causeway` |
| macOS | `~/Library/Application Support/Causeway` |
| Linux | `~/.local/share/Causeway` |

| 文件 | 说明 |
| --- | --- |
| `hosts.json` | 主机清单，**不含口令** |
| `known_hosts` | `host:port sha256:<hex>`，TOFU，不一致即拒绝 |
| `config.json` | 写策略、超时、MCP 开关/端口/令牌 |
| `runtime.json` | 运行期注册信息（端口、令牌、PID） |
| `logs/causeway.log` | 运行日志 |

口令存于系统密钥环（服务名 `cn.causeway.desktop`），卸载应用不会自动清除。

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

> 会话兼容性：服务端返回 `Mcp-Session-Id`，但每个请求都是无状态的。客户端在程序重启后
> 沿用旧会话号也照常处理，并在响应头换发新会话号让客户端自愈。

## MCP 工具（21 个）

- 读取：`ssh_list_hosts`、`ssh_get_host`、`ssh_test_connection`、`ssh_list_sessions`、`ssh_sftp_list`、`ssh_sftp_read`、`ssh_tunnel_list`、`ssh_get_settings`
- 写入：`ssh_add_host`、`ssh_update_host`、`ssh_delete_host`、`ssh_connect`、`ssh_disconnect`、`ssh_exec`、`ssh_sftp_upload`、`ssh_sftp_download`、`ssh_sftp_write`、`ssh_sftp_mkdir`、`ssh_sftp_delete`、`ssh_tunnel_start`、`ssh_tunnel_stop`

写入类工具受 `write_policy` 约束：`confirm`（默认，弹窗）、`allow`（直接执行）、`deny`（只读）。

## 安全模型

- 口令只进系统密钥环；`hosts.json` 中仅保留 `hasPassword` 标志。
- `known_hosts` 无法解析时拒绝连接（fail-closed）；主机密钥不匹配立即中止。
- MCP 仅监听 `127.0.0.1`，Bearer 令牌鉴权，拒绝非本机 `Origin`，不支持 SSE。
- 主机清单损坏时隔离为 `hosts.json.corrupt-<时间>` 并拒绝覆盖。
- 递归删除拒绝根路径。

## 测试

仓库自带一个基于 paramiko 的假 SSH 服务器（`app/tools/fake_ssh_server.py`，账号 `tester/secret`），
在没有外部 SSH 环境的机器上做端到端验证：

```bash
# 可选：固定端口（便于反复测试，避免 known_hosts 记录失效）
export FAKE_SSH_PORT=55349

# 启动假服务器（会打印端口），需要 python + paramiko
python app/tools/run_fake_ssh.py
```

假服务器的主机密钥保存在 `.artifacts/fake-ssh-root/host_key`，重启后不变化；
若要重测 TOFU，删除该文件与 `CAUSEWAY_HOME/known_hosts`。

## 目录结构

```
app/
  package.json            Vite + Tauri CLI
  build.ps1               构建脚本（自动装配工具链）
  index.html              入口
  assets/                 图标源文件（appicon.png、causeway.ico）
  tools/                  图标生成脚本、假 SSH 服务器
  src/                    前端（TypeScript，原生 DOM + xterm.js）
    api.ts                Tauri 命令与事件封装
    main.ts               应用外壳、侧栏、标签页
    views/                主机列表 / 编辑、终端、命令、SFTP、隧道、设置
  src-tauri/
    src/
      lib.rs              启动、状态注入、命令注册
      commands.rs         前端可调用的 29 个命令
      paths.rs model.rs store.rs secret.rs log.rs error.rs state.rs
      ssh/conn.rs         连接、known_hosts、认证
      ssh/svc.rs          终端、命令、SFTP、隧道
      mcp/{server,tools,protocol,confirm}.rs
    tauri.conf.json       窗口与打包配置
    icons/                多尺寸图标
```

## 已知限制

- macOS / Linux 尚未在真机构建验证；Linux 的密钥环后端需要 Secret Service。
- SFTP 上传/下载为整体完成提示，未提供进度条。
- macOS 分发需签名 + 公证，`.icns` 需在 macOS 侧生成。
