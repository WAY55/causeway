# PRD P0-1：导入向导（ssh config / PuTTY / Causeway 导出件）

| 项 | 值 |
| --- | --- |
| 状态 | 待开发 |
| 优先级 | P0 |
| 成本 | M（≤ 1 周） |
| 依赖 | 无；与 P1-5 有弱依赖（ProxyJump） |
| 现有实现 | `src-tauri/src/import.rs`（仅认 `causeway.hosts` v1/v2）、`src/views/host-import.ts` |

---

## 1. 问题

一个用着 PuTTY / 终端手写 `~/.ssh/config` 的人装好 Causeway，第一屏是空的主机列表。
`hosts-pane.ts` 的空态只有一个「新建主机」按钮——他要么手抄 10–100 台主机，要么卸载。

现有导入能力只认自己导出的 `causeway.hosts`，**对"还没有 Causeway"的用户完全无用**，
而这类用户恰好是全部新增用户。这是留存漏斗最上游的一道闸。

代价：首装到首次连接成功的路径上，多了一段"必须手工劳动"的陡坡，
用户在到达产品真正差异点（审批、MCP、文件窗格）之前就流失了。

---

## 2. 目标

| 用户目标 | 衡量方式 |
| --- | --- |
| 从现有工具把主机搬过来，不用手抄 | 导入成功率 ≥ 90%（选择文件后能到达"已导入"） |
| 一次看懂要导入什么、哪些有问题 | 预览页停留 < 60s 即可完成勾选 |
| 导入后能直接连上 | 导入后 5 分钟内发起首次连接的比例 ≥ 60% |

| 业务目标 | 衡量方式 |
| --- | --- |
| 缩短首装到首连时长 | 中位数从当前（未知）降到 < 5 分钟 |
| 提升"首装留存" | 首装 7 日内打开 ≥ 2 次的用户占比 +10pt（需先有本地统计） |

---

## 3. 非目标

| 不做 | 原因 |
| --- | --- |
| 直接读 PuTTY 注册表（v1 只接受导出的 `.reg`） | 需处理权限、WOW64 重定向、杀软拦截，收益不如"导出再导入" |
| 解析 `Match`、`LocalForward`、`ProxyCommand` 为可执行配置 | 语义组合爆炸；v1 只识别并**警告**，不实现 |
| 导入 `known_hosts` / 证书 / agent 转发 | 安全语义不同，另立需求 |
| 增量同步（"以后 ssh config 改了自动导入"） | 会变成隐式后台任务，用户不可预期 |
| 导入其他客户端专有格式（MobaXterm/Xshell/SecureCRT） | 格式无公开规范，v1 先做两个最通用的；按数据决定是否补 |

---

## 4. 用户故事

1. 作为**从 PuTTY 迁过来的运维**，我想一次性把导出的 `.reg` 里所有 SSH 会话变成 Causeway 主机，
   以便不用重配 30 台的地址和用户名。
2. 作为**手写 ssh config 的后端**，我想让 Causeway 读我的 `~/.ssh/config`，
   保留 Host 别名做主机名，以便我认得出来哪台是哪台。
3. 作为**已经用过旧版导出的用户**，我想继续用原来的 `causeway.hosts` 文件，
   以便在新机器上恢复（这条已实现，本次只是并进同一入口）。
4. 作为**谨慎的用户**，我想在写入前看到"能导入 12 台 / 跳过 3 台 / 2 条有警告"，
   并且能逐条取消勾选，以便我不把测试机也导进来。
5. 作为**用跳板机的用户**，我想看到"这条需要跳板机，暂不支持"的明确说明，
   而不是导进去之后连接时才莫名失败。
6. 作为**重复导入的人**，我想让重复主机默认不勾选，以便我不用自己比对。

**边界故事**

7. 作为用户，当我选的 `ssh config` 有 `Include` 循环时，我期望它停下来告诉我"第 3 层 include 有环"，
   而不是卡死或导入重复项。
8. 作为用户，当文件里某一行格式坏掉时，我期望"其余 40 条照常导入，坏的 2 条列出来"。
9. 作为用户，当导入会导致主机数超过 500 台时，我期望先被问一次，而不是默默写爆。

---

## 5. 需求

### 5.1 Must-have

