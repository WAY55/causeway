/**
 * 应用外壳：顶栏 + 图标栏/窗格/舞台/状态栏。
 *
 * 职责边界：
 *   layout    —— 窗格怎么摆（停靠、尺寸、显隐）
 *   workspace —— 标签与内容区
 *   sessions  —— 会话与终端实例
 *   panes/*   —— 三类窗格的内容
 *   main      —— 把上面几层接起来，处理全局快捷键、主题、MCP 确认弹窗
 */

import { api, onMcpConfirm, type ConfirmRequest, type Host } from "./api";
import { emitBus, onBus } from "./bus";
import type { AppContext } from "./context";
import { Layout } from "./layout";
import { createHistoryPane } from "./panes/history-pane";
import { createSessionsPane } from "./panes/sessions-pane";
import { createSnippetsPane } from "./panes/snippets-pane";
import {
  flushPrefs,
  getPrefs,
  LAYOUT_PRESETS,
  loadPrefs,
  matchedPreset,
  onPrefsChange,
  toggleAllPanes,
  togglePane,
  updatePrefs,
  applyPreset,
} from "./prefs";
import { Sessions } from "./sessions";
import { loadHistory } from "./stores/history";
import { loadSnippets } from "./stores/snippets";
import { applyTheme, themeMeta, THEMES, watchSystemTheme, type ThemeChoice } from "./theme";
import { closePopover, escapeHtml, errorText, icon, isPopoverOpen, popover, toast } from "./ui";
import { openHostEditor } from "./views/host-editor";
import { Workspace } from "./workspace";

const app = document.getElementById("app")!;
app.className = "app";
app.innerHTML = `
  <header class="topbar">
    <div class="brand">
      <span class="brand-dot"></span>
      <span class="brand-name">Causeway</span>
      <span class="brand-sub">SSH 工作台</span>
    </div>
    <button type="button" class="top-btn" id="btn-layout">${icon("layout", 14)}<span id="layout-label">经典三栏</span></button>
    <span class="grow"></span>
    <span class="top-hint">单击会话切换 · 双击标题重命名</span>
    <button type="button" class="top-btn primary" id="btn-new-session">${icon("plus", 14)}新建会话</button>
  </header>
  <div class="body" id="body"></div>
  <footer class="statusbar">
    <div class="status-active" id="status-active"></div>
    <span class="grow"></span>
    <div class="status-meta">
      <span id="status-count"></span>
      <span class="status-sep"></span>
      <button type="button" class="status-theme" id="status-theme"></button>
    </div>
  </footer>`;

const bodyEl = document.getElementById("body")!;
const layoutLabel = document.getElementById("layout-label")!;
const statusActive = document.getElementById("status-active")!;
const statusCount = document.getElementById("status-count")!;
const statusTheme = document.getElementById("status-theme")!;

let hosts: Host[] = [];
const ctx = {} as AppContext;
const sessions = new Sessions();

const layout = new Layout(bodyEl, [
  { key: "sessions", title: "会话", icon: "sessions", create: () => createSessionsPane(ctx) },
  { key: "history", title: "历史命令", icon: "history", create: () => createHistoryPane(ctx) },
  { key: "snippets", title: "常用命令", icon: "snippets", create: () => createSnippetsPane(ctx) },
]);

const workspace = new Workspace(layout.stage, sessions, () => hosts);

/* ------------------------------------------------------------------ 外壳行为 */

async function reloadHosts(): Promise<void> {
  hosts = await api.getHosts();
  emitBus("hosts");
}

async function openSession(host: Host): Promise<void> {
  const id = sessions.create(host);
  workspace.openTerminal(id);
  await sessions.connect(id, host);
}

async function editHost(host: Host | null): Promise<void> {
  const result = await openHostEditor(host);
  if (!result) return;
  await reloadHosts();
  if (result === "deleted") toast("主机已删除");
}

Object.assign(ctx, {
  sessions,
  workspace,
  layout,
  getHosts: () => hosts,
  reloadHosts,
  openSession,
  openTool: (hostId: string, tool: "command" | "sftp" | "tunnels") => workspace.openTool(hostId, tool),
  openSettings: () => workspace.openSettings(),
  editHost,
});

