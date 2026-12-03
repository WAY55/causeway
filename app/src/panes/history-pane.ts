/**
 * 历史命令窗格。
 *
 * 命令按执行方分两类展示：客户端（终端 / 命令执行页 / 常用命令）与 MCP 工具（ssh_exec）。
 * 细分来源放在标签的 title 里，避免窄窗格塞不下两段文字。
 * 单击「填入」活动终端但不执行，双击或点执行按钮才真正回车，避免误触发。
 */

import type { AppContext } from "../context";
import type { PaneInstance } from "../layout";
import {
  clearHistory,
  getHistory,
  onHistoryChange,
  pushHistory,
  removeHistory,
} from "../stores/history";
import { confirmDialog, escapeHtml, icon, relativeTime, toast } from "../ui";
import { openSnippetEditor } from "./snippet-editor";

const SOURCE_LABEL: Record<string, string> = {
  terminal: "客户端执行",
  exec: "客户端执行",
  snippet: "客户端执行",
  mcp: "MCP 执行",
};
const DETAIL_LABEL: Record<string, string> = {
  terminal: "终端输入",
  exec: "命令执行页",
  snippet: "常用命令",
  mcp: "MCP 工具 ssh_exec",
};

export function createHistoryPane(ctx: AppContext): PaneInstance {
  const el = document.createElement("div");
  el.className = "pane-inner";
  el.innerHTML = `
    <div class="pane-tools">
      <div class="filter">
        <span class="filter-icon">${icon("search", 13)}</span>
        <input data-filter placeholder="搜索历史命令" spellcheck="false" />
      </div>
    </div>
    <div class="pane-list" data-list></div>`;

  const listEl = el.querySelector<HTMLElement>("[data-list]")!;
  const filterEl = el.querySelector<HTMLInputElement>("[data-filter]")!;
  let filter = "";

  function render(): void {
    const keyword = filter.trim().toLowerCase();
    const entries = getHistory().filter((entry) => {
      if (!keyword) return true;
      return [entry.command, entry.hostName].join(" ").toLowerCase().includes(keyword);
    });

    if (!entries.length) {
      listEl.innerHTML = `<div class="pane-empty">${
        getHistory().length ? "没有匹配的命令" : "执行过的命令会出现在这里，双击可直接重跑"
      }</div>`;
      ctx.layout.refreshHeads();
      return;
    }

    listEl.innerHTML = entries
      .slice(0, 200)
      .map((entry) => {
        const failed = typeof entry.exitCode === "number" && entry.exitCode !== 0;
        return `
        <div class="cmd-row" data-id="${escapeHtml(entry.id)}">
          <div class="cmd-main">
            <code class="cmd-text">${escapeHtml(entry.command)}</code>
            <div class="cmd-meta">
              <span class="tag ${entry.source === "mcp" ? "mcp" : ""}" title="${escapeHtml(DETAIL_LABEL[entry.source] ?? entry.source)}">${escapeHtml(SOURCE_LABEL[entry.source] ?? "客户端执行")}</span>
              ${entry.hostName ? `<span class="meta-host">${escapeHtml(entry.hostName)}</span>` : ""}
              <span class="meta-time">${relativeTime(entry.at)}</span>
              ${
                typeof entry.exitCode === "number"
                  ? `<span class="exit ${failed ? "bad" : "ok"}">${entry.exitCode}</span>`
                  : ""
              }
            </div>
          </div>
          <div class="row-actions">
            <button type="button" class="icon-btn" data-act="fill" title="填入活动终端">${icon("right", 13)}</button>
            <button type="button" class="icon-btn" data-act="run" title="立即执行">${icon("play", 12)}</button>
            <button type="button" class="icon-btn" data-act="star" title="收藏为常用命令">${icon("snippets", 13)}</button>
            <button type="button" class="icon-btn" data-act="remove" title="从历史中删除">${icon("close", 11)}</button>
          </div>
        </div>`;
      })
      .join("");

    ctx.layout.refreshHeads();
  }

  filterEl.addEventListener("input", () => {
    filter = filterEl.value;
    render();
  });

  function run(entry: { command: string; hostId: string; hostName: string }): void {
    if (!ctx.sessions.send(entry.command, true)) return;
    void pushHistory({
      command: entry.command,
      hostId: entry.hostId,
      hostName: entry.hostName,
      source: "terminal",
    });
  }

  listEl.addEventListener("click", (event) => {
    const target = event.target as HTMLElement;
    const row = target.closest<HTMLElement>("[data-id]");
    if (!row) return;
    const entry = getHistory().find((item) => item.id === row.dataset.id);
    if (!entry) return;
    const action = target.closest<HTMLElement>("[data-act]")?.dataset.act;

    if (action === "run") {
      run(entry);
      return;
    }
    if (action === "star") {
      void openSnippetEditor({ command: entry.command });
      return;
    }
    if (action === "remove") {
      void removeHistory(entry.id);
      return;
    }
    if (ctx.sessions.send(entry.command, false)) toast("已填入活动终端，回车执行");
  });

  listEl.addEventListener("dblclick", (event) => {
    const row = (event.target as HTMLElement).closest<HTMLElement>("[data-id]");
    if (!row) return;
    const entry = getHistory().find((item) => item.id === row.dataset.id);
    if (entry) run(entry);
  });

  const off = onHistoryChange(render);
  render();

  return {
    el,
    badge: () => {
      const total = getHistory().length;
      return total ? String(total) : "";
    },
    actions: () => [
      {
        icon: "trash",
        title: "清空历史命令",
        onClick: () => {
          void (async () => {
            if (!getHistory().length) return;
            if (!(await confirmDialog("清空历史命令", "将删除全部历史记录，此操作不可撤销。", "清空"))) return;
            await clearHistory();
            toast("历史命令已清空");
          })();
        },
      },
    ],
    onShow: () => render(),
    dispose: off,
  };
}