| # | 需求 | 说明 |
| --- | --- | --- |
| M1 | 统一入口「导入主机」 | 主机窗格工具行、空态卡片、菜单「会话 > 导入主机…」三处同一弹窗 |
| M2 | 来源选择 | 三选一：Causeway 导出件（默认）/ SSH config / PuTTY 会话（.reg） |
| M3 | SSH config 解析子集 | `Host`（含多别名）、`HostName`、`Port`、`User`、`IdentityFile`、`ProxyJump`、`Include`（递归 ≤ 5 层，环检测）、`Host *` 作为默认值块 |
| M4 | PuTTY .reg 解析 | 按 **UTF-16LE** 读；取 `HKCU\Software\SimonTatham\PuTTY\Sessions\<名>` 与 `HKLM` 同名键；字段 `HostName`/`PortNumber`/`UserName`/`PublicKeyFile`/`Protocol`；`Protocol` 非 `ssh` 的跳过并计数 |
| M5 | 统一预览 | 复用 `import.rs::Preview`，新增 `source`、`warnings[]`、`needsJump`；展示 可导入 / 重复 / 损坏 / 含敏感项 四类计数 |
| M6 | 逐条勾选 | 默认选中"可导入且非重复、无阻断警告"的条目；阻断项不可勾选并给出原因 |
| M7 | 冲突处理 | 沿用现有三模式：跳过 / 覆盖 / 另存副本（`ConflictMode`） |
| M8 | 敏感项透传 | 复用现有：导入件里的明文口令进密钥环、私钥落 `keys/<id>.pem`；`causeway.hosts` v1 的哈希只标"含口令哈希"，不还原 |
| M9 | 结果报告 | 导入后一页：成功 N / 跳过 M / 失败 K（带原因）、口令落点统计 `Keyring/Memory/Failed` |
| M10 | 大文件与大批量 | 文件 ≤ 8 MB；条目 > 200 时分页（每页 50）；> 500 条需二次确认 |

### 5.2 Should-have

| # | 需求 | 说明 |
| --- | --- | --- |
| S1 | 一键定位常见路径 | Windows `%USERPROFILE%\.ssh\config`、mac/Linux `~/.ssh/config`，存在则显示"使用这个文件" |
| S2 | 去重预判 | `host + port + username` 相同即视为重复，无需等用户选冲突模式才知道 |
| S3 | 保留来源线索 | 主机 `note` 追加 `来自 ssh config: <alias>`（可关），方便日后核对 |
| S4 | 导入后可立即试连 | 报告页提供"测试第一台连接"，复用 `test_host` |

### 5.3 Won't（本版不做）

- 写回 `~/.ssh/config`（导出到该格式）。
- 从 .reg 里读 PuTTY 的私钥路径并自动复制（`PublicKeyFile` 只作为 `privateKeyPath` 字符串引用，文件不存在则警告）。
- 导入分组层级：ssh config 无分组概念，PuTTY 也无；v1 全部进"未分组"，由用户后续拖拽整理。

### 5.4 与 ProxyJump 的依赖（重要）

P0 阶段跳板机尚未支持（见 P1-5）。含 `ProxyJump` 的条目：

- **必须**在预览里标记为「需要跳板机 · 暂不支持」，默认不勾选、不可勾选；
- **绝不**静默降级为直连（那会连到错误的主机，是安全事故而不是体验问题）；
- P1-5 上线后，该标记自动变为可勾选（同一份 `needsJump` 字段翻转由 P1-5 的匹配逻辑驱动）。

---

## 6. 交互规格

### 6.1 入口

| 位置 | 形态 |
| --- | --- |
| 主机窗格工具行 | 现有 `data-act="import"` 按钮（图标不变，tooltip 改「导入主机…」） |
| 主机窗格空态 | 卡片一：「从其他工具导入」主按钮 |
| 菜单 | `会话 > 导入主机…` |
| 首启 | 首次启动且 `hosts` 为空时，空态卡片置顶（不弹窗，不打断） |

### 6.2 布局（弹窗，宽 720，高 620）

```
┌ 导入主机 ───────────────────────────────────────────── ✕ ┐
│ ① 从哪导入                                                │
│ ┌───────────┐ ┌───────────┐ ┌───────────┐                │
│ │ Causeway  │ │ SSH config│ │  PuTTY    │  ← 三张卡片     │
│ │ 导出件  ● │ │           │ │  .reg     │                │
│ └───────────┘ └───────────┘ └───────────┘                │
│                                                          │
│ ② 选择文件                                                │
│ [ ~/.ssh/config                        ] [ 浏览… ]        │
│ 或：[ 使用 %USERPROFILE%\.ssh\config ]  ← S1，存在时才显示 │
│ ⓘ 支持 Host/HostName/Port/User/IdentityFile/Include       │
│                                                          │
│ ③ 预览  ┌ 可导入 12 ┬ 重复 3 ┬ 有警告 2 ┬ 损坏 1 ┐        │
│ ┌──────────────────────────────────────────────────────┐ │
│ │ ☑ web01        10.0.0.5:22   root   ~/.ssh/id_ed25519│ │
│ │ ☑ web02        10.0.0.6:22   root   （默认密钥）      │ │
│ │ ☐ bastion      10.0.0.2:22   ops    ⚠ 需要跳板机      │ │
│ │ ☐ db01         10.0.0.9:22   dba    ⚠ 重复（已存在）  │ │
│ └──────────────────────────────────────────────────────┘ │
│ 已选 12 台 · [全选可导入] [全不选]                        │
│                                                          │
│ ④ 重复主机： ( ) 跳过  (•) 覆盖  ( ) 另存副本             │
│ ⑤ 口令与私钥： ☐ 忽略文件中的明文口令  ☐ 忽略私钥         │
│                                                          │
│                                    [ 取消 ] [ 导入 12 台 ]│
└──────────────────────────────────────────────────────────┘
```

