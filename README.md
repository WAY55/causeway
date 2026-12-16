# Causeway

跨平台 SSH 工作台：主机管理、终端、批量命令、SFTP 与端口转发集中在一处，并内置本地
MCP（Model Context Protocol）服务，供 opencode 等 AI 客户端调用。

实现为 **Tauri 2**：Rust 后端 + TypeScript / xterm.js 前端，可编译到 Windows、macOS、Linux。
详细设计（线程模型、新旧实现对照、踩坑记录）见 [`app/README.md`](app/README.md)。

## 功能

- 主机管理：新增/编辑/删除、分组、标签、备注、连接超时；口令存系统密钥环，**不落盘**。
  新建/编辑主机与连接前的口令弹窗都可切换口令明文，并可勾选「记住用户名和密码」——
  不勾选时口令不保存，每次连接该主机都要重新输入。
- 主机导出：可导出全部主机、按一个或多个分组导出，或手动勾选主机；挑选时支持按主机/分组搜索
  并随时显示已选范围。**默认一个敏感项都不带**——口令（连哈希也不写）与私钥都不进文件；
  需要时单独勾选「导出明文密码」（文件里就是明文口令）和「导出私钥」（把私钥内容写进文件），
  两者都会在界面上明确警告「拿到文件就能登录」。
- 主机导入：读回上面的导出件，先给出预览（哪些能导入、哪些与现有主机重复、哪些条目损坏、
  哪些带口令/私钥），勾选后写入主机库。重复主机可选择跳过 / 覆盖现有配置 / 另存副本；
  文件里的明文口令直接进系统密钥环、私钥落成本地密钥文件（`keys/<id>.pem`，Unix 权限 0600），
  即插即用；旧版导出件（只有单向哈希）则需重新输入口令，界面同样会提示。
- SSH：libssh2 走 OpenSSL 后端，密钥交换支持 curve25519 / ecdh-sha2-nistp* / dh-group14/16/18，
  主机密钥与用户密钥支持 ed25519 / ECDSA / RSA（rsa-sha2-256/512），
  会话加密支持 chacha20-poly1305、AES-GCM 与 AES-CTR。
- 终端：远端 PTY（`xterm-256color`），xterm.js 渲染，支持滚动、复制粘贴、窗口尺寸同步。
- 会话标签与分组：所有会话像浏览器页签一样并行挂在标签栏。把标签拖到另一个标签上即合并成
  **会话分组**（组头点开菜单可改名、解散、关闭整组）；同一分组可开启**命令同步**——
  在任一会话里按回车，该行命令同时发给组内其余会话（按行同步，不逐字符镜像：避免各会话
  readline 状态互相干扰，也不会把口令输错到别的机器上）。
- 独立窗口：把标签拖出主窗口，或右键「在独立窗口中打开」，会话就变成真正的 OS 窗口。
  SSH 连接始终挂在后端不会断，新窗口用后端输出缓冲回放补齐屏幕内容；把独立窗口拖回
  主窗口标签栏（松手时会出现提示）或点「收回主窗口」，会话回到标签栏。
- 跨窗口搬会话：把标签拖到**另一个 Causeway 窗口**上松手，会话就移过去（主窗口 ↔ 独立窗口、
  独立窗口之间都行）；移走最后一个会话的独立窗口会自己关掉。落点由系统光标位置判定，
  拖拽期间目标窗口会亮起「松开鼠标，放到这个窗口」的提示。
- 分组批量连接：主机窗格的分组右键可「打开全部连接」，一次连上该分组（含子分组）的所有主机，
  并放进同一个会话分组；「打开并开启命令同步」连上即进入同步状态。
