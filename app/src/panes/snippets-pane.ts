/**
 * 常用命令窗格：收藏的命令片段，单击填入、双击执行。
 * 分组只影响展示顺序，数据保存在 snippets.json。
 */

import type { AppContext } from "../context";
import type { PaneInstance } from "../layout";
import { deleteSnippet, getSnippets, onSnippetsChange, touchSnippet } from "../stores/snippets";
import { pushHistory } from "../stores/history";
import { confirmDialog, escapeHtml, icon, toast } from "../ui";
import { openSnippetEditor } from "./snippet-editor";

export function createSnippetsPane(ctx: AppContext): PaneInstance {
  const el = document.createElement("div");
  el.className = "pane-inner";
  el.innerHTML = `
    <div class="pane-tools">
      <div class="filter">
        <span class="filter-icon">${icon("search", 13)}</span>
        <input data-filter placeholder="搜索常用命令" spellcheck="false" />
      </div>
    </div>
    <div class="pane-list" data-list></div>`;

  const listEl = el.querySelector<HTMLElement>("[data-list]")!;
  const filterEl = el.querySelector<HTMLInputElement>("[data-filter]")!;
  let filter = "";

  function render(): void {
    const keyword = filter.trim().toLowerCase();
    const items = getSnippets()
      .filter((item) => {
        if (!keyword) return true;
        return [item.name, item.command, item.group].join(" ").toLowerCase().includes(keyword);
      })
      // 常用度优先，其次最近使用
      .sort((a, b) => b.uses - a.uses || b.lastUsedAt - a.lastUsedAt || a.name.localeCompare(b.name, "zh-CN"));

    if (!items.length) {
      listEl.innerHTML = `<div class="pane-empty">${
        getSnippets().length
          ? "没有匹配的常用命令"
          : "还没有常用命令。用标题栏的 + 新增，或在历史窗格里点书签图标收藏"
      }</div>`;
      ctx.layout.refreshHeads();
      return;
    }

    listEl.innerHTML = items
      .map(
        (item) => `
        <div class="snippet-card" data-id="${escapeHtml(item.id)}">
          <div class="snippet-head">
            <span class="snippet-name">${escapeHtml(item.name)}</span>
            ${item.group ? `<span class="tag">${escapeHtml(item.group)}</span>` : ""}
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
        </div>`,
      )
      .join("");

    ctx.layout.refreshHeads();
  }

  filterEl.addEventListener("input", () => {
    filter = filterEl.value;
    render();
  });

  function use(id: string, enter: boolean): void {
    const item = getSnippets().find((snippet) => snippet.id === id);
    if (!item) return;
    if (!ctx.sessions.send(item.command, enter)) return;
    void touchSnippet(item.id);
    if (enter) {
      const active = ctx.sessions.active();
      void pushHistory({
        command: item.command,
        hostId: active?.hostId,
        hostName: active?.hostName,
        source: "snippet",
      });
    } else {
      toast("已填入活动终端，回车执行");
    }
  }

  listEl.addEventListener("click", (event) => {
    const target = event.target as HTMLElement;
    const card = target.closest<HTMLElement>("[data-id]");
    if (!card) return;
    const id = card.dataset.id as string;
    const action = target.closest<HTMLElement>("[data-act]")?.dataset.act;

    if (action === "run") {
      use(id, true);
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
        if (!item) return;
        if (!(await confirmDialog("删除常用命令", `删除「${item.name}」？`, "删除"))) return;
        await deleteSnippet(id);
        toast("已删除");
      })();
      return;
    }
    if (action === "fill" || !action) use(id, false);
  });

  listEl.addEventListener("dblclick", (event) => {
    const card = (event.target as HTMLElement).closest<HTMLElement>("[data-id]");
    if (card) use(card.dataset.id as string, true);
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
        onClick: () => void openSnippetEditor(),
      },
    ],
    onShow: () => render(),
    dispose: off,
  };
}
