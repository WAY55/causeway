/**
 * 常用命令窗格：收藏的命令片段，单击填入、双击执行。
 *
 * 分组用 `/` 分隔的路径表示，窗格按路径渲染成多级文件夹（可折叠，折叠状态与
 * 空分组持久化在 ui.json）；命令里的 `{{名称}}` / `{{名称:默认值}}` 占位符在
 * 执行/填入前弹窗确认参数。数据保存在 snippets.json。
 *
 * 交互：
 *   - 单击分组整行展开 / 收起，悬停行尾有「新建命令」「分组操作」两个小按钮；
 *   - 右键分组：新建命令 / 新建子分组 / 展开收起 / 重命名 / 删除分组；
 *   - 右键命令：填入 / 执行 / 复制 / 编辑 / 移动到分组 / 删除；
 *   - 右键空白处：新建命令 / 新建分组 / 全部展开收起。
 */

import type { AppContext } from "../context";
import type { PaneInstance } from "../layout";
import type { Snippet } from "../api";
import { getPrefs, updatePrefs } from "../prefs";
import {
  hasSnippetParams,
  normalizeSnippetGroup,
  resolveSnippetCommand,
} from "../snippet-params";
import {
  deleteSnippet,
  getSnippets,
  onSnippetsChange,
  rewriteSnippetGroups,
  saveSnippet,
  touchSnippet,
} from "../stores/snippets";
import { pushHistory } from "../stores/history";
import {
  closePopover,
  confirmDialog,
  contextMenu,
  escapeHtml,
  errorText,
  icon,
  popover,
  promptText,
  toast,
} from "../ui";
import { openSnippetEditor } from "./snippet-editor";

interface FolderNode {
  name: string;
  path: string;
  children: Map<string, FolderNode>;
  items: Snippet[];
}

function emptyNode(name: string, path: string): FolderNode {
  return { name, path, children: new Map(), items: [] };
}

/** 按 `group` 路径与额外登记的空分组把命令挂进树里 */
function buildTree(items: Snippet[], extraFolders: string[]): FolderNode {
  const root = emptyNode("", "");
  const ensure = (rawPath: string): FolderNode => {
    let node = root;
    const path = normalizeSnippetGroup(rawPath);
    if (!path) return node;
    for (const segment of path.split("/")) {
      let child = node.children.get(segment);
      if (!child) {
        child = emptyNode(segment, node.path ? `${node.path}/${segment}` : segment);
        node.children.set(segment, child);
      }
      node = child;
    }
    return node;
  };
  for (const folder of extraFolders) ensure(folder);
  for (const item of items) ensure(item.group).items.push(item);
  return root;
}

function findNode(root: FolderNode, path: string): FolderNode | null {
  if (!path) return root;
  let node: FolderNode | null = root;
  for (const segment of path.split("/")) {
    node = node?.children.get(segment) ?? null;
    if (!node) return null;
  }
  return node;
}

function allFolderPaths(node: FolderNode): string[] {
  const out: string[] = [];
  const walk = (current: FolderNode) => {
    for (const child of current.children.values()) {
      out.push(child.path);
      walk(child);
    }
  };
  walk(node);
  return out.sort((a, b) => a.localeCompare(b, "zh-CN"));
}

function sortSnippets(items: Snippet[]): Snippet[] {
  return [...items].sort(
    (a, b) =>
      b.uses - a.uses || b.lastUsedAt - a.lastUsedAt || a.name.localeCompare(b.name, "zh-CN"),
  );
}

function matches(item: Snippet, keyword: string): boolean {
  if (!keyword) return true;
  return [item.name, item.command, item.group].join(" ").toLowerCase().includes(keyword);
}

/** 搜索裁剪：分组路径命中保留整棵子树；否则只留命中命令与它们的祖先分组 */
function prune(node: FolderNode, keyword: string): FolderNode | null {
  if (!keyword) return node;
  if (node.path && node.path.toLowerCase().includes(keyword)) return node;
  const items = node.items.filter((item) => matches(item, keyword));
  const children = new Map<string, FolderNode>();
  for (const [name, child] of node.children) {
    const kept = prune(child, keyword);
    if (kept) children.set(name, kept);
  }
  if (!items.length && !children.size) return null;
  return { ...node, items, children };
}

