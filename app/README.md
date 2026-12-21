# Causeway（Tauri 版）

跨平台 SSH 工作台：主机管理、终端、一次性命令、SFTP、本地端口转发，内置本地 MCP 服务供 AI 客户端调用。
终端里远端执行 `rz` / `sz` 会弹出本地文件选择框（ZMODEM 文件传输）。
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
    main.ts               外壳：顶栏、状态栏、快捷键、主题与 MCP 弹窗
    prefs.ts              界面状态（主题 / 窗格显隐停靠 / 尺寸），持久化到 ui.json
    layout.ts             窗格布局引擎：停靠、拖拽分隔条、布局预设
    theme.ts              四套配色主题、终端 ANSI 色板与终端能力检测
    sessions.ts           多会话与终端池（每会话一个常驻 xterm 实例）
    zmodem.ts             终端 rz / sz：探测握手、文件框、进度与背压
    lock.ts               软件锁：锁屏遮罩、空闲计时、加锁快捷键
    workspace.ts          标签栏与内容区（浏览器式会话标签 + 工具页）
    panes/                主机 / 历史命令 / 常用命令三类窗格
    stores/               历史命令与常用命令的前端数据层
    views/                命令 / SFTP / 隧道 / 设置 / 主机编辑 / 主机导入导出
    dev-mock.ts           浏览器里 `npm run dev` 预览用的假后端（不参与打包）
  docs/
    ui-workspace.md       界面排版、主题与多会话设计说明
  src-tauri/
    src/
      lib.rs              启动、状态注入、命令注册
      commands.rs         前端可调用的 69 个命令
      paths.rs model.rs store.rs secret.rs log.rs error.rs state.rs
      perm.rs             权限等级 / 三级继承 / 命令黑名单（纯函数，带单测）
      lock.rs             解锁口令的加盐迭代哈希、校验与失败冷却（纯函数，带单测）
      export.rs           主机导出：快照 JSON（默认不含口令/私钥，可选明文）（纯函数，带单测）
      keys.rs             导入带进来的私钥落盘（keys/<id>.pem，Unix 0600）
      import.rs           主机导入：格式校验 / 冲突处理 / 预览（纯函数，带单测）
      autostart.rs        开机自启：写系统登录项（Run 键 / LaunchAgent / autostart）
      session.rs          会话状态机（connecting / open / closed）与广播
      zmodem.rs           rz / sz 的本地文件分块读写（句柄表 + 同名去重）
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

## 界面排版与主题

工作区是「顶栏菜单栏 + 左停靠区 + 舞台 + 右停靠区」，舞台内部再挂一个底部停靠区。
窗格的显隐、布局预设与配色主题统一收在「查看」菜单里（WindTerm 式菜单栏），
左侧不再有图标栏；`Ctrl+Shift+B / J / K / M` 等快捷键（可在「工具 → 键盘快捷键」里改绑）与菜单项是同一套动作。
主机、历史命令、常用命令三类窗格都可以隐藏/显示、换停靠位（左 / 右 / 底部标签 / 浮动窗格）、
拖拽分隔条改尺寸，组合、顺序、折叠状态与浮动位置写入 `ui.json`，下次启动原样恢复。

窗格的排版可以完全用鼠标重塑：拖动标题条换位置或排序，拖出面板变成浮动窗格；
侧栏同区多个窗格可以同时展开，高度按「记忆比例 + 均分剩余」分配，窗格之间的分隔条
拖动即可调高、抬手写回 `ui.json`，折叠/展开带 0.16s 过渡；底部面板多个窗格变成标签页；
窗格头的停靠按钮会弹出四个可直接点选的位置，而不是按顺序循环。

