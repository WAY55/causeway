# PRD P1-7：MCP 上下文工具（让 AI 看得见现场）

| 项 | 值 |
| --- | --- |
| 状态 | 待开发 |
| 优先级 | P1 |
| 成本 | M（4–6 人日） |
| 依赖 | P1-6（调用留痕） |
| 现有实现 | `mcp/tools.rs`（21 个工具）、`mcp/protocol.rs`、`ssh/svc.rs` 的 `run_shell` / `outbox` |

---

## 1. 问题

现有 21 个 MCP 工具里，AI 能做的只有"读主机配置 / 跑命令 / 传文件 / 开关隧道"。
**它看不见终端里正在发生什么。**

真实场景：

```
用户：帮我看看 web01 上为什么 502
AI：（只能 ssh_exec "tail -n 50 /var/log/nginx/error.log"）
```

看似够用，但代价是：

1. **AI 在盲跑命令**。用户已经在终端里 `tail -f` 了三分钟，AI 还要再执行一遍——
   重复执行本身在 `askAll` 下就是一次审批弹窗，用户被烦两次。
2. **多步排障要反复往返**。每次 `ssh_exec` 都是一次新 channel、一次审批、一次完整输出回传，
   而用户屏幕上已经有答案。
3. **AI 无法引用"用户正在看的上下文"**，导致建议脱节（它不知道用户 `cd` 到了哪、刚敲了什么）。

这直接削弱了产品唯一难被抄的差异点：**"AI 能操作你的终端"**。现在只是"AI 能开一条平行连接"。

---

## 2. 目标

| 目标 | 衡量 |
| --- | --- |
| AI 能读取当前终端最近输出，不必重跑命令 | `ssh_session_tail` 调用中，用户随后未重复执行同一命令的比例 ≥ 60% |
| 排障回合数下降 | 含 tail 的会话中，`ssh_exec` 调用次数下降 ≥ 25% |
| 用户对数据外流有掌控 | 100% 的安装中，该开关状态可见且可一键关闭 |

---

## 3. 非目标

| 不做 | 原因 |
| --- | --- |
| 暴露完整 scrollback（数千行） | 体积与隐私都不合适；只暴露尾部窗口（默认 200 行 / 32KB） |
| 写入能力扩展（如 "AI 往终端输入字符"） | 这是广播输入/注入，风险等级完全不同，另立 PRD |
| 读取**未打开**会话的历史输出 | 没有会话就没有缓冲；不做"离线回放" |
| 暴露环境变量、密钥内容、SSH 配置全文 | 敏感面扩大，收益低 |
| 自动摘要/embedding | 属于 AI 侧能力，MCP 只提供原始数据 |

---

## 4. 用户故事

1. 作为**用 opencode 排障的后端**，我想让 AI 直接读我终端里最后 200 行，
   以便它不用再跑一遍同样的 `tail`（也就不会再多一次审批弹窗）。
2. 作为**运维**，我想让 AI 知道当前会话连的是哪台机、什么用户、在哪个目录，
   以便它给的建议不会"跑错机器"。
3. 作为**常用命令重度用户**，我想让 AI 直接引用我的常用命令，
   以便它建议的命令和我团队的写法一致。
4. 作为**在意数据的人**，我想在设置里一键关掉"允许 AI 读取终端输出"，
   以便我不把日志内容交给模型。

**边界故事**

5. 会话刚建立、还没有输出：返回空 + 明确说明，不要报错。
6. 输出含二进制/ZMODEM 传输数据：必须过滤，不能把 base64 流喂给模型。
7. 会话已断开：返回最后保留的内容 + `status: closed`（这对复盘很有用）。
8. 输出里有密码提示：不自动脱敏用户的正常输出（那是篡改事实），但要在返回里提示"内容可能含敏感信息"。

---

## 5. 需求

### 5.1 Must-have

| # | 需求 |
| --- | --- |
| M1 | 后端每会话维护**输出环形缓冲**：最近 2000 行或 256KB（先到者为准），只在 `ssh:data` 消费后追加 |
| M2 | 新工具 `ssh_session_tail`：`{session_id, lines?=200, max_bytes?=32768}` → `{sessionId, hostName, status, lines:[...], truncated, bytes, note}` |
| M3 | 新工具 `ssh_session_info`：`{session_id}` → 主机/地址/用户/TERM/状态/建立时间/最近一条命令/最近活动时间/cols/rows |
| M4 | 新工具 `ssh_snippets_list`：返回常用命令（名称/命令/分组/使用次数），供 AI 引用团队既有写法 |
| M5 | 设置项 `允许 AI 读取终端输出`（`mcp.contextAccess`，默认**开**），关闭后 tail 返回 `disabled` 错误码 |
| M6 | 缓冲过滤：ZMODEM 传输期间不追加；控制字符剥离（保留 `\n`、`\t`，其余 CSI/OSC 序列去掉） |
| M7 | 锁屏仍拒绝（沿用 `tools::dispatch` 开头的 `is_locked()`） |
| M8 | 每次调用写审计（`mcp.session.tail` / `mcp.session.info`），记录字节数与截断情况 |
| M9 | 工具描述（description）必须写明"只读、可能含敏感信息、需要用户开启"，让 AI 自己知道边界 |

