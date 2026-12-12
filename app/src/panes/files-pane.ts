/**
 * 文件管理窗格。
 *
 * 与 `views/sftp.ts`（按主机开标签的 SFTP 工具页）的分工：
 *   工具页 = 一次性的、属于某个标签的文件操作；窗格 = 常驻、**自动跟随活动会话**的浏览器。
 * 切到哪台机器的终端，这个窗格就显示哪台机器；不必为看文件再开标签。
 *
 * 权限模型（见 docs/product/files-pane.md）：
 *   · 默认走 SFTP 子系统，权限就是登录用户本人 —— 不做任何隐式提权；
 *   · 只有当用户显式点开身份徽标、选择「root（sudo -i）」并完成 sudo 认证后，
 *     后续操作才走后端常驻的 root shell；切主机 / 关窗格 / 重启都会退回普通模式。
 *
 * 所有远端调用都带 `elevated` 布尔量，后端据此选择通道；两边返回同一份 FileEntry，
 * 所以界面不需要区分「这条数据是谁给的」。
 */

import { open as pickFile, save as pickPath } from "@tauri-apps/plugin-dialog";

import {
  api,
  base64ToBytes,
  formatSize,
  formatTime,
  type ElevationInfo,
  type FileEntry,
  type Host,
} from "../api";
import { onBus } from "../bus";
import type { AppContext } from "../context";
import type { PaneInstance } from "../layout";
import { confirmOverwrite, parseExists } from "../overwrite";
import { getPrefs, updatePrefs } from "../prefs";
import {
  closePopover,
  confirmDialog,
  dialog,
  escapeHtml,
  errorText,
  icon,
  popover,
  promptText,
  toast,
} from "../ui";

type SortKey = "name" | "size" | "time";

/** 单文件编辑上限：再大就不适合在窗格里改，提示用命令行或本地编辑器 */
const EDIT_MAX = 4 * 1024 * 1024;
/** 身份切换时后端返回这个文案，表示需要 sudo 密码（与 Rust 侧 NEED_PASSWORD 一致） */
const NEED_PASSWORD = "需要 sudo 密码";

/* ------------------------------------------------------------------ 图标 */

const GLYPHS: Record<string, string> = {
  dir: '<path d="M2.8 6.6a1.4 1.4 0 0 1 1.4-1.4h3.1l1.5 1.9h7.9a1.4 1.4 0 0 1 1.4 1.4v7.7a1.4 1.4 0 0 1-1.4 1.4H4.2a1.4 1.4 0 0 1-1.4-1.4z"/>',
  file: '<path d="M5.2 2.8h6l3.6 3.6v10.8H5.2z"/><path d="M11.2 2.8v3.6h3.6"/>',
  text: '<path d="M5.2 2.8h6l3.6 3.6v10.8H5.2z"/><path d="M7.4 9.4h5.2M7.4 11.8h5.2M7.4 14.2h3.4"/>',
  code: '<path d="M7.2 7.2L4 10l3.2 2.8M12.8 7.2L16 10l-3.2 2.8"/>',
  image: '<rect x="2.8" y="4" width="14.4" height="12" rx="1.4"/><circle cx="7" cy="8" r="1.3"/><path d="M3.4 13.8l3.4-3.2 2.4 2.2 2.2-2 4.2 4"/>',
  archive: '<rect x="4.4" y="2.8" width="11.2" height="14.4" rx="1.4"/><path d="M8 2.8v2.6M12 5.4v2.6M8 8v2.6M12 10.6v2.6"/>',
  exec: '<rect x="3" y="4" width="14" height="12" rx="1.4"/><path d="M6.2 8.2l2.2 1.8-2.2 1.8M10.4 11.8h3.4"/>',
  link: '<path d="M8.4 11.6a2.7 2.7 0 0 0 3.8 0l2-2a2.7 2.7 0 1 0-3.8-3.8l-.8.8"/><path d="M11.6 8.4a2.7 2.7 0 0 0-3.8 0l-2 2a2.7 2.7 0 1 0 3.8 3.8l.8-.8"/>',
};

const EXT_KIND: Record<string, string> = {
  js: "code", mjs: "code", cjs: "code", ts: "code", tsx: "code", jsx: "code", py: "code",
  rs: "code", go: "code", java: "code", c: "code", h: "code", cpp: "code", hpp: "code",
  rb: "code", php: "code", lua: "code", sql: "code", css: "code", scss: "code", html: "code",
  vue: "code", sh: "exec", bash: "exec", zsh: "exec", fish: "exec", ps1: "exec", bat: "exec",
  bin: "exec", exe: "exec", run: "exec",
  png: "image", jpg: "image", jpeg: "image", gif: "image", svg: "image", webp: "image",
  bmp: "image", ico: "image", tif: "image", tiff: "image",
  zip: "archive", tar: "archive", gz: "archive", tgz: "archive", bz2: "archive", xz: "archive",
  zst: "archive", "7z": "archive", rar: "archive", jar: "archive", war: "archive", deb: "archive",
  rpm: "archive", apk: "archive",
  txt: "text", log: "text", md: "text", markdown: "text", json: "text", xml: "text",
  yml: "text", yaml: "text", toml: "text", ini: "text", conf: "text", cfg: "text", env: "text",
  csv: "text", tsv: "text", properties: "text",
};