workspace.onNewSession = () => openHostPicker(document.getElementById("btn-new-session")!);

/* ------------------------------------------------------------------ 主题 */

function syncThemeUi(): void {
  const choice = getPrefs().theme;
  const meta = themeMeta(choice);
  statusTheme.textContent = meta.name;
  statusTheme.title = `配色主题：${meta.name}（点击切换）`;
}

function setTheme(choice: ThemeChoice): void {
  updatePrefs({ theme: choice });
  applyTheme(choice);
  sessions.applyTheme();
  syncThemeUi();
  emitBus("theme");
}

function openThemeMenu(anchor: HTMLElement): void {
  const current = getPrefs().theme;
  const menu = document.createElement("div");
  menu.className = "menu theme-menu";
  menu.innerHTML = `
    <div class="menu-head">配色主题</div>
    ${THEMES.map(
      (theme) => `
      <button type="button" class="theme-option${theme.id === current ? " active" : ""}" data-theme-id="${theme.id}">
        <span class="theme-swatch" aria-hidden="true">
          ${theme.swatch.map((color) => `<i style="background:${color}"></i>`).join("")}
        </span>
        <span class="theme-text">
          <b>${escapeHtml(theme.name)}</b>
          <small>${escapeHtml(theme.desc)}</small>
        </span>
        <span class="theme-check">${theme.id === current ? icon("check", 13) : ""}</span>
      </button>`,
    ).join("")}`;

  popover(anchor, menu, { width: 268, align: "right" });
  menu.querySelectorAll<HTMLElement>("[data-theme-id]").forEach((button) => {
    button.addEventListener("click", () => {
      setTheme(button.dataset.themeId as ThemeChoice);
      closePopover();
    });
  });
}

/* ------------------------------------------------------------------ 布局菜单 */

function syncLayoutUi(): void {
  const id = matchedPreset();
  const preset = LAYOUT_PRESETS.find((item) => item.id === id);
  layoutLabel.textContent = preset?.name ?? "自定义";
}

function openLayoutMenu(anchor: HTMLElement): void {
  const current = matchedPreset();
  const menu = document.createElement("div");
  menu.className = "menu";
  menu.innerHTML = `
    <div class="menu-head">布局方案</div>
    ${LAYOUT_PRESETS.map(
      (preset) => `
      <button type="button" class="menu-option${preset.id === current ? " active" : ""}" data-preset="${preset.id}">
        <span class="menu-option-text">
          <b>${escapeHtml(preset.name)}</b>
          <small>${escapeHtml(preset.hint)}</small>
        </span>
        <span class="theme-check">${preset.id === current ? icon("check", 13) : ""}</span>
      </button>`,
    ).join("")}
    <div class="menu-sep"></div>
    <div class="menu-head">单个窗格</div>
    <button type="button" class="menu-check" data-toggle="sessions">${icon("sessions", 13)}会话列表<span class="check">${
      getPrefs().panes.sessions.visible ? icon("check", 13) : ""
    }</span></button>
    <button type="button" class="menu-check" data-toggle="history">${icon("history", 13)}历史命令<span class="check">${
      getPrefs().panes.history.visible ? icon("check", 13) : ""
    }</span></button>
    <button type="button" class="menu-check" data-toggle="snippets">${icon("snippets", 13)}常用命令<span class="check">${
      getPrefs().panes.snippets.visible ? icon("check", 13) : ""
    }</span></button>
    <div class="menu-sep"></div>
    <button type="button" class="menu-check" data-act="show-all">${icon("layers", 13)}显示全部窗格</button>
    <button type="button" class="menu-check" data-act="hide-all">${icon("close", 13)}收起全部窗格</button>`;

  popover(anchor, menu, { align: "left", width: 256 });

  menu.querySelectorAll<HTMLElement>("[data-preset]").forEach((button) => {
    button.addEventListener("click", () => {
      applyPreset(button.dataset.preset as string);
      closePopover();
    });
  });
  menu.querySelectorAll<HTMLElement>("[data-toggle]").forEach((button) => {
    button.addEventListener("click", () => {
      togglePane(button.dataset.toggle as "sessions" | "history" | "snippets");
      closePopover();
    });
  });
  menu.querySelector('[data-act="show-all"]')!.addEventListener("click", () => {
    toggleAllPanes(false);
    closePopover();
  });
  menu.querySelector('[data-act="hide-all"]')!.addEventListener("click", () => {
    toggleAllPanes(true);
    closePopover();
  });
}

