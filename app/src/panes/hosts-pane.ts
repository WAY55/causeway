/**
 * 主机窗格。
 *
 * 会话不再占用窗格：所有连接都以浏览器式标签常驻舞台（见 workspace.ts），
 * 这里只负责「从哪台机器开始」——按多级分组列出全部已保存主机，
 * 点一下即新建会话，工具按钮可开命令 / SFTP / 隧道页。
 *
 * 分组是树：路径 `生产/华东` 即层次。展开折叠、拖拽调整结构与顺序、
 * 右键新增/改名/删除都在这里；分组本身的数据在 `stores/groups.ts`，
 * 写盘与「主机 group 字段、分组级权限一并改写」由 Rust 侧完成。
 *
 * 右键分两路：分组头弹分组菜单，主机行弹与行尾「工具 / 编辑」同一份主机菜单，
 * 两者都只在行内就地弹出，不抢选中态、也不改变单击即开会话的语义。
 *
 * 行尾的小角标是这台主机当前在线的会话数：会话列表撤掉之后，
 * 「哪台机器还连着」仍然能一眼看见，不必去数标签。
 */

import type { Host } from "../api";
import { onBus } from "../bus";
import type { AppContext } from "../context";
import type { PaneInstance } from "../layout";
import { getPrefs, updatePrefs } from "../prefs";
import {
  buildHostTree,
  displayPath,
  getGroupBook,
  groupActions,
  indexTree,
  isWithinPath,
  joinPath,
  leafName,
  normalizePath,
  onGroupsChange,
  parentPath,
  reloadGroups,
  type GroupNode,
} from "../stores/groups";
import {
  closePopover,
  confirmDialog,
  escapeHtml,
  errorText,
  icon,
  popover,
  promptText,
  toast,
} from "../ui";
import { openHostExport } from "../views/host-export";
import { openHostImport } from "../views/host-import";

/** 每层缩进的像素数 */
const INDENT = 13;

function initials(name: string): string {
  return (name.trim()[0] ?? "?").toUpperCase();
}