### 6.3 状态机

```
[选择来源] --选文件--> [解析中] --成功--> [预览/勾选] --点击导入--> [写入中] --成功--> [报告]
                            └--失败--> [文件错误]                └--部分失败--> [报告(含失败列表)]
[预览/勾选] --改冲突模式--> [重新计算重复标记]（不重读文件）
```

### 6.4 关键交互细节

| 场景 | 行为 |
| --- | --- |
| 解析中 | 卡片下方不确定进度条 + "正在解析 1,204 行…"；> 3s 可取消 |
| 文件格式不认 | 不进入预览，原地位于文件框下方显示：`这不像 SSH config（第 1 行不是 Host/Include）` + 三个来源的手写引导链接 |
| 空文件 / 全部跳过 | 预览区空态：「这个文件里没有可导入的 SSH 主机」，附"原因可能是：Protocol=Telnet 3 条、仅含通配符 1 条" |
| 勾选 | 行点击整行切换；`Shift+Click` 范围选择；`Ctrl+A` 全选**可勾选项**（跳过阻断项） |
| 勾选阻断项 | 点击无反应 + 该行原因文字抖动一次（不做 toast，避免噪音） |
| 冲突模式切换 | 只重算标记，不重置用户勾选；已勾选的重复项在"跳过"模式下变灰并取消勾选 |
| 导入按钮文案 | 随勾选数变化：`导入 12 台`；0 台时禁用 |
| 写入中 | 按钮变"正在导入 3/12…"，不可关闭（防半途），`Esc` 不响应 |
| 报告页 | 成功行可点击直接打开终端（复用 `openSession`）；失败行展示原因，可"仅重试失败项" |
| 覆盖且文件无口令 | 保留本机 `private_key_path`（现有 `Option` 语义，不许被空值抹掉） |
| 意外关闭 | 预览阶段关闭＝放弃，不提示；写入阶段禁止关闭 |

### 6.5 文案口径

| 位置 | 文案 |
| --- | --- |
| 来源卡 2 | `SSH config` / 小字：`~/.ssh/config，含 Include` |
| 来源卡 3 | `PuTTY 会话` / 小字：`先导出注册表为 .reg` |
| 阻断：跳板 | `需要跳板机（暂不支持）` |
| 阻断：损坏 | `第 14 行无法解析` |
| 警告：私钥缺失 | `私钥文件不存在，导入后需重新指定` |
| 警告：加密私钥 | `私钥带口令，当前不支持（见 P0-4）` |
| 报告：口令 | `口令已存入系统密钥环 8 台，仅本次有效 2 台，失败 1 台` |

---

## 7. 数据与接口

### 7.1 后端（Rust）

```rust
// import.rs 新增来源枚举，旧路径保持
pub enum Source { Causeway, SshConfig, Putty }

// Preview 增量字段（全部 serde default，兼容旧前端）
pub struct PreviewHost {
    // ...现有字段
    pub source: String,          // "causeway" | "ssh_config" | "putty"
    pub warnings: Vec<String>,   // 展示用短句
    pub blocking: Option<String>,// 有值=不可导入（"needs_jump" | "malformed"）
    pub needs_jump: bool,
    pub line_no: Option<u32>,
}
```

新增/调整命令（前端只需 `import_preview` 增加 `source` 参数）：

```rust
import_preview(path: String, source: String) -> Preview
import_hosts(path, source, selected_ids, conflict, options) -> ImportReport
```

实现落点：

| 文件 | 改动 |
| --- | --- |
| `src-tauri/src/import.rs` | 拆 `load()` 为 `load_causeway / load_ssh_config / load_putty`；`Preview` 加字段 |
| `src-tauri/src/sshconfig.rs`（新） | 词法分析 + Include 递归（深度 5、环检测）+ `Host *` 合并 |
| `src-tauri/src/putty.rs`（新） | UTF-16LE 读取 + `.reg` 行解析（`"HostName"="10.0.0.5"` / `"PortNumber"=dword:00000016`） |
| `src/views/host-import.ts` | 改为三来源向导；行渲染 + 勾选模型 |
| `src/panes/hosts-pane.ts` | 空态卡片、tooltip 文案 |
| `src/api.ts` | `importPreview` 加 `source` |

### 7.2 前端状态

