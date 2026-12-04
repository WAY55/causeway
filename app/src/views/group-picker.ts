/**
 * 分组选择器（主机编辑器内使用）。
 *
 * 分组是多级树，用「可选可搜可建」的下拉替代原来的纯文本框：
 *   - 点触发器弹出树，点一行即选中（「未分组」= 空路径）；
 *   - 搜索框按路径过滤，回车/底部按钮可用输入内容直接建新分组（支持 `A/B`）；
 *   - 每行悬停出现「＋」，在该分组下新建子分组，建完自动选中。
 *
 * 浮层复用 `ui.popover`：编辑器弹窗自身有滚动容器，绝对定位的下拉会被裁掉。
 */

import type { Host } from "../api";
import {
  buildHostTree,
  displayPath,
  getGroupBook,
  groupActions,
  indexTree,
  joinPath,
  leafName,
  normalizePath,
  type GroupNode,
} from "../stores/groups";
import {
  closePopover,
  errorText,
  escapeHtml,
  icon,
  isPopoverOpen,
  popover,
  promptText,
  toast,
} from "../ui";

const INDENT = 12;

/** 触发器：显示当前路径，空路径显示「未分组」 */
export function groupPickerHtml(value: string): string {
  const label = value ? escapeHtml(displayPath(value)) : "未分组";
  return `
    <div class="field">
      <span class="field-label">分组</span>
      <button type="button" class="group-trigger" data-gp-trigger aria-haspopup="tree">
        <span class="gt-icon">${icon("folder", 13)}</span>
        <span class="gt-value${value ? "" : " is-empty"}" data-gp-value>${label}</span>
        <span class="gt-caret">${icon("down", 12)}</span>
      </button>
    </div>`;
}