function kindOf(entry: FileEntry): string {
  if (entry.isLink) return "link";
  if (entry.isDir) return "dir";
  const dot = entry.name.lastIndexOf(".");
  // dotfile（.bashrc）没有「扩展名」可言，按文本处理
  if (dot <= 0) return "text";
  return EXT_KIND[entry.name.slice(dot + 1).toLowerCase()] ?? "file";
}

function glyph(kind: string, size = 15): string {
  const path = GLYPHS[kind] ?? GLYPHS.file;
  return `<svg class="fe-svg" width="${size}" height="${size}" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`;
}

/** 列表里的紧凑时间：不带年份（悬停看完整值），窄窗格里也放得下 */
function shortTime(epoch: number): string {
  if (!epoch) return "-";
  const date = new Date(epoch * 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/* ------------------------------------------------------------------ 路径工具 */

function parentOf(path: string): string {
  if (path === "/" || path === "." || path === "") return "/";
  const trimmed = path.replace(/\/+$/, "");
  const idx = trimmed.lastIndexOf("/");
  return idx <= 0 ? "/" : trimmed.slice(0, idx);
}

function joinPath(dir: string, name: string): string {
  if (dir === "/" || dir === "") return `/${name}`;
  return `${dir.replace(/\/+$/, "")}/${name}`;
}

function baseName(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

/** POSIX 权限 → 9 个字符，逐位包一层以便染色 */
function permHtml(mode: number): string {
  const bits = mode & 0o777;
  const one = (mask: number, ch: string) =>
    bits & mask ? `<i class="p-on p-${ch}">${ch}</i>` : `<i class="p-off">-</i>`;
  return `<span class="perm">${one(0o400, "r")}${one(0o200, "w")}${one(0o100, "x")}${one(
    0o040,
    "r",
  )}${one(0o020, "w")}${one(0o010, "x")}${one(0o004, "r")}${one(0o002, "w")}${one(0o001, "x")}</span>`;
}

/* ------------------------------------------------------------------ 窗格 */

export function createFilesPane(ctx: AppContext): PaneInstance {
  const el = document.createElement("div");
  el.className = "pane-inner files-pane";
  el.innerHTML = `
    <div class="files-tools">
      <div class="pane-tool-row">
        <button type="button" class="files-id" data-act="identity"
          title="切换操作身份：登录用户 / root（sudo -i）">
          <span class="files-id-dot"></span>
          <span class="files-id-text" data-identity>未选择会话</span>
        </button>
        <span class="grow"></span>
        <button type="button" class="icon-btn files-nav" data-act="back" title="后退">‹</button>
        <button type="button" class="icon-btn files-nav" data-act="forward" title="前进">›</button>
        <button type="button" class="icon-btn" data-act="up" title="上级目录">${icon("up", 13)}</button>
        <button type="button" class="icon-btn" data-act="home" title="主目录">${icon("folder", 13)}</button>
        <button type="button" class="icon-btn" data-act="refresh" title="刷新">${icon("refresh", 13)}</button>
      </div>
      <div class="files-crumb-row">
        <div class="files-crumbs" data-crumbs></div>
        <input class="files-address" data-address hidden spellcheck="false"
          title="回车前往，Esc 取消" />
        <button type="button" class="icon-btn" data-act="edit-path" title="编辑路径">${icon("pencil", 13)}</button>
      </div>
      <div class="pane-tool-row files-bottom-row">
        <div class="filter files-filter">
          <span class="filter-icon">${icon("search", 13)}</span>
          <input data-filter placeholder="过滤当前目录" spellcheck="false" />
        </div>
        <div class="seg" role="group" aria-label="呈现方式">
          <button type="button" data-view="list" title="列表视图">${icon("layers", 12)}</button>
          <button type="button" data-view="grid" title="图标视图">${icon("layout", 12)}</button>
        </div>
        <button type="button" class="icon-btn" data-act="hidden" title="显示 / 隐藏以 . 开头的条目">${icon("eye", 13)}</button>
        <button type="button" class="mini" data-act="new-dir" title="新建目录">${icon("plus", 12)} 目录</button>
        <button type="button" class="mini" data-act="new-file" title="新建空文件">文件</button>
        <button type="button" class="mini" data-act="upload" title="上传本地文件到当前目录">上传</button>
      </div>
      <div class="files-banner" data-banner hidden>
        <span class="files-banner-icon">${icon("alert", 13)}</span>
        <span class="files-banner-text" data-banner-text></span>
        <button type="button" class="mini danger" data-act="drop-root">退出提权</button>
      </div>
    </div>
    <div class="files-view" data-body></div>
    <div class="files-foot" data-foot></div>`;

  const bodyEl = el.querySelector<HTMLElement>("[data-body]")!;
  const footEl = el.querySelector<HTMLElement>("[data-foot]")!;
  const crumbsEl = el.querySelector<HTMLElement>("[data-crumbs]")!;
  const addressEl = el.querySelector<HTMLInputElement>("[data-address]")!;
  const filterEl = el.querySelector<HTMLInputElement>("[data-filter]")!;
  const identityEl = el.querySelector<HTMLElement>("[data-identity]")!;
  const bannerEl = el.querySelector<HTMLElement>("[data-banner]")!;
  const bannerTextEl = el.querySelector<HTMLElement>("[data-banner-text]")!;

  /* ---------------------------------------------------------------- 状态 */

  let hostId: string | null = null;
  let cwd = "";
  let entries: FileEntry[] = [];
  let filter = "";
  let sortKey: SortKey = "name";
  let sortAsc = true;
  let selected = new Set<string>();
  let lastAnchor: string | null = null;
  let elevated = false;
  let identity: ElevationInfo | null = null;
  let loading = false;
  let lastError = "";
  /** 请求序号：切目录/换主机很快时，只让最后一次的结果落地 */
  let reqSeq = 0;
  let history: string[] = [];
  let histIndex = -1;
  let showHidden = getPrefs().filesShowHidden;
  let view = getPrefs().filesView;
  let disposed = false;

  const activeHost = (): Host | null => {
    const info = ctx.sessions.active();
    if (!info) return null;
    return ctx.getHosts().find((host) => host.id === info.hostId) ?? null;
  };

  /* ---------------------------------------------------------------- 渲染 */

  function emptyHtml(): string {
    if (!ctx.getHosts().length) {
      return `<div class="files-empty">还没有主机<br />先在「主机」窗格里加一台</div>`;
    }
    return `<div class="files-empty">${
      ctx.sessions.active() ? "当前会话没有可用的登录口令<br />先在主机上打开一次终端" : "文件窗格跟随活动会话"
    }<br /><span class="files-empty-hint">打开一个终端后，这里会显示那台机器上的文件</span></div>`;
  }

  function listHtml(list: FileEntry[]): string {
    const rows = list
      .map((entry) => {
        const kind = kindOf(entry);
        const owner = entry.owner
          ? `${escapeHtml(entry.owner)}${entry.group ? `:${escapeHtml(entry.group)}` : ""}`
          : "—";
        return `
        <tr class="files-row${selected.has(entry.path) ? " is-selected" : ""}"
            data-path="${escapeHtml(entry.path)}" data-dir="${entry.isDir}">
          <td class="files-name">
            <span class="fe-glyph" data-kind="${kind}">${glyph(kind)}</span>
            <span class="fe-label" title="${escapeHtml(entry.path)}">${escapeHtml(entry.name)}</span>
            ${entry.isLink ? `<span class="fe-tag">链接</span>` : ""}
          </td>
          <td class="num files-size">${entry.isDir ? "—" : formatSize(entry.size)}</td>
          <td class="num files-time" title="${formatTime(entry.modified)}">${shortTime(entry.modified)}</td>
          <td class="files-perm">${permHtml(entry.permissions)}</td>
          <td class="files-owner">${owner}</td>
        </tr>`;
      })
      .join("");

    return `
      <table class="files-table">
        <thead>
          <tr>
            <th data-sort="name" class="${sortKey === "name" ? "is-sorted" : ""}">
              名称 ${sortKey === "name" ? (sortAsc ? "↑" : "↓") : ""}
            </th>
            <th data-sort="size" class="num files-size ${sortKey === "size" ? "is-sorted" : ""}">
              大小 ${sortKey === "size" ? (sortAsc ? "↑" : "↓") : ""}
            </th>
            <th data-sort="time" class="num files-time ${sortKey === "time" ? "is-sorted" : ""}">
              修改时间 ${sortKey === "time" ? (sortAsc ? "↑" : "↓") : ""}
            </th>
            <th class="files-perm">权限</th>
            <th class="files-owner">所有者</th>
          </tr>
        </thead>
        <tbody>${rows || `<tr><td colspan="5" class="files-empty-row">${
          entries.length ? "没有匹配的条目" : "目录为空"
        }</td></tr>`}</tbody>
      </table>`;
  }

  function gridHtml(list: FileEntry[]): string {
    if (!list.length) {
      return `<div class="files-empty">${entries.length ? "没有匹配的条目" : "目录为空"}</div>`;
    }
    const tiles = list
      .map((entry) => {
        const kind = kindOf(entry);
        const meta = entry.isDir ? "目录" : formatSize(entry.size);
        return `
        <button type="button" class="file-tile${selected.has(entry.path) ? " is-selected" : ""}"
                data-path="${escapeHtml(entry.path)}" data-dir="${entry.isDir}"
                title="${escapeHtml(entry.path)}">
          <span class="tile-glyph" data-kind="${kind}">${glyph(kind, 28)}</span>
          <span class="tile-name">${escapeHtml(entry.name)}</span>
          <span class="tile-meta">${meta}${entry.isLink ? " · 链接" : ""}</span>
        </button>`;
      })
      .join("");
    return `<div class="files-grid">${tiles}</div>`;
  }

  function renderBody(): void {
    if (!hostId) {
      bodyEl.innerHTML = emptyHtml();
      return;
    }
    if (loading) {
      bodyEl.innerHTML = `<div class="files-loading">加载中…</div>`;
      return;
    }
    if (lastError) {
      bodyEl.innerHTML = `<div class="files-error">${escapeHtml(lastError)}</div>`;
      return;
    }
    const list = visibleEntries();
    bodyEl.innerHTML = view === "grid" ? gridHtml(list) : listHtml(list);
  }

  function renderCrumbs(): void {
    if (!cwd) {
      crumbsEl.innerHTML = `<span class="crumbs-hint">未连接</span>`;
      return;
    }
    const parts = cwd.split("/").filter(Boolean);
    const nodes: string[] = [`<button type="button" class="crumb" data-crumb="/">/</button>`];
    let acc = "";
    parts.forEach((part, index) => {
      acc += `/${part}`;
      nodes.push(`<span class="crumb-sep">›</span>`);
      nodes.push(
        `<button type="button" class="crumb${index === parts.length - 1 ? " is-leaf" : ""}"
                 data-crumb="${escapeHtml(acc)}" title="${escapeHtml(acc)}">${escapeHtml(part)}</button>`,
      );
    });
    crumbsEl.innerHTML = nodes.join("");
  }

  function renderIdentity(): void {
    const host = activeHost();
    identityEl.textContent = !host
      ? "未选择会话"
      : elevated && identity
        ? `root · sudo（${identity.method === "nopasswd" ? "免密" : "已认证"}）`
        : `${host.username}@${host.host}`;
    const badge = el.querySelector<HTMLElement>(".files-id")!;
    badge.classList.toggle("is-root", elevated);
    badge.title = !host
      ? "文件窗格跟随活动会话"
      : elevated
        ? "当前以 root 身份操作，点击切换身份"
        : `当前以登录用户 ${host.username} 操作，点击可切换为 root`;

    bannerEl.hidden = !elevated;
    if (elevated && identity) {
      bannerTextEl.textContent = `正在以 root 身份操作 ${host?.name ?? ""} —— 列表、编辑、删除都直接生效，不受登录用户权限限制`;
    }
  }

  function renderActions(): void {
    el.querySelectorAll<HTMLElement>("[data-view]").forEach((button) => {
      button.classList.toggle("is-active", button.dataset.view === view);
    });
    const hidden = el.querySelector<HTMLElement>('[data-act="hidden"]')!;
    hidden.classList.toggle("active", showHidden);
    hidden.innerHTML = icon(showHidden ? "eye" : "eyeOff", 13);
    hidden.title = showHidden ? "当前显示隐藏项，点击过滤" : "当前已过滤隐藏项，点击显示";

    const nav = (act: string, enabled: boolean) => {
      const node = el.querySelector<HTMLButtonElement>(`[data-act="${act}"]`);
      if (node) node.disabled = !enabled;
    };
    nav("back", histIndex > 0);
    nav("forward", histIndex >= 0 && histIndex < history.length - 1);
    nav("up", Boolean(hostId) && cwd !== "/");
    nav("home", Boolean(hostId));
    nav("refresh", Boolean(hostId));
    nav("new-dir", Boolean(hostId));
    nav("new-file", Boolean(hostId));
    nav("upload", Boolean(hostId));
    nav("identity", Boolean(hostId));
    nav("edit-path", Boolean(hostId));
  }

  function renderFoot(): void {
    if (!hostId) {
      footEl.innerHTML = `<span class="files-foot-hint">未连接</span>`;
      return;
    }
    const list = visibleEntries();
    const chosen = list.filter((entry) => selected.has(entry.path));
    const bytes = chosen.reduce((sum, entry) => sum + (entry.isDir ? 0 : entry.size), 0);
    const parts = [`${list.length} 项`];
    if (chosen.length) {
      parts.push(`选中 ${chosen.length} 项`);
      if (bytes) parts.push(formatSize(bytes));
    }
    if (chosen.length === 1) parts.push(chosen[0].name);
    footEl.innerHTML = `
      <span class="files-foot-main" title="${escapeHtml(parts.join(" · "))}">${escapeHtml(parts.join(" · "))}</span>
      <span class="grow"></span>
      <span class="files-foot-mode${elevated ? " is-root" : ""}">${elevated ? "root" : "用户"}</span>`;
  }

  function render(): void {
    renderIdentity();
    renderCrumbs();
    renderBody();
    renderFoot();
    renderActions();
  }

  /* ---------------------------------------------------------------- 数据 */

  function visibleEntries(): FileEntry[] {
    let list = entries;
    if (!showHidden) list = list.filter((entry) => !entry.name.startsWith("."));
    const keyword = filter.trim().toLowerCase();
    if (keyword) list = list.filter((entry) => entry.name.toLowerCase().includes(keyword));

    const factor = sortAsc ? 1 : -1;
    return [...list].sort((a, b) => {
      // 目录恒在文件前：排序只在同类之间生效，否则「按大小」会把目录打散
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      if (sortKey === "size") return (a.size - b.size) * factor || a.name.localeCompare(b.name);
      if (sortKey === "time") return (a.modified - b.modified) * factor || a.name.localeCompare(b.name);
      return a.name.localeCompare(b.name) * factor;
    });
  }

  function pushHistory(path: string): void {
    if (history[histIndex] === path) return;
    history = history.slice(0, histIndex + 1);
    history.push(path);
    histIndex = history.length - 1;
  }

  async function load(path: string, options: { pushHistory?: boolean } = {}): Promise<void> {
    const host = activeHost();
    if (!host) {
      renderBody();
      return;
    }
    const seq = ++reqSeq;
    loading = true;
    lastError = "";
    renderBody();

    try {
      const list = await api.filesList(host.id, path, elevated);
      if (seq !== reqSeq || disposed) return;
      entries = list;
      cwd = path;
      selected = new Set();
      lastAnchor = null;
      if (options.pushHistory !== false) pushHistory(path);
      loading = false;
      render();
    } catch (error) {
      if (seq !== reqSeq || disposed) return;
      entries = [];
      cwd = path;
      lastError = errorText(error);
      loading = false;
      render();
    }
  }

  async function enterHost(host: Host): Promise<void> {
    const previous = hostId;
    // 换主机时把上一条 root shell 收掉：提权状态不跨主机、也不跨重连
    if (previous && previous !== host.id) {
      elevated = false;
      identity = null;
      void api.filesSudoStop(previous).catch(() => undefined);
    }
    hostId = host.id;
    elevated = false;
    identity = null;
    entries = [];
    cwd = "";
    selected = new Set();
    history = [];
    histIndex = -1;
    lastError = "";
    render();

    try {
      const { path } = await api.filesHome(host.id, false);
      if (disposed) return;
      await load(path && path !== "." ? path : "/");
    } catch (error) {
      if (disposed) return;
      lastError = errorText(error);
      render();
    }
  }

  async function syncHost(): Promise<void> {
    const host = activeHost();
    if (!host) {
      if (hostId) {
        void api.filesSudoStop(hostId).catch(() => undefined);
        hostId = null;
        cwd = "";
        entries = [];
        elevated = false;
        identity = null;
        history = [];
        histIndex = -1;
        lastError = "";
      }
      render();
      return;
    }
    if (host.id === hostId && cwd) return;
    await enterHost(host);
  }

  /* ---------------------------------------------------------------- 导航 */

  function openDir(path: string): void {
    if (path === cwd) return;
    void load(path);
  }

  function goBack(): void {
    if (histIndex <= 0) return;
    histIndex -= 1;
    void load(history[histIndex], { pushHistory: false });
  }

  function goForward(): void {
    if (histIndex < 0 || histIndex >= history.length - 1) return;
    histIndex += 1;
    void load(history[histIndex], { pushHistory: false });
  }

  function openAddress(): void {
    if (!hostId) return;
    addressEl.value = cwd;
    crumbsEl.hidden = true;
    addressEl.hidden = false;
    addressEl.focus();
    addressEl.select();
  }

  function closeAddress(): void {
    addressEl.hidden = true;
    crumbsEl.hidden = false;
  }

  function gotoAddress(): void {
    const value = addressEl.value.trim();
    closeAddress();
    if (!value || value === cwd) return;
    void load(value.startsWith("/") ? value.replace(/\/+$/, "") || "/" : joinPath(cwd, value));
  }

  /* ---------------------------------------------------------------- 操作 */

  async function withHost<T>(run: (host: Host) => Promise<T>): Promise<T | null> {
    const host = activeHost();
    if (!host || !hostId) {
      toast("先打开一个会话", true);
      return null;
    }
    try {
      return await run(host);
    } catch (error) {
      toast(errorText(error), true);
      return null;
    }
  }

  async function refresh(): Promise<void> {
    if (!cwd) return;
    await load(cwd, { pushHistory: false });
  }

  async function newDirectory(): Promise<void> {
    const host = activeHost();
    if (!host) return;
    const name = await promptText("新建目录", "", "目录名");
    if (!name?.trim()) return;
    const ok = await withHost(() =>
      api.filesMkdir(host.id, joinPath(cwd, name.trim()), elevated).then(() => true),
    );
    if (ok) {
      toast("目录已创建");
      await refresh();
    }
  }

  async function newFile(): Promise<void> {
    const host = activeHost();
    if (!host) return;
    const name = await promptText("新建文件", "", "文件名");
    if (!name?.trim()) return;
    const path = joinPath(cwd, name.trim());

    // 先按"不允许覆盖"写：同名文件存在时后端会拒绝，界面确认后才带 overwrite 重写。
    // 不做静默清空——新建一个空文件却把已有内容抹掉，是这轮修掉的原始 bug。
    try {
      await api.filesWrite(host.id, path, "", elevated, false);
      toast("文件已创建");
      await refresh();
      return;
    } catch (error) {
      const exists = parseExists(error);
      if (!exists) {
        toast(errorText(error), true);
        return;
      }
      const choice = await confirmOverwrite(exists, {
        title: "同名文件已存在",
        confirmLabel: "清空该文件",
        note: "继续会把这个文件的内容清空。若只是想改内容，请用编辑或上传。",
      });
      if (choice !== "overwrite") return;
    }

    try {
      await api.filesWrite(host.id, path, "", elevated, true);
      toast("文件已清空");
      await refresh();
    } catch (error) {
      toast(errorText(error), true);
    }
  }

  async function upload(): Promise<void> {
    const host = activeHost();
    if (!host) return;
    const picked = await pickFile({ multiple: true, title: "选择要上传的文件" });
    const files = Array.isArray(picked) ? picked : picked ? [picked] : [];
    if (!files.length) return;

    let done = 0;
    let skipped = 0;
    /** 用户在冲突框里选了「全部覆盖」：本批后面同名的文件不再逐个问 */
    let overwriteAll = false;

    for (const [index, file] of files.entries()) {
      const remote = joinPath(cwd, baseName(file));
      try {
        await api.filesUpload(host.id, file, remote, elevated, overwriteAll);
      } catch (error) {
        const exists = parseExists(error);
        if (!exists) {
          toast(`${baseName(file)}：${errorText(error)}`, true);
          continue;
        }
        const choice = await confirmOverwrite(exists, {
          title: "远端已存在同名文件",
          remaining: files.length - index - 1,
        });
        if (choice === "all") overwriteAll = true;
        if (choice === "skip" || choice === null) {
          skipped += 1;
          continue;
        }
        try {
          await api.filesUpload(host.id, file, remote, elevated, true);
        } catch (retryError) {
          toast(`${baseName(file)}：${errorText(retryError)}`, true);
          continue;
        }
      }
      done += 1;
    }

    if (done) toast(done === 1 ? "上传完成" : `已上传 ${done} 个文件`);
    if (skipped) toast(`跳过 ${skipped} 个同名文件`);
    if (done) await refresh();
  }

  async function download(entry: FileEntry): Promise<void> {
    const host = activeHost();
    if (!host || entry.isDir) return;
    const target = await pickPath({ defaultPath: entry.name, title: "保存到本地" });
    if (!target) return;
    try {
      await api.filesDownload(host.id, entry.path, target, elevated, false);
    } catch (error) {
      const exists = parseExists(error);
      if (!exists) {
        toast(errorText(error), true);
        return;
      }
      const choice = await confirmOverwrite(exists, { title: "本地已存在同名文件" });
      if (choice !== "overwrite" && choice !== "all") return;
      try {
        await api.filesDownload(host.id, entry.path, target, elevated, true);
      } catch (retryError) {
        toast(errorText(retryError), true);
        return;
      }
    }
    toast(`已保存到 ${target}`);
  }

  async function rename(entry: FileEntry): Promise<void> {
    const host = activeHost();
    if (!host) return;
    const name = await promptText("重命名", entry.name, "新名称");
    if (!name?.trim() || name.trim() === entry.name) return;
    const ok = await withHost(() =>
      api.filesRename(host.id, entry.path, joinPath(cwd, name.trim()), elevated).then(() => true),
    );
    if (ok) {
      toast("已重命名");
      await refresh();
    }
  }

  async function remove(entry: FileEntry): Promise<void> {
    const host = activeHost();
    if (!host) return;
    const suffix = elevated ? "当前处于 root 提权模式，删除不可恢复。" : "";
    const ok = await confirmDialog(
      elevated ? `删除（root）· ${entry.name}` : `删除 · ${entry.name}`,
      `确认删除 ${entry.path}${entry.isDir ? " 及其全部内容" : ""}？${suffix}`,
      "删除",
    );
    if (!ok) return;
    const done = await withHost(() =>
      api.filesRemove(host.id, entry.path, entry.isDir, elevated).then(() => true),
    );
    if (done) {
      toast("已删除");
      await refresh();
    }
  }

  async function chmod(entry: FileEntry): Promise<void> {
    const host = activeHost();
    if (!host) return;
    const current = (entry.permissions & 0o7777).toString(8).padStart(3, "0");
    const raw = await promptText("修改权限", current, "八进制权限，例如 644");
    const value = raw?.trim() ?? "";
    if (!value) return;
    if (!/^[0-7]{3,4}$/.test(value)) {
      toast("权限要写成 3–4 位八进制（如 644）", true);
      return;
    }
    const done = await withHost(() =>
      api.filesChmod(host.id, entry.path, Number.parseInt(value, 8), elevated).then(() => true),
    );
    if (done) {
      toast(`权限已改为 ${value}`);
      await refresh();
    }
  }

  async function copyPath(entry: FileEntry): Promise<void> {
    try {
      await navigator.clipboard.writeText(entry.path);
      toast("路径已复制");
    } catch {
      toast(entry.path);
    }
  }

  async function openFile(entry: FileEntry): Promise<void> {
    const host = activeHost();
    if (!host) return;
    try {
      const file = await api.filesRead(host.id, entry.path, elevated);
      const bytes = base64ToBytes(file.content);
      if (bytes.length > EDIT_MAX) {
        toast(`超过 ${EDIT_MAX / 1024 / 1024} MB，不在窗格里编辑`, true);
        return;
      }
      if (bytes.some((byte) => byte === 0)) {
        toast("看起来是二进制文件，不支持文本编辑", true);
        return;
      }
      openEditor(entry, new TextDecoder().decode(bytes));
    } catch (error) {
      toast(errorText(error), true);
    }
  }

  function openEditor(entry: FileEntry, text: string): void {
    const host = activeHost();
    if (!host) return;
    const mask = document.createElement("div");
    mask.className = "modal-mask";
    mask.innerHTML = `
      <div class="modal files-editor">
        <h3>${escapeHtml(entry.name)}</h3>
        <p class="modal-hint">${escapeHtml(entry.path)}${
          elevated ? " · 以 root 身份保存" : ""
        } · Ctrl+S 保存</p>
        <textarea data-editor spellcheck="false"></textarea>
        <div class="modal-actions">
          <span class="grow"></span>
          <button type="button" data-cancel>取消</button>
          <button type="button" class="primary" data-save>保存</button>
        </div>
      </div>`;
    const area = mask.querySelector<HTMLTextAreaElement>("[data-editor]")!;
    const saveButton = mask.querySelector<HTMLButtonElement>("[data-save]")!;
    // 用 value 赋值而不是拼进 HTML：大文本里的尖括号/引号不用再转义一遍
    area.value = text;
    document.body.appendChild(mask);
    area.focus();

    const close = () => mask.remove();
    const save = async () => {
      if (saveButton.disabled) return;
      saveButton.disabled = true;
      try {
        // 编辑已存在的文件，覆盖是用户明确意图，直接带 overwrite
        await api.filesWrite(host.id, entry.path, area.value, elevated, true);
        toast("已保存");
        close();
        await refresh();
      } catch (error) {
        toast(errorText(error), true);
      } finally {
        saveButton.disabled = false;
      }
    };

    mask.querySelector("[data-cancel]")!.addEventListener("click", close);
    saveButton.addEventListener("click", () => void save());
    area.addEventListener("keydown", (event) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        void save();
      } else if (event.key === "Escape") {
        event.preventDefault();
        close();
      }
    });
    mask.addEventListener("pointerdown", (event) => {
      if (event.target === mask) close();
    });
  }

  /* ---------------------------------------------------------------- 右键菜单 */

  function openEntryMenu(entry: FileEntry, anchor: HTMLElement): void {
    const menu = document.createElement("div");
    menu.className = "menu";
    menu.innerHTML = `
      <div class="menu-head" title="${escapeHtml(entry.path)}">${escapeHtml(entry.name)}</div>
      ${
        entry.isDir
          ? `<button type="button" data-cmd="open">${icon("folder", 13)} 打开</button>`
          : `<button type="button" data-cmd="open">${icon("pencil", 13)} 编辑</button>
             <button type="button" data-cmd="download">${icon("export", 13)} 下载…</button>`
      }
      <div class="menu-sep"></div>
      <button type="button" data-cmd="rename">${icon("pencil", 13)} 重命名…</button>
      <button type="button" data-cmd="chmod">${icon("lock", 13)} 修改权限…</button>
      <button type="button" data-cmd="copy">${icon("copy", 13)} 复制路径</button>
      <div class="menu-sep"></div>
      <button type="button" data-cmd="delete" class="danger">${icon("trash", 13)} 删除…</button>`;
    popover(anchor, menu, { width: 200 });
    menu.querySelectorAll<HTMLElement>("[data-cmd]").forEach((button) => {
      button.addEventListener("click", () => {
        const cmd = button.dataset.cmd;
        closePopover();
        if (cmd === "open") {
          if (entry.isDir) openDir(entry.path);
          else void openFile(entry);
        } else if (cmd === "download") void download(entry);
        else if (cmd === "rename") void rename(entry);
        else if (cmd === "chmod") void chmod(entry);
        else if (cmd === "copy") void copyPath(entry);
        else if (cmd === "delete") void remove(entry);
      });
    });
  }

  /* ---------------------------------------------------------------- 提权 */

  function openIdentityMenu(anchor: HTMLElement): void {
    const host = activeHost();
    if (!host) {
      toast("先打开一个会话");
      return;
    }
    const menu = document.createElement("div");
    menu.className = "menu";
    menu.innerHTML = `
      <div class="menu-head">操作身份</div>
      <button type="button" class="menu-option" data-mode="user">
        ${icon("host", 13)}
        <span class="menu-option-text"><b>登录用户</b><small>${escapeHtml(host.username)}@${escapeHtml(host.host)}</small></span>
        <span class="theme-check">${elevated ? "" : icon("check", 13)}</span>
      </button>
      <button type="button" class="menu-option" data-mode="root">
        ${icon("lock", 13)}
        <span class="menu-option-text"><b>root（sudo -i）</b><small>${
          identity ? `已认证 · ${identity.method === "nopasswd" ? "免密" : "口令"}` : "需要 sudo 权限"
        }</small></span>
        <span class="theme-check">${elevated ? icon("check", 13) : ""}</span>
      </button>
      <div class="menu-note">提权只影响这个文件窗格的操作；切主机或关闭窗格即恢复登录用户。</div>`;
    popover(anchor, menu, { width: 236 });
    menu.querySelectorAll<HTMLElement>("[data-mode]").forEach((button) => {
      button.addEventListener("click", () => {
        const mode = button.dataset.mode;
        closePopover();
        if (mode === "user") void dropRoot();
        else void becomeRoot();
      });
    });
  }

  async function becomeRoot(): Promise<void> {
    const host = activeHost();
    if (!host || !hostId) return;
    if (elevated) return;

    let info: ElevationInfo | null = null;
    try {
      info = await api.filesSudoStart(host.id);
    } catch (error) {
      if (!errorText(error).includes(NEED_PASSWORD)) {
        toast(errorText(error), true);
        return;
      }
      const result = await dialog({
        title: "sudo 认证",
        body: `以 root 身份浏览 <b>${escapeHtml(host.name)}</b>。口令只用于本次 sudo 认证，不会保存。`,
        fields: [{ id: "password", label: "sudo 密码", secret: true }],
        actions: [{ label: "取消" }, { label: "提权", primary: true }],
      });
      if (!result || result.action === "取消") return;
      try {
        info = await api.filesSudoStart(host.id, result.values.password ?? "");
      } catch (next) {
        toast(errorText(next), true);
        return;
      }
    }

    if (!info) return;
    elevated = true;
    identity = info;
    toast("已切换到 root（sudo）");
    // 提权后家目录可能变为 /root，重新定位一次更符合预期
    const target = info.home && info.home !== cwd ? info.home : cwd;
    await load(target, { pushHistory: false });
  }

  async function dropRoot(): Promise<void> {
    if (!hostId || !elevated) return;
    await api.filesSudoStop(hostId).catch(() => undefined);
    elevated = false;
    identity = null;
    toast("已退出提权，恢复为登录用户");
    await refresh();
  }

  /* ---------------------------------------------------------------- 事件 */

  el.addEventListener("click", (event) => {
    const target = event.target as HTMLElement;
    const action = target.closest<HTMLElement>("[data-act]");
    if (!action) return;
    const act = action.dataset.act;
    if (act === "identity") openIdentityMenu(action);
    else if (act === "back") goBack();
    else if (act === "forward") goForward();
    else if (act === "up") openDir(parentOf(cwd));
    else if (act === "home") {
      void withHost(async (host) => {
        const { path } = await api.filesHome(host.id, elevated);
        await load(path && path !== "." ? path : "/");
      });
    } else if (act === "refresh") void refresh();
    else if (act === "edit-path") openAddress();
    else if (act === "new-dir") void newDirectory();
    else if (act === "new-file") void newFile();
    else if (act === "upload") void upload();
    else if (act === "hidden") {
      showHidden = !showHidden;
      updatePrefs({ filesShowHidden: showHidden });
      renderBody();
      renderFoot();
      renderActions();
    } else if (act === "drop-root") void dropRoot();
  });

  // 视图切换按钮不是 [data-act]，单独接一次；放在同一事件里靠 dataset.view 判断
  el.querySelectorAll<HTMLElement>("[data-view]").forEach((button) => {
    button.addEventListener("click", () => {
      view = button.dataset.view === "grid" ? "grid" : "list";
      updatePrefs({ filesView: view });
      renderBody();
      renderActions();
    });
  });

  crumbsEl.addEventListener("click", (event) => {
    const crumb = (event.target as HTMLElement).closest<HTMLElement>("[data-crumb]");
    if (!crumb?.dataset.crumb) return;
    openDir(crumb.dataset.crumb);
  });

  crumbsEl.addEventListener("dblclick", (event) => {
    // 双击路径空白处（不是某一节）直接进地址栏
    if ((event.target as HTMLElement).closest("[data-crumb]")) return;
    openAddress();
  });

  filterEl.addEventListener("input", () => {
    filter = filterEl.value;
    renderBody();
    renderFoot();
  });

  filterEl.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      filterEl.value = "";
      filter = "";
      renderBody();
      renderFoot();
    }
  });

  addressEl.addEventListener("keydown", (event) => {
    if (event.key === "Enter") gotoAddress();
    else if (event.key === "Escape") closeAddress();
  });
  addressEl.addEventListener("blur", () => {
    if (!addressEl.hidden) closeAddress();
  });

  bodyEl.addEventListener("click", (event) => {
    const target = event.target as HTMLElement;
    const head = target.closest<HTMLElement>("[data-sort]");
    if (head) {
      const key = head.dataset.sort as SortKey;
      if (sortKey === key) sortAsc = !sortAsc;
      else {
        sortKey = key;
        sortAsc = true;
      }
      renderBody();
      return;
    }

    const node = target.closest<HTMLElement>("[data-path]");
    if (!node?.dataset.path) return;
    const path = node.dataset.path;
    const list = visibleEntries().map((entry) => entry.path);

    if (event.ctrlKey || event.metaKey) {
      if (selected.has(path)) selected.delete(path);
      else selected.add(path);
      lastAnchor = path;
    } else if (event.shiftKey && lastAnchor) {
      const from = list.indexOf(lastAnchor);
      const to = list.indexOf(path);
      if (from >= 0 && to >= 0) {
        selected = new Set(list.slice(Math.min(from, to), Math.max(from, to) + 1));
      }
    } else {
      selected = new Set([path]);
      lastAnchor = path;
    }

    bodyEl.querySelectorAll<HTMLElement>("[data-path]").forEach((row) => {
      row.classList.toggle("is-selected", selected.has(row.dataset.path ?? ""));
    });
    renderFoot();
  });

  bodyEl.addEventListener("dblclick", (event) => {
    const node = (event.target as HTMLElement).closest<HTMLElement>("[data-path]");
    if (!node?.dataset.path) return;
    const entry = entries.find((item) => item.path === node.dataset.path);
    if (!entry) return;
    if (entry.isDir) openDir(entry.path);
    else void openFile(entry);
  });

  bodyEl.addEventListener("contextmenu", (event) => {
    const node = (event.target as HTMLElement).closest<HTMLElement>("[data-path]");
    if (!node?.dataset.path) return;
    event.preventDefault();
    const entry = entries.find((item) => item.path === node.dataset.path);
    if (!entry) return;
    if (!selected.has(entry.path)) {
      selected = new Set([entry.path]);
      bodyEl.querySelectorAll<HTMLElement>("[data-path]").forEach((row) => {
        row.classList.toggle("is-selected", selected.has(row.dataset.path ?? ""));
      });
      renderFoot();
    }
    openEntryMenu(entry, node);
  });

  /* ---------------------------------------------------------------- 生命周期 */

  const offSessions = ctx.sessions.onChange(() => void syncHost());
  const offHosts = onBus("hosts", () => void syncHost());

  // 首次挂载：窗格常驻内存，宿主可能在启动时还没有会话
  void syncHost();

  return {
    el,
    badge: () => {
      if (!hostId) return "";
      return elevated ? "root" : "";
    },
    actions: () => [
      { icon: "refresh", title: "刷新当前目录", onClick: () => void refresh() },
      {
        icon: "import",
        title: "上传文件到当前目录",
        onClick: () => void upload(),
      },
    ],
    onShow: () => void syncHost(),
    dispose: () => {
      disposed = true;
      if (hostId) void api.filesSudoStop(hostId).catch(() => undefined);
      offSessions();
      offHosts();
    },
  };
}