- 命令：一次性非交互执行，展示 stdout/stderr、退出码、耗时、超时与截断标记。
- SFTP：目录浏览、上传、下载、新建目录、递归删除。
- 隧道：本地端口转发（`127.0.0.1:本地 -> 目标主机:端口`），每个连接独立 SSH 通道。
- 软件锁：**默认关闭**。设好解锁密码后可开启，支持「空闲 N 分钟自动加锁」（可设为不启用）
  与自定义快捷键立即加锁（默认 `Ctrl+Alt+L`，另有状态栏按钮与工具菜单入口）。
  锁定时整窗遮罩、键盘焦点不再进入界面，SSH 会话 / 隧道 / MCP 监听保持运行，解锁后原样继续；
  锁定期间 MCP 工具调用一并被拒。解锁密码只存加盐哈希进系统密钥环，不落盘。
- MCP 服务：内置 HTTP 服务（Streamable HTTP），默认 `http://127.0.0.1:39217/mcp`；
  可勾选「随 Causeway 启动时自动开放监听」，该开关持久化保存，下次启动按它拉起。
- 写操作审批：三档等级（所有命令均需审批 / 仅黑名单命令需审批 / 无需审批），
  支持全局 → 分组 → 主机三级配置，每级可「继承上级」或「单独配置」。
  设置页里等级是三选一卡片、分组/主机是可编辑的表格行（主机行点开即改），黑名单是 chip 列表；
  改动有「有未保存的改动」提示，`Ctrl+S` 保存或点「放弃改动」还原。

## 环境要求

| 平台 | 依赖 |
| --- | --- |
| 通用 | Rust 1.77+、Node 20+ |
| Windows | Windows 10 及以上（WebView2 运行时，Win11 自带）；MSVC 生成工具（含 Windows SDK），或 `stable-x86_64-pc-windows-gnu` + MinGW binutils/gcc |
| macOS | Xcode Command Line Tools |
| Linux | `libwebkit2gtk-4.1-dev`、`libssl-dev`、`libayatana-appindicator3-dev` |

## 构建

