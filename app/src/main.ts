/**
 * 应用外壳：顶栏（菜单栏）+ 窗格/舞台/状态栏。
 *
 * 职责边界：
 *   layout    —— 窗格怎么摆（停靠、尺寸、显隐）
 *   workspace —— 标签与内容区
 *   sessions  —— 会话与终端实例
 *   panes/*   —— 三类窗格的内容
 *   main      —— 把上面几层接起来，处理全局快捷键、主题、MCP 确认弹窗
 */

import {
  api,
  onDetachedFolded,
  onDetachedMoving,
  onDetachedSettle,
  onHistoryChanged,
  onHostsChanged,
  onMcpConfirm,
  onSessionsDeparted,
  onSessionsIncoming,
  type ConfirmRequest,
  type Host,
} from "./api";
import { emitBus, onBus } from "./bus";
import type { AppContext } from "./context";
import { installDesktopBehaviors } from "./desktop";
import { bindDropHint } from "./drag-hint";
import { Layout } from "./layout";
import {
  initLock,
  isCapturingShortcut,
  isLocked,
  lockAccel,
  lockEnabled,
  lockNow,
  matchesLockShortcut,
  onLockChange,
  onUnlocked,
} from "./lock";
import { createHistoryPane } from "./panes/history-pane";
import { createFilesPane } from "./panes/files-pane";
import { createHostsPane } from "./panes/hosts-pane";
import { createSnippetsPane } from "./panes/snippets-pane";
import { LEVEL_NAME } from "./permissions";
import { bindHostsRefresher, getGroupBook, isWithinPath, leafName, normalizePath, reloadGroups } from "./stores/groups";
import {
  flushPrefs,
  getPrefs,
  LAYOUT_PRESETS,
  loadPrefs,
  matchedPreset,
  onPrefsChange,
  setTermFontSize,
  TERM_FONT_DEFAULT,
  TERM_FONT_MAX,
  TERM_FONT_MIN,
  toggleAllPanes,
  togglePane,
  updatePrefs,
  applyPreset,
} from "./prefs";
import { Sessions } from "./sessions";
import { loadHistory, applyHistory } from "./stores/history";
import { loadSnippets } from "./stores/snippets";
import { applyTheme, themeMeta, THEMES, watchSystemTheme, type ThemeChoice } from "./theme";
import {
  closePopover,
  confirmDialog,
  dialog,
  escapeHtml,
  errorText,
  icon,
  isPopoverOpen,
  popover,
  toast,
} from "./ui";
import { announceOnLaunch, openAnnouncementHistory } from "./views/announcements";
import { promptHostPassword, type CredentialInput } from "./views/credential";
import { openHostEditor } from "./views/host-editor";
import { openHostExport } from "./views/host-export";
import { openHostImport } from "./views/host-import";
import { isPaletteOpen, openPalette } from "./views/palette";
import { Workspace } from "./workspace";

const app = document.getElementById("app")!;

// 先关掉 WebView 的自动填充与默认右键菜单，再渲染任何界面
installDesktopBehaviors();

app.className = "app";
app.innerHTML = `
  <header class="topbar">
    <div class="brand">
      <span class="brand-dot"></span>
      <span class="brand-name">Causeway</span>
    </div>
    <nav class="menubar" id="menubar" role="menubar" aria-label="主菜单">
      <button type="button" class="menu-trigger" data-menu="session" role="menuitem" aria-haspopup="menu">会话</button>
      <button type="button" class="menu-trigger" data-menu="view" role="menuitem" aria-haspopup="menu">查看</button>
      <button type="button" class="menu-trigger" data-menu="tools" role="menuitem" aria-haspopup="menu">工具</button>
      <button type="button" class="menu-trigger" data-menu="help" role="menuitem" aria-haspopup="menu">帮助</button>
    </nav>
    <span class="grow"></span>
    <span class="top-hint">单击切换 · 双击重命名 · 中键关闭 · 拖标签可分组 / 拆窗</span>
    <button type="button" class="top-btn primary" id="btn-new-session">${icon("plus", 14)}新建会话</button>
  </header>
  <div class="body" id="body"></div>
  <div class="detach-hint" id="detach-hint" hidden>
    松开鼠标，把独立窗口里的会话收回标签栏
  </div>
  <div class="drop-hint" id="drop-hint" hidden>
    松开鼠标，把这些会话放到这个窗口
  </div>
  <footer class="statusbar">
    <div class="status-active" id="status-active"></div>
    <span class="grow"></span>
    <div class="status-meta">
      <button type="button" class="status-lock" id="status-lock" hidden></button>
      <span id="status-count"></span>
      <span class="status-sep"></span>
      <button type="button" class="status-theme" id="status-theme"></button>
    </div>
  </footer>`;

