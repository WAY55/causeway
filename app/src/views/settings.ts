import { api, type AppInfo, type McpStatus, type Settings, type WritePolicy } from "../api";
import { errorText, escapeHtml, toast, type View } from "../ui";

export async function mountSettings(root: HTMLElement): Promise<View> {
  const settings = await api.getSettings();
  const status = await api.mcpStatus();
  const info: AppInfo = await api.appInfo();

  root.innerHTML = `
    <div class="panel">
      <h3 style="margin:0 0 12px;font-size:13px;font-weight:500">行为</h3>
      <label class="field">
        <span>写操作确认策略（作用于 MCP 触发的增删改、执行命令、传文件、隧道）</span>
        <select id="st-policy">
          <option value="confirm">confirm — 窗口内弹窗确认（默认）</option>
          <option value="allow">allow — 直接执行</option>
          <option value="deny">deny — 拒绝所有写操作</option>
        </select>
      </label>
      <div class="grid-2">
        <label class="field">
          <span>连接超时（毫秒）</span>
          <input id="st-connect" type="number" min="1000" value="${settings.connectTimeoutMs}" />
        </label>
        <label class="field">
          <span>命令默认超时（毫秒）</span>
          <input id="st-exec" type="number" min="1000" value="${settings.execTimeoutMs}" />
        </label>
      </div>
      <div class="row end">
        <button class="primary" id="st-save">保存设置</button>
      </div>
    </div>

    <div class="panel">
      <h3 style="margin:0 0 12px;font-size:13px;font-weight:500">
        MCP 服务
        <span class="pill ${status.enabled ? "ok" : ""}" style="margin-left:8px">${
          status.enabled ? `运行中 :${status.port}` : "未启动"
        }</span>
      </h3>
      <div class="grid-2">
        <label class="field">
          <span>端口</span>
          <input id="st-port" type="number" min="1" max="65535" value="${settings.mcp.port}" />
        </label>
        <label class="field">
          <span>Bearer 令牌</span>
          <div class="row">
            <input id="st-token" value="${escapeHtml(settings.mcp.token)}" />
            <button class="ghost" id="st-regen" title="重新生成">重置</button>
          </div>
        </label>
      </div>
      <div class="row">
        <button class="primary" id="st-mcp-start">启动</button>
        <button class="ghost" id="st-mcp-stop">停止</button>
        <button class="ghost" id="st-copy">复制 opencode 配置</button>
        <span class="hint">仅监听 127.0.0.1</span>
      </div>
      <pre class="output" id="st-config" style="margin-top:12px;max-height:220px">加载中…</pre>
    </div>

    <div class="panel">
      <h3 style="margin:0 0 12px;font-size:13px;font-weight:500">关于</h3>
      <div class="hint">版本 ${escapeHtml(info.version)}</div>
      <div class="hint">数据目录 <code>${escapeHtml(info.dataDir)}</code></div>
      <div class="hint">日志 <code>${escapeHtml(info.logPath)}</code></div>
    </div>
  `;

  const policy = root.querySelector<HTMLSelectElement>("#st-policy")!;
  policy.value = settings.writePolicy;

  const refreshConfig = async () => {
    const text = await api.mcpConfig();
    root.querySelector("#st-config")!.textContent = text || "(令牌为空)";
  };
  void refreshConfig();

  root.querySelector("#st-save")!.addEventListener("click", async () => {
    const next: Settings = {
      writePolicy: policy.value as WritePolicy,
      connectTimeoutMs: Number(root.querySelector<HTMLInputElement>("#st-connect")!.value) || 15000,
      execTimeoutMs: Number(root.querySelector<HTMLInputElement>("#st-exec")!.value) || 60000,
      mcp: {
        enabled: settings.mcp.enabled,
        port: Number(root.querySelector<HTMLInputElement>("#st-port")!.value) || 39217,
        token: root.querySelector<HTMLInputElement>("#st-token")!.value.trim(),
      },
    };
    try {
      await api.saveSettings(next);
      Object.assign(settings, next);
      toast("设置已保存（端口与令牌改动在下次启动 MCP 时生效）");
      void refreshConfig();
    } catch (error) {
      toast(errorText(error), true);
    }
  });

  root.querySelector("#st-regen")!.addEventListener("click", () => {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    const token = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    root.querySelector<HTMLInputElement>("#st-token")!.value = token;
  });

  root.querySelector("#st-mcp-start")!.addEventListener("click", async () => {
    try {
      const status: McpStatus = await api.mcpStart();
      toast(`MCP 已启动：${status.url}`);
      void refreshConfig();
    } catch (error) {
      toast(errorText(error), true);
    }
  });

  root.querySelector("#st-mcp-stop")!.addEventListener("click", async () => {
    try {
      await api.mcpStop();
      toast("MCP 已停止");
      void refreshConfig();
    } catch (error) {
      toast(errorText(error), true);
    }
  });

  root.querySelector("#st-copy")!.addEventListener("click", async () => {
    const text = await api.mcpConfig();
    try {
      await navigator.clipboard.writeText(text);
      toast("配置片段已复制，可合并到 opencode.json");
    } catch {
      toast("复制失败，请手动选择下方的配置文本", true);
    }
  });

  return { dispose: () => undefined };
}
