import { api, type AppInfo, type McpStatus, type Settings, type WritePolicy } from "../api";
import { emitBus, onBus } from "../bus";
import { getPrefs, updatePrefs } from "../prefs";
import { applyTheme, systemPrefersLight, THEMES, type ThemeChoice } from "../theme";
import { errorText, escapeHtml, toast, type View } from "../ui";

export async function mountSettings(root: HTMLElement): Promise<View> {
  const settings = await api.getSettings();
  const status = await api.mcpStatus();
  const info: AppInfo = await api.appInfo();

  root.innerHTML = `
    <div class="panel">
      <h3 class="panel-title">外观</h3>
      <div class="theme-grid">
        ${THEMES.filter((theme) => theme.id !== "auto")
          .map(
            (theme) => `
          <button type="button" class="theme-tile${theme.id === getPrefs().theme ? " active" : ""}" data-theme="${theme.id}">
            <span class="theme-swatch" aria-hidden="true">
              ${theme.swatch.map((color) => `<i style="background:${color}"></i>`).join("")}
            </span>
            <span class="theme-name">${escapeHtml(theme.name)}</span>
            <span class="theme-desc">${escapeHtml(theme.desc)}</span>
          </button>`,
          )
          .join("")}
      </div>
      <label class="switch">
        <input type="checkbox" id="st-auto" ${getPrefs().theme === "auto" ? "checked" : ""} />
        <span>跟随系统深浅色（浅色用日光，深色用午夜）</span>
      </label>
      <label class="switch">
        <input type="checkbox" id="st-capture" ${getPrefs().captureTerminalHistory ? "checked" : ""} />
        <span>把终端里输入的命令也记入历史命令</span>
      </label>
      <div class="hint">
        历史命令按行明文保存在 <code>history.json</code>；如果经常在终端里输入口令（如 <code>sudo</code>、数据库密码），建议关闭此项。
      </div>
      <div class="hint">主题与窗格布局保存在数据目录的 <code>ui.json</code>，下次启动自动恢复。</div>
    </div>

    <div class="panel">
      <h3 class="panel-title">行为</h3>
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
      <h3 class="panel-title">
        MCP 服务
        <span class="pill ${status.enabled ? "ok" : ""}">${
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
      <pre class="output" id="st-config">加载中…</pre>
    </div>

    <div class="panel">
      <h3 class="panel-title">关于</h3>
      <div class="hint">版本 ${escapeHtml(info.version)}</div>
      <div class="hint">数据目录 <code>${escapeHtml(info.dataDir)}</code></div>
      <div class="hint">日志 <code>${escapeHtml(info.logPath)}</code></div>
    </div>
  `;

  const policy = root.querySelector<HTMLSelectElement>("#st-policy")!;
  policy.value = settings.writePolicy;

  const autoSwitch = root.querySelector<HTMLInputElement>("#st-auto")!;

  /** 顶栏换主题时，这一页的选中态也要跟上 */
  const syncThemeTiles = () => {
    const current = getPrefs().theme;
    autoSwitch.checked = current === "auto";
    root.querySelectorAll<HTMLElement>("[data-theme]").forEach((node) => {
      node.classList.toggle("active", node.dataset.theme === current);
    });
  };
  const offTheme = onBus("theme", syncThemeTiles);

  root.querySelectorAll<HTMLElement>("[data-theme]").forEach((button) => {
    button.addEventListener("click", () => {
      const choice = button.dataset.theme as ThemeChoice;
      updatePrefs({ theme: choice });
      applyTheme(choice);
      emitBus("theme");
    });
  });

  autoSwitch.addEventListener("change", (event) => {
    const checked = (event.target as HTMLInputElement).checked;
    const choice: ThemeChoice = checked ? "auto" : systemPrefersLight() ? "daylight" : "midnight";
    updatePrefs({ theme: choice });
    applyTheme(choice);
    emitBus("theme");
  });

  root.querySelector<HTMLInputElement>("#st-capture")!.addEventListener("change", (event) => {
    updatePrefs({ captureTerminalHistory: (event.target as HTMLInputElement).checked });
  });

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

  return { dispose: offTheme };
}
