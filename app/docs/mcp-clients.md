# MCP 客户端接入样例

本文给出 Causeway 内置 MCP 服务在主流 agent harness 中的**完整可复制配置**，并标注各 harness 之间的字段差异。
所有样例对准同一个服务端，因此差异只来自客户端格式，不来自服务端行为。

连接方式有三种：**HTTP 直连**（默认，§3 各客户端样例）、**stdio 桥接**（客户端只会启动子进程时用）、
**SSE 代理**（客户端只认 SSE 时用）。后两种的完整命令、参数与取舍见 [§4](#4-连接方式http-直连--stdio--sse)。

- 适用版本：Causeway 1.0.x（Tauri 2 实现）
- 样例核对时间：2026-11
- 各客户端的配置格式变动频繁，升级客户端后若样例失效，先按下文「字段对照速查」核对键名

---

## 1. 服务端事实（写配置前必须知道的四件事）

| 项 | 值 | 说明 |
| --- | --- | --- |
| 端点 | `http://127.0.0.1:39217/mcp` | 端口在「设置 → MCP」中可改；填 `0` 会随机分配，客户端就再也对不上，**建议固定端口** |
| 传输 | Streamable HTTP | 只注册了 `POST /mcp`；没有 SSE 端点，`GET /mcp` 返回 405 |
| 其他传输 | 不提供 stdio / SSE 端点 | 需要时由本机代理转换，见 [§4](#4-连接方式http-直连--stdio--sse) |
| 鉴权 | `Authorization: Bearer <令牌>` | 令牌在设置页生成/复制；为空时服务端一律拒绝（401） |
| 会话 | 无状态 | 服务端不校验客户端带来的 `Mcp-Session-Id`，每次响应换发新 id；断线重连无需清理会话 |
| OAuth | 不支持 | 必须显式关闭客户端的 OAuth 自动发现，否则客户端会去请求 `/.well-known/oauth-*` 然后失败 |
| 监听范围 | 仅 `127.0.0.1` | 不监听 `0.0.0.0`；WSL / 容器 / 另一台机器需自行做端口转发或 SSH 隧道 |
| Origin 校验 | 仅放行 `http://127.0.0.1*` 与 `http://localhost*` | 浏览器发起的跨站请求会被 403，非浏览器客户端通常不带 `Origin`，不受影响 |

令牌占位符约定：下文统一写作 `cwk_5f3a9d2e7b104c8e`，请替换为设置页复制的真实值。
能用环境变量的地方优先用环境变量（除 Zed、Continue 等不支持插值的客户端）。

先用 curl 确认服务端活着，再去折腾客户端配置：

```bash
curl -s http://127.0.0.1:39217/mcp \
  -H "Authorization: Bearer cwk_5f3a9d2e7b104c8e" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

返回 21 个工具的 JSON 即正常；返回 `invalid token` 说明令牌不对，`405` 说明用了 GET。

---

## 2. 字段对照速查

同名概念在不同客户端里叫法不同，这是复制配置时最容易踩的坑。**加粗**的是该客户端的独有写法。

| 客户端 | 配置文件 | 容器键 | 远端地址字段 | 传输标识 | 请求头字段 | 可用传输 | 备注 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| opencode | `opencode.json` | `mcp` | `url` | `type: "remote"` | `headers` | HTTP / stdio | 有 `oauth`/`enabled`/`timeout`(ms) |
| Claude Code | `.mcp.json` | `mcpServers` | `url` | **`type: "http"`（必填）** | `headers` | HTTP / SSE / stdio | 缺 `type` 会被当 stdio 静默跳过 |
| Claude Desktop | `claude_desktop_config.json` | `mcpServers` | 无 | 无（只能 stdio） | 无 | stdio | 必须 `mcp-remote` 桥接 |
| Codex | `config.toml` | `[mcp_servers.X]` | `url` | 无（有 url 即 HTTP） | `http_headers` / `env_http_headers` | HTTP / stdio | 令牌走 `bearer_token_env_var`（**存变量名**） |
| OpenClaw | `openclaw.json` | **`mcp.servers`** | `url` | `transport: "streamable-http"` | `headers` | HTTP / SSE / stdio | 旧版读顶层 `mcpServers` |
| dsh | `~/.dsh/mcp.json` | `mcpServers` / `servers` | `url` | `type: "http"` 或 `transport` | `headers` | HTTP / stdio | 也支持官方 bridge 插件写法 |
| Hermes | `~/.hermes/config.yaml` | `mcp_servers` | `url` | 默认即 Streamable HTTP | `headers` | HTTP / SSE / stdio | YAML 映射，非列表 |
| WorkBuddy | `~/.workbuddy/mcp.json` | `mcpServers` | `url` | `type: "remote"` | `headers` | HTTP / stdio | `timeout` 单位 ms；需在连接器页信任 |
| Cursor | `~/.cursor/mcp.json` | `mcpServers` | `url` | 无 | `headers` | HTTP / stdio | `${env:VAR}` 插值 |
| Cline | `cline_mcp_settings.json` | `mcpServers` | `url` | **`type: "streamableHttp"`** | `headers` | HTTP / SSE / stdio | 缺 type 回落 SSE |
| Continue | `config.yaml` | `mcpServers`（**列表**） | `url` | **`type: "streamable-http"`** | **`requestOptions.headers`** | HTTP / SSE / stdio | 顶层 `headers` 无效 |
| Windsurf | `mcp_config.json` | `mcpServers` | **`serverUrl`** | `type: "streamable-http"` | `headers` | HTTP / SSE / stdio | 写 `url` 不报错但零工具 |
| VS Code | `.vscode/mcp.json` | **`servers`** | `url` | `type: "http"` | `headers` | HTTP / SSE / stdio | 需手动 Start + 勾选工具 |
| Zed | `settings.json` | **`context_servers`** | `url` | 无 | `headers` | HTTP / stdio | 无 `Authorization` 会转 OAuth |

一句话记忆：**容器键**几乎都是 `mcpServers`（VS Code 是 `servers`、Zed 是 `context_servers`、opencode 是 `mcp`、OpenClaw 是 `mcp.servers`）；
**地址键**几乎都是 `url`（Windsurf 是 `serverUrl`）；**传输标识**有四种拼法（无 / `http` / `streamableHttp` / `streamable-http`）。

上表的「可用传输」只列客户端**自己能讲**的协议。Causeway 只讲 Streamable HTTP，
客户端只会 stdio 或只会 SSE 时，按下文 [§4](#4-连接方式http-直连--stdio--sse) 加一层桥或代理，配置主体不变。

---

## 3. 逐个客户端样例

### 3.1 opencode

全局 `~/.config/opencode/opencode.json`，或项目根 `opencode.json`（项目级优先）。

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "causeway": {
      "type": "remote",
      "url": "http://127.0.0.1:39217/mcp",
      "headers": {
        "Authorization": "Bearer cwk_5f3a9d2e7b104c8e"
      },
      "oauth": false,
      "enabled": true,
      "timeout": 120000
    }
  }
}
```

| 字段 | 含义 |
| --- | --- |
| `type` | `"remote"` 走 HTTP；`"local"` 拉起子进程 |
| `url` | Streamable HTTP 端点，写完整 URL 含 `/mcp` |
| `headers` | 每次请求附带的头，鉴权放这里 |
| `oauth` | **必须 false**，否则 opencode 会尝试 OAuth 发现流程 |
| `timeout` | 单次工具调用超时，**毫秒**；`ssh_exec` 跑长命令时 120000 起 |
| `enabled` | 关掉但保留配置用 `false` |

stdio 形态（仅当要包一层本地进程时用）：

```json
{
  "mcp": {
    "causeway": {
      "type": "local",
      "command": ["npx", "-y", "mcp-remote@latest", "http://127.0.0.1:39217/mcp", "--allow-http", "--transport", "http-only", "--header", "Authorization: Bearer cwk_5f3a9d2e7b104c8e"],
      "enabled": true,
      "timeout": 120000
    }
  }
}
```

应用内「设置 → MCP」的一键复制就是这个 `remote` 片段，直接合并到已有 `mcp` 对象里即可，不要整份覆盖。

### 3.2 Claude Code

CLI 一条命令搞定（写入用户级配置，所有项目可用）：

```bash
claude mcp add --transport http causeway http://127.0.0.1:39217/mcp \
  --header "Authorization: Bearer cwk_5f3a9d2e7b104c8e" \
  --scope user
```

等价的 `.mcp.json`（项目根，提交到仓库时建议改用 `${VAR}` 插值）：

```json
{
  "mcpServers": {
    "causeway": {
      "type": "http",
      "url": "http://127.0.0.1:39217/mcp",
      "headers": {
        "Authorization": "Bearer ${CAUSEWAY_MCP_TOKEN}"
      }
    }
  }
}
```

| 字段 | 含义 |
| --- | --- |
| `type` | **必填** `"http"`。漏写会被当成 stdio 条目并静默跳过——表现为「配置了但没有工具」 |
| `url` | Streamable HTTP 端点 |
| `headers` | 静态头；值支持 `${VAR}` 与 `${VAR:-默认值}` 环境变量展开 |

- 作用域优先级：`local` > `project` > `user`，同名条目高层覆盖低层。
- `~/.mcp.json` 里的 `${VAR}` 只在启动 Claude Code 的 shell 环境里解析，GUI 启动方式拿不到。
- 用 `claude mcp list` 核对，状态列显示 `✓ Connected` 才算通。

### 3.3 Claude Desktop

Claude Desktop 的 `claude_desktop_config.json` **只认 stdio**（`command` + `args`），不能填 `url`。
它的「Add custom connector」走 Anthropic 云端，连不到 `127.0.0.1`。所以必须用 `mcp-remote` 做 stdio ↔ HTTP 桥。

配置文件位置：

| 平台 | 路径 |
| --- | --- |
| Windows | `%APPDATA%\Claude\claude_desktop_config.json` |
| macOS | `~/Library/Application Support/Claude/claude_desktop_config.json` |
| Linux | `~/.config/Claude/claude_desktop_config.json` |

```json
{
  "mcpServers": {
    "causeway": {
      "command": "C:\\Program Files\\nodejs\\npx.cmd",
      "args": [
        "-y",
        "mcp-remote@latest",
        "http://127.0.0.1:39217/mcp",
        "--allow-http",
        "--transport",
        "http-only",
        "--header",
        "Authorization: Bearer cwk_5f3a9d2e7b104c8e"
      ]
    }
  }
}
```

| 参数 | 作用 |
| --- | --- |
| `command` | Windows 上写 `npx.cmd` 的**绝对路径**；Desktop 不加载 shell PATH，裸 `npx` 常直接失败 |
| `--allow-http` | 放行明文 HTTP。Host 是 `127.0.0.1` 时多数版本会豁免，但带上更稳 |
| `--transport http-only` | 强制 Streamable HTTP，不回落 SSE（回落必失败，服务端没有 SSE） |
| `--header` | 形如 `Name: value`，值不要带引号；多个头就重复该参数 |
| `-y` | 免交互确认安装 |

改完必须**完全退出** Desktop（托盘/进程都退），不是关窗口。日志在 `%APPDATA%\Claude\logs\mcp-server-causeway.log`。

### 3.4 Codex（OpenAI Codex CLI / IDE 扩展 / ChatGPT 桌面端 MCP 面板）

三端共用 `~/.codex/config.toml`（项目级 `.codex/config.toml` 仅对受信任项目生效）。

```toml
[mcp_servers.causeway]
url = "http://127.0.0.1:39217/mcp"
bearer_token_env_var = "CAUSEWAY_MCP_TOKEN"
startup_timeout_sec = 20.0
tool_timeout_sec = 120.0
```

令牌写死（不想依赖环境变量时）：

```toml
[mcp_servers.causeway]
url = "http://127.0.0.1:39217/mcp"
http_headers = { "Authorization" = "Bearer cwk_5f3a9d2e7b104c8e" }
tool_timeout_sec = 120.0
```

| 字段 | 含义 |
| --- | --- |
| `url` | 有 `url` 即为 Streamable HTTP，不再需要旧版的 `experimental_use_rmcp_client` 开关（已移除） |
| `bearer_token_env_var` | **环境变量名**，不是令牌本身；Codex 会自己拼 `Authorization: Bearer <值>` |
| `http_headers` | 静态头，适合非敏感固定头 |
| `env_http_headers` | `{ "X-Auth" = "ENV_NAME" }`，头值从环境变量取 |
| `startup_timeout_sec` | 初始握手超时，默认 10s，冷启动机器上调大些 |
| `tool_timeout_sec` | 单次工具调用超时，默认 60s；`ssh_exec` 长命令必须调大 |
| `enabled` | `false` 可整体停用而不删配置 |
| `enabled_tools` / `disabled_tools` | 工具白/黑名单，先白后黑 |

CLI 等价写法：

```bash
codex mcp add causeway --url http://127.0.0.1:39217/mcp --bearer-token-env-var CAUSEWAY_MCP_TOKEN
```

`bearer_token_env_var` 指向的变量必须在**启动 codex 的那个 shell** 里存在；会话内用 `/mcp` 查看状态，`/mcp verbose` 看诊断。

### 3.5 OpenClaw

`~/.openclaw/openclaw.json`：

```json
{
  "mcp": {
    "servers": {
      "causeway": {
        "url": "http://127.0.0.1:39217/mcp",
        "transport": "streamable-http",
        "headers": {
          "Authorization": "Bearer ${CAUSEWAY_MCP_TOKEN}"
        }
      }
    }
  }
}
```

| 字段 | 含义 |
| --- | --- |
| `mcp.servers` | 服务器表；**部分旧版**读顶层 `mcpServers`，两者不通用 |
| `transport` | `stdio` / `sse` / `streamable-http`。OpenClaw 要求显式声明，不靠 URL 猜 |
| `url` | 远端端点 |
| `headers` | 鉴权头，支持 `${VAR}` 展开 |

- 旧版兼容写法：顶层 `"mcpServers"` + `"transport": "http"`。若新写法零工具，先 `openclaw mcp list` 看注册情况，再改用另一种容器键。
- 改配置多数热重载；**新增服务器或改 transport 需要 `openclaw gateway restart`**。
- 排错三连：`openclaw mcp status`、`openclaw mcp probe causeway`、`openclaw mcp doctor`。

### 3.6 dsh（DeepSeek Harness）

推荐用 `~/.dsh/mcp.json`（兼容 Claude/Cursor 的 `mcpServers` 形状，也接受 dsh 原生 `servers` 形状），热加载约 0.5s 生效：

```json
{
  "mcpServers": {
    "causeway": {
      "type": "http",
      "url": "http://127.0.0.1:39217/mcp",
      "headers": {
        "Authorization": "Bearer ${CAUSEWAY_MCP_TOKEN}"
      }
    }
  }
}
```

原生形状（字段更贴近 dsh 内部模型）：

```json
{
  "servers": {
    "causeway": {
      "transport": "streamable-http",
      "url": "http://127.0.0.1:39217/mcp",
      "headers": {
        "Authorization": "Bearer cwk_5f3a9d2e7b104c8e"
      },
      "failOnStartupError": false
    }
  }
}
```

| 字段 | 含义 |
| --- | --- |
| `type` / `transport` | Claude 形状用 `type: "http"`；原生形状用 `transport: "stdio" \| "streamable-http"` |
| `url` | 仅 streamable-http 需要 |
| `headers` | 鉴权头 |
| `failOnStartupError` | `false`（默认）时连不上只降级为 0 个工具，不阻断会话启动 |
| `toolCallTimeoutMs` | 单次调用超时（ms），长命令场景需调大 |

- 三层配置合并，后者覆盖前者：用户级 `~/.dsh/mcp.json` → 项目级 `.mcp.json`（Claude 形状）→ 项目级 `.dsh/mcp.json`（原生，优先级最高）。
- 工具名会被规整成 `mcp__causeway__<tool>`，`serverName` 一改，模型看到的所有工具名都变。
- 官方 bridge 写法（一个插件实例连一台服务器），放在 `cordis.patch.yml` 或 `--patch` 文件里：

```yaml
- id: mcp-causeway
  name: '@deepseek-ai/dsh-mcp-client'
  config:
    serverName: causeway
    transport: streamable-http
    url: http://127.0.0.1:39217/mcp
    headers:
      Authorization: !!js '`Bearer ${process.env.CAUSEWAY_MCP_TOKEN}`'
    reconnect:
      enabled: true
      maxDelayMs: 30000
      maxAttempts: 10
```

- 注意：dsh 只桥接 MCP 的 **Tools**，Resources / Prompts 没有消费方。Causeway 只暴露工具，正好不受影响。

### 3.7 Hermes（Nous Research Hermes Agent）

`~/.hermes/config.yaml`，`mcp_servers` 是**映射**（服务器名 → 配置），不是列表：

```yaml
mcp_servers:
  causeway:
    url: "http://127.0.0.1:39217/mcp"
    headers:
      Authorization: "Bearer ${CAUSEWAY_MCP_TOKEN}"
    enabled: true
    timeout: 120
    connect_timeout: 30
    trust: full
```

| 字段 | 含义 |
| --- | --- |
| `url` | 有 `url` 即远端 HTTP；默认走 Streamable HTTP，无需写 transport |
| `headers` | 鉴权头；值支持 `${VAR}` 与 Cursor 风格 `${env:VAR}` |
| `timeout` | 工具调用超时（秒），默认 300 |
| `connect_timeout` | 初始连接超时（秒），默认 60 |
| `transport` | **仅在需要回落 SSE 时**写 `sse`；正常情况别写 |
| `trust` | `full`（默认）/ `untrusted`：标 `untrusted` 后所有写能力工具都要人工批准，适合不完全受控的服务器 |
| `tools.include` / `tools.exclude` | 按工具名过滤，减少上下文占用 |
| `lazy` | `true` 时启动只读磁盘缓存，首次调用才真正连接 |

- 机密放 `~/.hermes/.env`，配置里只写 `${VAR}`；`url`/`headers` 里出现未定义的 `${VAR}` 会 **fail-closed**（避免把字面量 `${VAR}` 当令牌发出去换来一个误导性的 401）。
- `~/.hermes/.env` 的变量在该 profile 的 secret scope 内解析，优先于进程环境。
- 校验：`hermes mcp list`、`hermes mcp test causeway`、`hermes tools list | grep mcp`。

### 3.8 WorkBuddy

`~/.workbuddy/mcp.json`（注意是 `mcp.json`，**不是** `.mcp.json`）：

```json
{
  "mcpServers": {
    "causeway": {
      "type": "remote",
      "url": "http://127.0.0.1:39217/mcp",
      "headers": {
        "Authorization": "Bearer cwk_5f3a9d2e7b104c8e"
      },
      "oauth": false,
      "enabled": true,
      "timeout": 120000
    }
  }
}
```

| 字段 | 含义 |
| --- | --- |
| `type` | `"remote"` = 远端 HTTP；不写且带 `command` 则按 stdio 处理 |
| `url` | Streamable HTTP 端点 |
| `headers` | 鉴权头 |
| `oauth` | 必须 `false` |
| `enabled` | 本次会话是否启用 |
| `timeout` | 毫秒 |
| `disabled` | 另一种停用写法，与 `enabled: false` 等价（stdlib 条目常用） |

- 写盘后**不会自动生效**：需在连接器管理页右上角的「自定义连接器」条目上点「信任」，才会加载。
- 同时支持 stdio 形态：`{ "command": "C:\\path\\to\\server.exe" }`。
- 该文件与 opencode 的 `mcp` 片段字段几乎同构，从 opencode 迁移时只需换容器键。

### 3.9 Cursor

全局 `~/.cursor/mcp.json`，或项目内 `.cursor/mcp.json`（项目级优先）。

```json
{
  "mcpServers": {
    "causeway": {
      "url": "http://127.0.0.1:39217/mcp",
      "headers": {
        "Authorization": "Bearer ${env:CAUSEWAY_MCP_TOKEN}"
      }
    }
  }
}
```

| 字段 | 含义 |
| --- | --- |
| `url` | 有 `url` 即远端，**不需要** `type` |
| `headers` | 鉴权头；值支持 `${env:VAR}` 插值 |
| `command`/`args`/`env` | stdio 形态才用，与 `url` 互斥 |

- 不写 `headers` 时 Cursor 会走 OAuth 发现流程，对 Causeway 只会得到超时/失败，所以鉴权头必须显式给。
- 连接日志在 Output 面板 → `MCP Logs`；条目在侧栏 Customize 页可单独开关。

### 3.10 Cline

配置文件路径：

| 形态 | 路径 |
| --- | --- |
| CLI | `~/.cline/data/settings/cline_mcp_settings.json`（可用 `CLINE_MCP_SETTINGS_PATH` 覆盖） |
| IDE 扩展 | Cline 面板 → MCP Servers 图标 → Configure → Configure MCP Servers 打开该 JSON |

```json
{
  "mcpServers": {
    "causeway": {
      "type": "streamableHttp",
      "url": "http://127.0.0.1:39217/mcp",
      "headers": {
        "Authorization": "Bearer cwk_5f3a9d2e7b104c8e"
      },
      "disabled": false,
      "autoApprove": []
    }
  }
}
```

| 字段 | 含义 |
| --- | --- |
| `type` | **必须** `"streamableHttp"`（小驼峰）；漏写会回落到旧 SSE，握手直接失败 |
| `url` | 远端端点 |
| `headers` | 鉴权头 |
| `disabled` | 临时停用但保留配置 |
| `autoApprove` | 免确认的工具名数组；建议留空，写操作交给服务端的三档审批 |

CLI 等价写法：

```bash
cline mcp add causeway http://127.0.0.1:39217/mcp --transport http \
  --header "Authorization: Bearer cwk_5f3a9d2e7b104c8e" --yes
```

### 3.11 Continue

`~/.continue/config.yaml`，或工作区 `.continue/config.yaml`，也可拆到 `.continue/mcpServers/<name>.yaml`：

```yaml
name: causeway
version: 1.0.0
schema: v1

mcpServers:
  - name: causeway
    type: streamable-http
    url: http://127.0.0.1:39217/mcp
    requestOptions:
      headers:
        Authorization: "Bearer cwk_5f3a9d2e7b104c8e"
```

| 字段 | 含义 |
| --- | --- |
| `mcpServers` | **YAML 列表**，每个条目带 `name`，与别人家的对象映射不同 |
| `type` | 必填，取值 `stdio` / `sse` / `streamable-http`（**短横线**，不是 `streamableHttp`） |
| `url` | 远端端点 |
| `requestOptions.headers` | 鉴权头只能放这里；**顶层 `headers` 会被忽略** |

- 不写 `type` 时不会自动识别，必须显式声明。
- 改完执行 `Continue: Reload Config`（命令面板），再在侧栏 Tools ▸ MCP Servers 里确认。
- Continue 不做 `${env:...}` 插值，令牌只能明文写或自己用 YAML 锚点拼。

### 3.12 Windsurf（现 Devin Desktop）

`~/.codeium/windsurf/mcp_config.json`（Windows：`%USERPROFILE%\.codeium\windsurf\mcp_config.json`），文件默认不存在，需要新建：

```json
{
  "mcpServers": {
    "causeway": {
      "type": "streamable-http",
      "serverUrl": "http://127.0.0.1:39217/mcp",
      "headers": {
        "Authorization": "Bearer ${env:CAUSEWAY_MCP_TOKEN}"
      }
    }
  }
}
```

| 字段 | 含义 |
| --- | --- |
| `serverUrl` | **远端地址专用键**。写 `url` 不报错、不连接、工具数停在 0，是 Windsurf 最高频的静默失败 |
| `type` | `streamable-http`；部分版本可省略自行推断，写上更稳 |
| `headers` | 鉴权头，支持 `${env:VAR}` |

- 没有项目级配置，全全局生效。
- Cascade 对「每次对话可用工具数」有预算，超了会随机砍工具；不用的大服务器先关掉。
- 改完在 Cascade 面板 MCP 区点 Refresh，不需要重启。

### 3.13 VS Code（GitHub Copilot Agent）

工作区 `.vscode/mcp.json`，或命令面板 `MCP: Open User Configuration` 写用户级：

```json
{
  "inputs": [
    {
      "type": "promptString",
      "id": "causeway-token",
      "description": "Causeway MCP 令牌",
      "password": true
    }
  ],
  "servers": {
    "causeway": {
      "type": "http",
      "url": "http://127.0.0.1:39217/mcp",
      "headers": {
        "Authorization": "Bearer ${input:causeway-token}"
      }
    }
  }
}
```

| 字段 | 含义 |
| --- | --- |
| `servers` | 容器键是 `servers`，**不是** `mcpServers`——抄错就一条都不加载 |
| `type` | `"http"`（Streamable HTTP）/ `"sse"`（旧）/ 省略则按 `command` 判 stdio |
| `url` | 远端端点 |
| `headers` | 鉴权头，支持 `${input:id}` 与 `${env:VAR}` |
| `inputs` | `promptString` 声明一次性输入，值进系统密钥库，不落盘到仓库 |

- 保存后条目旁会出现 **Start** 按钮，必须点一下才会连；连上后还要在 Agent 模式 → Configure Tools 里勾选工具，否则工具不参与该轮对话。
- 工具列表有缓存，异常时执行 `MCP: Reset Cached Tools`。
- 企业版需管理员打开策略「MCP servers in Copilot」。

### 3.14 Zed

`~/.config/zed/settings.json`（Windows：`%APPDATA%\Zed\settings.json`），或项目内 `.zed/settings.json`：

```json
{
  "context_servers": {
    "causeway": {
      "url": "http://127.0.0.1:39217/mcp",
      "headers": {
        "Authorization": "Bearer cwk_5f3a9d2e7b104c8e"
      }
    }
  }
}
```

| 字段 | 含义 |
| --- | --- |
| `context_servers` | Zed 把 MCP 服务器叫 context server，容器键与别家都不同 |
| `url` | 远端端点；有 `url` 即 Streamable HTTP |
| `headers` | 鉴权头。**只给 `Authorization` 时走令牌，完全不给则触发 OAuth 流程**（Causeway 不支持，会卡住） |
| `source` | 老版本（约 0.19x 之前）要求 `"source": "custom"` 才能识别自定义条目；新版已去掉。零工具时先试着加回 |
| `command`/`args`/`env` | stdio 形态；Zed 不以登录 shell 启动，命令要写绝对路径 |

- Zed 不做 `${env:...}` 插值，令牌只能明文写在该文件里。
- 若当前版本的头字段不生效，退回桥接形态（等价可用）：

```json
{
  "context_servers": {
    "causeway": {
      "command": "npx",
      "args": [
        "-y", "mcp-remote@latest", "http://127.0.0.1:39217/mcp",
        "--allow-http", "--transport", "http-only",
        "--header", "Authorization: Bearer cwk_5f3a9d2e7b104c8e"
      ]
    }
  }
}
```

---

## 4. 连接方式：HTTP 直连 / stdio / SSE

Causeway 只实现 **Streamable HTTP** 一种传输。stdio 与 SSE 都是**在你本机加一层协议转换**，服务端一行不用改、也不需要改绑地址；客户端最终拿到的仍是同一批 21 个工具。

### 4.1 先选路

| 方式 | 什么时候用 | 额外进程 | 链路 |
| --- | --- | --- | --- |
| **A. HTTP 直连** | 客户端支持远端 HTTP + 自定义头（绝大多数） | 无 | 客户端 → Causeway |
| **B. stdio 桥接** | 客户端只会「启动一个命令」（Claude Desktop、老版 JetBrains、部分终端 agent） | 1 个 npx 进程 | 客户端 → 桥(stdin/stdout) → Causeway |
| **C. SSE 代理** | 客户端只认 SSE 端点（老版 Cline、少量终端） | 1 个代理进程常驻 | 客户端 → 代理(`/sse`) → Causeway |

优先级永远是 **A > B > C**。每多一跳就多一个进程、一段冷启动、一处可能配错的地方；而且 B/C 的令牌是明文写在客户端配置里的（由桥进程替你发头），安全性也差一档。

### 4.2 B. stdio 桥接

两个实现，选一个即可，都只要求本机有 Node：

**mcp-remote**（最通用，stdin/stdout ↔ Streamable HTTP）：

```bash
npx -y mcp-remote@latest http://127.0.0.1:39217/mcp --allow-http --transport http-only --header "Authorization: Bearer cwk_5f3a9d2e7b104c8e"
```

**supergateway**（单包，原生吃 Streamable HTTP，不必先有 stdio 端）：

```bash
npx -y supergateway --streamableHttp http://127.0.0.1:39217/mcp --oauth2Bearer cwk_5f3a9d2e7b104c8e
```

| 参数 | 归属 | 作用 |
| --- | --- | --- |
| `--allow-http` | mcp-remote | 放行明文 HTTP。默认只接受 HTTPS；`localhost` 偶尔豁免，`127.0.0.1` 不保证，**别省** |
| `--transport http-only` | mcp-remote | 强制 Streamable HTTP，不先试 SSE。服务端没有 SSE，回落必失败 |
| `--header "Name: value"` | mcp-remote | 附加请求头，可重复；值里有空格没问题（整串是一个 argv） |
| `--header-file <path>` | mcp-remote | 头集中写文件（每行 `Name: value`）。某些客户端拆参数会拆坏带空格的 header，用它绕开，也能避免令牌出现在进程列表 |
| `--streamableHttp <url>` | supergateway | 上游用 Streamable HTTP；输出默认为 stdio |
| `--oauth2Bearer <token>` | supergateway | 等价于自动加 `Authorization: Bearer <token>`；其他头用 `--header` |

**验证方式**：先在终端手跑上面的命令。mcp-remote 打印 `Proxy established successfully` 后挂住不动 = 通了；supergateway 会打印上游连接与 transport 信息。客户端里只会显示 "server disconnected"，看不到真实原因，所以务必先手跑一遍。

客户端侧写法（Claude Desktop 见 §3.3、opencode 的 `local` 形态见 §3.1、Zed 兜底见 §3.14）：

Claude Code（不写 `--transport` 即为 stdio）：

```bash
claude mcp add causeway -- npx -y mcp-remote@latest http://127.0.0.1:39217/mcp --allow-http --transport http-only --header "Authorization: Bearer cwk_5f3a9d2e7b104c8e"
```

Cline：

```json
{
  "mcpServers": {
    "causeway": {
      "command": "npx",
      "args": [
        "-y", "mcp-remote@latest", "http://127.0.0.1:39217/mcp",
        "--allow-http", "--transport", "http-only",
        "--header", "Authorization: Bearer cwk_5f3a9d2e7b104c8e"
      ],
      "disabled": false,
      "autoApprove": []
    }
  }
}
```

Continue：

```yaml
mcpServers:
  - name: causeway
    type: stdio
    command: npx
    args:
      - -y
      - mcp-remote@latest
      - http://127.0.0.1:39217/mcp
      - --allow-http
      - --transport
      - http-only
      - --header
      - "Authorization: Bearer cwk_5f3a9d2e7b104c8e"
```

Windows 与运行细节：

- GUI 客户端不加载登录 shell 的 PATH，`command` 建议直接写 `npx.cmd` 绝对路径（如 `C:\Program Files\nodejs\npx.cmd`；写进 JSON 时反斜杠要转义成 `\\`）；mcp-remote 需要 Node ≥ 18，supergateway 新版要求 Node ≥ 20。
- 每个客户端窗口/会话都会拉起**独立的**桥进程，多开就是多进程；首次调用有 1–2s 冷启动（npx 还要查缓存）。
- 桥进程随客户端退出而退出，不需要额外清理；它不占端口，`netstat` 里看不到。

### 4.3 C. SSE 代理

先说清事实：Causeway **没有** SSE 端点（`GET /mcp` 返回 405），把客户端 URL 改成 `/mcp/sse` 之类是不可能通的。要 SSE，只能本机起一个代理，由代理对客户端讲 SSE、对 Causeway 讲 Streamable HTTP。

**supergateway 单跳（推荐）**：

```bash
npx -y supergateway --streamableHttp http://127.0.0.1:39217/mcp --oauth2Bearer cwk_5f3a9d2e7b104c8e --outputTransport sse --port 8000 --baseUrl http://127.0.0.1:8000 --ssePath /sse --messagePath /message
```

起来之后：`GET http://127.0.0.1:8000/sse` 订阅事件，`POST http://127.0.0.1:8000/message` 发消息（这两个动作由客户端完成，不用手拼）。

**mcp-proxy 两跳（已经配了 stdio 桥时复用）**：

```bash
uvx mcp-proxy --sse-port 8000 -- npx -y mcp-remote@latest http://127.0.0.1:39217/mcp --allow-http --transport http-only --header "Authorization: Bearer cwk_5f3a9d2e7b104c8e"
```

客户端侧（端点统一填 `http://127.0.0.1:8000/sse`）：

Cline：

```json
{
  "mcpServers": {
    "causeway": {
      "type": "sse",
      "url": "http://127.0.0.1:8000/sse",
      "disabled": false,
      "autoApprove": []
    }
  }
}
```

Continue：

```yaml
mcpServers:
  - name: causeway
    type: sse
    url: http://127.0.0.1:8000/sse
```

其他客户端把该端点填进各自的远端地址字段即可（Windsurf 填 `serverUrl`，VS Code 用 `"type": "sse"` + `url`，Claude Code 用 `--transport sse` + `--header` 若代理侧要鉴权）。

代价与风险，用之前先认：

- **代理进程必须常驻**。Causeway 的「MCP 自启」只管自己，不会帮你拉起代理；要开机可用得自己配计划任务或启动项。
- **代理不校验令牌**，8000 端口对本机所有进程开放。只在单机自用；`--cors` 只挡浏览器，挡不住本机程序。
- SSE 是「长连接下行 + 独立 POST 上行」，代理重启即断；`ssh_exec` 跑十几分钟这类长调用比直连更容易中途丢结果。
- `--port` 与 Causeway 的 39217 不要撞；8000 被占就换 8100 之类，客户端 URL 同步改。

### 4.4 三种方式对比

| 维度 | A. HTTP 直连 | B. stdio 桥接 | C. SSE 代理 |
| --- | --- | --- | --- |
| 额外依赖 | 无 | Node + npx（首次联网下载） | Node + npx，且进程常驻 |
| 常驻进程 | 无 | 随客户端起停 | 有，需自己托管 |
| 首次可用耗时 | 立即 | 1–2s（npx 冷启动） | 1–2s + 代理启动 |
| 鉴权 | 客户端直发 `Authorization` | 桥进程代发，令牌写在客户端配置里 | 代理侧无鉴权，令牌在代理进程里 |
| 故障面 | 客户端 ↔ 服务端 | 多一层进程，日志在客户端 Output | 多一层代理，断线重连最脆弱 |
| 适用 | 默认首选 | 客户端只会 stdio | 客户端只会 SSE |

同类问题排查见 [§6 排错对照](#6-附录-b排错对照)。

---

## 5. 附录 A：其他常见客户端的差异点

结构与上面同源，只列**必须改的键**，其余照抄最近的同类样例。

| 客户端 | 配置文件 | 关键差异 |
| --- | --- | --- |
| Gemini CLI | `~/.gemini/settings.json` | `mcpServers` + `url`，加 `"type": "http"` 可跳过传输探测；CLI：`gemini mcp add --transport http causeway <url>` |
| Antigravity | `~/.gemini/config/mcp_config.json` 或 `.agents/mcp_config.json` | 远端用 **`serverUrl`**，`url`/`httpUrl` 都无效 |
| Trae | VS Code 同款设置项 | 直接套用 §3.13 的 `servers` 结构 |
| JetBrains AI Assistant | Settings → Tools → AI Assistant → MCP | 多数版本只支持 stdio，用 §4.2 的桥接模板 |
| Roo Code / Kilo Code | 扩展内 `mcp_settings.json` | 与 Cline 同源（`mcpServers`），传输字段按各自版本核对 `streamableHttp` / `streamable-http` |
| Goose | `~/.config/goose/config.yaml` | 走 `goose configure` → Add Extension → Remote Extension (Streamable HTTP)，不手写 YAML 更稳 |
| LM Studio / Cherry Studio | 应用内 mcp.json | 接受 `mcpServers` + `url` + `headers`，与 Cursor 同形 |
| Raycast | 应用内表单 | Name + Transport: HTTP + URL，无配置文件 |

---

## 6. 附录 B：排错对照

| 现象 | 最可能的原因 | 处理 |
| --- | --- | --- |
| `401 invalid token` | 令牌含空格/换行；`Bearer` 重复；用了旧令牌 | 重新复制；确认头是 `Authorization: Bearer <token>` 单空格 |
| 客户端显示已连接但 0 工具 | 传输标识写错（Windsurf `url`→`serverUrl`、Cline `streamableHttp`、Continue `streamable-http`） | 按 §2 对照表逐字核对 |
| 请求返回 `405 Method Not Allowed` | 客户端先发 `GET /mcp` 做存活探测 | 服务端只收 POST；改用强制 http-only 的传输或升级客户端 |
| 返回 `403 origin not allowed` | 客户端带了非本机的 `Origin` 头 | 关掉该客户端的浏览器式探测；Causeway 只放行本机 Origin |
| 连接被拒绝 | MCP 服务没启动 / 端口不是 39217 | 设置页确认「开机自启」与端口；填 `0` 会随机分配端口 |
| `ssh_exec` 半途超时 | 客户端默认 30–60s 上限 | opencode/WorkBuddy 120000ms，Codex `tool_timeout_sec = 120`，Hermes `timeout: 120` |
| WSL / 容器 / 另一台机器连不上 | 服务只监听 `127.0.0.1` | 不要改绑定地址；用 `ssh -L 39217:127.0.0.1:39217` 或端口转发 |
| 桥接报 `Non-HTTPS URL` 后退出 | mcp-remote 默认只接受 HTTPS | 加 `--allow-http` |
| 桥接启动即退出，客户端只显示 disconnected | 端口/令牌错，或客户端 PATH 里没有 Node | 终端手跑同一条命令看真实报错；`command` 换 `npx.cmd` 绝对路径 |
| SSE 客户端连上但一直等不到响应 | 代理指向了不存在的 SSE 端点，或 `--outputTransport` 没开 | 先 `curl -N http://127.0.0.1:8000/sse` 看有没有 event 流 |
| 代理端口被占 / 换了端口后零工具 | 客户端 URL 还指向旧端口 | 同步改客户端里的 `http://127.0.0.1:<port>/sse` |
| 工具调用弹审批窗口 | 三档权限判定命中 `askAll` / 黑名单 | 属于预期行为；调权限请在应用设置里改，AI 不能改 |

写操作审批、权限继承与黑名单规则见 [README 的 MCP 接入章节](../README.md#mcp-接入)。