```ts
type Source = "causeway" | "ssh_config" | "putty";
interface Draft {
  source: Source;
  path: string;
  preview: Preview | null;
  selected: Set<string>;   // key = host+port+user
  conflict: "skip" | "overwrite" | "copy";
  skipPasswords: boolean;
  skipKeys: boolean;
}
```

---

## 8. 验收标准

- [ ] Given `~/.ssh/config` 含 3 个 Host 块与 1 个 `Host *`，When 导入，Then 只生成 3 台主机，
      且 `Host *` 的 `User`/`Port` 作为未显式声明时的默认值（不生成名为 `*` 的主机）。
- [ ] Given config 含 `Include` 指向自身，When 解析，Then 在第 5 层停止并给出"存在循环 include"警告，不重复导入。
- [ ] Given `.reg` 为 UTF-16LE 且含中文会话名，When 导入，Then 主机名中文不乱码。
- [ ] Given `.reg` 含 `Protocol=Telnet` 的会话，When 导入，Then 该条被跳过并在空态原因里计数。
- [ ] Given 含 `ProxyJump bastion` 的条目，When 预览，Then 该行标记「需要跳板机」、默认不勾选、点击无反应。
- [ ] Given 文件含 1 条格式错误，When 导入，Then 其余条目正常写入，报告里列出"第 N 行无法解析"。
- [ ] Given 冲突选"覆盖"且文件不含口令/私钥，When 导入，Then 现有 `private_key_path` 与密钥环口令保持不变。
- [ ] Given 勾选 0 台，Then 导入按钮禁用且不发起请求。
- [ ] Given 导入 200+ 条，When 滚动预览，Then 分页/虚拟滚动不卡顿（单帧 < 16ms）。
- [ ] Given 锁屏，When 打开导入，Then 直接拒绝并提示"请先解锁"。
- [ ] Given 写入过程中按 Esc，Then 弹窗不关闭。
- [ ] Given `dev-mock` 环境，Then 三来源均可走通（用内置样例字符串），不依赖真文件。

---

## 9. 指标

| 类型 | 指标 | 目标 |
| --- | --- | --- |
| 领先 | 打开导入向导后完成导入的比例 | ≥ 80% |
| 领先 | 解析失败率（按来源） | ssh_config < 5%，putty < 10% |
| 领先 | 平均导入条数 | 记录即可（判断是否真有人搬 30 台） |
| 领先 | 导入后 5 分钟内发起首连 | ≥ 60% |
| 滞后 | 首装 7 日留存 | +10pt |
| 反向 | 导入后被立即删除的主机占比 | < 10%（过高说明导入质量差/太粗暴） |

---

## 10. 风险与实现注意（代码级）

1. **`.reg` 是 UTF-16LE**：`fs::read_to_string` 会失败或乱码。用 `read` + `decode_utf16`，
   并容忍末尾 `\0`。中文会话名必须回归测试（Windows 用户大量中文命名）。
2. **`.reg` 里 `PortNumber` 是 `dword:00000016`**，按十六进制解析；也有 `"PortNumber"="22"` 写法，两种都要认。
3. **ssh config 的 `Host` 多别名**（`Host web01 web02`）：生成多台主机，各自 `HostName` 可能相同，
   去重预判会把它们判为重复——规则改为：**别名不同即不视为重复**，只在 `host+port+user` 且名称也相同时判重。
4. **私钥路径 `~` 展开**：`IdentityFile ~/.ssh/id_ed25519` 必须展开成绝对路径，`~` 在 Windows 上按 `USERPROFILE` 处理；
   不展开的话 `privateKeyPath` 会永远连不上（`conn.rs` 直接用该路径读文件）。
5. **导入件里的私钥优先级**：文件自带私钥内容 > `IdentityFile` 路径引用。两者都有时以内容落 `keys/<id>.pem` 为准。
6. **不要复用 `import_hosts` 的旧参数顺序**：新增 `source` 参数需同步 `api.ts` 与前端调用点，漏一处会静默走错分支。
7. `import_hosts` 必须保持 `async` + `blocking()`（现有约定），否则大文件会阻塞 UI 线程。
8. `plugin-dialog` 用 **`open`**（导入场景），别误用 `save`（会静默返回 undefined）。

---

## 11. 开放问题

| # | 问题 | 谁回答 | 阻塞 |
| --- | --- | --- | --- |
| Q1 | 是否接受 MobaXterm / Xshell 的导出格式作为第三来源？ | 产品 + 用户反馈 | 否 |
| Q2 | 导入时是否顺便写入 `note` 记录来源（S3）默认开还是关？ | 产品 | 否 |
| Q3 | 首启空态是否需要"载入 3 台示例主机"引导（可一键删除）？ | 产品 | 否（当前判断：不做，示例数据会污染真实主机库） |
