/**
 * 历史命令窗格。
 *
 * 命令按执行方分两类展示：客户端（终端 / 命令执行页 / 常用命令）与 MCP 工具（ssh_exec / ssh_run_snippet）。
 * 细分来源放在标签的 title 里，避免窄窗格塞不下两段文字。
 *
 * 交互约定：**单击复制整条命令，双击在活动终端里执行**。「填入终端」挪到行尾按钮上，
 * 否则「单击填入」和「双击执行」挤在同一块区域，误触成本不一样却只差一次点击。
 * 视图分行列表 / 卡片块两种，选择记在 `ui.json.historyView`，跟着数据目录换机沿用：
 * 行列表单行最紧凑，只留命令与执行来源；主机、时间、退出码这些放不下的元信息归卡片块。
 * 命令文本按行数截断，悬浮时用自绘气泡给出完整命令——原生 `title` 有一秒延迟、
 * 会把换行压平，多行长命令看起来还是断的。
 */

import type { AppContext } from "../context";
import type { PaneInstance } from "../layout";
import { getPrefs, updatePrefs, type HistoryView } from "../prefs";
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
  mcp: "MCP 工具",
};
/** 行视图一行只放得下短标签，卡片视图用完整说法 */
const SOURCE_SHORT: Record<string, string> = {
  terminal: "客户端",
  exec: "客户端",
  snippet: "客户端",
  mcp: "MCP",
};

/** 单击复制要等这么久才落地，期间来双击就直接执行、不复制 */
const COPY_DELAY = 220;

