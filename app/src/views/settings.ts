import {
  api,
  type AppInfo,
  type Host,
  type LockState,
  type McpStatus,
  type PermissionLevel,
  type PermissionRule,
  type Permissions,
  type Settings,
  type StartupState,
} from "../api";
import { emitBus, onBus } from "../bus";
import { applyLockState, lockNow, lockState, setLockShortcut } from "../lock";
import { LEVELS, LEVEL_NAME, resolvePermission } from "../permissions";
import { getPrefs, shortcutBinding, updatePrefs } from "../prefs";
import { SHORTCUT_DEFS, captureShortcut, displayCombo, validateShortcutChange } from "../shortcuts";
import { declaredPaths, displayPath } from "../stores/groups";
import { applyTheme, systemPrefersLight, THEMES, type ThemeChoice } from "../theme";
import { dialog, errorText, escapeHtml, icon, toast, type View } from "../ui";
import { openHostEditor } from "./host-editor";
import { openShortcutManager } from "./shortcuts";

const INHERIT_RULE: PermissionRule = { mode: "inherit", level: "askAll" };

function levelOptions(selected: PermissionLevel): string {
  return LEVELS.map(
    (level) =>
      `<option value="${level.id}"${level.id === selected ? " selected" : ""}>${escapeHtml(
        level.name,
      )}</option>`,
  ).join("");
}

/** 分组名：主机里用到的 + 已单独配置过的 + 显式建出来（可能是空的） */
function collectGroups(hosts: Host[], permissions: Permissions, declared: string[] = []): string[] {
  const names = new Set<string>();
  for (const host of hosts) {
    const name = host.group.trim();
    if (name) names.add(name);
  }
  for (const name of Object.keys(permissions.groups)) {
    if (name.trim()) names.add(name);
  }
  for (const name of declared) {
    if (name.trim()) names.add(name);
  }
  return Array.from(names).sort((a, b) => a.localeCompare(b, "zh-Hans-CN"));
}

/**
 * 把设置压成可比较的字符串：只留「单独配置」的分组、键排序、忽略运行期状态（mcp.enabled）。
 * 用来判断有没有未保存的改动——比手写 dirty 标记可靠（改回原值会自动变回「已是最新」）。
 */
function canon(settings: Settings): string {
  const groups = Object.entries(settings.permissions.groups)
    .filter(([, rule]) => rule.mode === "custom")
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, rule]) => [name, rule.level]);
  return JSON.stringify({
    level: settings.permissions.global,
    groups,
    blacklist: settings.permissions.blacklist,
    connect: settings.connectTimeoutMs,
    exec: settings.execTimeoutMs,
    mcp: {
      autoStart: settings.mcp.autoStart,
      port: settings.mcp.port,
      token: settings.mcp.token,
    },
  });
}