### 5.2 Should-have

| # | 需求 |
| --- | --- |
| S1 | `ssh_session_tail` 支持 `since_line` 游标（增量拉取，避免重复读同样内容） |
| S2 | `ssh_session_info` 返回 `lastExitCode`（最近一次 `ssh_exec` 的退出码，来自 history） |
| S3 | 设置页展示"最近 24 小时 AI 读了几次终端输出"，让用户有感知 |

### 5.3 Won't

- `cwd` 探测（需要 OSC 7 或 `/proc/<pid>/cwd`，终端侧不可靠）→ `ssh_session_info` 明确返回 `cwd: null`
  并附 `cwdNote: "未启用目录同步（见 P2 SFTP 跟随终端目录）"`。
- 写工具（AI 往终端输入）。
- 读取其他标签的输出（按 `session_id` 严格隔离）。

---

## 6. 交互规格

### 6.1 用户可见面（MCP 是"无界面"的，但必须有可见开关）

设置 > MCP 区块新增：

```
□ 允许 AI 读取终端输出
   开启后，AI 客户端（如 opencode）可以读取你当前终端最近 200 行输出，
   用来结合现场判断问题。输出可能包含日志中的敏感信息。
   最近 24 小时：读取 7 次（共 42 KB）           [ 查看审计 ]
```

- 关闭时立即生效（无需重启 MCP）。
- 关闭后已有客户端调用返回：

```json
{ "error": { "code": "context_disabled", "message": "用户在设置中关闭了终端输出读取（mcp.contextAccess=false）" } }
```

**错误文案要写给 AI 看**，不写给用户看——AI 读到它才会转向"请用户贴日志"。

### 6.2 工具契约

```jsonc
// ssh_session_tail
{
  "name": "ssh_session_tail",
  "description": "读取某个已打开会话的终端输出尾部（只读）。用于结合现场排障，避免重复执行同一命令。内容可能含敏感信息；用户关闭该能力时返回 context_disabled。",
  "inputSchema": {
    "type": "object",
    "properties": {
      "session_id": { "type": "string" },
      "lines": { "type": "integer", "minimum": 1, "maximum": 1000, "default": 200 },
      "max_bytes": { "type": "integer", "minimum": 1024, "maximum": 65536, "default": 32768 }
    },
    "required": ["session_id"]
  }
}
```

返回示例：

```json
{
  "sessionId": "s-9f2c",
  "hostName": "web01",
  "address": "root@10.0.0.5:22",
  "status": "open",
  "bytes": 18432,
  "truncated": true,
  "lines": ["...", "..."],
  "note": "终端输出可能包含敏感信息；truncated=true 表示只返回了尾部窗口。"
}
```

### 6.3 列表工具的呈现（`ssh_list_sessions` 增强）

现有 `ssh_list_sessions` 已返回会话列表。为让 AI 知道"哪个会话值得读"，增加：

```json
{ "id": "s-9f2c", "hostName": "web01", "status": "open",
  "lastActivityMs": 3200, "bufferLines": 1840, "bufferBytes": 92160 }
```

`bufferLines > 0` 才值得调用 tail——这条信息本身就能减少无效调用。

---

## 7. 数据与接口

### 7.1 环形缓冲（后端）

```rust
// ssh/svc.rs 或新文件 ssh/buffer.rs
pub struct OutputRing {
    lines: VecDeque<String>,   // 每行 ≤ 4KB，超长行折行
    bytes: usize,
    max_lines: usize,          // 2000
    max_bytes: usize,          // 256 * 1024
}
impl OutputRing {
    fn push(&mut self, chunk: &[u8]);   // 按 \n 切；剔除 CSI/OSC；行数/字节双限
    fn tail(&self, lines: usize, max_bytes: usize) -> (Vec<String>, bool);
}
```

存放位置：`AppState.sessions[session_id].ring`（与 xterm 输出同一条数据流，**必须在 `ssh:data`
广播之前或同时**追加一次，避免前端拿到而后端没有）。

### 7.2 命令/工具