const bodyEl = document.getElementById("body")!;
const newSessionButton = document.getElementById("btn-new-session")!;
const statusActive = document.getElementById("status-active")!;
const statusCount = document.getElementById("status-count")!;
const statusTheme = document.getElementById("status-theme")!;
const statusLock = document.getElementById("status-lock") as HTMLButtonElement;

let hosts: Host[] = [];
const ctx = {} as AppContext;
const sessions = new Sessions();

const layout = new Layout(bodyEl, [
  { key: "hosts", title: "主机", icon: "host", create: () => createHostsPane(ctx) },
  { key: "history", title: "历史命令", icon: "history", create: () => createHistoryPane(ctx) },
  { key: "snippets", title: "常用命令", icon: "snippets", create: () => createSnippetsPane(ctx) },
  { key: "files", title: "文件管理", icon: "folder", create: () => createFilesPane(ctx) },
]);

const workspace = new Workspace(layout.stage, sessions, () => hosts);

/* ------------------------------------------------------------------ 外壳行为 */

async function reloadHosts(): Promise<void> {
  hosts = await api.getHosts();
  emitBus("hosts");
}

// 分组改名/移动/删除会连带改写主机上的 group 字段：操作完成后由 store 回调这里重拉
bindHostsRefresher(reloadHosts);

/**
 * 把用户刚输入的口令落到该去的地方：勾了「记住」进密钥环，否则只留内存。
 * 返回 false 表示写盘失败（已弹提示），调用方不要继续连接。
 */
async function applyCredential(host: Host, input: CredentialInput): Promise<boolean> {
  try {
    if (input.remember) {
      const saved = await api.saveHost({ ...host, rememberCredentials: true }, input.password);
      const index = hosts.findIndex((item) => item.id === saved.id);
      if (index >= 0) hosts[index] = saved;
      else hosts.push(saved);
    } else {
      // 之前可能勾过「记住」：这次选择不记住，就把密钥环里的旧口令也清掉
      if (host.rememberCredentials || host.hasPassword) {
        const saved = await api.saveHost({ ...host, rememberCredentials: false }, "");
        const index = hosts.findIndex((item) => item.id === saved.id);
        if (index >= 0) hosts[index] = saved;
      }
      await api.unlockHost(host.id, input.password);
    }
    emitBus("hosts");
    return true;
  } catch (error) {
    toast(errorText(error), true);
    return false;
  }
}

/**
 * 连接前确认「这次拿什么口令」。
 *
 * 三种情况：
 *   私钥认证 / 已记住且密钥环里确实有口令 → 直接放行，不打扰用户；
 *   没记住 / 还没存过口令 → 弹窗问一次，用户点取消就返回 false，调用方不建会话。
 *
 * 口令去向由「记住用户名和密码」决定：勾了就写系统密钥环，不勾就只在本次
 * 运行的内存里留一份（后端 unlock_host），保证这次连接派生的 SFTP / 命令
 * 页不用再问一遍——但重新连接时仍会重新询问。
 */
async function requestCredentials(host: Host): Promise<boolean> {
  if (host.auth !== "password") return true;
  if (host.rememberCredentials && host.hasPassword) return true;

  const input = await promptHostPassword(host);
  if (!input) return false;
  return applyCredential(host, input);
}

/** 服务器拒绝了口令（密钥环里的过期 / 改过密码），重新问一次再连 */
function isRejectedCredential(error: string): boolean {
  return /认证失败|Authentication failed|缺少登录口令/.test(error);
}

/**
 * 建会话并连接；如果失败原因是口令被拒，就再问一次口令并重连同一会话。
 *
 * 没有这一步的话，「记住的口令过期」会变成死路：既不会重新询问，
 * 终端里只有一行认证失败，用户得自己想到去编辑主机里改。
 */
async function connectWithCredentialRetry(id: string, host: Host): Promise<void> {
  const error = await sessions.connect(id, host);
  if (!error || host.auth !== "password" || !isRejectedCredential(error)) return;

  const input = await promptHostPassword(host);
  if (!input) return;
  if (!(await applyCredential(host, input))) return;
  await sessions.connect(id, host);
}

async function openSession(host: Host): Promise<void> {
  if (!(await requestCredentials(host))) return;
  const id = sessions.create(host);
  workspace.openTerminal(id);
  await connectWithCredentialRetry(id, host);
}

/**
 * 主机窗格「打开分组全部连接」：把该分组（含子分组）的主机一次性连上，
 * 并放进同一个标签分组。
 *
 * 口令必须串行确认 —— 没记住口令的机器只能一台一台问；确认完再并行建连接，
 * 这样十几台机器不会变成「握手一次等一次」。中途取消某一台只是跳过它，
 * 其余照常打开。
 */