/* ------------------------------------------------------------------ 主机选择 */

function openHostPicker(anchor: HTMLElement): void {
  const menu = document.createElement("div");
  menu.className = "menu host-menu";
  menu.innerHTML = `
    <div class="menu-head">连接主机</div>
    <div class="menu-search">
      <span class="filter-icon">${icon("search", 13)}</span>
      <input data-picker-filter placeholder="搜索主机" spellcheck="false" />
    </div>
    <div class="picker-list" data-picker-list></div>
    <div class="menu-sep"></div>
    <button type="button" class="menu-check" data-act="new-host">${icon("plus", 13)}新建主机</button>`;

  const renderList = (keyword: string) => {
    const listEl = menu.querySelector<HTMLElement>("[data-picker-list]")!;
    const list = hosts.filter((host) => {
      if (!keyword) return true;
      return [host.name, host.host, host.username, host.group].join(" ").toLowerCase().includes(keyword);
    });
    listEl.innerHTML = list.length
      ? list
          .map(
            (host) => `
          <button type="button" class="menu-option" data-host-id="${escapeHtml(host.id)}">
            <span class="menu-option-text">
              <b>${escapeHtml(host.name)}</b>
              <small>${escapeHtml(host.username)}@${escapeHtml(host.host)}:${host.port}</small>
            </span>
            <span class="theme-check">${icon("terminal", 13)}</span>
          </button>`,
          )
          .join("")
      : `<div class="pane-empty">没有匹配的主机</div>`;

    listEl.querySelectorAll<HTMLElement>("[data-host-id]").forEach((button) => {
      button.addEventListener("click", () => {
        const host = hosts.find((item) => item.id === button.dataset.hostId);
        closePopover();
        if (host) void openSession(host);
      });
    });
  };

  popover(anchor, menu, { align: "right", width: 300 });
  renderList("");
  const input = menu.querySelector<HTMLInputElement>("[data-picker-filter]")!;
  input.addEventListener("input", () => renderList(input.value.trim().toLowerCase()));
  input.focus();

  menu.querySelector('[data-act="new-host"]')!.addEventListener("click", () => {
    closePopover();
    void editHost(null);
  });
}

/* ------------------------------------------------------------------ 状态栏 */

function statusText(): string {
  const active = sessions.active();
  if (!active) return `<span class="status-idle">${icon("terminal", 12)} 未选择会话</span>`;
  const stateLabel =
    active.status === "open" ? "已连接" : active.status === "connecting" ? "连接中…" : "已断开";
  return `
    <span class="status-dot is-${active.status}"></span>
    <span class="status-title">${escapeHtml(active.title)}</span>
    <span class="status-addr">${escapeHtml(active.address)}</span>
    <span class="status-state">${stateLabel}</span>`;
}

function syncStatus(): void {
  statusActive.innerHTML = statusText();
  const list = sessions.list();
  const online = list.filter((info) => info.status === "open").length;
  statusCount.textContent = `会话 ${list.length} · 在线 ${online}`;
  syncLayoutUi();
  syncThemeUi();
}

/* ------------------------------------------------------------------ MCP 确认 */

function showConfirm(request: ConfirmRequest): void {
  const mask = document.createElement("div");
  mask.className = "modal-mask";
  mask.innerHTML = `
    <div class="modal">
      <h3>AI 请求执行写操作</h3>
      <p class="modal-body">工具 <code>${escapeHtml(request.tool)}</code></p>
      <pre class="output">${escapeHtml(request.summary)}</pre>
      <p class="modal-hint">120 秒内未处理将自动拒绝。</p>
      <div class="modal-actions">
        <button data-deny>拒绝</button>
        <button class="primary" data-allow>允许</button>
      </div>
    </div>`;
  document.body.appendChild(mask);

  const finish = async (allow: boolean) => {
    mask.remove();
    try {
      await api.mcpConfirm(request.id, allow);
    } catch (error) {
      toast(errorText(error), true);
    }
  };

  mask.querySelector("[data-allow]")!.addEventListener("click", () => void finish(true));
  mask.querySelector("[data-deny]")!.addEventListener("click", () => void finish(false));
}