四套配色主题（午夜 / 暮色 / 日光 / 薄雾）加「跟随系统」，切换时界面令牌与已打开的
终端配色一起更新。终端色板按会话的 TERM 分档：256 色终端额外套一层按底色校正过对比度的
16–255 扩展板，16 色终端只用主题的基础色板，认不出的终端退回中性安全配色（详见
`docs/ui-workspace.md` 4.3）。多会话方面，会话 id 与主机 id 解耦，同一主机可并存多个连接，
每个会话独立线程 + 独立 SSH 连接并行收输出；会话不进侧栏，而是像浏览器那样
在每个标签里常驻（标签多时收缩、溢出可滚动），左侧「主机」窗格只负责新建连接。

终端本体（P0）已补齐日常高频动作：

- `Ctrl+K` 命令面板：一个输入框搜标签 / 主机 / 历史命令 / 常用命令，命令只填入终端不自动执行
  （终端内纯 `Ctrl+字母` 属于远端输入，终端聚焦时请从顶栏菜单打开）；
- `Ctrl+Shift+F`（或终端右键「查找」）终端内查找：高亮全部命中、显示 `3/12`，`Enter`/`Shift+Enter` 跳转，
  条上还有「查找全部」与正则 / 区分大小写 / 全词三个开关，`Esc` 清除；
- 终端右键菜单：复制 / 复制命令 / 粘贴 / 粘贴选中文本 / 全选 / 查找 / 转到上一条·下一条命令 /
  标记颜色（同文本全终端同步高亮）/ 高亮文本管理 / 清空高亮 / 清屏 / 全部清除；
  常用几项另有终端内快捷键（`Shift+Del` 复制、`Shift+Ins` 粘贴、`Ctrl+Shift+X` 粘贴选区、
  `Ctrl+Shift+A` 全选、`Ctrl+Shift+L` 清屏、`Ctrl+Shift+←/→` 跳命令），菜单右侧写着同一份提示；
- 「工具 → 键盘快捷键」列出完整动作表：点击组合键即可录制新值、即时生效并写入 `ui.json.shortcuts`，
  支持单项/全部恢复默认；终端相关动作不支持纯 `Ctrl+字母`（会与远端输入冲突）；
- `Ctrl+=` / `Ctrl+-` / `Ctrl+0`：字号 9–24px 全局缩放，写进 `ui.json` 记住；
- 标签内分屏（`Ctrl+Shift+D` 左右 / `Ctrl+Shift+E` 上下）：两屏是两条独立 SSH 会话，
  标题显示 `· 1/2`，关掉一屏另一屏自动占满；
- 多行粘贴先确认（可「本次会话不再提示」），拦住「一口气执行 20 条 SQL」。

细节见 [`docs/ui-workspace.md`](docs/ui-workspace.md)；右键菜单与高亮的取舍见
[`docs/product/terminal-context-menu.md`](docs/product/terminal-context-menu.md)。

## 开发期浏览器预览

`npm run dev` 后直接打开 <http://localhost:1420> 即可调界面：
不在 Tauri 里运行时会加载 `src/dev-mock.ts`（假主机、假终端回显、内存态存储），
窗格布局、主题切换、多会话状态机全部可交互。打包进 Tauri 时该模块不会加载。

## 线程模型

libssh2 会话不可跨线程共享，因此每个能力（终端 / 命令 / SFTP / 隧道）各持独立 SSH 会话：

- 终端：**每个会话**一个线程，循环「非阻塞读 → 派发 Tauri 事件 → 消费输入命令」；
  同一主机多开就是多套线程 + 多套连接，互不影响；窗口满时写不完的输入留在
  `outbox` 里下一轮续写（`shell_pending` 暴露队列深度，ZMODEM 上传据此做背压）
- 命令：每次调用在阻塞线程池中建连、执行、断开
- SFTP：常驻线程 + mpsc 请求队列，同一主机的多次操作复用一条连接
- 隧道：监听线程 + 每条入站连接独立会话，故障隔离

前端通过 `ssh:data` / `ssh:closed` 接收终端流（数据以 base64 传输，避免 UTF-8 跨分片截断），
通过 `session:status` 接收会话状态机变化（`connecting` / `open` / `closed` + 断开原因）。