function collectCounts(node: FolderNode, out: Map<string, number>): number {
  let count = node.items.length;
  for (const child of node.children.values()) count += collectCounts(child, out);
  if (node.path) out.set(node.path, count);
  return count;
}

export function createSnippetsPane(ctx: AppContext): PaneInstance {
  const el = document.createElement("div");
  el.className = "pane-inner";
  el.innerHTML = `
    <div class="pane-tools">
      <div class="filter">
        <span class="filter-icon">${icon("search", 13)}</span>
        <input data-filter placeholder="搜索常用命令 / 分组" spellcheck="false" />
      </div>
    </div>
    <div class="pane-list" data-list></div>`;

  const listEl = el.querySelector<HTMLElement>("[data-list]")!;
  const filterEl = el.querySelector<HTMLInputElement>("[data-filter]")!;
  let filter = "";
  /** 最近一次渲染的完整树（不受搜索裁剪影响），右键菜单据此算路径与条数 */
  let fullTree: FolderNode = emptyNode("", "");
  let counts = new Map<string, number>();
  let clickTimer: number | null = null;

  /* -------------------------------------------------- 折叠状态 */

  function saveCollapsed(set: Set<string>): void {
    updatePrefs({ snippetCollapsed: [...set] });
  }

  /** 展开某个路径及其各级祖先（新建/定位后新命令必须可见） */
  function expandPath(path: string): void {
    const set = new Set(getPrefs().snippetCollapsed);
    const parts = path.split("/");
    let changed = false;
    for (let i = 1; i <= parts.length; i += 1) {
      if (set.delete(parts.slice(0, i).join("/"))) changed = true;
    }
    if (changed) saveCollapsed(set);
  }

  function toggleFolder(path: string): void {
    const set = new Set(getPrefs().snippetCollapsed);
    if (set.has(path)) set.delete(path);
    else set.add(path);
    saveCollapsed(set);
    render();
  }

  function foldAll(folded: boolean): void {
    updatePrefs({ snippetCollapsed: folded ? allFolderPaths(fullTree) : [] });
    render();
  }

  /* -------------------------------------------------- 渲染 */

  function folderHeadHtml(node: FolderNode, depth: number, count: number, folded: boolean): string {
    return `
      <div class="snip-folder" data-folder="${escapeHtml(node.path)}"
           style="padding-left:${4 + depth * 14}px"
           title="${escapeHtml(node.path)} · 单击${folded ? "展开" : "收起"} · 右键打开菜单">
        <button type="button" class="snip-folder-caret" aria-expanded="${!folded}">
          ${icon(folded ? "right" : "down", 12)}
        </button>
        <span class="snip-folder-icon">${icon("folder", 13)}</span>
        <span class="snip-folder-name">${escapeHtml(node.name)}</span>
        <span class="gcount">${count}</span>
        <span class="snip-folder-actions">
          <button type="button" class="icon-btn" data-folder-act="new" title="在此分组新建命令">${icon("plus", 12)}</button>
          <button type="button" class="icon-btn" data-folder-act="menu" title="分组操作">${icon("more", 13)}</button>
        </span>
      </div>`;
  }

  function cardHtml(item: Snippet, depth: number): string {
    return `
      <div class="snippet-card" data-id="${escapeHtml(item.id)}" style="--snip-depth:${depth}">
        <div class="snippet-head">
          <span class="snippet-name">${escapeHtml(item.name)}</span>
          ${hasSnippetParams(item.command) ? `<span class="tag" title="含参数占位符，执行前会弹窗确认">参数</span>` : ""}
          <span class="grow"></span>
          ${item.uses ? `<span class="uses" title="使用次数">${item.uses}</span>` : ""}
        </div>
        <code class="snippet-cmd">${escapeHtml(item.command)}</code>
        <div class="snippet-actions">
          <button type="button" class="mini" data-act="fill" title="填入活动终端">填入</button>
          <button type="button" class="mini" data-act="run" title="立即执行">执行</button>
          <span class="grow"></span>
          <button type="button" class="icon-btn" data-act="edit" title="编辑">${icon("pencil", 12)}</button>
          <button type="button" class="icon-btn" data-act="remove" title="删除">${icon("trash", 12)}</button>
        </div>
      </div>`;
  }

  function render(): void {
    const keyword = filter.trim().toLowerCase();
    const full = buildTree(getSnippets(), getPrefs().snippetFolders);
    fullTree = full;
    counts = new Map<string, number>();
    collectCounts(full, counts);
    const tree = prune(full, keyword);
    const collapsed = new Set(getPrefs().snippetCollapsed);

    if (!tree || (!tree.items.length && !tree.children.size)) {
      listEl.innerHTML = `<div class="pane-empty">${
        getSnippets().length || getPrefs().snippetFolders.length
          ? "没有匹配的常用命令"
          : "还没有常用命令<br />点右上角 + 新建，或在这里右键新建分组"
      }</div>`;
      ctx.layout.refreshHeads();
      return;
    }

    const parts: string[] = [];
    const walk = (node: FolderNode, depth: number) => {
      const folders = [...node.children.values()].sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
      for (const child of folders) {
        // 搜索时强制展开，免得命中的命令被折叠藏起来
        const folded = !keyword && collapsed.has(child.path);
        parts.push(folderHeadHtml(child, depth, counts.get(child.path) ?? 0, folded));
        if (folded) continue;
        if (!child.items.length && !child.children.size) {
          parts.push(
            `<div class="snip-empty" style="padding-left:${(depth + 1) * 12 + 8}px">空分组 · 右键可新建命令</div>`,
          );
        } else {
          walk(child, depth + 1);
        }
      }
      for (const item of sortSnippets(node.items)) parts.push(cardHtml(item, depth));
    };
    walk(tree, 0);

    listEl.innerHTML = parts.join("") || `<div class="pane-empty">没有匹配的常用命令</div>`;
    ctx.layout.refreshHeads();
  }

  filterEl.addEventListener("input", () => {
    filter = filterEl.value;
    render();
  });

  /* -------------------------------------------------- 操作 */

  async function use(id: string, enter: boolean): Promise<void> {
    const item = getSnippets().find((snippet) => snippet.id === id);
    if (!item) return;
    // 带参数占位符的命令：先弹窗确认参数（预填默认值），取消则什么都不发
    const command = await resolveSnippetCommand(item);
    if (command === null) return;
    if (!ctx.sessions.send(command, enter)) return;
    void touchSnippet(item.id);
    if (enter) {
      const active = ctx.sessions.active();
      void pushHistory({
        command,
        hostId: active?.hostId,
        hostName: active?.hostName,
        source: "snippet",
      });
    } else {
      toast("已填入活动终端，回车执行");
    }
  }

  /** 把路径本身与各级祖先一起登记，删掉最后一个子分组后上一级不会跟着「消失」 */
  function registerFolder(path: string): void {
    const add = new Set(getPrefs().snippetFolders);
    const parts = path.split("/");
    for (let i = 1; i <= parts.length; i += 1) add.add(parts.slice(0, i).join("/"));
    updatePrefs({ snippetFolders: [...add] });
  }

  function newSnippetIn(group: string): void {
    if (group) {
      // 目标分组可能收起着：先展开再开编辑框，保存后新命令才看得见
      expandPath(group);
      render();
    }
    void openSnippetEditor({ group });
  }

  async function createGroup(parent: string): Promise<void> {
    const label = parent ? `在「${parent}」下新建分组` : "新建分组";
    const name = await promptText(label, "", "分组名（可用 / 分多级）");
    if (name === null) return;
    const leaf = normalizeSnippetGroup(name);
    if (!leaf) return;
    const path = parent ? `${parent}/${leaf}` : leaf;
    if (findNode(fullTree, path)) {
      expandPath(path);
      render();
      toast(`分组「${path}」已存在`);
      return;
    }
    expandPath(path);
    registerFolder(path);
    render();
    toast(`已新建分组「${path}」`);
  }

  async function renameGroup(path: string): Promise<void> {
    const current = findNode(fullTree, path);
    if (!current) return;
    const name = await promptText("重命名分组", current.name, "新名称（不能包含 /）");
    if (name === null) return;
    if (/[/／]/.test(name)) {
      toast("分组名不能包含 /，这里只改这一级的名字", true);
      return;
    }
    const next = normalizeSnippetGroup(name);
    if (!next || next === current.name) return;
    const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
    const newPath = parent ? `${parent}/${next}` : next;
    if (findNode(fullTree, newPath)) {
      toast(`已存在分组「${newPath}」`, true);
      return;
    }

    const rewritePath = (value: string): string => {
      if (value === path) return newPath;
      if (value.startsWith(`${path}/`)) return `${newPath}${value.slice(path.length)}`;
      return value;
    };
    try {
      const moved = await rewriteSnippetGroups((group) => (rewritePath(group) === group ? null : rewritePath(group)));
      // 空分组的登记与折叠状态跟着改名，否则空分组会「消失」、折叠状态也丢
      updatePrefs({
        snippetFolders: [...new Set(getPrefs().snippetFolders.map(rewritePath))],
        snippetCollapsed: [...new Set(getPrefs().snippetCollapsed.map(rewritePath))],
      });
      toast(moved ? `已重命名分组，${moved} 条命令同步更新` : "已重命名分组");
    } catch (error) {
      toast(errorText(error), true);
    }
    render();
  }

  async function deleteGroup(path: string): Promise<void> {
    const node = findNode(fullTree, path);
    if (!node) return;
    const count = counts.get(path) ?? 0;
    const children = node.children.size;
    const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
    const dest = `「${parent || "未分组"}」`;
    const detail =
      count || children
        ? `其中 ${count} 条常用命令会移到${dest}${children ? "，子分组不再保留" : ""}。`
        : "这个分组是空的，删除后不可恢复。";
    const ok = await confirmDialog("删除分组", `确认删除分组「${path}」？${detail}`, "删除");
    if (!ok) return;
    try {
      const moved = await rewriteSnippetGroups((group) =>
        group === path || group.startsWith(`${path}/`) ? parent : null,
      );
      const under = (folder: string) => folder === path || folder.startsWith(`${path}/`);
      updatePrefs({
        snippetFolders: getPrefs().snippetFolders.filter((folder) => !under(folder)),
        snippetCollapsed: getPrefs().snippetCollapsed.filter((folder) => !under(folder)),
      });
      toast(moved ? `分组已删除，${moved} 条命令已移到${dest}` : "分组已删除");
    } catch (error) {
      toast(errorText(error), true);
    }
    render();
  }

  async function removeSnippet(item: Snippet): Promise<void> {
    if (!(await confirmDialog("删除常用命令", `删除「${item.name}」？`, "删除"))) return;
    await deleteSnippet(item.id);
    toast("已删除");
  }

  async function moveSnippet(item: Snippet, target: string): Promise<void> {
    const next = normalizeSnippetGroup(target);
    if (normalizeSnippetGroup(item.group) === next) return;
    try {
      await saveSnippet({ ...item, group: next });
      if (next) expandPath(next);
      render();
      toast(`已移到「${next || "未分组"}」`);
    } catch (error) {
      toast(errorText(error), true);
    }
  }

  async function moveToNewGroup(item: Snippet): Promise<void> {
    const name = await promptText("新建分组并移动", "", "分组名（可用 / 分多级）");
    if (name === null) return;
    const path = normalizeSnippetGroup(name);
    if (!path) return;
    if (!findNode(fullTree, path)) registerFolder(path);
    await moveSnippet(item, path);
  }

  function copyCommand(command: string): void {
    void navigator.clipboard
      .writeText(command)
      .then(() => toast("已复制命令"))
      .catch(() => toast("复制失败：系统拒绝了剪贴板访问", true));
  }

  /* -------------------------------------------------- 右键菜单 */

  function openFolderMenu(path: string, anchor: HTMLElement): void {
    const node = findNode(fullTree, path);
    if (!node) return;
    const count = counts.get(path) ?? 0;
    const folded = getPrefs().snippetCollapsed.includes(path);
    const menu = document.createElement("div");
    menu.className = "menu";
    menu.innerHTML = `
      <div class="menu-head">${escapeHtml(path)} · ${count} 条</div>
      <button type="button" data-cmd="new-snippet">${icon("plus", 13)} 在此分组新建命令</button>
      <button type="button" data-cmd="new-child">${icon("folder", 13)} 新建子分组…</button>
      <button type="button" data-cmd="toggle">${icon(folded ? "right" : "down", 13)} ${folded ? "展开分组" : "收起分组"}</button>
      <div class="menu-sep"></div>
      <button type="button" data-cmd="rename">${icon("pencil", 13)} 重命名分组…</button>
      <div class="menu-sep"></div>
      <button type="button" data-cmd="delete" class="danger">${icon("trash", 13)} 删除分组…</button>`;
    popover(anchor, menu, { width: 208 });
    menu.querySelectorAll<HTMLElement>("[data-cmd]").forEach((button) => {
      button.addEventListener("click", () => {
        const cmd = button.dataset.cmd;
        if (!cmd) return;
        closePopover();
        if (cmd === "new-snippet") newSnippetIn(path);
        else if (cmd === "new-child") void createGroup(path);
        else if (cmd === "toggle") toggleFolder(path);
        else if (cmd === "rename") void renameGroup(path);
        else if (cmd === "delete") void deleteGroup(path);
      });
    });
  }

  function openRootMenu(x: number, y: number): void {
    const folders = allFolderPaths(fullTree);
    const menu = document.createElement("div");
    menu.className = "menu";
    menu.innerHTML = `
      <div class="menu-head">常用命令</div>
      <button type="button" data-cmd="new-snippet">${icon("plus", 13)} 新建命令…</button>
      <button type="button" data-cmd="new-group">${icon("folder", 13)} 新建分组…</button>
      ${
        folders.length
          ? `<div class="menu-sep"></div>
             <button type="button" data-cmd="expand-all">${icon("down", 13)} 全部展开</button>
             <button type="button" data-cmd="collapse-all">${icon("right", 13)} 全部收起</button>`
          : ""
      }`;
    contextMenu(x, y, menu);
    menu.querySelectorAll<HTMLElement>("[data-cmd]").forEach((button) => {
      button.addEventListener("click", () => {
        const cmd = button.dataset.cmd;
        if (!cmd) return;
        closePopover();
        if (cmd === "new-snippet") newSnippetIn("");
        else if (cmd === "new-group") void createGroup("");
        else if (cmd === "expand-all") foldAll(false);
        else if (cmd === "collapse-all") foldAll(true);
      });
    });
  }

  function openMoveMenu(item: Snippet, x: number, y: number): void {
    const current = normalizeSnippetGroup(item.group);
    const folders = allFolderPaths(fullTree).filter((folder) => folder !== current);
    const menu = document.createElement("div");
    menu.className = "menu";
    menu.innerHTML = `
      <div class="menu-head">移动「${escapeHtml(item.name)}」到</div>
      <button type="button" data-target="" ${current ? "" : "disabled"}>${icon("layers", 13)} 未分组</button>
      ${folders
        .map(
          (folder) =>
            `<button type="button" data-target="${escapeHtml(folder)}">${icon("folder", 13)} ${escapeHtml(folder)}</button>`,
        )
        .join("")}
      <div class="menu-sep"></div>
      <button type="button" data-target-new>${icon("plus", 13)} 新建分组并移动…</button>`;
    contextMenu(x, y, menu);
    menu.addEventListener("click", (event) => {
      const button = (event.target as HTMLElement).closest<HTMLElement>("button");
      if (!button || button.hasAttribute("disabled")) return;
      if (button.hasAttribute("data-target-new")) {
        closePopover();
        void moveToNewGroup(item);
        return;
      }
      closePopover();
      void moveSnippet(item, button.dataset.target ?? "");
    });
  }

  function openCardMenu(item: Snippet, x: number, y: number): void {
    const menu = document.createElement("div");
    menu.className = "menu";
    menu.innerHTML = `
      <div class="menu-head">${escapeHtml(item.name)}</div>
      <button type="button" data-cmd="fill">${icon("right", 13)} 填入活动终端</button>
      <button type="button" data-cmd="run">${icon("play", 13)} 立即执行</button>
      <button type="button" data-cmd="copy">${icon("copy", 13)} 复制命令</button>
      <div class="menu-sep"></div>
      <button type="button" data-cmd="edit">${icon("pencil", 13)} 编辑命令…</button>
      <button type="button" data-cmd="move">${icon("folder", 13)} 移动到分组<span class="menu-arrow">${icon("right", 11)}</span></button>
      <div class="menu-sep"></div>
      <button type="button" data-cmd="delete" class="danger">${icon("trash", 13)} 删除命令…</button>`;
    contextMenu(x, y, menu);
    menu.addEventListener("click", (event) => {
      const button = (event.target as HTMLElement).closest<HTMLElement>("[data-cmd]");
      const cmd = button?.dataset.cmd;
      if (!button || !cmd) return;
      if (cmd === "move") {
        // 二级菜单：先量好按钮位置再关当前菜单，否则锚点随旧弹层一起被移除
        const rect = button.getBoundingClientRect();
        closePopover();
        openMoveMenu(item, rect.left, rect.bottom);
        return;
      }
      closePopover();
      if (cmd === "fill") void use(item.id, false);
      else if (cmd === "run") void use(item.id, true);
      else if (cmd === "copy") copyCommand(item.command);
      else if (cmd === "edit") void openSnippetEditor({ snippet: item });
      else if (cmd === "delete") void removeSnippet(item);
    });
  }

  /* -------------------------------------------------- 事件 */

  listEl.addEventListener("click", (event) => {
    const target = event.target as HTMLElement;

    const folder = target.closest<HTMLElement>("[data-folder]");
    if (folder) {
      const path = folder.dataset.folder as string;
      const folderAct = target.closest<HTMLElement>("[data-folder-act]");
      if (folderAct?.dataset.folderAct === "new") {
        newSnippetIn(path);
        return;
      }
      if (folderAct?.dataset.folderAct === "menu") {
        openFolderMenu(path, folderAct);
        return;
      }
      toggleFolder(path);
      return;
    }

    const card = target.closest<HTMLElement>("[data-id]");
    if (!card) return;
    const id = card.dataset.id as string;
    const action = target.closest<HTMLElement>("[data-act]")?.dataset.act;

    if (action === "run") {
      void use(id, true);
      return;
    }
    if (action === "edit") {
      const item = getSnippets().find((snippet) => snippet.id === id);
      if (item) void openSnippetEditor({ snippet: item });
      return;
    }
    if (action === "remove") {
      void (async () => {
        const item = getSnippets().find((snippet) => snippet.id === id);
        if (item) await removeSnippet(item);
      })();
      return;
    }
    if (action === "fill") {
      void use(id, false);
      return;
    }
    if (action) return;

    // 单击填入延迟一点落地：双击的第二下会取消它，改成直接执行，
    // 也避免带参数的命令因为单击 + 双击弹出两层参数框
    if (clickTimer !== null) window.clearTimeout(clickTimer);
    clickTimer = window.setTimeout(() => {
      clickTimer = null;
      void use(id, false);
    }, 220);
  });

  listEl.addEventListener("dblclick", (event) => {
    const target = event.target as HTMLElement;
    if (target.closest("[data-act]") || target.closest("[data-folder]")) return;
    const card = target.closest<HTMLElement>("[data-id]");
    if (!card) return;
    if (clickTimer !== null) {
      window.clearTimeout(clickTimer);
      clickTimer = null;
    }
    void use(card.dataset.id as string, true);
  });

  listEl.addEventListener("contextmenu", (event) => {
    const target = event.target as HTMLElement;
    const card = target.closest<HTMLElement>(".snippet-card");
    if (card) {
      event.preventDefault();
      const item = getSnippets().find((snippet) => snippet.id === card.dataset.id);
      if (item) openCardMenu(item, event.clientX, event.clientY);
      return;
    }
    const folder = target.closest<HTMLElement>("[data-folder]");
    if (folder) {
      event.preventDefault();
      openFolderMenu(folder.dataset.folder as string, folder);
      return;
    }
    event.preventDefault();
    openRootMenu(event.clientX, event.clientY);
  });

  const off = onSnippetsChange(render);
  render();

  return {
    el,
    badge: () => {
      const total = getSnippets().length;
      return total ? String(total) : "";
    },
    actions: () => [
      {
        icon: "plus",
        title: "新增常用命令",
        onClick: () => newSnippetIn(""),
      },
      {
        icon: "folder",
        title: "新建分组",
        onClick: () => void createGroup(""),
      },
    ],
    onShow: () => render(),
    dispose: () => {
      if (clickTimer !== null) window.clearTimeout(clickTimer);
      off();
    },
  };
}