async function openGroupSessions(groupPath: string, sync: boolean): Promise<void> {
  const targets = hosts.filter((host) => isWithinPath(normalizePath(host.group), groupPath));
  if (!targets.length) {
    toast("这个分组里还没有主机", true);
    return;
  }

  const ready: Host[] = [];
  for (const host of targets) {
    if (await requestCredentials(host)) ready.push(host);
  }
  if (!ready.length) return;

  // 先全部登记会话（标签一次性出现，连线过程在后台跑），再并行连接
  const ids = ready.map((host) => sessions.create(host));
  const name = leafName(groupPath) || groupPath || "会话组";
  workspace.groupSessions(ids, name, sync);
  await Promise.all(ready.map((host, index) => connectWithCredentialRetry(ids[index], host)));
}

async function editHost(host: Host | null, preset?: { group?: string }): Promise<void> {
  const result = await openHostEditor(host, preset);
  if (!result) return;
  await reloadHosts();
  if (result === "deleted") toast("主机已删除");
}

/** 拖拽主机到别的分组：只改 group 字段，其余配置与口令保持不动 */
async function moveHostToGroup(host: Host, group: string): Promise<void> {
  try {
    const saved = await api.saveHost({ ...host, group });
    const index = hosts.findIndex((item) => item.id === saved.id);
    if (index >= 0) hosts[index] = saved;
    else hosts.push(saved);
    emitBus("hosts");
  } catch (error) {
    toast(errorText(error), true);
  }
}

async function duplicateHost(host: Host): Promise<void> {
  try {
    const copy = await api.duplicateHost(host.id);
    await reloadHosts();
    toast(`已复制为「${copy.name}」`);
  } catch (error) {
    toast(errorText(error), true);
  }
}

async function deleteHost(host: Host): Promise<void> {
  const ok = await confirmDialog("删除主机", `确认删除主机「${host.name}」？`, "删除");
  if (!ok) return;
  try {
    await api.deleteHost(host.id);
    await reloadHosts();
    toast("已删除");
  } catch (error) {
    toast(errorText(error), true);
  }
}

Object.assign(ctx, {
  sessions,
  workspace,
  layout,
  getHosts: () => hosts,
  reloadHosts,
  openSession,
  openGroupSessions,
  // 工具页（命令 / SFTP / 隧道）同样要连接，没记住口令时先问一次再开
  openTool: (hostId: string, tool: "command" | "sftp" | "tunnels") => {
    const host = hosts.find((item) => item.id === hostId);
    if (!host) return;
    void (async () => {
      if (await requestCredentials(host)) workspace.openTool(hostId, tool);
    })();
  },
  openSettings: () => workspace.openSettings(),
  editHost,
  moveHostToGroup,
  duplicateHost,
  deleteHost,
});

workspace.onNewSession = () => openHostPicker(newSessionButton);
// 标签右键的「重新连接」和空状态里的主机快捷键都走同一条开会话路径
workspace.onOpenHost = (host) => void openSession(host);
// 断线终端里按回车：原地重连同一个会话 id（终端缓冲、标签都不动），
// 口令照旧走 requestCredentials，没记住就弹框问一次
sessions.onReconnectRequest = async (sessionId) => {
  const record = sessions.get(sessionId);
  if (!record || record.status !== "closed") return false;
  const host = hosts.find((item) => item.id === record.hostId);
  if (!host) {
    toast("主机已被删除", true);
    return false;
  }
  if (!(await requestCredentials(host))) return false;
  await connectWithCredentialRetry(sessionId, host);
  return true;
};
// 分屏：按同一主机再开一条独立会话（独立 SSH 连接），交给 workspace 挂到第二屏
workspace.onCreateSessionFor = async (hostId) => {
  const host = hosts.find((item) => item.id === hostId);
  if (!host) {
    toast("主机已被删除", true);
    return null;
  }
  // 取消输入口令就不建会话，也不要在分屏里留一格空窗
  if (!(await requestCredentials(host))) return null;
  const id = sessions.create(host);
  void connectWithCredentialRetry(id, host);
  return id;
};

/* ------------------------------------------------------------------ 终端字号 */

/** 全局字号缩放：写进 ui.json，所有终端一起生效并立即重排 */
function zoomTerm(delta: number): void {
  const before = getPrefs().termFontSize;
  const next = setTermFontSize(before + delta);
  if (next === before) {
    toast(delta > 0 ? `已经是最大字号 ${TERM_FONT_MAX}px` : `已经是最小字号 ${TERM_FONT_MIN}px`);
    return;
  }
  sessions.applyFontSize(next);
}

function resetTermFont(): void {
  const before = getPrefs().termFontSize;
  const next = setTermFontSize(TERM_FONT_DEFAULT);
  sessions.applyFontSize(next);
  if (next !== before) toast(`终端字号已复位为 ${TERM_FONT_DEFAULT}px`);
}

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