export function createHistoryPane(ctx: AppContext): PaneInstance {
  const el = document.createElement("div");
  el.className = "pane-inner";
  el.innerHTML = `
    <div class="pane-tools is-row">
      <div class="filter">
        <span class="filter-icon">${icon("search", 13)}</span>
        <input data-filter placeholder="搜索历史命令" spellcheck="false" />
      </div>
      <div class="seg" role="group" aria-label="呈现方式">
        <button type="button" data-view="list" title="行列表">${icon("layers", 12)}</button>
        <button type="button" data-view="card" title="卡片块">${icon("layout", 12)}</button>
      </div>
    </div>
    <div class="pane-list" data-list></div>`;

  const listEl = el.querySelector<HTMLElement>("[data-list]")!;
  const filterEl = el.querySelector<HTMLInputElement>("[data-filter]")!;
  let filter = "";
  let view: HistoryView = getPrefs().historyView;
  let copyTimer: number | null = null;
  /** 按主机分组后折叠的主机组（key 是 hostId，空串代表未关联主机） */
  const collapsedHosts = new Set<string>();

  /* ---------------------------------------------------------- 悬浮气泡 */

  let tipEl: HTMLElement | null = null;

  function hideTip(): void {
    if (tipEl) tipEl.hidden = true;
  }

  function showTip(text: string, event: MouseEvent): void {
    if (!tipEl) {
      tipEl = document.createElement("div");
      tipEl.className = "cmd-tip";
      tipEl.setAttribute("role", "tooltip");
      document.body.appendChild(tipEl);
    }
    tipEl.textContent = text;
    tipEl.hidden = false;
    // 先渲染再量尺寸，否则第一次弹出来会按空盒子定位
    const rect = tipEl.getBoundingClientRect();
    const pad = 10;
    let left = event.clientX + 14;
    let top = event.clientY + 16;
    if (left + rect.width > window.innerWidth - pad) {
      left = Math.max(pad, window.innerWidth - rect.width - pad);
    }
    if (top + rect.height > window.innerHeight - pad) {
      top = Math.max(pad, event.clientY - rect.height - 10);
    }
    tipEl.style.left = `${Math.round(left)}px`;
    tipEl.style.top = `${Math.round(top)}px`;
  }

  /**
   * 当前聚焦的终端会话主机。
   *
   * 只有活动标签是终端页时才返回：这时历史窗格只展示这个主机的命令，
   * 避免在一台机器上操作时满屏都是别的主机的历史；切到设置/工具页或没有会话时
   * 返回 null，退回按主机分组的完整视图。
   */
  function focusedHost(): { id: string; name: string } | null {
    const tab = ctx.workspace.activeTab();
    if (!tab || tab.kind !== "term") return null;
    const active = ctx.sessions.active();
    if (!active) return null;
    return { id: active.hostId || "", name: active.hostName || "当前主机" };
  }

  function rowHtml(entry: ReturnType<typeof getHistory>[number]): string {
    const failed = typeof entry.exitCode === "number" && entry.exitCode !== 0;
    // 行视图只留命令与来源（短标签），完整来源说法与元信息都归卡片视图
    const labels = view === "card" ? SOURCE_LABEL : SOURCE_SHORT;
    const sourceLabel = labels[entry.source] ?? (view === "card" ? "客户端执行" : "客户端");
    return `
        <div class="cmd-row" data-id="${escapeHtml(entry.id)}">
          <div class="cmd-main">
            <code class="cmd-text">${escapeHtml(entry.command)}</code>
            <div class="cmd-meta">
              <span class="tag ${entry.source === "mcp" ? "mcp" : ""}" title="${escapeHtml(DETAIL_LABEL[entry.source] ?? entry.source)}">${escapeHtml(sourceLabel)}</span>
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
  }

  /* ---------------------------------------------------------- 渲染 */

  function render(): void {
    hideTip();
    listEl.classList.toggle("is-cards", view === "card");
    el.querySelectorAll<HTMLElement>("[data-view]").forEach((button) => {
      button.classList.toggle("is-active", button.dataset.view === view);
    });

    const keyword = filter.trim().toLowerCase();
    const focus = focusedHost();
    const all = getHistory();
    // 正在访问终端时只看当前聚焦会话所属主机的历史
    const scoped = focus ? all.filter((entry) => (entry.hostId || "") === focus.id) : all;
    const entries = scoped.filter((entry) => {
      if (!keyword) return true;
      return [entry.command, entry.hostName].join(" ").toLowerCase().includes(keyword);
    });

    if (!entries.length) {
      const empty = keyword
        ? "没有匹配的命令"
        : focus
          ? "当前会话主机还没有执行过命令"
          : "执行过的命令会出现在这里，单击复制、双击执行";
      listEl.innerHTML = `<div class="pane-empty">${empty}</div>`;
      ctx.layout.refreshHeads();
      return;
    }

    const visible = entries.slice(0, 200);

    if (focus) {
      listEl.innerHTML = `
        <div class="hist-scope" title="历史命令跟随当前聚焦的终端会话主机">
          <span class="hist-scope-icon">${icon("terminal", 12)}</span>
          <span class="hist-scope-text">仅显示当前会话主机</span>
          <span class="hist-scope-host">${escapeHtml(focus.name)}</span>
          <span class="gcount">${visible.length}</span>
        </div>${visible.map((entry) => rowHtml(entry)).join("")}`;
      ctx.layout.refreshHeads();
      return;
    }

    // 没有聚焦终端时按主机分组：同一 hostId 归一组，组按最近一次使用时间排序（未关联主机的垫底）
    const groups = new Map<string, { key: string; name: string; entries: typeof entries }>();
    for (const entry of visible) {
      const key = entry.hostId || "";
      let group = groups.get(key);
      if (!group) {
        group = { key, name: entry.hostName || "未关联主机", entries: [] };
        groups.set(key, group);
      } else if (entry.hostName && (!group.name || group.name === "未关联主机")) {
        group.name = entry.hostName;
      }
      group.entries.push(entry);
    }
    const ordered = [...groups.values()].sort(
      (a, b) => Number(a.key === "") - Number(b.key === ""),
    );
    const searching = Boolean(keyword);

    listEl.innerHTML = ordered
      .map((group) => {
        const folded = !searching && collapsedHosts.has(group.key);
        const header = `
        <div class="hist-group-head" data-host="${escapeHtml(group.key)}" role="button"
             aria-expanded="${!folded}" title="${escapeHtml(group.name)}">
          <button type="button" class="hist-group-caret">${icon(folded ? "right" : "down", 12)}</button>
          <span class="hist-group-icon">${icon("host", 13)}</span>
          <span class="hist-group-name">${escapeHtml(group.name)}</span>
          <span class="gcount">${group.entries.length}</span>
        </div>`;
        if (folded) return header;
        return header + group.entries.map((entry) => rowHtml(entry)).join("");
      })
      .join("");

    ctx.layout.refreshHeads();
  }

  /* ---------------------------------------------------------- 行为 */

  function run(entry: { command: string; hostId: string; hostName: string }): void {
    if (!ctx.sessions.send(entry.command, true)) return;
    void pushHistory({
      command: entry.command,
      hostId: entry.hostId,
      hostName: entry.hostName,
      source: "terminal",
    });
  }

  async function copyCommand(command: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(command);
      toast("命令已复制");
    } catch {
      // 没有剪贴板权限（少见）时给个明确说法，别让用户以为复制成功了
      toast("复制失败，请手动选择命令文本", true);
    }
  }

  function cancelCopy(): void {
    if (copyTimer !== null) {
      window.clearTimeout(copyTimer);
      copyTimer = null;
    }
  }

  filterEl.addEventListener("input", () => {
    filter = filterEl.value;
    render();
  });

  // 视图切换单独接：它不属于任何一行，也不该走复制那条路径
  el.querySelectorAll<HTMLElement>("[data-view]").forEach((button) => {
    button.addEventListener("click", () => {
      const next: HistoryView = button.dataset.view === "card" ? "card" : "list";
      if (next === view) return;
      view = next;
      updatePrefs({ historyView: view });
      render();
    });
  });

  listEl.addEventListener("click", (event) => {
    const target = event.target as HTMLElement;
    const head = target.closest<HTMLElement>(".hist-group-head");
    if (head) {
      const key = head.dataset.host ?? "";
      if (collapsedHosts.has(key)) collapsedHosts.delete(key);
      else collapsedHosts.add(key);
      hideTip();
      render();
      return;
    }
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
    if (action === "fill") {
      if (ctx.sessions.send(entry.command, false)) toast("已填入活动终端，回车执行");
      return;
    }
    if (action) return;

    // 单击复制：先挂个定时器，双击的第二下会把它清掉，改成执行
    cancelCopy();
    hideTip();
    copyTimer = window.setTimeout(() => {
      copyTimer = null;
      void copyCommand(entry.command);
    }, COPY_DELAY);
  });

  listEl.addEventListener("dblclick", (event) => {
    const target = event.target as HTMLElement;
    if (target.closest("[data-act]")) return; // 按钮自己处理，别再触发执行
    const row = target.closest<HTMLElement>("[data-id]");
    if (!row) return;
    cancelCopy();
    hideTip();
    const entry = getHistory().find((item) => item.id === row.dataset.id);
    if (entry) run(entry);
  });

  // 悬浮看完整命令：只在文本真被截断时才弹，完整可见的命令不必再盖一层
  listEl.addEventListener("mouseover", (event) => {
    const textEl = (event.target as HTMLElement).closest<HTMLElement>(".cmd-text");
    if (!textEl) {
      hideTip();
      return;
    }
    const clipped =
      textEl.scrollHeight > textEl.clientHeight + 1 ||
      textEl.scrollWidth > textEl.clientWidth + 1;
    if (!clipped) {
      hideTip();
      return;
    }
    showTip(textEl.textContent ?? "", event);
  });
  listEl.addEventListener("mouseleave", hideTip);
  // 滚动后气泡会落在旧位置，直接收起来更省事
  listEl.addEventListener("scroll", hideTip, true);
  window.addEventListener("resize", hideTip);

  const off = onHistoryChange(render);
  // 切标签 / 切换分屏焦点 / 关会话都会改变「当前聚焦会话的主机」，窗格要跟着重算
  const offSessions = ctx.sessions.onChange(render);
  const offWorkspace = ctx.workspace.onChange(render);
  render();

  return {
    el,
    badge: () => {
      const focus = focusedHost();
      const list = focus ? getHistory().filter((entry) => (entry.hostId || "") === focus.id) : getHistory();
      return list.length ? String(list.length) : "";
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
    dispose: () => {
      cancelCopy();
      hideTip();
      window.removeEventListener("resize", hideTip);
      tipEl?.remove();
      tipEl = null;
      off();
      offSessions();
      offWorkspace();
    },
  };
}