## 构建

前置：

| 平台 | 依赖 |
| --- | --- |
| 通用 | Rust 1.77+、Node 20+ |
| Windows | Windows 10 及以上（WebView2 运行时，Win11 自带）；MSVC 生成工具（含 Windows SDK）或 `stable-x86_64-pc-windows-gnu` + MinGW |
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

**Windows 首次构建前先准备 OpenSSL 静态库**（libssh2 要用 OpenSSL 后端，否则连不上
OpenSSH 9.9+ 的默认配置，原因见下文「Windows 上的加密后端」）：

```powershell
cd app
.\scripts\fetch-openssl.ps1      # 产物放 app/vendor/openssl（不入库）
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

- Windows `src-tauri/target/x86_64-pc-windows-gnu/release/causeway.exe`（5.6 MB）
- Windows 同目录 `WebView2Loader.dll`（157 KB，**必须与 exe 一起分发**）
- Windows `.../release/bundle/nsis/Causeway_1.0.1_x64-setup.exe`（1.7 MB，当前用户安装，免 UAC）
- macOS `bundle/dmg/Causeway_1.0.1_x64.dmg`
- Linux `bundle/appimage/*.AppImage`、`bundle/deb/*.deb`

判断一个 exe 是否可分发：内嵌资源后体积比 dev 构建大约 70 KB；启动后不应出现任何到
`localhost:1420` 的连接。

#### Windows 上的加密后端：改用 OpenSSL

**一句话：Windows 构建必须让 libssh2 走 OpenSSL，不能用默认的 CNG。**

libssh2-sys 在 Windows 上默认定义 `LIBSSH2_WINCNG`，改用系统 CNG 后端。这个后端：

- 不支持 ed25519（`LIBSSH2_ED25519 0`）→ 没有 `curve25519-sha256` 密钥交换，
  也用不了 `ssh-ed25519` 主机密钥 / 用户密钥；
- ECDSA 默认关闭（要额外 `-DLIBSSH2_ECDSA_WINCNG` 才开，且只到 Win10 的 BCrypt KDF）；
- 结果只剩 `diffie-hellman-*`，而 OpenSSH 9.9 起默认 KEX 列表里已经没有有限域 DH。

于是连接现代服务器会直接失败：

```
SSH 握手失败: [Session(-5)] Unable to exchange encryption keys
```

所以 `src-tauri/Cargo.toml` 给 Windows 打开了 `libssh2-sys` 的 `openssl-on-win32`：

```toml
[target.'cfg(windows)'.dependencies]
libssh2-sys = { version = "0.3", features = ["openssl-on-win32"] }
```

换成 OpenSSL 后端后，算法覆盖与 OpenSSH 客户端基本一致：

| 类别 | 支持 |
| --- | --- |
| KEX | curve25519-sha256(@libssh.org)、ecdh-sha2-nistp256/384/521、dh-gex-sha256、dh-group14/16/18 |
| 主机密钥 | ssh-ed25519、ecdsa-sha2-nistp*、rsa-sha2-256/512、ssh-rsa |
| 会话加密 | chacha20-poly1305、aes128/256-gcm、aes128/192/256-ctr、3des |
| MAC | hmac-sha2-256/512(-etm)、hmac-sha1(-etm) |

实测（OpenSSH 10.2 服务器）：协商到 `curve25519-sha256` + `ecdsa-sha2-nistp256` +
`chacha20-poly1305@openssh.com`。

OpenSSL 用 **mingw-w64 静态库**，不额外分发 DLL。首次拉代码后跑一次（产物在
`app/vendor/openssl`，13 MB，**不入库**）：

```powershell
cd app
.\scripts\fetch-openssl.ps1          # 默认取 3.6.5-1；-Version latest 取最新
```

`app/.cargo/config.toml` 用相对路径指向它，所以 `app/`、`src-tauri/` 两种构建目录都能命中：

```toml
[env]
OPENSSL_DIR = { value = "vendor/openssl", relative = true }
OPENSSL_STATIC = "1"
```

已经装了自己的 OpenSSL（或换了机器）时，直接设环境变量 `OPENSSL_DIR` 覆盖即可。
切换后端后要重建 libssh2：`cargo clean -p libssh2-sys`。

> `mlkem768x25519` / `sntrup761x25519` 这类后量子混合 KEX 仍不支持——libssh2 1.11 没有实现，
> 需要等上游或换成纯 Rust 的 russh。它们只是 OpenSSH 的**首选**，服务端同时也提供
> curve25519，因此不影响连接。

#### 分发注意：exe 不能单独拷走

MinGW（`x86_64-pc-windows-gnu`）构建下 WebView2 加载器是**动态链接**的，`causeway.exe`
必须和同目录的 `WebView2Loader.dll` 放在一起。只拷 exe 到别处双击，Windows 会弹
「由于找不到 WebView2Loader.dll，无法继续执行代码」的系统错误框，进程停在硬错误等待上
（`CPU=0`、只加载 26 个模块），既不建窗口也不写日志——很容易被误判成「启动即崩溃」。

`dist/` 目录因此固定为三件套：

```
dist/causeway.exe                    便携版主程序
dist/WebView2Loader.dll              必须同目录
dist/Causeway_1.0.1_x64-setup.exe    安装包（内部已包含上述两者）
```

安装包会自动把 DLL 一起装进安装目录（`nsis/x64/installer.nsi` 里的
`File /a "/oname=WebView2Loader.dll"`），所以走安装包的用户不受影响。

静默安装时 `/S` 会跳过目录选择页，此时 NSIS 的相对 `InstallDir` 会解析到当前盘根
（例如 `D:\Causeway`）；需要指定位置就显式传 `/D`，交互式安装则正常落到
`%LOCALAPPDATA%\Causeway`：

```powershell
Start-Process .\Causeway_1.0.1_x64-setup.exe -ArgumentList "/S","/D=$env:LOCALAPPDATA\Causeway" -Wait
```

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

## 跨平台构建（GitHub Actions）

Windows 上**无法**产出 Linux 和 macOS 的安装包：Tauri 的打包器要调用宿主平台的原生工具
（`dpkg-deb`、`appimagetool`、`codesign`、`hdiutil`），Linux 目标还要在链接期找到
`webkit2gtk` / `gtk` 的开发库。所以三平台的包由 `.github/workflows/release.yml` 在
各自的 runner 上构建：

| Runner | 产物 | 要点 |
| --- | --- | --- |
| `windows-latest` | `*-setup.exe`（NSIS） | `x86_64-pc-windows-gnu`；MSYS2 只出 gcc 与 lld，OpenSSL 用 `scripts/fetch-openssl.ps1` 的 `vendor/openssl`，链接 `-fuse-ld=lld` |
| `ubuntu-22.04` | `.deb`、`.AppImage` | 用 22.04 而非 latest，产物才兼容 Debian 12 / Ubuntu 22.04 的 glibc |
| `macos-15` / `macos-15-intel` | `.dmg`（arm64 / x64） | 两个原生 runner 各编各的架构，不做交叉；`macos-15` 排队 15 分钟会被取消，重跑即可 |

触发：推 tag（`1.0.4`，不带 v）→ 三平台并行 → 自动建 Release 并附安装包；
手动 `workflow_dispatch` 只构建、留 artifact，不发版。tag 要和
`src-tauri/tauri.conf.json` 的 `version` 一致。

Linux / macOS 侧的 OpenSSL 走 **vendored 静态编译**（`Cargo.toml` 里
`cfg(unix)` 的 `openssl` 依赖只为打开 `openssl-sys/vendored` 的 feature 合并），
产物因此不依赖用户的 `libssl.so` 或 Homebrew 的 openssl —— 代价是这两个平台
每次多编 3～5 分钟 OpenSSL。

macOS 包**必须**打 ad-hoc 签名（CI 里 `APPLE_SIGNING_IDENTITY=-`）：不打的话从网上
下载的 `.app` 会被 macOS 直接判「已损坏，无法打开」（1.0.4 首版就栽在这）。
打完是「无法验证开发者」，用户到「隐私与安全性」点「仍要打开」即可；CI 会挂载 dmg 跑
`codesign --verify --deep --strict` 校验，签名不合法直接失败。
要正式分发就配 `APPLE_CERTIFICATE` / `APPLE_ID` / `APPLE_PASSWORD` 等 secrets 换真证书 + 公证。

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
| `config.json` | MCP 权限（全局等级 / 分组配置 / 黑名单）、超时、MCP 自启开关/端口/令牌 |
| `ui.json` | 界面状态：主题、窗格显隐与停靠位、各区尺寸、是否记录终端输入 |
| `history.json` | 历史命令，最新 500 条（终端 / 执行页 / 常用命令三个来源） |
| `snippets.json` | 常用命令片段与使用计数 |
| `runtime.json` | 运行期注册信息 |
| `logs/causeway.log` | 运行日志 |

口令存放于系统密钥环（服务名 `cn.causeway.desktop`，账户名为主机 id），卸载应用不会自动清除。
主机上勾掉「记住用户名和密码」时不会写密钥环，并会删掉已存的旧口令，改为每次连接重新询问；
这种情况下口令只在该次运行的内存里留一份，供同一条连接派生的 SFTP / 命令 / 隧道复用。

从旧版迁移：把 `%APPDATA%\ssh-mcp\hosts.json` 复制为 `%APPDATA%\Causeway\hosts.json`，
旧文件中的 `dpapi:` 密文无法在新版解密，需要重新输入一次口令。

## 开机自启

设置页「启动」面板里一个开关，出厂关闭。开关状态**不写 `config.json`**：唯一事实来源是系统里的登录项。
用户可能在系统侧直接关掉（Windows 任务管理器的「启动」、macOS 的登录项），
读配置文件只会拿到一份过期的 `true`，所以每次打开设置页都重新读系统。

| 平台 | 写入位置 |
| --- | --- |
| Windows | `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`，值名 `Causeway`，内容为带引号的 exe 绝对路径 |
| macOS | `~/Library/LaunchAgents/cn.causeway.desktop.plist`（`RunAtLoad`） |
| Linux | `$XDG_CONFIG_HOME/autostart/cn.causeway.desktop`，缺省 `~/.config` |

判定「已开启」要求登记项里的路径与当前 exe 一致（Windows 上忽略大小写、`/` 与 `\` 等价，
并忽略 `\\?\` 长路径前缀）。搬过目录或换过版本的旧登记会显示成「未开启 + 路径指向别处」，
把开关重新打开即改写成当前路径。只登记程序本体、不带参数；安装包卸载时不会清理这条登录项。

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

Claude Code / Codex / OpenClaw / dsh / Hermes / WorkBuddy / Cursor / Cline / Continue / Windsurf / VS Code / Zed
等客户端的完整配置样例、字段含义与格式差异见 [`docs/mcp-clients.md`](docs/mcp-clients.md)；
该文档另有 stdio 桥接与 SSE 代理两种连接方式的命令、参数与取舍。

写操作的审批等级有三档，按「全局 → 分组 → 主机」三级继承，每级可选「继承上级」或「单独配置」：

| 等级 | 行为 |
| --- | --- |
| `askAll` 所有命令均需审批 | 任何写操作都弹窗，120 秒未响应自动拒绝（默认） |
| `askBlacklist` 仅黑名单命令需审批 | `ssh_exec` 命中黑名单、删除远端文件/目录、删除主机需审批，其余直接执行 |
| `allowAll` 无需审批 | 全部直接执行 |

判定取最近的一级：主机「单独配置」> 分组「单独配置」> 全局。黑名单条目只写命令名时按词匹配
（可穿透 `sudo`、`bash -c`、`$( )`），含空格则按子串匹配；匹配偏保守，宁可多问一次。
AI 无法通过 MCP 改权限：`ssh_update_host` 不接收权限字段，判定用的是改前的主机权限。

## 状态说明

Windows 端已完整验证（2026-10-21 首次，2026-10-22 界面改版后增量复验）：

| 环节 | 结果 |
| --- | --- |
| `npx tsc --noEmit` | 通过，无错误 |
| `vite build` | 通过（gzip 97 KB） |
| `cargo check` | 通过，仅 4 个历史遗留 dead_code 警告 |
| `npx tauri build --target x86_64-pc-windows-gnu --no-bundle` | 通过，前端 1.7s + Rust release 58s |
| 界面 | 4 套主题、窗格显隐/换停靠位/拖拽尺寸、布局预设、刷新后恢复，已用无头浏览器逐项截图核对 |
| 运行 | 进程存活、WebView2 加载、无 `localhost:1420` 连接、`%APPDATA%\Causeway` 正常生成 |
| 打包 | NSIS 安装程序 1.7 MB（1.0.1），内部含 `WebView2Loader.dll` |
| 安装版实机 | 静默安装 → 启动 → 窗口标题 `Causeway`（1296×859）→ 三栏布局、会话/历史/常用命令窗格、状态栏渲染正确，截图见 `docs/screenshots/packaged-installed.png` |
| 便携版实机 | `dist/` 三件套拷贝后直接运行，界面与安装版一致（`docs/screenshots/packaged-portable.png`） |

界面的交互验证借助 `npm run dev` + 浏览器预览完成（假后端），
真实 SSH 的多会话并行仍需在真机上手工确认一次。

> 抓图提示：WebView2 的画面既不能被 `PrintWindow` 抓到，也不进 `Graphics.CopyFromScreen`
> 的常规回读；在受限执行环境（如工具沙箱）里截出来是全黑/全白的空窗，容易被误判为
> 「界面没渲染」。核验渲染要在普通桌面会话中整屏截图。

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
| 拷到别处的 exe 双击后无窗口、无日志、无 `runtime.json`，进程却一直不退出 | GNU 构建的 exe 动态依赖同目录 `WebView2Loader.dll`，缺失时停在 csrss 硬错误对话框上等待 | exe 与 DLL 一起分发；安装包已自动处理 |
| 连接新服务器失败：`SSH 握手失败: [Session(-5)] Unable to exchange encryption keys` | libssh2 在 Windows 上默认用 CNG 后端：没有 curve25519/ed25519，ECDSA 也默认关闭，只提供 `diffie-hellman-*`；OpenSSH 9.9+ 默认已不再提供有限域 DH | 给 libssh2-sys 开 `openssl-on-win32`（见上文「加密后端」），先跑 `scripts/fetch-openssl.ps1` 准备 OpenSSL，再 `cargo clean -p libssh2-sys` 重建 |
| 升级后老主机报「主机密钥与记录不一致」 | 换了加密后端，协商到的主机密钥类型可能从 RSA 变成 ECDSA/Ed25519，`known_hosts` 里的旧指纹对不上 | 确认服务器身份后删掉 `%APPDATA%\Causeway\known_hosts` 里该主机的行；同机多类型指纹现在允许并存 |
| 窗口开了、标题正常，但内容区全白，日志里一条错误也没有 | WebView2 的 `--type=renderer` 子进程没起来：企业安全软件注入 / 代码完整性（CIG）策略 / AppContainer 被拦。主进程与 WebView 创建都不报错，所以静默白屏 | 自本版起有兜底：加载 15 秒未就绪就写一条 `ERROR` 日志，并用原生 `MessageBoxW` 提示（不经过 WebView 与 Tauri，卡在建窗口阶段也能弹），可一键「兼容模式重启」（`--no-sandbox`，只重启一次）。也可手动设 `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--no-sandbox`。排查时看进程树里有没有 `msedgewebview2.exe --type=renderer` |