```powershell
cd app
npm install
.\scripts\fetch-openssl.ps1   # 仅 Windows、仅首次：准备 libssh2 用的 OpenSSL 静态库（不入库）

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
| `hosts.json` | 主机清单，**不含口令**；含每台主机的 MCP 权限（默认继承分组）与「是否记住口令」 |
| `known_hosts` | `host:port sha256:<hex>`，TOFU，不一致即拒绝 |
| `config.json` | 权限（全局等级 / 分组配置 / 黑名单）、超时、MCP 自启开关/端口/令牌 |
| `runtime.json` | 运行期注册信息（端口、令牌、PID） |
| `logs/causeway.log` | 运行日志 |

口令存于系统密钥环（服务名 `cn.causeway.desktop`），卸载应用不会自动清除。

> 配置迁移：旧版 `config.json` 里的 `writePolicy` 会在首次启动时自动改写为新结构——
> `confirm` → `askAll`、`allow` → `allowAll`、`deny` → `askAll`（从硬拒改为当场审批）；
> 缺少 `mcp.autoStart` 时沿用旧的 `mcp.enabled`，保持「上次在跑就自启」的老行为。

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

先打开「随 Causeway 启动时自动开放监听」（或当场点「启动」）并保存，再重启 opencode；
可用 `opencode mcp list` 确认连接成功。

> 会话兼容性：服务端返回 `Mcp-Session-Id`，但每个请求都是无状态的。客户端在程序重启后
> 沿用旧会话号也照常处理，并在响应头换发新会话号让客户端自愈。

## MCP 工具（24 个）

- 读取：`ssh_list_hosts`、`ssh_get_host`、`ssh_test_connection`、`ssh_list_sessions`、`ssh_sftp_list`、`ssh_sftp_read`、`ssh_tunnel_list`、`ssh_get_settings`、`ssh_list_snippets`、`ssh_list_history`
- 写入：`ssh_add_host`、`ssh_update_host`、`ssh_delete_host`、`ssh_connect`、`ssh_disconnect`、`ssh_exec`、`ssh_run_snippet`、`ssh_sftp_upload`、`ssh_sftp_download`、`ssh_sftp_write`、`ssh_sftp_mkdir`、`ssh_sftp_delete`、`ssh_tunnel_start`、`ssh_tunnel_stop`

写入类工具受审批等级约束，三档含义：

| 等级 | 行为 |
| --- | --- |
| `askAll` 所有命令均需审批 | 任何写操作都弹窗，120 秒未处理自动拒绝（默认） |
| `askBlacklist` 仅黑名单命令需审批 | `ssh_exec` 命中黑名单、`ssh_run_snippet` 解析后的命令命中黑名单、删除远端文件/目录、删除主机需审批，其余直接执行 |
| `allowAll` 无需审批 | 全部直接执行 |

粒度是**全局 → 分组 → 主机**，每一级可选「继承上级」或「单独配置」，判定取最近的一级
（主机 > 分组 > 全局）。黑名单按命令名做词匹配，能穿透 `sudo`、`bash -c`、`$( )` 等写法；
含空格的条目（如 `rm -rf /`）按子串匹配。`ssh_run_snippet` 只替换 `{{参数}}` 占位符，审批按替换后的最终命令判定。SFTP 写入、隧道、连接/断开在 `askBlacklist` 下不弹窗。

## 安全模型

- 口令只进系统密钥环；`hosts.json` 中仅保留 `hasPassword` 标志。
- 选「不记住用户名和密码」的主机不写密钥环，`hasPassword=false`，每次连接重新询问；
  本次运行内临时输入的口令只留在内存（`AppState.unlocked`），供该连接派生的
  SFTP / 命令 / 隧道复用，退出即失效。
- `known_hosts` 无法解析时拒绝连接（fail-closed）；主机密钥不匹配立即中止。
- MCP 仅监听 `127.0.0.1`，Bearer 令牌鉴权，拒绝非本机 `Origin`，不支持 SSE。
- 写操作默认「所有命令均需审批」；AI 无法通过 MCP 修改主机权限（`ssh_update_host` 不接收该字段）。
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
LICENSE                  MIT 许可证全文
THIRD-PARTY-NOTICES.md   第三方组件与许可证清单
licenses/                随分发需附带的许可证全文（Apache-2.0 / MPL-2.0 / BSD-3 / Zlib / Unicode）
app/
  package.json            Vite + Tauri CLI
  build.ps1               构建脚本（自动装配工具链）
  index.html              入口
  assets/                 图标源文件（appicon.png、causeway.ico）
  tools/                  图标生成脚本、假 SSH 服务器
  src/                    前端（TypeScript，原生 DOM + xterm.js）
    entry.ts              入口分流：主窗口 / 独立窗口（?detached=<label>）
    main.ts               应用外壳、菜单栏、标签工作区接线
    detached.ts           独立窗口外壳（只有标签栏 + 终端舞台）
    api.ts                Tauri 命令与事件封装
    workspace.ts          标签栏、分组、拖拽拆窗 / 收编
    sessions.ts           会话池与 xterm 实例（含输出回放）
    term-menu.ts          终端右键菜单；highlight-paint.ts 文本高亮的扫描与绘制
    views/                主机列表 / 编辑、终端、命令、SFTP、隧道、设置
  src-tauri/
    src/
      lib.rs              启动、状态注入、命令注册
      commands.rs         前端可调用的命令
      windows.rs          独立窗口：建窗、会话归属、拖回标签栏判定
      paths.rs model.rs store.rs secret.rs log.rs error.rs state.rs
      perm.rs             权限等级 / 三级继承 / 命令黑名单（含单测）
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

## 许可证

本项目以 [MIT 许可证](LICENSE) 发布，Copyright (c) 2026 WAY55。
第三方组件（xterm.js、libssh2、OpenSSL、Tauri、Rust/npm 依赖等）的署名与许可证见
[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)，需要随二进制分发附带的许可证全文收在
[`licenses/`](licenses/)。
