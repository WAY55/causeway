# 第三方组件与许可证声明

Causeway 自身以 **MIT** 许可证发布，全文见 [LICENSE](LICENSE)。

本项目在源码与二进制发行包中使用了下列第三方组件，各组件的版权归其各自作者所有，
并按下列许可证授权使用。较长或需要随分发附带全文的许可证，文本收录在 [`licenses/`](licenses/) 目录。

清单对应版本：Causeway 1.0.3。升级依赖后请按文末「维护方式」重新核对。

## 1. 随安装包分发的组件

### 1.1 前端运行时（npm 依赖）

| 组件 | 版本 | 许可证 | 用途 |
| --- | --- | --- | --- |
| [@xterm/xterm](https://github.com/xtermjs/xterm.js) | 5.5.0 | MIT | 终端渲染 |
| [@xterm/addon-fit](https://github.com/xtermjs/xterm.js) | 0.10.0 | MIT | 终端尺寸自适应 |
| [@xterm/addon-search](https://github.com/xtermjs/xterm.js) | 0.15.0 | MIT | 终端内查找 |
| [zmodem.js](https://github.com/FGasper/zmodemjs) | 0.1.10 | Apache-2.0 | ZMODEM 文件传输 |
| [@tauri-apps/api](https://github.com/tauri-apps/tauri) | 2.12.4 | Apache-2.0 OR MIT | 前端调用后端命令/事件 |
| [@tauri-apps/plugin-dialog](https://github.com/tauri-apps/plugins-workspace) | 2.8.3 | MIT OR Apache-2.0 | 系统文件对话框 |

### 1.2 静态链接的原生库

这三个库的二进制会进入 `causeway.exe`，分发时同样需要附带其许可证声明。

| 库 | 版本 | 许可证 | 说明 |
| --- | --- | --- | --- |
| [libssh2](https://www.libssh2.org/) | 1.11.1 | BSD-3-Clause | SSH 协议实现，由 `libssh2-sys` 编译进产物 |
| [OpenSSL](https://www.openssl.org/) | 3.6.5 | Apache-2.0 | Windows 上的 libssh2 加密后端，`app/vendor/openssl` 下的静态库 |
| [zlib](https://zlib.net/) | 1.3.2 | Zlib | libssh2 的压缩依赖，由 `libz-sys` 提供 |

### 1.3 Rust 直接依赖

| crate | 版本 | 许可证 |
| --- | --- | --- |
| tauri | 2.12.4 | Apache-2.0 OR MIT |
| tauri-build | 2.7.3 | Apache-2.0 OR MIT |
| tauri-plugin-dialog | 2.8.3 | Apache-2.0 OR MIT |
| serde | 1.0.229 | MIT OR Apache-2.0 |
| serde_json | 1.0.154 | MIT OR Apache-2.0 |
| tokio | 1.54.0 | MIT |
| ssh2 | 0.9.6 | MIT OR Apache-2.0 |
| libssh2-sys | 0.3.3 | MIT OR Apache-2.0 |
| axum | 0.7.9 | MIT |
| uuid | 1.28.0 | Apache-2.0 OR MIT |
| chrono | 0.4.45 | MIT OR Apache-2.0 |
| dirs | 5.0.1 | MIT OR Apache-2.0 |
| keyring | 2.3.3 | MIT OR Apache-2.0 |
| sha2 | 0.10.9 | MIT OR Apache-2.0 |
| hex | 0.4.3 | MIT OR Apache-2.0 |
| base64 | 0.22.1 | MIT OR Apache-2.0 |
| rand | 0.8.8 | MIT OR Apache-2.0 |
| windows-sys | 0.61.2 | MIT OR Apache-2.0 |

## 2. 传递依赖

`app/src-tauri/Cargo.lock` 共解析出 **546** 个条目（含本项目自身 `causeway` 与仅在
macOS / Linux / Android 下生效的条件依赖）。逐一核查后：

- **不含 GPL / LGPL / AGPL 组件**，因此不构成本项目以 MIT 发布的障碍。
- 绝大多数为 `MIT OR Apache-2.0` 双许可。
- 需要单独保留声明的是以下几类。

### 2.1 MPL-2.0（文件级 copyleft）

| crate | 版本 | 来源 |
| --- | --- | --- |
| cssparser | 0.37.0 | Tauri 的 HTML/CSS 处理链 |
| cssparser-macros | 0.7.1 | 同上 |
| selectors | 0.38.0 | 同上 |
| dtoa-short | 0.3.5 | 同上 |
| option-ext | 0.2.0 | 路径扩展工具 |

MPL-2.0 的义务限定在「被修改的文件」上。本项目以**未经修改**的 crate 形式链接它们，
因此不需要开放 Causeway 自身的源码；但分发时须附带 [MPL-2.0 全文](licenses/MPL-2.0.txt)。
对应源码可从 [crates.io](https://crates.io/) 按上表版本获取。

### 2.2 BSD-3-Clause

| crate | 版权人 |
| --- | --- |
| brotli、brotli-decompressor、alloc-no-stdlib、alloc-stdlib | Copyright (c) 2016 Dropbox, Inc. |
| subtle | Copyright (c) 2016-2024 Isis Agora Lovecruft, Henry de Valence |
| matchit | Copyright (c) 2022 Ibraheem Ahmed；其中源自 httprouter 的部分为 Copyright (c) 2013 Julien Schmidt |

全文见 [licenses/BSD-3-Clause.txt](licenses/BSD-3-Clause.txt)。

### 2.3 Zlib

| crate | 版权人 |
| --- | --- |
| foldhash | Copyright (c) 2024 Orson Peters |
| zlib-rs | Copyright (c) Trifecta Tech Foundation |

全文见 [licenses/Zlib.txt](licenses/Zlib.txt)。

### 2.4 Unicode-3.0

ICU4X 系列 crate（`icu_*`、`litemap`、`potential_utf`、`tinystr`、`writeable`、`yoke`、
`zerofrom`、`zerotrie`、`zerovec` 及其 `*-derive` 派生 crate）由 `url` / `idna` 引入，
许可证为 Unicode-3.0，版权归 Unicode, Inc.。全文见
[licenses/Unicode-3.0.txt](licenses/Unicode-3.0.txt)。

## 3. 仅构建期使用（不进入发行包）

| 组件 | 版本 | 许可证 |
| --- | --- | --- |
| TypeScript | 5.9.3 | Apache-2.0 |
| Vite | 5.4.21 | MIT |
| @tauri-apps/cli | 2.12.4 | Apache-2.0 OR MIT |
| Rust 工具链、NSIS、MinGW-w64 / MSYS2（含 OpenSSL 静态库来源） | — | 各自上游许可证 |

## 4. 使用但不再分发的运行时

- **WebView2 Runtime**：Windows 上的界面宿主，由 Microsoft 随系统提供或单独安装，
  本项目不再分发包内。使用条款见 Microsoft 相关文档。
- **系统密钥环**（Windows Credential Manager / macOS Keychain / Secret Service）：
  由操作系统提供，口令不出本机。

## 分发注意

MIT 要求在软件的「所有副本或实质性部分」中保留版权与许可声明，因此**打包分发时需把
`LICENSE` 与 `THIRD-PARTY-NOTICES.md`（以及 `licenses/` 目录）一并带上**。目前 NSIS 安装包
尚未自动包含这几个文件，发布前请手工随包附上；如需让安装包自动带上，可在
`app/src-tauri/tauri.conf.json` 的 `bundle.resources` 中登记上述路径。

## 维护方式

升级依赖后需要同步更新本文件。常用核对命令：

```bash
# Rust：查看直接依赖与整棵树的许可证
cd app/src-tauri
cargo tree -e normal --depth 1
cargo metadata --format-version 1 --no-deps >/dev/null   # 确认清单可解析

# npm：查看运行时依赖的版本与 license 字段
cd app
node -e "const p=require('./package-lock.json').packages;for(const k in p){if(!k.includes('node_modules/'))continue;const v=p[k];if(v.dev)continue;console.log(k.replace('node_modules/',''),v.version,v.license||'-')}"
```

> 本声明仅为满足许可证的署名与告知义务，不构成法律意见；如需对外商业分发，
> 建议由法务复核 `licenses/` 下的文本与实际链接方式是否匹配。