| 位置 | 改动 |
| --- | --- |
| `ssh/buffer.rs`（新） | `OutputRing` + 控制字符过滤 + 单测（不可用 `cargo test --lib`，用临时 crate `#[path]` 拉源码跑，见既有约定） |
| `ssh/svc.rs` | 输出循环里 `ring.push(&chunk)`；会话关闭后保留缓冲（内存随会话释放） |
| `state.rs` | `Session` 增加 `ring: Mutex<OutputRing>`、`last_activity_ms` |
| `mcp/tools.rs` | 3 个新工具 + `ssh_list_sessions` 增字段 + 审计埋点 |
| `model.rs` `Settings` | `mcp.context_access: bool`（`serde default = true`） |
| `src/views/settings.ts` | 开关 + 用量显示 |

### 7.3 与 ZMODEM 的关系

`ssh:data` 已被 `entry.zmodem.consume()` 拦截（现有硬约定）。缓冲必须读**同一位置的数据**：
ZMODEM 传输期间的字节**不进 ring**，否则 AI 会读到一堆 base64 乱码。

---

## 8. 验收标准

- [ ] Given 一个正在输出的会话，When 调用 `ssh_session_tail(lines=50)`，Then 返回最近 50 行，顺序为时间正序。
- [ ] Given 输出超过 256KB，Then 只保留最近窗口，`truncated=true`。
- [ ] Given 会话刚建立无输出，Then 返回空 `lines` 且不报错。
- [ ] Given 会话已 Closed，Then 仍可读到关闭前的缓冲，`status="closed"`。
- [ ] Given 关闭 `mcp.contextAccess`，Then tail 返回 `context_disabled`，`ssh_session_info` 仍可用（不含输出）。
- [ ] Given ZMODEM 传输进行中，Then 缓冲不含传输字节。
- [ ] Given 输出含 ANSI 颜色序列，Then 返回文本无 `\x1b[...` 残留。
- [ ] Given 输出含超长单行（100KB），Then 折行存储且不撑爆缓冲上限。
- [ ] Given 每次 tail 调用，Then 审计有 1 条 `mcp.session.tail`（含字节数与截断）。
- [ ] Given 锁屏，Then 所有 3 个工具返回拒绝（沿用 dispatch 开头检查）。
- [ ] Given 并发 5 个客户端同时 tail，Then 不出现死锁（缓冲读锁不与输出线程写锁对抗）。
- [ ] Given `dev-mock`，Then 3 个工具在 mock 下有稳定返回。

---

## 9. 指标

| 指标 | 目标 |
| --- | --- |
| tail 调用中"随后未重复执行同一命令"的比例 | ≥ 60% |
| 含 tail 的会话里 `ssh_exec` 次数变化 | -25% |
| `mcp.contextAccess` 关闭率 | 记录（> 30% 说明隐私顾虑真实存在，需强化说明） |
| `context_disabled` 触发次数 | 记录（说明 AI 在尝试，用户拒绝——需要更好的解释） |
| 平均每日 tail 字节数 | 记录（用于评估是否应缩小默认窗口） |

---

## 10. 风险与实现注意

1. **隐私是真实风险，不是合规表演**：终端输出常含连接串、临时口令、令牌。
   v1 的立场：默认开（这是产品价值），但必须"开关可见、用量可见、审计可查"。
   如果用户关闭率 > 30%，应改为首次调用时向用户弹一次确认。
2. **不要在 `append` 时做重活**：过滤 CSI 序列是逐字节扫描，必须放在独立线程或极简实现，
   否则会拖慢终端输出（用户直接感知为"卡"）。
3. **单行上限 4KB**：`tail -f` 打印 JSON 日志时一行可能几十 KB，不做折行会让 2000 行变几十 MB。
4. **缓冲与前端不一致是可接受的**：xterm 的 scrollback 是 5000 行，后端只有 2000 行，
   不必对齐；但 `ssh_session_info` 返回的 `bufferLines` 要诚实（是后端的量）。
5. **会话 id 隔离**：`ssh_session_tail` 必须校验 `session_id` 属于当前状态，不能跨会话读（防越权）。
6. **工具描述即文档**：MCP 客户端的 AI 只读 description。描述里必须出现"只读""可能含敏感信息"
   "需要用户开启"，否则模型会滥用。
7. **`ssh_snippets_list` 不是新存储**：直接读现有 `snippets.json`，不要复制一份。
8. **`cwd` 不要伪造**：宁可返回 `null` + 说明，也不要猜一个错目录——AI 会基于错误目录给出 `rm` 建议。

---

## 11. 开放问题

| # | 问题 | 谁回答 | 阻塞 |
| --- | --- | --- | --- |
| Q1 | 默认窗口 200 行/32KB 是否够用？是否需要"AI 可请求更多（上限 1000 行）"？ | 产品 + 实测 | 否 |
| Q2 | 是否对输出做**本地**敏感模式打码（如 `password=` 后值）？ | 安全 | 否（v1 不打码，只提示；打码会破坏日志可读性） |
| Q3 | 是否要把 `history` 也暴露为工具（`ssh_history_search`）？ | 产品 | 否（与 snippets 有重叠，先观察） |