export function bindGroupPicker(options: {
  root: ParentNode;
  hosts: Host[];
  value: string;
  onChange?: (value: string) => void;
}): { getValue: () => string } {
  const trigger = options.root.querySelector<HTMLElement>("[data-gp-trigger]")!;
  const valueEl = options.root.querySelector<HTMLElement>("[data-gp-value]")!;
  let value = normalizePath(options.value);
  /** 本地折叠状态：默认全展开（编辑器里通常只有几层） */
  const collapsed = new Set<string>();

  const syncLabel = () => {
    valueEl.textContent = value ? displayPath(value) : "未分组";
    valueEl.classList.toggle("is-empty", !value);
  };

  const choose = (path: string) => {
    value = normalizePath(path);
    syncLabel();
    closePopover();
    options.onChange?.(value);
  };

  /* -------------------------------------------------- 浮层 */

  const pop = document.createElement("div");
  pop.className = "gp-pop";
  pop.innerHTML = `
    <div class="gp-search">
      <span class="filter-icon">${icon("search", 12)}</span>
      <input data-gp-search placeholder="搜索分组，回车可新建" spellcheck="false" />
    </div>
    <div class="gp-tree" role="tree" data-gp-tree></div>
    <div class="gp-foot">
      <button type="button" data-gp-new>${icon("plus", 12)} 新建分组</button>
    </div>`;
  const searchEl = pop.querySelector<HTMLInputElement>("[data-gp-search]")!;
  const treeEl = pop.querySelector<HTMLElement>("[data-gp-tree]")!;
  const newButton = pop.querySelector<HTMLButtonElement>("[data-gp-new]")!;

  const rowHtml = (node: GroupNode, depth: number, hasChildren: boolean): string => {
    const isCollapsed = collapsed.has(node.path);
    const active = node.path === value;
    return `
      <div class="gp-row${active ? " is-active" : ""}" role="treeitem" tabindex="0"
           data-gp-path="${escapeHtml(node.path)}" style="padding-left:${6 + depth * INDENT}px">
        ${
          hasChildren
            ? `<span class="gp-caret" data-gp-toggle title="${isCollapsed ? "展开" : "收起"}">${icon(
                isCollapsed ? "right" : "down",
                11,
              )}</span>`
            : `<span class="gp-caret is-leaf"></span>`
        }
        <span class="gp-icon">${icon("folder", 12)}</span>
        <span class="gp-name" title="${escapeHtml(node.path || "未分组")}">${escapeHtml(
          node.name || "未分组",
        )}</span>
        <span class="gp-count">${node.count}</span>
        <button type="button" class="gp-add" data-gp-add title="在此分组下新建子分组">${icon(
          "plus",
          11,
        )}</button>
      </div>`;
  };

  const collectRows = (node: GroupNode, depth: number, out: string[]): void => {
    for (const child of node.children) {
      out.push(rowHtml(child, depth, child.children.length > 0));
      if (!collapsed.has(child.path)) collectRows(child, depth + 1, out);
    }
  };

  const renderTree = () => {
    const keyword = searchEl.value.trim().toLowerCase();
    const root = buildHostTree(options.hosts, getGroupBook(), keyword);
    const rows = [
      rowHtml({ ...root, name: "未分组", path: "", count: root.hosts.length }, 0, false),
    ];
    collectRows(root, 1, rows);
    // 没有显式分组时也要能选「未分组」，所以空树不显示额外提示
    treeEl.innerHTML = rows.join("");
  };

  const createGroup = async (parent: string, rawName: string): Promise<void> => {
    const name = rawName.trim();
    if (!name) return;
    try {
      const path = parent ? joinPath(parent, name) : normalizePath(name);
      await groupActions.create(path);
      choose(path);
      toast(`已新建分组「${leafName(path)}」`);
    } catch (error) {
      toast(errorText(error), true);
    }
  };

  const askCreate = async (parent: string): Promise<void> => {
    // 先收起下拉：确认弹窗（z-index 70）在下拉（80）下面，不收起会被盖住
    closePopover();
    const title = parent ? `在「${displayPath(parent)}」下新建分组` : "新建分组";
    const name = await promptText(title, "", "分组名，可用 / 分层");
    if (name === null) return;
    await createGroup(parent, name);
  };

  /* -------------------------------------------------- 事件 */

  trigger.addEventListener("click", () => {
    if (isPopoverOpen(trigger)) {
      closePopover();
      return;
    }
    searchEl.value = "";
    renderTree();
    popover(trigger, pop, { width: 268, align: "left" });
    // popover 会先量高度再定位，这里再聚焦输入框
    window.setTimeout(() => searchEl.focus(), 0);
  });

  searchEl.addEventListener("input", () => {
    renderTree();
    newButton.innerHTML = searchEl.value.trim()
      ? `${icon("plus", 12)} 新建「${escapeHtml(displayPath(searchEl.value.trim()))}」`
      : `${icon("plus", 12)} 新建分组`;
  });

  searchEl.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      const text = searchEl.value.trim();
      if (!text) return;
      // 已存在的路径直接选中；否则按输入内容建出来（支持 A/B 分层）
      const existing = normalizePath(text);
      const known = indexTree(buildHostTree(options.hosts, getGroupBook(), "")).has(existing);
      if (known) choose(existing);
      else void createGroup("", text);
    }
  });

  treeEl.addEventListener("click", (event) => {
    const target = event.target as HTMLElement;
    const row = target.closest<HTMLElement>("[data-gp-path]");
    if (!row) return;
    const path = row.dataset.gpPath ?? "";

    const add = target.closest<HTMLElement>("[data-gp-add]");
    if (add) {
      event.stopPropagation();
      void askCreate(path);
      return;
    }
    const toggle = target.closest<HTMLElement>("[data-gp-toggle]");
    if (toggle) {
      event.stopPropagation();
      if (collapsed.has(path)) collapsed.delete(path);
      else collapsed.add(path);
      renderTree();
      return;
    }
    choose(path);
  });

  treeEl.addEventListener("keydown", (event) => {
    const row = (event.target as HTMLElement).closest<HTMLElement>("[data-gp-path]");
    if (!row) return;
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      choose(row.dataset.gpPath ?? "");
    }
  });

  newButton.addEventListener("click", () => {
    const text = searchEl.value.trim();
    // 输入框里有内容就按内容建（可以写 A/B），否则弹窗问名字
    if (text) void createGroup("", text);
    else void askCreate("");
  });

  syncLabel();
  return { getValue: () => value };
}
