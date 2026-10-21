# Causeway（Tauri 版）

跨平台 SSH 工作台：主机管理、终端、一次性命令、SFTP、本地端口转发，内置本地 MCP 服务供 AI 客户端调用。
前端为 TypeScript + xterm.js，后端为 Rust + Tauri 2，可编译到 Windows / macOS / Linux。

## 与旧实现的对应关系

| 旧实现（`native/`，C++/Qt） | 新实现 | 说明 |
| --- | --- | --- |
| `core/paths.cpp` | `src-tauri/src/paths.rs` | `%APPDATA%` → `dirs::data_dir()`，三端自动适配 |
| `core/crypto.cpp`（DPAPI） | `src-tauri/src/secret.rs` | 系统密钥环：Credential Manager / Keychain / Secret Service |
| `core/store.cpp` | `src-tauri/src/store.rs` | 原子写 + 损坏隔离（`hosts.json.corrupt-*`） |
| `core/settings.cpp` | `src-tauri/src/model.rs` + `store.rs` | 配置结构一致 |
| `ssh/sshconnection.cpp` | `src-tauri/src/ssh/conn.rs` | 同样基于 libssh2；known_hosts TOFU 逻辑一致 |
| `ssh/shellsession.cpp` | `ssh/svc.rs::start_shell` | 远端 PTY（`request_pty`），本地不需要 ConPTY/forkpty |
| `ssh/tunnel.cpp` | `ssh/svc.rs::start_tunnel` | 本地端口转发 |
| `gui/terminalview.cpp`（自研 VT100，1043 行） | xterm.js | **已删除**，改用成熟终端实现 |
| `mcp/httpserver.cpp`（winsock） | `mcp/server.rs`（axum） | Streamable HTTP、Bearer 鉴权、无状态会话 |
| `mcp/tools.cpp` | `mcp/tools.rs` | 21 个工具，名称与语义保持一致 |
| `installer.iss`（Inno Setup） | `tauri.conf.json` bundle | NSIS / dmg / AppImage / deb |

## 目录结构

```
app/
  index.html              入口
  src/                    前端（TypeScript，原生 DOM + xterm.js）
    api.ts                Tauri 命令与事件封装
    main.ts               应用外壳、侧栏、标签页
    views/                终端 / 命令 / SFTP / 隧道 / 设置 / 主机编辑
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
  tools/make-icons.py     零依赖图标生成脚本
```

## 线程模型

libssh2 会话不可跨线程共享，因此每个能力（终端 / 命令 / SFTP / 隧道）各持独立 SSH 会话：

- 终端：一个线程循环「非阻塞读 → 派发 Tauri 事件 → 消费输入命令」
- 命令：每次调用在阻塞线程池中建连、执行、断开
- SFTP：常驻线程 + mpsc 请求队列，同一主机的多次操作复用一条连接
- 隧道：监听线程 + 每条入站连接独立会话，故障隔离

前端通过 `ssh:data` / `ssh:closed` 事件接收终端流，数据以 base64 传输，避免 UTF-8 跨分片截断。

## 构建

前置：

| 平台 | 依赖 |
| --- | --- |
| 通用 | Rust 1.77+、Node 20+ |
| Windows | MSVC 生成工具（含 Windows SDK）或 `stable-x86_64-pc-windows-gnu` + MinGW；WebView2 运行时（Win11 自带） |
| macOS | Xcode Command Line Tools |
| Linux | `libwebkit2gtk-4.1-dev`、`libssl-dev`、`libayatana-appindicator3-dev` 等 |

```bash
cd app
npm install
npm run app:dev      # 开发模式（热更新）
npm run app:build    # 打包
```

产物：

- Windows `src-tauri/target/release/bundle/nsis/Causeway_1.0.0_x64-setup.exe`（当前用户安装，免 UAC）
- macOS `bundle/dmg/Causeway_1.0.0_x64.dmg`
- Linux `bundle/appimage/*.AppImage`、`bundle/deb/*.deb`

图标可直接重新生成：

```bash
python tools/make-icons.py ../native/assets/appicon.png src-tauri/icons
# 或使用官方生成器（含 .icns）
npx tauri icon ../native/assets/appicon.png
```

## 数据目录

默认 `dirs::data_dir()/Causeway`，可用 `CAUSEWAY_HOME` 覆盖：

| 平台 | 路径 |
| --- | --- |
| Windows | `%APPDATA%\Causeway` |
| macOS | `~/Library/Application Support/Causeway` |
| Linux | `~/.local/share/Causeway` |

| 文件 | 说明 |
| --- | --- |
| `hosts.json` | 主机清单，**不包含口令** |
| `known_hosts` | `host:port sha256:<hex>`，首次连接写入（TOFU），不一致即拒绝 |
| `config.json` | 写策略、超时、MCP 开关/端口/令牌 |
| `runtime.json` | 运行期注册信息 |
| `logs/causeway.log` | 运行日志 |

口令存放于系统密钥环（服务名 `cn.causeway.desktop`，账户名为主机 id），卸载应用不会自动清除。

从旧版迁移：把 `%APPDATA%\ssh-mcp\hosts.json` 复制为 `%APPDATA%\Causeway\hosts.json`，
旧文件中的 `dpapi:` 密文无法在新版解密，需要重新输入一次口令。

## MCP 接入

设置页可一键复制配置，合并到 `opencode.json`：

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

写操作受 `writePolicy` 约束：`confirm`（默认，窗口内弹窗，120 秒未响应自动拒绝）、`allow`、`deny`。

## 状态说明

本目录代码是在**没有 Rust 工具链的环境**下完成的，尚未经过 `cargo check` 与 `npm run build` 验证。
首次编译时可能需要按实际报错微调依赖版本或少量 API 用法，主要集中在：

- `keyring` 的跨平台后端特性（Linux 需 Secret Service）
- `ssh2` 的部分签名细节
- Tauri 2 的权限清单（`capabilities/default.json`）
