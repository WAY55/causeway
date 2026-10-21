# Causeway（Tauri 版）

跨平台 SSH 工作台：主机管理、终端、一次性命令、SFTP、本地端口转发，内置本地 MCP 服务供 AI 客户端调用。
前端为 TypeScript + xterm.js，后端为 Rust + Tauri 2，可编译到 Windows / macOS / Linux。

## 与旧实现的对应关系

旧实现（C++17 + Qt Widgets）已从仓库移除，下表保留用于追溯设计取舍；需要查阅旧代码时
可从 `main` 分支历史中恢复（移除提交的上一个版本）。

| 旧实现（已移除） | 新实现 | 说明 |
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
  assets/                 图标源文件（appicon.png、causeway.ico）
  tools/make-icons.py     零依赖 PNG 缩放脚本
  tools/make-icon.ps1     生成多尺寸 causeway.ico 与 appicon.png
  tools/fake_ssh_server.py 测试用假 SSH 服务器（paramiko）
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

本机（无管理员权限、无 MSVC）已验证可用的构建方式，用 `build.ps1` 自动装配工具链：

```powershell
cd app
.\build.ps1              # 只出 causeway.exe
.\build.ps1 -Bundle      # 出 exe + NSIS 安装程序
```

GNU 目标需要手工调用时，PATH 必须同时包含 MinGW 与 cargo：

```bash
export PATH="/d/tools/msys64/mingw64/bin:$HOME/.cargo/bin:$PATH"
npx tauri build --target x86_64-pc-windows-gnu --bundles nsis
```

**不要用裸 `cargo build --release` 出发布产物。** `tauri build` 会额外传
`tauri/custom-protocol` 特性，它决定前端资源是编译期内嵌还是运行时连 `devUrl`；
漏掉这个特性编出来的程序安装后只会显示「localhost 拒绝连接」。若确实要手工 cargo 构建，
必须带上该特性，否则产物不可分发：

```bash
cargo build --release --target x86_64-pc-windows-gnu --features custom-protocol
npx tauri bundle --bundles nsis --target x86_64-pc-windows-gnu
```

`tauri bundle` 是独立步骤，可复用已编译的二进制；**必须带 `--target`**，否则它会去
`target/release/` 找二进制而报「系统找不到指定的文件」。

产物：

- Windows `src-tauri/target/x86_64-pc-windows-gnu/release/causeway.exe`（5.6 MB，单文件）
- Windows `.../release/bundle/nsis/Causeway_1.0.1_x64-setup.exe`（1.7 MB，当前用户安装，免 UAC）
- macOS `bundle/dmg/Causeway_1.0.1_x64.dmg`
- Linux `bundle/appimage/*.AppImage`、`bundle/deb/*.deb`

判断一个 exe 是否可分发：内嵌资源后体积比 dev 构建大约 70 KB；启动后不应出现任何到
`localhost:1420` 的连接。

### release profile 的取舍

`Cargo.toml` 用 `codegen-units = 16` + `lto = "thin"` + `opt-level = "s"` + `strip`。
不要改成 `codegen-units = 1` + `lto = true`：546 个依赖会串行优化并在链接期做全程序分析，
首次构建 12 分钟仍只走完一半；改回并行 thin LTO 后全量构建 7 分 30 秒，体积只差 5% 左右。

### NSIS 打包的离线准备

打包器会从 GitHub 下载 NSIS 3.13 与 `nsis_tauri_utils.dll`。网络受限时可手工预置到
`%LOCALAPPDATA%\tauri\NSIS`（解压后 `makensis.exe` 在该目录根部）与
`%LOCALAPPDATA%\tauri\NSIS-Plugins\nsis_tauri_utils.dll`，打包器检测到即跳过下载。

图标可直接重新生成：

```bash
python tools/make-icons.py ../assets/appicon.png src-tauri/icons
# 或使用官方生成器（含 .icns）
npx tauri icon ../assets/appicon.png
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

Windows 端已完整验证（2026-10-21）：

| 环节 | 结果 |
| --- | --- |
| `npx tsc --noEmit` | 通过，无错误 |
| `vite build` | 通过（gzip 82 KB） |
| `cargo check` | 通过，仅 5 个 dead_code 警告 |
| `npx tauri build --target x86_64-pc-windows-gnu` | 通过，全量 7 分 30 秒 / 改特性后增量 1 分 15 秒 |
| 运行 | 进程存活、WebView2 加载、无 `localhost:1420` 连接、`%APPDATA%\Causeway` 正常生成 |
| 打包 | NSIS 安装程序 1.7 MB（1.0.1） |

macOS / Linux 尚未在真机构建，已知待验证点：

- `keyring` 的 Linux 后端需要 Secret Service（GNOME Keyring / KWallet），无桌面环境时会退化
- `.icns` 图标需在 macOS 侧跑 `npx tauri icon` 生成
- Linux 的 `tauri.conf.json` bundle 目标为 AppImage/deb，需 `libwebkit2gtk-4.1-dev`

### 踩过的坑

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| 安装后窗口显示 `localhost 拒绝连接`（`ERR_CONNECTION_REFUSED`） | 手工 `cargo build --release` 没有 `tauri/custom-protocol` 特性，`tauri` 的 build script 判定为 dev（`cargo:dev=true`），运行时去连 `devUrl` 而非内嵌资源 | 必须用 `tauri build` 构建；手工 cargo 构建要加 `--features custom-protocol` |
| `ld.exe: export ordinal too large: 108642` | `crate-type` 含 `cdylib`，GNU ld 把全部 Rust 符号按序号导出，超 PE 上限 65535 | 改为只出 `rlib`，桌面端不需要 cdylib |
| `dlltool.exe` not found | gnu 目标链接导入库需要 mingw-w64 binutils | 装 MSYS2 的 binutils 并加入 PATH |
| `cc1.exe` 无法启动 | 缺 `libgcc_s_seh-1.dll` / `libwinpthread-1.dll` | 从 gcc-libs 包取运行时 DLL |
| `default-manifest.o` 缺失 | 少 `windows-default-manifest` 包 | 补该包 |
| `tauri bundle` 找不到 `target/release/causeway.exe` | 用了 `--target` 但 bundle 未带 | bundle 也加 `--target x86_64-pc-windows-gnu` |