/* ------------------------------------------------------------------ 软件锁 */

/**
 * 状态栏的锁按钮：软件锁启用时才出现，点一下立刻加锁。
 * 未启用时整块隐藏——灰着的按钮只是噪音。
 */
function syncLockUi(): void {
  const enabled = lockEnabled();
  statusLock.hidden = !enabled;
  if (!enabled) return;
  statusLock.innerHTML = `${icon("lock", 12)}<span>软件锁</span>`;
  const accel = lockAccel();
  statusLock.title = accel ? `立即加锁（${accel}）` : "立即加锁";
}

statusLock.addEventListener("click", () => void lockNow());

/* ------------------------------------------------------------------ 菜单栏 */

/**
 * 窗格的显隐、停靠与布局不再由左侧图标栏控制，统一收进顶栏的「查看」菜单
 * （WindTerm 式菜单栏）。菜单项的状态永远从 prefs 现算，和窗格本身、快捷键、
 * 状态栏共用同一份数据，不会出现「菜单勾着但窗格没了」。
 */
type MenuId = "session" | "view" | "tools" | "help";

type MenuEntry =
  | { kind: "sep" }
  | { kind: "head"; label: string }
  | { kind: "note"; text: string }
  | {
      kind: "item";
      label: string;
      icon?: string;
      accel?: string;
      checked?: boolean;
      disabled?: boolean;
      run: () => void;
    };

const menuTriggers = new Map<MenuId, HTMLButtonElement>();
let openMenu: MenuId | null = null;

function sessionEntries(): MenuEntry[] {
  const active = workspace.activeTab();
  const canSplit = workspace.canSplitActive();
  const split = workspace.isSplitActive();
  // 分屏时只要有一屏断开就该能重连，不能只看聚焦的那一屏
  const reconnectable = workspace.hasClosedSession();
  return [
    {
      kind: "item",
      label: "命令面板…",
      icon: "search",
      accel: "Ctrl+K",
      run: () => openPalette(ctx),
    },
    { kind: "sep" },
    {
      kind: "item",
      label: "新建会话",
      icon: "plus",
      accel: "Ctrl+Shift+T",
      run: () => openHostPicker(newSessionButton),
    },
    { kind: "item", label: "新建主机…", icon: "host", run: () => void editHost(null) },
    { kind: "sep" },
    {
      kind: "item",
      label: "左右分屏",
      icon: "dockRight",
      accel: "Ctrl+Shift+D",
      disabled: !canSplit,
      run: () => workspace.splitActive("row"),
    },
    {
      kind: "item",
      label: "上下分屏",
      icon: "dockBottom",
      accel: "Ctrl+Shift+E",
      disabled: !canSplit,
      run: () => workspace.splitActive("column"),
    },
    {
      kind: "item",
      label: "关闭当前分屏",
      icon: "close",
      disabled: !split,
      run: () => workspace.closeActivePane(),
    },
    { kind: "sep" },
    {
      kind: "item",
      label: "重新连接",
      icon: "refresh",
      disabled: !reconnectable,
      run: () => void workspace.reconnectActive(),
    },
    {
      kind: "item",
      label: "关闭当前标签",
      icon: "close",
      accel: "Ctrl+Shift+W",
      disabled: !active,
      run: () => void workspace.closeActive(),
    },
    {
      kind: "item",
      label: "关闭其它标签",
      icon: "layers",
      disabled: !active,
      run: () => {
        if (active) void workspace.closeOthers(active.key);
      },
    },
    { kind: "item", label: "关闭全部标签", icon: "trash", disabled: !active, run: () => void workspace.closeAll() },
  ];
}