export async function mountSettings(root: HTMLElement): Promise<View> {
  let saved = await api.getSettings();
  let hosts = await api.getHosts();
  let status: McpStatus = await api.mcpStatus();
  let lockInfo: LockState = await api.lockState();
  // 自启读系统登录项；老系统 / 浏览器预览里拿不到就按「不支持」处理，不让整页挂掉
  let startup: StartupState = await api.startupState().catch(() => ({
    enabled: false,
    supported: false,
    target: "",
  }));
  const info: AppInfo = await api.appInfo();
  const defaults = await api.permissionDefaults().catch(() => [] as string[]);

  // 权限、超时、端口、令牌是「草稿」，点保存才落盘；
  // 随启动开关与启动/停止是即时生效，底部状态条只管草稿。
  const draft: Permissions = {
    global: saved.permissions.global,
    groups: { ...saved.permissions.groups },
    blacklist: [...saved.permissions.blacklist],
  };

  root.classList.add("settings-view");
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
      <h3 class="panel-title">
        启动
        <span class="pill" id="su-pill"></span>
      </h3>
      <label class="switch">
        <input type="checkbox" id="su-enabled" />
        <span>开机自启（登录系统后自动打开 Causeway）</span>
      </label>
      <div class="hint" id="su-note"></div>
      <div class="hint">
        这一项是即时生效的，不用点底部的「保存设置」；状态读的是系统里的登录项，
        所以在系统侧（Windows 的任务管理器「启动」、macOS 的登录项、Linux 的
        <code>~/.config/autostart</code>）关掉后，这里会跟着变。
      </div>
    </div>

    <div class="panel">
      <h3 class="panel-title">
        软件锁
        <span class="pill" id="lk-pill"></span>
      </h3>
      <label class="switch">
        <input type="checkbox" id="lk-enabled" />
        <span>启用软件锁（启用后下次启动即锁定，需先输入解锁密码）</span>
      </label>
      <div class="row lk-actions">
        <button class="ghost" id="lk-password">设置解锁密码</button>
        <button class="ghost" id="lk-now">立即加锁</button>
        <span class="hint" id="lk-password-note"></span>
      </div>
      <div class="grid-2">
        <label class="field">
          <span>空闲自动加锁</span>
          <select id="lk-idle">
            <option value="0">不启用</option>
            <option value="1">1 分钟</option>
            <option value="3">3 分钟</option>
            <option value="5">5 分钟</option>
            <option value="10">10 分钟</option>
            <option value="15">15 分钟</option>
            <option value="30">30 分钟</option>
            <option value="60">60 分钟</option>
          </select>
        </label>
        <div class="field">
          <span class="field-label">立即加锁快捷键</span>
          <div class="row">
            <button type="button" class="shortcut-capture" id="lk-shortcut" data-shortcut-capture>
              未设置
            </button>
            <button type="button" class="ghost" id="lk-shortcut-clear">清除</button>
          </div>
          <div class="field-hint">点按钮后按下组合键；需要 Ctrl / Alt / Meta 之一，Esc 取消。</div>
        </div>
      </div>
      <div class="hint">
        锁定时窗口被遮罩盖住，键盘焦点也不再进入界面；SSH 会话、隧道与 MCP 监听保持原状，
        解锁后接着用（锁定期间 MCP 工具调用会被拒绝）。解锁密码只以加盐哈希存进系统密钥环，
        不写 <code>config.json</code>；忘记后无法找回，需要删掉密钥环里的
        <code>app-lock</code> 条目重置。
      </div>
    </div>

    <div class="panel">
      <h3 class="panel-title">快捷键</h3>
      <div class="row">
        <button class="ghost" id="st-shortcuts">管理快捷键…</button>
        <span class="hint">共 <b id="st-shortcut-count"></b> 项可自定义，修改即刻生效并保存</span>
      </div>
      <div class="hint">
        完整快捷键表按类别列出：应用与导航、窗格与字号、终端动作、工具页，以及不可重绑的固定上下文按键。
        绑定保存在 <code>ui.json</code> 的 <code>shortcuts</code> 里；终端里纯 Ctrl+字母 属于远端输入，
        不会再被全局快捷键抢走。软件锁的立即加锁快捷键也收在同一张表里。
      </div>
    </div>

    <div class="panel">
      <h3 class="panel-title">
        MCP 服务
        <span class="pill" id="st-mcp-pill"></span>
      </h3>
      <div class="switch-line">
        <label class="switch">
          <input type="checkbox" id="st-autostart" />
          <span>随 Causeway 启动时自动开放监听</span>
        </label>
        <span class="hint" id="st-autostart-note" role="status" aria-live="polite"></span>
      </div>
      <div class="grid-2">
        <label class="field">
          <span>端口</span>
          <input id="st-port" type="number" min="1" max="65535" value="${saved.mcp.port}" />
        </label>
        <label class="field">
          <span>Bearer 令牌</span>
          <div class="row">
            <input id="st-token" value="${escapeHtml(saved.mcp.token)}" aria-label="Bearer 令牌" />
            <button class="ghost" id="st-regen" title="生成新令牌">重置</button>
          </div>
        </label>
      </div>
      <div class="row">
        <button class="primary" id="st-mcp-start">启动</button>
        <button class="ghost" id="st-mcp-stop">停止</button>
        <button class="ghost" id="st-copy">复制 opencode 配置</button>
        <span class="hint">仅监听 127.0.0.1</span>
      </div>
      <div class="hint">启动 / 停止只影响本次运行；端口与令牌改完先保存，下次启动才生效。</div>
      <pre class="output" id="st-config">加载中…</pre>
    </div>

    <div class="panel">
      <h3 class="panel-title">MCP 权限</h3>

      <div class="field-label" id="st-level-label">审批等级（全局默认，未单独配置的分组与主机按它执行）</div>
      <div class="level-cards" role="radiogroup" aria-labelledby="st-level-label" id="st-level-cards"></div>
      <div class="hint">
        覆盖关系：<strong>主机 &gt; 分组 &gt; 全局</strong>。每一级都可以选「继承上级」或「单独配置」，
        只有单独配置的那一级参与判定；全局没有上级，必须给出具体等级。
      </div>

      <h4 class="sub-title">分组级 <span class="sub-hint">未单独配置的分组跟随全局</span></h4>
      <div id="st-groups"></div>

      <h4 class="sub-title">主机级 <span class="sub-hint">点一行即可改这台主机的权限</span></h4>
      <div id="st-hosts"></div>

      <h4 class="sub-title">
        命令黑名单
        <span class="sub-hint">仅在「仅黑名单命令需审批」档生效；删除远端文件 / 主机同样要审批</span>
      </h4>
      <div id="st-blacklist"></div>

      <h4 class="sub-title">超时</h4>
      <div class="grid-2">
        <label class="field">
          <span>连接超时（毫秒）</span>
          <input id="st-connect" type="number" min="1000" value="${saved.connectTimeoutMs}" />
        </label>
        <label class="field">
          <span>命令默认超时（毫秒）</span>
          <input id="st-exec" type="number" min="1000" value="${saved.execTimeoutMs}" />
        </label>
      </div>
    </div>

    <div class="panel about-panel">
      <h3 class="panel-title">关于</h3>
      <div class="about-head">
        <span class="about-logo" aria-hidden="true">${icon("terminal", 16)}</span>
        <div class="about-head-text">
          <div class="about-title">Causeway <span class="about-ver">v${escapeHtml(info.version)}</span></div>
          <div class="about-tagline">跨平台 SSH 工作台 · 本地 MCP 服务</div>
        </div>
      </div>
      <p class="about-desc">
        用标签与分屏同时管理多台主机，集成多级分组、常用命令与参数占位符、SFTP 文件管理、
        ZMODEM 传输和按主机隔离的命令历史；内置本地 MCP 服务，供 AI 客户端在权限管控下调用终端与文件能力。
      </p>
      <p class="about-note">窗格布局、主题和历史记录只保存在本机；登录口令仅写入系统密钥环，不以明文落盘。</p>
      <div class="about-meta">
        <div class="about-row"><span class="about-key">数据目录</span><code class="about-val">${escapeHtml(info.dataDir)}</code></div>
        <div class="about-row"><span class="about-key">日志</span><code class="about-val">${escapeHtml(info.logPath)}</code></div>
      </div>
    </div>

    <div class="settings-bar">
      <span class="settings-state" id="st-state" role="status" aria-live="polite">已是最新</span>
      <span class="grow"></span>
      <button class="ghost" id="st-discard" disabled>放弃改动</button>
      <button class="primary" id="st-save" disabled>保存设置</button>
    </div>
  `;

  const q = <T extends HTMLElement>(selector: string) => root.querySelector<T>(selector)!;
  const stateEl = q<HTMLElement>("#st-state");
  const saveBtn = q<HTMLButtonElement>("#st-save");
  const discardBtn = q<HTMLButtonElement>("#st-discard");
  const connectInput = q<HTMLInputElement>("#st-connect");
  const execInput = q<HTMLInputElement>("#st-exec");
  const portInput = q<HTMLInputElement>("#st-port");
  const tokenInput = q<HTMLInputElement>("#st-token");
  const autostartSwitch = q<HTMLInputElement>("#st-autostart");
  const autostartNote = q<HTMLElement>("#st-autostart-note");
  const statusPill = q<HTMLElement>("#st-mcp-pill");
  const startBtn = q<HTMLButtonElement>("#st-mcp-start");
  const stopBtn = q<HTMLButtonElement>("#st-mcp-stop");
  const cardsWrap = q<HTMLElement>("#st-level-cards");
  const groupWrap = q<HTMLElement>("#st-groups");
  const hostWrap = q<HTMLElement>("#st-hosts");
  const blWrap = q<HTMLElement>("#st-blacklist");

  let dirty = false;
  let saving = false;

  /* ---------------------------------------------------------- 草稿读写 */

  const collect = (): Settings => ({
    permissions: {
      global: draft.global,
      groups: Object.fromEntries(
        Object.entries(draft.groups).filter(([, rule]) => rule.mode === "custom"),
      ),
      blacklist: draft.blacklist,
    },
    connectTimeoutMs: Number(connectInput.value) || 15000,
    execTimeoutMs: Number(execInput.value) || 60000,
    mcp: {
      enabled: status.enabled,
      autoStart: autostartSwitch.checked,
      port: Number(portInput.value) || 39217,
      token: tokenInput.value.trim(),
    },
    // 软件锁是即时生效的（见下面的软件锁一节），这里只是把当前值原样带回，
    // 不参与「未保存的改动」判定，免得切一次锁就让整页变脏
    lock: {
      enabled: lockInfo.enabled,
      idleMinutes: lockInfo.idleMinutes,
      // 以统一快捷键表为准，别拿本页打开时的旧快照覆盖后端字段
      shortcut: shortcutBinding("lock.now"),
    },
  });

  const syncBar = () => {
    dirty = canon(collect()) !== canon(saved);
    stateEl.textContent = saving ? "保存中…" : dirty ? "有未保存的改动" : "已是最新";
    stateEl.classList.toggle("is-dirty", dirty && !saving);
    saveBtn.disabled = !dirty || saving;
    discardBtn.disabled = !dirty || saving;
  };

  /* ---------------------------------------------------------- 等级：三选一 */

  const renderCards = () => {
    cardsWrap.innerHTML = LEVELS.map(
      (level) => `
      <label class="level-card${level.id === draft.global ? " is-on" : ""}" title="${escapeHtml(
        level.scope,
      )}">
        <input type="radio" name="st-perm-level" value="${level.id}"${
          level.id === draft.global ? " checked" : ""
        } />
        <span class="level-card-name">${escapeHtml(level.name)}</span>
        <span class="level-card-desc">${escapeHtml(level.summary)}</span>
      </label>`,
    ).join("");
  };

  cardsWrap.addEventListener("change", (event) => {
    const input = event.target as HTMLInputElement;
    if (input.name !== "st-perm-level") return;
    draft.global = input.value as PermissionLevel;
    cardsWrap.querySelectorAll<HTMLElement>(".level-card").forEach((card) => {
      card.classList.toggle("is-on", card.querySelector("input")?.checked === true);
    });
    renderGroups();
    renderHosts();
    syncBar();
  });

  /* ---------------------------------------------------------- 分组 / 主机 */

  const renderGroups = () => {
    const names = collectGroups(hosts, draft, declaredPaths());
    if (!names.length) {
      groupWrap.innerHTML = `<div class="hint">还没有分组。在主机编辑里填了「分组」后，这里会出现对应的一行。</div>`;
      return;
    }
    groupWrap.innerHTML = `
      <div class="perm-rows">
        <div class="perm-row perm-head" aria-hidden="true">
          <span>分组</span><span>取值方式</span><span>等级</span><span>生效结果</span><span></span>
        </div>
        ${names
          .map((name) => {
            const rule = draft.groups[name] ?? INHERIT_RULE;
            const custom = rule.mode === "custom";
            return `<div class="perm-row ${custom ? "is-custom" : "is-inherit"}" data-group="${escapeHtml(
              name,
            )}">
              <span class="perm-name">${escapeHtml(displayPath(name))}</span>
              <select data-mode aria-label="分组「${escapeHtml(name)}」的取值方式">
                <option value="inherit"${custom ? "" : " selected"}>继承上级</option>
                <option value="custom"${custom ? " selected" : ""}>单独配置</option>
              </select>
              <select data-level aria-label="分组「${escapeHtml(name)}」的权限等级"${
                custom ? "" : " disabled"
              }>${levelOptions(rule.level)}</select>
              <span class="perm-effect">${escapeHtml(
                LEVEL_NAME[resolvePermission(draft, name, rule).level],
              )}</span>
              <span></span>
            </div>`;
          })
          .join("")}
      </div>`;

    groupWrap.querySelectorAll<HTMLElement>(".perm-row[data-group]").forEach((row) => {
      const name = row.dataset.group ?? "";
      const mode = row.querySelector<HTMLSelectElement>("[data-mode]")!;
      const level = row.querySelector<HTMLSelectElement>("[data-level]")!;
      const apply = () => {
        const custom = mode.value === "custom";
        // 继承时下拉对齐到全局等级并禁用：看到的就是当前生效值，切到单独配置也不会跳变
        if (!custom) level.value = draft.global;
        level.disabled = !custom;
        const rule: PermissionRule = {
          mode: custom ? "custom" : "inherit",
          level: level.value as PermissionLevel,
        };
        draft.groups[name] = rule;
        row.classList.toggle("is-custom", custom);
        row.classList.toggle("is-inherit", !custom);
        row.querySelector<HTMLElement>(".perm-effect")!.textContent =
          LEVEL_NAME[resolvePermission(draft, name, rule).level];
        renderHosts();
        syncBar();
      };
      mode.addEventListener("change", apply);
      level.addEventListener("change", apply);
    });
  };

  const editHost = async (hostId: string) => {
    const host = hosts.find((item) => item.id === hostId);
    if (!host) return;
    const result = await openHostEditor(host);
    if (!result) return;
    hosts = await api.getHosts();
    saved = await api.getSettings();
    renderGroups();
    renderHosts();
    syncBar();
  };

  const renderHosts = () => {
    if (!hosts.length) {
      hostWrap.innerHTML = `<div class="hint">还没有主机。</div>`;
      return;
    }
    const sorted = hosts
      .slice()
      .sort((a, b) => (a.group || "").localeCompare(b.group || "") || a.name.localeCompare(b.name));
    hostWrap.innerHTML = `
      <div class="perm-rows">
        <div class="perm-row perm-head" aria-hidden="true">
          <span>主机</span><span>分组</span><span>取值方式</span><span>生效结果</span><span></span>
        </div>
        ${sorted
          .map((host) => {
            const custom = host.permission.mode === "custom";
            const effective = resolvePermission(draft, host.group, host.permission);
            return `<button type="button" class="perm-row perm-row-btn ${
              custom ? "is-custom" : "is-inherit"
            }" data-host-id="${escapeHtml(host.id)}"
              title="${escapeHtml(`${host.username}@${host.host}:${host.port}`)}"
              aria-label="编辑主机 ${escapeHtml(host.name)} 的权限，当前生效 ${escapeHtml(
                LEVEL_NAME[effective.level],
              )}">
              <span class="perm-name">${escapeHtml(host.name)}</span>
              <span class="perm-tag">${escapeHtml(host.group.trim() ? displayPath(host.group.trim()) : "未分组")}</span>
              <span class="perm-mode">${custom ? "单独配置" : "继承分组"}</span>
              <span class="perm-effect">${escapeHtml(LEVEL_NAME[effective.level])}</span>
              <span class="perm-action">调整</span>
            </button>`;
          })
          .join("")}
      </div>`;

    hostWrap.querySelectorAll<HTMLButtonElement>(".perm-row-btn").forEach((button) => {
      button.addEventListener("click", () => void editHost(button.dataset.hostId ?? ""));
    });
  };

  /* ---------------------------------------------------------- 黑名单 */

  const focusBlacklistInput = () => {
    root.querySelector<HTMLInputElement>("#st-bl-input")?.focus();
  };

  const addBlacklist = (raw: string) => {
    const items = raw
      .split(/[\n,;]/)
      .map((item) => item.trim())
      .filter(Boolean);
    if (!items.length) return;
    const known = new Set(draft.blacklist.map((item) => item.toLowerCase()));
    let added = 0;
    for (const item of items) {
      const key = item.toLowerCase();
      if (known.has(key)) continue;
      known.add(key);
      draft.blacklist.push(item);
      added += 1;
    }
    renderBlacklist();
    focusBlacklistInput();
    if (!added) toast("这些条目已经在黑名单里了");
    syncBar();
  };

  const renderBlacklist = () => {
    const chips = draft.blacklist
      .map(
        (item, index) => `<span class="bl-chip">
          <span class="bl-chip-text">${escapeHtml(item)}</span>
          <button type="button" class="bl-chip-x" data-bl-remove="${index}"
            aria-label="移除黑名单条目 ${escapeHtml(item)}" title="移除">×</button>
        </span>`,
      )
      .join("");

    blWrap.innerHTML = `
      <div class="bl-chips">${
        chips || `<span class="hint">暂无条目。此时「仅黑名单命令需审批」等价于不审批任何命令。</span>`
      }</div>
      <div class="row bl-add">
        <input id="st-bl-input" placeholder="输入命令名或片段，回车添加（可粘贴多行 / 逗号分隔）"
          aria-label="新增黑名单条目" />
        <button class="ghost" type="button" id="st-bl-defaults"${
          defaults.length ? "" : " disabled"
        }>恢复默认</button>
      </div>
      <div class="hint">
        共 ${draft.blacklist.length} 条。只写命令名按词匹配，能穿透 <code>sudo</code>、<code>bash -c</code>、
        <code>$( )</code> 等写法；含空格（如 <code>rm -rf /</code>）按子串匹配。
        <kbd>Enter</kbd> 添加，输入框为空时按 <kbd>Backspace</kbd> 删最后一条。
      </div>`;

    const input = root.querySelector<HTMLInputElement>("#st-bl-input")!;
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        addBlacklist(input.value);
      } else if (event.key === "Backspace" && !input.value && draft.blacklist.length) {
        event.preventDefault();
        draft.blacklist.pop();
        renderBlacklist();
        focusBlacklistInput();
        syncBar();
      }
    });

    blWrap.querySelectorAll<HTMLButtonElement>("[data-bl-remove]").forEach((button) => {
      button.addEventListener("click", () => {
        draft.blacklist.splice(Number(button.dataset.blRemove), 1);
        renderBlacklist();
        focusBlacklistInput();
        syncBar();
      });
    });

    root.querySelector<HTMLButtonElement>("#st-bl-defaults")?.addEventListener("click", () => {
      draft.blacklist = [...defaults];
      renderBlacklist();
      focusBlacklistInput();
      syncBar();
    });
  };

  /* ---------------------------------------------------------- 软件锁 */

  const lockSwitch = q<HTMLInputElement>("#lk-enabled");
  const lockPill = q<HTMLElement>("#lk-pill");
  const lockPasswordBtn = q<HTMLButtonElement>("#lk-password");
  const lockPasswordNote = q<HTMLElement>("#lk-password-note");
  const lockIdle = q<HTMLSelectElement>("#lk-idle");
  const lockShortcutBtn = q<HTMLButtonElement>("#lk-shortcut");
  const lockShortcutClear = q<HTMLButtonElement>("#lk-shortcut-clear");
  const lockNowBtn = q<HTMLButtonElement>("#lk-now");

  /**
   * 软件锁不走底部「保存设置」条：改密码、关锁都要当场验密码，
   * 把口令塞进草稿对象再统一保存既没必要也不安全。
   * 所以这一节是即时生效，改完立刻落盘。
   */
  const renderLockPanel = () => {
    const on = lockInfo.enabled;
    const lockCombo = shortcutBinding("lock.now");
    lockSwitch.checked = on;
    lockPill.textContent = on ? "已启用" : "已关闭";
    lockPill.classList.toggle("ok", on);
    lockPasswordBtn.textContent = lockInfo.hasPassword ? "修改解锁密码" : "设置解锁密码";
    lockPasswordNote.textContent = lockInfo.hasPassword
      ? "已设置 · 系统密钥环里只有加盐哈希"
      : "尚未设置密码，启用软件锁前必须先设置";
    lockIdle.value = String(lockInfo.idleMinutes);
    // 锁没启用时，空闲时间与快捷键都不会生效，置灰比留着让人误以为已生效好
    lockIdle.disabled = !on;
    lockShortcutBtn.disabled = !on;
    lockShortcutClear.disabled = !on || !lockCombo;
    lockShortcutBtn.textContent = lockCombo ? displayCombo(lockCombo) : "未设置";
    lockNowBtn.disabled = !on;
  };

  /** 后端返回的新状态：同步到本页、状态栏与外壳 */
  const commitLock = (next: LockState) => {
    lockInfo = next;
    applyLockState(next);
    renderLockPanel();
    syncBar();
  };

  /** 要一次当前密码；取消返回 null */
  const promptCurrentPassword = async (title: string): Promise<string | null> => {
    const result = await dialog({
      title,
      body: "关闭软件锁需要验证当前密码。",
      fields: [{ id: "password", label: "当前密码", secret: true }],
      actions: [{ label: "取消" }, { label: "确定", primary: true }],
    });
    if (!result || result.action === "取消") return null;
    return result.values.password ?? "";
  };

  /** 设置 / 修改解锁密码；成功返回 true */
  const changePassword = async (): Promise<boolean> => {
    const needCurrent = lockInfo.hasPassword;
    const result = await dialog({
      title: needCurrent ? "修改解锁密码" : "设置解锁密码",
      body: needCurrent
        ? "先验证当前密码。新密码至少 4 位。"
        : "解锁密码至少 4 位，只保存加盐哈希；忘记后无法找回。",
      fields: [
        ...(needCurrent ? [{ id: "current", label: "当前密码", secret: true }] : []),
        { id: "next", label: "新密码", secret: true },
        { id: "confirm", label: "确认新密码", secret: true },
      ],
      actions: [{ label: "取消" }, { label: "保存", primary: true }],
    });
    if (!result || result.action === "取消") return false;

    const next = result.values.next ?? "";
    if (next !== result.values.confirm) {
      toast("两次输入的密码不一致", true);
      return false;
    }
    if (next.trim().length < 4) {
      toast("密码至少 4 位", true);
      return false;
    }
    try {
      commitLock(
        await api.lockSetPassword(needCurrent ? result.values.current || null : null, next),
      );
      toast(needCurrent ? "解锁密码已更新" : "解锁密码已设置");
      return true;
    } catch (error) {
      toast(errorText(error), true);
      return false;
    }
  };

  lockSwitch.addEventListener("change", async () => {
    const wanted = lockSwitch.checked;
    lockSwitch.disabled = true;
    try {
      if (wanted && !lockInfo.hasPassword) {
        // 启用前必须有密码：先引导设置，设完顺手把锁打开，不用再点一次
        lockSwitch.checked = false;
        toast("请先设置解锁密码", true);
        if (await changePassword()) commitLock(await api.lockSetEnabled(true));
        return;
      }
      if (!wanted) {
        lockSwitch.checked = true; // 密码验过才真正关，先回显成「仍启用」
        const password = await promptCurrentPassword("关闭软件锁");
        if (password === null) return;
        commitLock(await api.lockSetEnabled(false, password));
        toast("软件锁已关闭");
        return;
      }
      commitLock(await api.lockSetEnabled(true));
      toast("软件锁已启用");
    } catch (error) {
      toast(errorText(error), true);
    } finally {
      lockSwitch.disabled = false;
      renderLockPanel();
    }
  });

  lockPasswordBtn.addEventListener("click", () => void changePassword());

  lockIdle.addEventListener("change", async () => {
    const minutes = Number(lockIdle.value) || 0;
    try {
      commitLock(await api.lockSetIdle(minutes));
      toast(minutes > 0 ? `空闲 ${minutes} 分钟后自动加锁` : "已关闭空闲自动加锁");
    } catch (error) {
      toast(errorText(error), true);
      renderLockPanel();
    }
  });

  lockShortcutBtn.addEventListener("click", async () => {
    if (!lockInfo.enabled || lockShortcutBtn.classList.contains("is-capturing")) return;
    lockShortcutBtn.textContent = "按下组合键…";
    lockShortcutBtn.classList.add("is-capturing");
    const combo = await captureShortcut({
      validate: (next) => validateShortcutChange("lock.now", next, shortcutBinding),
      onInvalid: (message) => toast(message, true),
    });
    lockShortcutBtn.classList.remove("is-capturing");
    if (!combo) {
      renderLockPanel();
      return;
    }
    await setLockShortcut(combo);
    // 同步本页持有的旧配置副本（collect() 会把 lock.shortcut 原样带回），
    // 否则随后保存设置会把后端旧字段写回旧值
    lockInfo = lockState() ?? lockInfo;
    toast(`加锁快捷键已设为 ${displayCombo(combo)}`);
    renderLockPanel();
  });

  lockShortcutClear.addEventListener("click", async () => {
    await setLockShortcut("");
    lockInfo = lockState() ?? lockInfo;
    toast("已清除加锁快捷键");
    renderLockPanel();
  });

  // 走 lock.ts 的封装而不是直接调后端：只有它会顺带把遮罩盖上来
  lockNowBtn.addEventListener("click", () => void lockNow());

  renderLockPanel();

  /* ---------------------------------------------------------- 开机自启 */

  const startupSwitch = q<HTMLInputElement>("#su-enabled");
  const startupPill = q<HTMLElement>("#su-pill");
  const startupNote = q<HTMLElement>("#su-note");

  /**
   * 和软件锁一样是即时生效，不进底部草稿条：它改的是系统登录项，
   * 不存在「先改了再一起保存」的中间态，撤回也没意义。
   */
  const renderStartupPanel = () => {
    startupSwitch.checked = startup.enabled;
    startupSwitch.disabled = !startup.supported;
    startupPill.textContent = !startup.supported ? "不支持" : startup.enabled ? "已开启" : "已关闭";
    startupPill.classList.toggle("ok", startup.enabled);
    if (!startup.supported) {
      startupNote.textContent =
        "当前系统没有可用的自启入口；这一项只在 Windows / macOS / Linux 桌面上生效。";
    } else if (startup.enabled) {
      startupNote.textContent = `已登记到系统，登录后自动运行：${startup.target}`;
    } else if (startup.target) {
      // 系统里那条指向旧路径（软件搬过目录 / 换过版本）：提示重开会改写，而不是假装没登记
      startupNote.textContent = `系统里登记的路径指向别处（${startup.target}）；打开开关会改成当前程序路径。`;
    } else {
      startupNote.textContent = "未登记 · 登录系统后不会自动启动。";
    }
  };

  startupSwitch.addEventListener("change", async () => {
    const wanted = startupSwitch.checked;
    startupSwitch.disabled = true;
    try {
      startup = await api.startupSet(wanted);
      toast(wanted ? "已开启开机自启" : "已关闭开机自启");
    } catch (error) {
      toast(errorText(error), true);
      startup = await api.startupState().catch(() => startup);
    } finally {
      renderStartupPanel();
    }
  });

  renderStartupPanel();

  /* ---------------------------------------------------------- MCP 状态 */

  const refreshStatus = (next: McpStatus) => {
    status = next;
    statusPill.textContent = status.enabled ? `运行中 :${status.port}` : "未启动";
    statusPill.classList.toggle("ok", status.enabled);
    autostartSwitch.checked = status.autoStart;
    autostartNote.textContent = status.autoStart
      ? `已记住 · 下次启动监听 127.0.0.1:${status.port}`
      : "未开启 · 下次启动不会监听";
    startBtn.disabled = status.enabled;
    stopBtn.disabled = !status.enabled;
  };

  const refreshConfig = async () => {
    const text = await api.mcpConfig();
    root.querySelector("#st-config")!.textContent = text || "(令牌为空)";
  };

  refreshStatus(status);
  renderCards();
  renderGroups();
  renderHosts();
  renderBlacklist();
  syncBar();
  void refreshConfig();

  autostartSwitch.addEventListener("change", async () => {
    const wanted = autostartSwitch.checked;
    autostartSwitch.disabled = true;
    try {
      await api.mcpSetAutostart(wanted);
      saved = await api.getSettings();
      refreshStatus(await api.mcpStatus());
      toast(wanted ? "已记住：下次启动自动开放监听" : "已取消：下次启动不再自动监听");
    } catch (error) {
      autostartSwitch.checked = !wanted;
      toast(errorText(error), true);
    } finally {
      autostartSwitch.disabled = false;
      syncBar();
    }
  });

  /* ---------------------------------------------------------- 保存 / 放弃 */

  const applySaved = () => {
    draft.global = saved.permissions.global;
    draft.groups = { ...saved.permissions.groups };
    draft.blacklist = [...saved.permissions.blacklist];
    connectInput.value = String(saved.connectTimeoutMs);
    execInput.value = String(saved.execTimeoutMs);
    portInput.value = String(saved.mcp.port);
    tokenInput.value = saved.mcp.token;
    autostartSwitch.checked = saved.mcp.autoStart;
    renderCards();
    renderGroups();
    renderHosts();
    renderBlacklist();
    syncBar();
  };

  const save = async () => {
    const next = collect();
    if (next.mcp.autoStart && !next.mcp.token) {
      toast("令牌为空，MCP 无法启动；先点「重置」生成一个令牌", true);
      tokenInput.focus();
      return;
    }
    if (saving) return;
    saving = true;
    saveBtn.textContent = "保存中…";
    syncBar();
    try {
      saved = await api.saveSettings(next);
      applySaved();
      toast("设置已保存");
      void refreshConfig();
    } catch (error) {
      toast(errorText(error), true);
    } finally {
      saving = false;
      saveBtn.textContent = "保存设置";
      syncBar();
    }
  };

  saveBtn.addEventListener("click", () => void save());

  discardBtn.addEventListener("click", async () => {
    try {
      saved = await api.getSettings();
      hosts = await api.getHosts();
      applySaved();
      toast("已放弃未保存的改动");
    } catch (error) {
      toast(errorText(error), true);
    }
  });

  [connectInput, execInput, portInput, tokenInput].forEach((input) => {
    input.addEventListener("input", () => syncBar());
  });

  // 设置页在舞台里，Ctrl+S 只在这个页面生效（全局快捷键不接管它）
  root.addEventListener("keydown", (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
      event.preventDefault();
      void save();
    }
  });

  /* ---------------------------------------------------------- 外观 */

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

  root.querySelector<HTMLButtonElement>("#st-shortcuts")!.addEventListener("click", () => {
    openShortcutManager();
  });
  root.querySelector<HTMLElement>("#st-shortcut-count")!.textContent = String(SHORTCUT_DEFS.length);

  root.querySelector("#st-regen")!.addEventListener("click", () => {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    const token = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    tokenInput.value = token;
    syncBar();
  });

  startBtn.addEventListener("click", async () => {
    startBtn.disabled = true;
    try {
      refreshStatus(await api.mcpStart());
      toast(`MCP 已启动：${status.url}`);
      void refreshConfig();
    } catch (error) {
      toast(errorText(error), true);
      refreshStatus(await api.mcpStatus().catch(() => status));
    }
  });

  stopBtn.addEventListener("click", async () => {
    stopBtn.disabled = true;
    try {
      await api.mcpStop();
      refreshStatus(await api.mcpStatus());
      toast("MCP 已停止，下次启动仍按上面的开关决定是否监听");
      void refreshConfig();
    } catch (error) {
      toast(errorText(error), true);
      refreshStatus(await api.mcpStatus().catch(() => status));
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

  return {
    dispose: () => {
      offTheme();
      if (dirty) toast("设置页有未保存的改动，已丢弃");
    },
  };
}