export function createHostsPane(ctx: AppContext): PaneInstance {
  const el = document.createElement("div");
  el.className = "pane-inner";
  el.innerHTML = `
    <div class="pane-tools">
      <div class="pane-tool-row">
        <div class="filter">
          <span class="filter-icon">${icon("search", 13)}</span>
          <input
            data-filter
            placeholder="搜索主机 / 分组"
            title="可按名称、地址、用户名、分组、标签搜索"
            spellcheck="false"
          />
        </div>
        <button type="button" class="icon-btn" data-act="new-group" title="新建分组">${icon("folder", 14)}</button>
        <button type="button" class="icon-btn" data-act="import" title="从导出文件导入主机…">${icon("import", 14)}</button>
        <button type="button" class="icon-btn" data-act="export" title="导出主机…">${icon("export", 14)}</button>
        <button type="button" class="icon-btn" data-act="refresh" title="重新读取主机列表">${icon("refresh", 13)}</button>
      </div>
    </div>
    <div class="pane-list" data-list></div>
    <div class="pane-foot">
      <button type="button" class="mini" data-act="new-host">${icon("plus", 12)} 新建主机</button>
      <span class="grow"></span>
      <button type="button" class="mini" data-act="new-session" title="选择主机并新建会话">${icon("terminal", 12)} 会话</button>
    </div>`;

  const listEl = el.querySelector<HTMLElement>("[data-list]")!;
  const filterEl = el.querySelector<HTMLInputElement>("[data-filter]")!;
  let filter = "";

  /** 当前渲染出的树：拖拽落点要按父级子节点算插入位置 */
  let treeIndex = new Map<string, GroupNode>();
  /** 拖动中的元素：分组路径或主机 id */
  let dragging: { kind: "group" | "host"; id: string } | null = null;
  /** 当前高亮的落点 */
  let dropTarget: { path: string; mode: "before" | "into" | "after" } | null = null;

  const hostById = (id: string): Host | undefined => ctx.getHosts().find((host) => host.id === id);

  /** 主机 id → 当前在线会话数 */
  function onlineByHost(): Map<string, number> {
    const counts = new Map<string, number>();
    for (const info of ctx.sessions.list()) {
      if (info.status === "closed") continue;
      counts.set(info.hostId, (counts.get(info.hostId) ?? 0) + 1);
    }
    return counts;
  }

  /* -------------------------------------------------- 渲染 */

  function hostRowHtml(host: Host, depth: number, online: Map<string, number>): string {
    const open = online.get(host.id) ?? 0;
    return `
      <div class="host-row" data-host="${escapeHtml(host.id)}" draggable="true"
           style="padding-left:${8 + depth * INDENT}px" title="单击新建会话 · 可拖到别的分组">
        <span class="avatar">${escapeHtml(initials(host.name))}</span>
        <div class="row-main">
          <div class="row-title">${escapeHtml(host.name)}</div>
          <div class="row-sub">${escapeHtml(host.username)}@${escapeHtml(host.host)}:${host.port}</div>
        </div>
        ${
          open
            ? `<span class="host-live" title="当前 ${open} 个在线会话"><i></i>${open}</span>`
            : ""
        }
        ${
          host.production
            ? `<span class="host-prod" title="生产环境主机">生产</span>`
            : ""
        }
        <div class="row-actions">
          <button type="button" class="icon-btn" data-act="connect" title="新建会话">${icon("terminal", 14)}</button>
          <button type="button" class="icon-btn" data-act="tools" title="工具 / 编辑">${icon("right", 13)}</button>
        </div>
      </div>`;
  }

  function renderNode(
    node: GroupNode,
    depth: number,
    collapsed: Set<string>,
    searching: boolean,
    online: Map<string, number>,
  ): string {
    const isCollapsed = !searching && collapsed.has(node.path);
    const headIndent = 6 + depth * INDENT;
    const head = `
      <div class="group-head" data-group-head="${escapeHtml(node.path)}" draggable="true"
           style="padding-left:${headIndent}px">
        <button type="button" class="gtoggle" data-act="toggle" aria-expanded="${!isCollapsed}"
                title="${isCollapsed ? "展开分组" : "收起分组"}">${icon(isCollapsed ? "right" : "down", 12)}</button>
        <span class="gname" title="${escapeHtml(node.path)}">${escapeHtml(node.name)}</span>
        <span class="gcount" title="含子分组共 ${node.count} 台">${node.count}</span>
        <span class="row-actions">
          <button type="button" class="icon-btn" data-act="new-host" title="在此分组新建主机">${icon("plus", 12)}</button>
          <button type="button" class="icon-btn" data-act="group-menu" title="分组操作">${icon("more", 13)}</button>
        </span>
      </div>`;

    if (isCollapsed) {
      return `<div class="group" data-group-path="${escapeHtml(node.path)}">${head}</div>`;
    }

    const body = [
      ...node.children.map((child) => renderNode(child, depth + 1, collapsed, searching, online)),
      ...node.hosts.map((host) => hostRowHtml(host, depth + 1, online)),
      !node.children.length && !node.hosts.length
        ? `<div class="group-empty" style="padding-left:${headIndent + 20}px">空分组</div>`
        : "",
    ].join("");

    return `<div class="group" data-group-path="${escapeHtml(node.path)}">${head}<div class="group-body">${body}</div></div>`;
  }

  /** 「未分组」是伪分组：路径为空，可折叠、可作为拖拽落点，但不可改名/删除 */
  function renderUngrouped(
    root: GroupNode,
    collapsed: Set<string>,
    searching: boolean,
    online: Map<string, number>,
  ): string {
    const isCollapsed = !searching && collapsed.has("");
    const head = `
      <div class="group-head is-root" data-group-head="" draggable="false" style="padding-left:6px">
        <button type="button" class="gtoggle" data-act="toggle" aria-expanded="${!isCollapsed}"
                title="${isCollapsed ? "展开分组" : "收起分组"}">${icon(isCollapsed ? "right" : "down", 12)}</button>
        <span class="gname">未分组</span>
        <span class="gcount">${root.hosts.length}</span>
        <span class="row-actions">
          <button type="button" class="icon-btn" data-act="new-host" title="在未分组下新建主机">${icon("plus", 12)}</button>
        </span>
      </div>`;
    if (isCollapsed) return `<div class="group" data-group-path="">${head}</div>`;
    const body = root.hosts.map((host) => hostRowHtml(host, 1, online)).join("");
    return `<div class="group" data-group-path="">${head}<div class="group-body">${body}</div></div>`;
  }

  function renderList(keyword: string): string {
    const root = buildHostTree(ctx.getHosts(), getGroupBook(), keyword);
    treeIndex = indexTree(root);
    const collapsed = new Set(getPrefs().hostsCollapsed);
    const searching = Boolean(keyword);
    const online = onlineByHost();

    if (!root.hosts.length && !root.children.length) {
      // 空状态文案拆成两行：窄侧栏里再长一点的句子会被挤成一行截断
      const anyHosts = ctx.getHosts().length > 0;
      if (searching && anyHosts) return `<div class="pane-empty">没有匹配的主机 / 分组</div>`;
      return `<div class="pane-empty">还没有主机<br />点下方「新建主机」加一台<br />右键可新建分组</div>`;
    }

    const sections = [
      root.hosts.length ? renderUngrouped(root, collapsed, searching, online) : "",
      ...root.children.map((node) => renderNode(node, 0, collapsed, searching, online)),
    ];

    return `${sections.join("")}
      <div class="group-root-drop" data-root-drop>拖到这里移到根层</div>`;
  }

  function render(): void {
    listEl.innerHTML = renderList(filter.trim().toLowerCase());
    ctx.layout.refreshHeads();
  }

  /* -------------------------------------------------- 展开 / 收起 */

  function toggleGroup(path: string): void {
    const collapsed = new Set(getPrefs().hostsCollapsed);
    if (collapsed.has(path)) collapsed.delete(path);
    else collapsed.add(path);
    updatePrefs({ hostsCollapsed: [...collapsed] });
    render();
  }

  /* -------------------------------------------------- 分组操作 */

  async function createGroup(parent: string): Promise<void> {
    const label = parent ? `在「${displayPath(parent)}」下新建分组` : "新建分组";
    const name = await promptText(label, "", "分组名（不能包含 /）");
    if (name === null) return;
    const trimmed = name.trim();
    if (!trimmed) return;
    try {
      await groupActions.create(joinPath(parent, trimmed));
      toast(`已新建分组「${trimmed}」`);
    } catch (error) {
      toast(errorText(error), true);
    }
  }

  async function renameGroup(path: string): Promise<void> {
    const name = await promptText("重命名分组", leafName(path), "新名称");
    if (name === null || !name.trim() || name.trim() === leafName(path)) return;
    try {
      await groupActions.rename(path, name.trim());
    } catch (error) {
      toast(errorText(error), true);
    }
  }

  async function deleteGroup(path: string): Promise<void> {
    const node = treeIndex.get(path);
    const hosts = node?.count ?? 0;
    const children = node?.children.length ?? 0;
    const fallback = parentPath(path);
    const detail =
      hosts || children
        ? `其中 ${hosts} 台主机与 ${children} 个直接子分组会一起移到「${
            fallback ? displayPath(fallback) : "未分组"
          }」，子分组本身不再保留。`
        : "这个分组是空的，删除后不可恢复。";
    const ok = await confirmDialog("删除分组", `确认删除「${displayPath(path)}」？${detail}`, "删除");
    if (!ok) return;
    try {
      await groupActions.remove(path);
      toast("分组已删除");
    } catch (error) {
      toast(errorText(error), true);
    }
  }

  function openGroupMenu(path: string, anchor: HTMLElement): void {
    const count = treeIndex.get(path)?.count ?? 0;
    const menu = document.createElement("div");
    menu.className = "menu";
    menu.innerHTML = `
      <div class="menu-head">${escapeHtml(displayPath(path))} · ${count} 台</div>
      <button type="button" data-cmd="open-all" ${count ? "" : "disabled"}>${icon(
        "terminal",
        13,
      )} 打开全部连接（${count}）</button>
      <button type="button" data-cmd="open-sync" ${count > 1 ? "" : "disabled"}>${icon(
        "refresh",
        13,
      )} 打开并开启命令同步</button>
      <div class="menu-sep"></div>
      <button type="button" data-cmd="new-host">${icon("plus", 13)} 在此分组新建主机</button>
      <button type="button" data-cmd="new-child">${icon("folder", 13)} 新建子分组…</button>
      <button type="button" data-cmd="rename">${icon("pencil", 13)} 重命名…</button>
      <button type="button" data-cmd="export">${icon("export", 13)} 导出此分组…</button>
      <div class="menu-sep"></div>
      <button type="button" data-cmd="delete" class="danger">${icon("trash", 13)} 删除分组…</button>`;
    popover(anchor, menu, { width: 218 });
    menu.querySelectorAll<HTMLElement>("[data-cmd]").forEach((button) => {
      button.addEventListener("click", () => {
        const cmd = button.dataset.cmd;
        if (!cmd || button.hasAttribute("disabled")) return;
        closePopover();
        if (cmd === "open-all") void ctx.openGroupSessions(path, false);
        else if (cmd === "open-sync") void ctx.openGroupSessions(path, true);
        else if (cmd === "new-host") void ctx.editHost(null, { group: path });
        else if (cmd === "new-child") void createGroup(path);
        else if (cmd === "rename") void renameGroup(path);
        else if (cmd === "export")
          void openHostExport({ hosts: ctx.getHosts(), book: getGroupBook(), presetGroup: path });
        else if (cmd === "delete") void deleteGroup(path);
      });
    });
  }

  function openRootMenu(anchor: HTMLElement): void {
    const menu = document.createElement("div");
    menu.className = "menu";
    menu.innerHTML = `<button type="button" data-cmd="new-group">${icon("folder", 13)} 新建分组…</button>`;
    popover(anchor, menu, { width: 160 });
    menu.querySelector("[data-cmd]")?.addEventListener("click", () => {
      closePopover();
      void createGroup("");
    });
  }

  /* -------------------------------------------------- 拖拽 */

  function clearDropMarks(): void {
    listEl
      .querySelectorAll(".drop-before,.drop-into,.drop-after")
      .forEach((node) => node.classList.remove("drop-before", "drop-into", "drop-after"));
    dropTarget = null;
  }

  function resetDrag(): void {
    dragging = null;
    clearDropMarks();
    listEl
      .querySelectorAll(".is-drag-source")
      .forEach((node) => node.classList.remove("is-drag-source"));
    listEl.classList.remove("is-dragging");
  }

  /** 目标是否允许当作落点：分组不能拖进自己或自己的后代 */
  function acceptsDrop(path: string): boolean {
    if (!dragging) return false;
    if (dragging.kind === "host") return true;
    return !isWithinPath(path, dragging.id);
  }

  listEl.addEventListener("dragstart", (event) => {
    const target = event.target as HTMLElement;
    const head = target.closest<HTMLElement>("[data-group-head]");
    const hostRow = target.closest<HTMLElement>("[data-host]");
    // 搜索状态下树的顺序是「筛出来的」，拖拽排序没有意义，直接不启动
    if (filter.trim()) {
      event.preventDefault();
      return;
    }
    if (head && head.dataset.groupHead) {
      dragging = { kind: "group", id: head.dataset.groupHead };
      head.classList.add("is-drag-source");
    } else if (hostRow?.dataset.host) {
      dragging = { kind: "host", id: hostRow.dataset.host };
      hostRow.classList.add("is-drag-source");
    } else {
      return;
    }
    event.dataTransfer?.setData("text/plain", dragging.id);
    if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
    listEl.classList.add("is-dragging");
  });

  listEl.addEventListener("dragend", () => resetDrag());

  listEl.addEventListener("dragover", (event) => {
    if (!dragging) return;

    const target = event.target as HTMLElement;
    const rootDrop = target.closest<HTMLElement>("[data-root-drop]");
    if (rootDrop) {
      event.preventDefault();
      listEl
        .querySelectorAll(".drop-before,.drop-into,.drop-after")
        .forEach((node) => node.classList.remove("drop-before", "drop-into", "drop-after"));
      rootDrop.classList.add("drop-into");
      dropTarget = { path: "", mode: "into" };
      return;
    }

    let head = target.closest<HTMLElement>("[data-group-head]");
    // 落在分组正文（主机行 / 空分组提示）上时，按「放进这个分组」处理
    if (!head) {
      head = target.closest<HTMLElement>("[data-group-path]") ?? null;
    }
    if (!head) {
      clearDropMarks();
      return;
    }
    const path = head.dataset.groupHead ?? head.dataset.groupPath ?? "";
    if (!acceptsDrop(path)) {
      clearDropMarks();
      return;
    }

    // 上 1/4 → 插到它前面，下 1/4 → 插到它后面，中间 → 放进这个分组
    const isHead = head.hasAttribute("data-group-head");
    const ratio = isHead
      ? (event.clientY - head.getBoundingClientRect().top) / Math.max(1, head.offsetHeight)
      : 0.5;
    let mode: "before" | "into" | "after" = "into";
    if (dragging.kind === "group" && path && isHead) {
      mode = ratio < 0.28 ? "before" : ratio > 0.72 ? "after" : "into";
    }
    if (mode !== "into" && path === dragging.id) {
      clearDropMarks();
      return;
    }

    event.preventDefault();
    listEl
      .querySelectorAll(".drop-before,.drop-into,.drop-after")
      .forEach((node) => node.classList.remove("drop-before", "drop-into", "drop-after"));
    // 高亮画在分组头上（同一行），落到正文时也指向它的标题
    const mark = isHead ? head : head.querySelector<HTMLElement>(":scope > .group-head") ?? head;
    mark.classList.add(`drop-${mode}`);
    dropTarget = { path, mode };
  });

  listEl.addEventListener("drop", (event) => {
    const drag = dragging;
    if (!drag) return;
    event.preventDefault();
    const target = dropTarget;
    resetDrag();
    if (!target) return;

    if (drag.kind === "host") {
      const host = hostById(drag.id);
      if (host && normalizePath(host.group) !== target.path) {
        void ctx.moveHostToGroup(host, target.path);
      }
      return;
    }

    const parent = target.mode === "into" ? target.path : parentPath(target.path);
    const siblings = (treeIndex.get(parent)?.children ?? [])
      .map((node) => node.path)
      .filter((path) => path !== drag.id);
    let index = siblings.length;
    if (target.mode !== "into") {
      const at = siblings.indexOf(target.path);
      if (at >= 0) index = at + (target.mode === "after" ? 1 : 0);
    }
    void groupActions
      .move(drag.id, parent, index)
      .catch((error) => toast(errorText(error), true));
  });

  /* -------------------------------------------------- 事件 */

  filterEl.addEventListener("input", () => {
    filter = filterEl.value;
    render();
  });

  filterEl.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      filterEl.value = "";
      filter = "";
      render();
    }
  });

  el.querySelector('[data-act="refresh"]')!.addEventListener("click", () => {
    void Promise.all([ctx.reloadHosts(), reloadGroups()]);
  });

  el.querySelector('[data-act="new-group"]')!.addEventListener("click", () => {
    void createGroup("");
  });

  el.querySelector('[data-act="import"]')!.addEventListener("click", () => {
    void openHostImport({
      onImported: () => {
        void ctx.reloadHosts();
        void reloadGroups();
      },
    });
  });

  el.querySelector('[data-act="export"]')!.addEventListener("click", () => {
    if (!ctx.getHosts().length) {
      toast("还没有主机可导出");
      return;
    }
    void openHostExport({ hosts: ctx.getHosts(), book: getGroupBook() });
  });

  el.querySelector('[data-act="new-host"]')!.addEventListener("click", () => {
    void ctx.editHost(null);
  });

  el.querySelector('[data-act="new-session"]')!.addEventListener("click", () => {
    void ctx.workspace.requestNewSession();
  });

  listEl.addEventListener("click", (event) => {
    const target = event.target as HTMLElement;
    const action = target.closest<HTMLElement>("[data-act]");

    const head = target.closest<HTMLElement>("[data-group-head]");
    if (head) {
      const path = head.dataset.groupHead ?? "";
      if (action?.dataset.act === "toggle") toggleGroup(path);
      else if (action?.dataset.act === "new-host") void ctx.editHost(null, { group: path });
      else if (action?.dataset.act === "group-menu") openGroupMenu(path, action);
      else if (!action) toggleGroup(path);
      return;
    }

    const hostRow = target.closest<HTMLElement>("[data-host]");
    if (!hostRow) return;
    const host = hostById(hostRow.dataset.host as string);
    if (!host) return;

    if (action?.dataset.act === "tools") {
      openToolMenu(host, action);
      return;
    }
    // 单击 / 「新建会话」都开一个新会话（同一主机允许多开）
    void ctx.openSession(host);
  });

  listEl.addEventListener("contextmenu", (event) => {
    const target = event.target as HTMLElement;
    const head = target.closest<HTMLElement>("[data-group-head]");
    const hostRow = target.closest<HTMLElement>("[data-host]");

    if (head) {
      event.preventDefault();
      const path = head.dataset.groupHead ?? "";
      // 「未分组」是伪分组：只能从这里新建主机
      if (!path) {
        const menu = document.createElement("div");
        menu.className = "menu";
        menu.innerHTML = `
          <div class="menu-head">未分组</div>
          <button type="button" data-cmd="new-host">${icon("plus", 13)} 在此分组新建主机</button>
          <button type="button" data-cmd="export">${icon("export", 13)} 导出未分组主机…</button>`;
        popover(head, menu, { width: 190 });
        menu.querySelectorAll<HTMLElement>("[data-cmd]").forEach((button) => {
          button.addEventListener("click", () => {
            closePopover();
            if (button.dataset.cmd === "export") {
              void openHostExport({ hosts: ctx.getHosts(), book: getGroupBook(), presetGroup: "" });
            } else {
              void ctx.editHost(null, { group: "" });
            }
          });
        });
        return;
      }
      openGroupMenu(path, head);
      return;
    }
    if (hostRow) {
      // 与行尾「工具 / 编辑」按钮同一个菜单，也和分组右键的交互对齐
      event.preventDefault();
      const host = hostById(hostRow.dataset.host as string);
      if (!host) return;
      openToolMenu(host, hostRow);
      return;
    }

    event.preventDefault();
    openRootMenu(listEl);
  });

  // 这里不要再加 dblclick：单击已经开会话，而双击会派发 click → click → dblclick，
  // 一次双击就是三条 SSH 连接（openSession 不做去重）

  function openToolMenu(host: Host, anchor: HTMLElement): void {
    const menu = document.createElement("div");
    menu.className = "menu";
    menu.innerHTML = `
      <div class="menu-head">${escapeHtml(host.name)}</div>
      <button type="button" data-tool="session">${icon("terminal", 13)} 新建会话</button>
      <button type="button" data-tool="command">${icon("play", 13)} 命令执行</button>
      <button type="button" data-tool="sftp">${icon("layers", 13)} SFTP 文件</button>
      <button type="button" data-tool="tunnels">${icon("refresh", 13)} 端口隧道</button>
      <div class="menu-sep"></div>
      <button type="button" data-tool="duplicate">${icon("copy", 13)} 复制主机</button>
      <button type="button" data-tool="edit">${icon("pencil", 13)} 编辑主机</button>
      <button type="button" data-tool="export">${icon("export", 13)} 导出此主机…</button>
      <div class="menu-sep"></div>
      <button type="button" data-tool="delete" class="danger">${icon("trash", 13)} 删除主机</button>`;
    popover(anchor, menu, { width: 176 });
    menu.querySelectorAll<HTMLElement>("[data-tool]").forEach((button) => {
      button.addEventListener("click", () => {
        const tool = button.dataset.tool;
        if (tool === "delete") {
          void ctx.deleteHost(host);
        } else if (tool === "duplicate") {
          void ctx.duplicateHost(host);
        } else if (tool === "edit") {
          void ctx.editHost(host);
        } else if (tool === "export") {
          closePopover();
          void openHostExport({
            hosts: ctx.getHosts(),
            book: getGroupBook(),
            presetHosts: [host.id],
          });
          return;
        } else if (tool === "session") {
          void ctx.openSession(host);
        } else {
          ctx.openTool(host.id, tool as "command" | "sftp" | "tunnels");
        }
        closePopover();
      });
    });
  }

  const offSessions = ctx.sessions.onChange(() => render());
  const offHosts = onBus("hosts", () => render());
  const offGroups = onGroupsChange(() => render());

  render();

  return {
    el,
    badge: () => String(ctx.getHosts().length),
    onShow: () => render(),
    dispose: () => {
      offSessions();
      offHosts();
      offGroups();
    },
  };
}