function viewEntries(): MenuEntry[] {
  const prefs = getPrefs();
  const preset = matchedPreset();
  return [
    { kind: "head", label: "窗格" },
    {
      kind: "item",
      label: "主机窗格",
      icon: "host",
      accel: "Ctrl+Shift+B",
      checked: prefs.panes.hosts.visible,
      run: () => togglePane("hosts"),
    },
    {
      kind: "item",
      label: "历史命令",
      icon: "history",
      accel: "Ctrl+Shift+J",
      checked: prefs.panes.history.visible,
      run: () => togglePane("history"),
    },
    {
      kind: "item",
      label: "常用命令",
      icon: "snippets",
      accel: "Ctrl+Shift+K",
      checked: prefs.panes.snippets.visible,
      run: () => togglePane("snippets"),
    },
    {
      kind: "item",
      label: "文件管理",
      icon: "folder",
      accel: "Ctrl+Shift+F",
      checked: prefs.panes.files.visible,
      run: () => togglePane("files"),
    },
    { kind: "sep" },
    { kind: "head", label: "布局方案" },
    ...LAYOUT_PRESETS.map<MenuEntry>((item) => ({
      kind: "item",
      label: item.name,
      icon: "layout",
      checked: item.id === preset,
      run: () => applyPreset(item.id),
    })),
    { kind: "sep" },
    { kind: "item", label: "显示全部窗格", icon: "layers", run: () => toggleAllPanes(false) },
    { kind: "item", label: "收起全部窗格", icon: "close", run: () => toggleAllPanes(true) },
    { kind: "sep" },
    { kind: "head", label: "配色主题" },
    ...THEMES.map<MenuEntry>((theme) => ({
      kind: "item",
      label: theme.name,
      icon: "palette",
      checked: prefs.theme === theme.id,
      run: () => setTheme(theme.id),
    })),
    { kind: "sep" },
    { kind: "head", label: `终端字号 · ${prefs.termFontSize}px` },
    {
      kind: "item",
      label: "放大字号",
      icon: "plus",
      accel: "Ctrl+=",
      disabled: prefs.termFontSize >= TERM_FONT_MAX,
      run: () => zoomTerm(1),
    },
    {
      kind: "item",
      label: "缩小字号",
      icon: "minus",
      accel: "Ctrl+-",
      disabled: prefs.termFontSize <= TERM_FONT_MIN,
      run: () => zoomTerm(-1),
    },
    {
      kind: "item",
      label: `复位为 ${TERM_FONT_DEFAULT}px`,
      icon: "refresh",
      accel: "Ctrl+0",
      disabled: prefs.termFontSize === TERM_FONT_DEFAULT,
      run: () => resetTermFont(),
    },
    { kind: "sep" },
    {
      kind: "item",
      label: "在终端中查找…",
      icon: "search",
      accel: "Ctrl+F",
      disabled: !workspace.activeSessionId(),
      run: () => workspace.openFind(),
    },
    { kind: "note", text: "拖动窗格标题条可换停靠位、排序，或拖出成浮动窗格" },
  ];
}

function toolsEntries(): MenuEntry[] {
  return [
    {
      kind: "item",
      label: "立即加锁",
      icon: "lock",
      accel: lockAccel() ?? undefined,
      disabled: !lockEnabled(),
      run: () => void lockNow(),
    },
    { kind: "sep" },
    { kind: "item", label: "设置", icon: "gear", run: () => workspace.openSettings() },
    {
      kind: "item",
      label: "导入主机…",
      icon: "import",
      run: () =>
        void openHostImport({
          onImported: () => {
            void reloadHosts();
            void reloadGroups();
          },
        }),
    },
    {
      kind: "item",
      label: "导出主机…",
      icon: "export",
      disabled: hosts.length === 0,
      run: () => void openHostExport({ hosts, book: getGroupBook() }),
    },
    { kind: "item", label: "键盘快捷键", run: () => showShortcuts() },
    { kind: "sep" },
    { kind: "note", text: "窗格排版、主题与历史记录保存在本机；口令只进系统密钥环" },
  ];
}

function helpEntries(): MenuEntry[] {
  return [
    { kind: "item", label: "更新公告", icon: "history", run: () => openAnnouncementHistory() },
    { kind: "item", label: "关于 Causeway", run: () => showAbout() },
  ];
}

function menuEntries(id: MenuId): MenuEntry[] {
  if (id === "session") return sessionEntries();
  if (id === "view") return viewEntries();
  if (id === "tools") return toolsEntries();
  return helpEntries();
}

function entryHtml(entry: MenuEntry, index: number): string {
  if (entry.kind === "sep") return `<div class="menu-sep"></div>`;
  if (entry.kind === "head") return `<div class="menu-head">${escapeHtml(entry.label)}</div>`;
  if (entry.kind === "note") return `<div class="menu-note">${escapeHtml(entry.text)}</div>`;
  return `
    <button type="button" class="menu-row${entry.checked ? " is-checked" : ""}" data-idx="${index}"
      role="menuitem"${entry.disabled ? " disabled" : ""}>
      <span class="menu-row-check">${entry.checked ? icon("check", 12) : ""}</span>
      <span class="menu-row-icon">${entry.icon ? icon(entry.icon, 13) : ""}</span>
      <span class="menu-row-label">${escapeHtml(entry.label)}</span>
      ${entry.accel ? `<span class="menu-row-accel">${escapeHtml(entry.accel)}</span>` : ""}
    </button>`;
}

function syncMenuTriggers(): void {
  for (const [id, trigger] of menuTriggers) {
    trigger.classList.toggle("is-open", openMenu === id);
    trigger.setAttribute("aria-expanded", String(openMenu === id));
  }
}

function closeMenu(): void {
  closePopover();
  openMenu = null;
  syncMenuTriggers();
}