/* ------------------------------------------------------------------ 事件绑定 */

document.getElementById("btn-layout")!.addEventListener("click", (event) => {
  const anchor = event.currentTarget as HTMLElement;
  if (isPopoverOpen(anchor)) {
    closePopover();
    return;
  }
  openLayoutMenu(anchor);
});

document.getElementById("btn-new-session")!.addEventListener("click", (event) => {
  openHostPicker(event.currentTarget as HTMLElement);
});

statusTheme.addEventListener("click", () => {
  if (isPopoverOpen(statusTheme)) {
    closePopover();
    return;
  }
  openThemeMenu(statusTheme);
});

const railFooter = layout.railFooter;
railFooter.innerHTML = `
  <button type="button" class="rail-btn" id="rail-theme" title="配色主题">${icon("palette", 17)}</button>
  <button type="button" class="rail-btn" id="rail-settings" title="设置">${icon("gear", 17)}</button>`;
railFooter.querySelector("#rail-theme")!.addEventListener("click", (event) => {
  const anchor = event.currentTarget as HTMLElement;
  if (isPopoverOpen(anchor)) {
    closePopover();
    return;
  }
  openThemeMenu(anchor);
});
railFooter.querySelector("#rail-settings")!.addEventListener("click", () => workspace.openSettings());

sessions.onChange(() => syncStatus());
workspace.onChange(() => syncStatus());

// 布局/主题变化后顶栏与状态栏要跟着更新（窗格本身由 Layout 自己重排）
onPrefsChange(() => {
  syncLayoutUi();
  syncThemeUi();
});

// 设置页里也能换主题：那边只负责改状态，终端配色由这里统一应用
onBus("theme", () => {
  sessions.applyTheme();
  syncThemeUi();
});

window.addEventListener("resize", () => sessions.fitActive());

window.addEventListener(
  "keydown",
  (event) => {
    const mod = event.ctrlKey || event.metaKey;
    if (!mod) return;

    if (event.key === "Tab") {
      event.preventDefault();
      event.stopPropagation();
      workspace.cycle(event.shiftKey ? -1 : 1);
      return;
    }
    if (!event.shiftKey) return;

    const key = event.key.toLowerCase();
    const handled = ["t", "w", "b", "j", "k"].includes(key);
    if (!handled) return;
    event.preventDefault();
    event.stopPropagation();

    if (key === "t") openHostPicker(document.getElementById("btn-new-session")!);
    else if (key === "w") void workspace.closeActive();
    else if (key === "b") togglePane("sessions");
    else if (key === "j") togglePane("history");
    else if (key === "k") togglePane("snippets");
  },
  true,
);

window.addEventListener("beforeunload", () => {
  flushPrefs();
  sessions.dispose();
});

/* ------------------------------------------------------------------ 启动 */

async function boot(): Promise<void> {
  // 浏览器里 `npm run dev` 预览界面时挂一个假后端（打包进 Tauri 后不会走这里）
  if (!("__TAURI_INTERNALS__" in window) && import.meta.env.DEV) {
    const mock = await import("./dev-mock");
    mock.installMockBackend();
  }

  await loadPrefs();
  applyTheme(getPrefs().theme);

  try {
    await Promise.all([reloadHosts(), loadHistory(), loadSnippets()]);
  } catch (error) {
    app.insertAdjacentHTML(
      "beforeend",
      `<div class="empty">初始化失败：${escapeHtml(errorText(error))}</div>`,
    );
  }

  await sessions.init();
  layout.render();
  syncStatus();

  // 主题跟随系统时，系统切换深浅色要实时反映
  watchSystemTheme(() => {
    if (getPrefs().theme !== "auto") return;
    applyTheme("auto");
    sessions.applyTheme();
  });

  try {
    await onMcpConfirm(showConfirm);
  } catch {
    /* 事件桥不可用时不阻塞界面 */
  }
}

void boot();