function showMenu(id: MenuId): void {
  const trigger = menuTriggers.get(id);
  if (!trigger) return;
  const entries = menuEntries(id);

  const menu = document.createElement("div");
  menu.className = "menu menubar-menu";
  menu.setAttribute("role", "menu");
  menu.innerHTML = entries.map(entryHtml).join("");

  popover(trigger, menu, {
    align: "left",
    // 「查看」里最长的行是「复位为 13px + Ctrl+0」，留够宽度免得快捷键被切
    width: id === "view" ? 300 : 274,
    onClose: () => {
      if (openMenu !== id) return;
      openMenu = null;
      syncMenuTriggers();
    },
  });

  openMenu = id;
  syncMenuTriggers();

  menu.querySelectorAll<HTMLElement>("[data-idx]").forEach((node) => {
    node.addEventListener("click", () => {
      const entry = entries[Number(node.dataset.idx)];
      if (!entry || entry.kind !== "item" || entry.disabled) return;
      closeMenu();
      entry.run();
    });
  });
}

function toggleMenu(id: MenuId): void {
  if (openMenu === id) closeMenu();
  else showMenu(id);
}

document.querySelectorAll<HTMLButtonElement>(".menu-trigger").forEach((trigger) => {
  const id = trigger.dataset.menu as MenuId;
  menuTriggers.set(id, trigger);
  trigger.addEventListener("click", () => toggleMenu(id));
  // 经典菜单栏行为：已经有菜单打开时，指针移到别的标题上直接切过去
  trigger.addEventListener("pointerenter", () => {
    if (openMenu && openMenu !== id) showMenu(id);
  });
});

/* ------------------------------------------------------------------ 说明弹窗 */

function showShortcuts(): void {
  const accel = lockAccel();
  // 快捷键可自定义，这里显示当前配置而不是写死 Ctrl+Alt+L
  const lockHint = accel
    ? accel
        .split("+")
        .map((part) => `<kbd>${escapeHtml(part)}</kbd>`)
        .join("")
    : lockEnabled()
      ? "未设置"
      : "未启用";
  void dialog({
    title: "键盘快捷键",
    body: `
      <div class="shortcut-grid">
        <span>命令面板</span><b><kbd>Ctrl</kbd><kbd>K</kbd></b>
        <span>终端内查找</span><b><kbd>Ctrl</kbd><kbd>F</kbd></b>
        <span>字号 放大 / 缩小 / 复位</span><b><kbd>Ctrl</kbd><kbd>=</kbd> <kbd>Ctrl</kbd><kbd>-</kbd> <kbd>Ctrl</kbd><kbd>0</kbd></b>
        <span>新建会话</span><b><kbd>Ctrl</kbd><kbd>Shift</kbd><kbd>T</kbd></b>
        <span>左右 / 上下分屏</span><b><kbd>Ctrl</kbd><kbd>Shift</kbd><kbd>D</kbd> / <kbd>Ctrl</kbd><kbd>Shift</kbd><kbd>E</kbd></b>
        <span>关闭当前标签 / 分屏</span><b><kbd>Ctrl</kbd><kbd>Shift</kbd><kbd>W</kbd></b>
        <span>下一个 / 上一个标签</span><b><kbd>Ctrl</kbd><kbd>Tab</kbd> / <kbd>Ctrl</kbd><kbd>Shift</kbd><kbd>Tab</kbd></b>
        <span>主机窗格</span><b><kbd>Ctrl</kbd><kbd>Shift</kbd><kbd>B</kbd></b>
        <span>立即加锁</span><b>${lockHint}</b>
        <span>历史命令窗格</span><b><kbd>Ctrl</kbd><kbd>Shift</kbd><kbd>J</kbd></b>
        <span>常用命令窗格</span><b><kbd>Ctrl</kbd><kbd>Shift</kbd><kbd>K</kbd></b>
        <span>文件管理窗格</span><b><kbd>Ctrl</kbd><kbd>Shift</kbd><kbd>F</kbd></b>
        <span>查找条内 上/下一个</span><b><kbd>Shift</kbd><kbd>Enter</kbd> / <kbd>Enter</kbd></b>
        <span>执行命令页</span><b><kbd>Ctrl</kbd><kbd>Enter</kbd></b>
        <span>关闭弹层 / 清空搜索</span><b><kbd>Esc</kbd></b>
      </div>`,
    actions: [{ label: "知道了", primary: true }],
  });
}

function showAbout(): void {
  void (async () => {
    const info = await api.appInfo().catch(() => null);
    const version = info?.version?.trim() ?? "";
    void dialog({
      title: "关于 Causeway",
      body: `
        <span class="about-desc">跨平台 SSH 工作台：用标签与分屏同时管理多台主机，集成多级分组、常用命令与参数占位符、SFTP 文件管理、ZMODEM 传输和按主机隔离的命令历史。</span>
        <span class="about-desc">内置本地 MCP 服务，供 AI 客户端在权限管控下调用终端与文件能力。</span>
        <span class="about-note">窗格布局、主题和历史记录只保存在本机；登录口令仅写入系统密钥环，不以明文落盘。</span>
        <span class="about-foot">${version ? `当前版本 <span class="about-ver">v${escapeHtml(version)}</span>` : ""}</span>`,
      actions: [{ label: "关闭", primary: true }],
    });
  })();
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
      <p class="modal-hint">${
        request.level ? `触发依据：${escapeHtml(LEVEL_NAME[request.level])}。` : ""
      }120 秒内未处理将自动拒绝。</p>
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

newSessionButton.addEventListener("click", (event) => {
  openHostPicker(event.currentTarget as HTMLElement);
});

statusTheme.addEventListener("click", () => {
  if (isPopoverOpen(statusTheme)) {
    closePopover();
    return;
  }
  openThemeMenu(statusTheme);
});

sessions.onChange(() => syncStatus());
workspace.onChange(() => syncStatus());

// 布局/主题变化后顶栏与状态栏要跟着更新（窗格本身由 Layout 自己重排）
onPrefsChange(() => {
  syncThemeUi();
});

// 设置页里也能换主题：那边只负责改状态，终端配色由这里统一应用
onBus("theme", () => {
  sessions.applyTheme();
  syncThemeUi();
});

window.addEventListener("resize", () => {
  workspace.refitActive();
  // 窗口变小后浮动窗格可能跑到视口外，拉回来（render 本身不再改状态）
  layout.clampFloats();
});

window.addEventListener(
  "keydown",
  (event) => {
    // F5（含 Ctrl/Shift+F5 强制刷新）会重新加载整个 WebView，丢掉所有会话、
    // 标签和未保存状态，一律吃掉。放在最前面、锁屏让路判断之前：锁屏时同样
    // 不能让页面被刷掉。Ctrl+R 的 key 是 "r"（终端里是 readline 反向搜索），
    // 不在此列，不会被误伤。
    if (event.key === "F5") {
      event.preventDefault();
      event.stopPropagation();
      return;
    }

    // 锁屏在手：界面其余部分一律不响应快捷键（输入解锁密码由遮罩自己处理）；
    // 录制加锁快捷键期间同样整段让路，否则会顺手把别的动作也触发了
    if (isLocked() || isCapturingShortcut()) return;

    // 立即加锁：快捷键可配置，所以必须在下面那些固定组合之前判断
    if (matchesLockShortcut(event)) {
      event.preventDefault();
      event.stopPropagation();
      void lockNow();
      return;
    }

    // Esc 优先关查找条：焦点已经回到终端时也能关掉（弹窗/菜单开着时让给它们）
    if (
      event.key === "Escape" &&
      !event.ctrlKey &&
      !event.metaKey &&
      workspace.isFinding() &&
      !isPopoverOpen() &&
      !document.querySelector(".modal-mask")
    ) {
      event.preventDefault();
      event.stopPropagation();
      workspace.closeFind();
      return;
    }

    const mod = event.ctrlKey || event.metaKey;
    if (!mod) return;

    // 命令面板开着时键盘归面板：这里放行，避免 Ctrl+K 把自己关掉又打开
    if (isPaletteOpen()) return;

    const key = event.key.toLowerCase();

    // 终端里 Ctrl+K / Ctrl+F 是 readline 的 kill-line / forward-char，都是高频编辑键。
    // 焦点在终端内时让给远端（否则 xterm 的 keydown 监听根本收不到事件，远端拿不到 \x0b / \x06）；
    // 命令面板在终端外的场景仍走 Ctrl+K，顶栏菜单里也留了入口。
    const inTerminal = event.target instanceof Element && event.target.closest(".xterm") !== null;
    if (inTerminal && !event.shiftKey && (key === "k" || key === "f")) return;

    // Ctrl+K 命令面板（不带 Shift，Ctrl+Shift+K 仍是「常用命令」窗格）
    if (key === "k" && !event.shiftKey) {
      event.preventDefault();
      event.stopPropagation();
      openPalette(ctx);
      return;
    }

    // Ctrl+F 终端内查找
    if (key === "f" && !event.shiftKey) {
      event.preventDefault();
      event.stopPropagation();
      workspace.openFind();
      return;
    }

    // 字号缩放：Ctrl+= / Ctrl++ / Ctrl+- / Ctrl+0（不管有没有 Shift）
    if (key === "=" || key === "+") {
      event.preventDefault();
      event.stopPropagation();
      zoomTerm(1);
      return;
    }
    if (key === "-" || key === "_") {
      event.preventDefault();
      event.stopPropagation();
      zoomTerm(-1);
      return;
    }
    if (key === "0") {
      event.preventDefault();
      event.stopPropagation();
      resetTermFont();
      return;
    }

    if (event.key === "Tab") {
      event.preventDefault();
      event.stopPropagation();
      workspace.cycle(event.shiftKey ? -1 : 1);
      return;
    }
    if (!event.shiftKey) return;

    const handled = ["t", "w", "b", "j", "k", "d", "e", "f"].includes(key);
    if (!handled) return;
    event.preventDefault();
    event.stopPropagation();

    if (key === "t") openHostPicker(newSessionButton);
    else if (key === "w") workspace.closeActivePane();
    else if (key === "b") togglePane("hosts");
    else if (key === "j") togglePane("history");
    else if (key === "k") togglePane("snippets");
    else if (key === "f") togglePane("files");
    else if (key === "d") workspace.splitActive("row");
    else if (key === "e") workspace.splitActive("column");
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

  // 软件锁放在启动流程的最前面：启动即锁定时，遮罩越早盖上越好，
  // 否则会先闪一下主界面（哪怕只有一两百毫秒）再被盖住。
  onLockChange(() => syncLockUi());
  onUnlocked(() => {
    // 解锁后把焦点还给终端，并重排一次——锁屏期间窗口可能被拖过大小
    workspace.refitActive();
    sessions.focusActive();
  });
  await initLock();

  await loadPrefs();
  applyTheme(getPrefs().theme);

  try {
    await Promise.all([reloadHosts(), reloadGroups(), loadHistory(), loadSnippets()]);
  } catch (error) {
    app.insertAdjacentHTML(
      "beforeend",
      `<div class="empty">初始化失败：${escapeHtml(errorText(error))}</div>`,
    );
  }

  await sessions.init();
  layout.clampFloats();
  layout.render();
  syncStatus();
  syncLockUi();

  // 首屏已经画出来了：告诉后端别再弹"界面未能加载"。放在有 await 的事件桥之前，
  // 避免事件桥异常时误判成白屏。
  void api.pageReady().catch(() => undefined);

  // 首次安装或刚升级：拉取当前版本的 GitHub Release，只弹这一版的更新公告
  void announceOnLaunch();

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

  // MCP 工具增删改主机后后端会广播，界面重新拉取列表，避免只改了文件却看不到
  try {
    await onHostsChanged(() => {
      void reloadHosts();
      void reloadGroups();
    });
  } catch {
    /* 事件桥不可用时静默降级：用户仍可用列表上的刷新按钮手动同步 */
  }

  // MCP 工具执行命令时后端自己写历史（界面拿不到那条 invoke 的回包），
  // 靠这条广播把快照推过来，否则历史窗格要等下一次终端命令才刷新
  try {
    await onHistoryChanged(applyHistory);
  } catch {
    /* 事件桥不可用时静默降级：下一次终端命令回包仍会带全量快照 */
  }

  // 别的窗口拖进来的会话：光标压在主窗口上时亮提示，松手就落到这里
  bindDropHint(document.getElementById("drop-hint")!);

  // 独立窗口 ↔ 主窗口：拖动期间亮起落点提示，松手且落在标签栏上就把会话收回来
  try {
    const hint = document.getElementById("detach-hint")!;
    // 拖动期间光标可能不动（只是窗口在动），用时间窗控制提示的存续
    let hoverUntil = 0;
    const showHint = (on: boolean) => {
      hint.hidden = !on;
    };

    await onDetachedMoving((label) => {
      hoverUntil = performance.now() + 700;
      void api
        .detachedHoverMain(label)
        .then((hover) => {
          if (performance.now() <= hoverUntil) showHint(hover);
        })
        .catch(() => showHint(false));
    });

    await onDetachedSettle((label) => {
      hoverUntil = performance.now() + 500;
      void (async () => {
        const hover = await api.detachedHoverMain(label).catch(() => false);
        showHint(false);
        if (!hover) return;
        // 会话列表由后端在关窗时广播（detached:folded），这里只负责收窗
        await api.detachedFold(label).catch(() => undefined);
      })();
    });

    await onDetachedFolded(({ tabs }) => {
      void workspace.adoptSessions(tabs);
    });

    // 独立窗口把标签拖到主窗口上松手：归属已由后端交过来，这里按快照重建标签
    await onSessionsIncoming(({ tabs }) => {
      void workspace.adoptSessions(tabs);
    });

    // 主窗口的标签被拖去别的窗口：后端改完归属就广播，标签以这条为准摘掉
    await onSessionsDeparted(({ ids }) => workspace.forgetSessions(ids));

    window.setInterval(() => {
      if (performance.now() > hoverUntil) showHint(false);
    }, 200);
  } catch {
    /* 事件桥不可用时不影响主功能：拖拽拆窗仍可用，只是没有落点提示 */
  }
}

void boot();
