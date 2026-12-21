/**
 * 命令面板（默认 Ctrl+K，可自定义）。
 *
 * 一个输入框同时搜四类目标，分组顺序固定：标签 → 主机 → 历史命令 → 常用命令。
 * 顺序是有意为之的：越靠上越接近「我现在正在做的事」，主机是「我要去哪」，
 * 历史与常用命令是「我要做什么」，从上到下正好是决策顺序。
 *
 * 执行语义按「误操作成本」分级：
 *   - 主机 → 新建会话（可关，成本低）
 *   - 标签 → 切过去（无副作用）
 *   - 历史/常用命令 → **只填入当前终端、不自动执行**（搜着搜着误回车不能变成事故）
 */

import type { AppContext } from "../context";
import { shortcutBinding } from "../prefs";
import { matchesBinding } from "../shortcuts";
import { relativeTime, escapeHtml, icon } from "../ui";
import { getHistory } from "../stores/history";
import { getSnippets, touchSnippet } from "../stores/snippets";
import { resolveSnippetCommand } from "../snippet-params";

type PaletteGroup = "标签" | "主机" | "历史命令" | "常用命令";

interface PaletteItem {
  group: PaletteGroup;
  title: string;
  sub: string;
  icon: string;
  /** 参与过滤的全文（已小写） */
  search: string;
  run: () => void;
}

/** 分组固定顺序，也是渲染顺序 */
const GROUP_ORDER: PaletteGroup[] = ["标签", "主机", "历史命令", "常用命令"];
const GROUP_ICON: Record<PaletteGroup, string> = {
  标签: "sessions",
  主机: "host",
  历史命令: "history",
  常用命令: "snippets",
};
/** 每组的显示上限：面板是「快速跳转」，不是列表页，长了反而难选 */
const GROUP_LIMIT: Record<PaletteGroup, number> = {
  标签: 10,
  主机: 10,
  历史命令: 12,
  常用命令: 10,
};

let current: { close: () => void } | null = null;

export function isPaletteOpen(): boolean {
  return current !== null;
}

export function openPalette(ctx: AppContext): void {
  if (current) return;

  const mask = document.createElement("div");
  mask.className = "palette-mask";
  mask.innerHTML = `
    <div class="palette" role="dialog" aria-label="命令面板">
      <div class="palette-input">
        <span class="palette-search">${icon("search", 15)}</span>
        <input data-palette-input placeholder="搜索标签、主机、历史命令、常用命令…" spellcheck="false" />
        <kbd>Esc</kbd>
      </div>
      <div class="palette-list" role="listbox"></div>
      <div class="palette-foot">
        <span><kbd>↑</kbd><kbd>↓</kbd> 选择</span>
        <span><kbd>Enter</kbd> 执行</span>
        <span>命令只填入终端，不自动执行</span>
      </div>
    </div>`;
  document.body.appendChild(mask);

  const input = mask.querySelector<HTMLInputElement>("[data-palette-input]")!;
  const listEl = mask.querySelector<HTMLElement>(".palette-list")!;

  const items = collectItems(ctx);
  let rows: PaletteItem[] = [];
  let active = 0;

  const close = () => {
    document.removeEventListener("keydown", onKey, true);
    mask.remove();
    current = null;
  };
  current = { close };

  const tokens = (): string[] => input.value.trim().toLowerCase().split(/\s+/).filter(Boolean);

  const filtered = (): PaletteItem[] => {
    const words = tokens();
    const out: PaletteItem[] = [];
    for (const group of GROUP_ORDER) {
      let count = 0;
      for (const item of items) {
        if (item.group !== group) continue;
        // 多词是「与」关系：`prod db` 同时命中才算，比单串包含更接近人的想法
        if (words.length && !words.every((word) => item.search.includes(word))) continue;
        out.push(item);
        count += 1;
        if (count >= GROUP_LIMIT[group]) break;
      }
    }
    return out;
  };

  const render = (): void => {
    rows = filtered();
    if (active >= rows.length) active = Math.max(0, rows.length - 1);
    if (!rows.length) {
      listEl.innerHTML = `<div class="palette-empty">没有匹配项<span>试试主机名、命令片段，或标签名的一部分</span></div>`;
      return;
    }

    const words = tokens();
    let html = "";
    let lastGroup: PaletteGroup | null = null;
    rows.forEach((item, index) => {
      if (item.group !== lastGroup) {
        lastGroup = item.group;
        html += `<div class="palette-group"><span>${escapeHtml(item.group)}</span>${icon(GROUP_ICON[item.group], 12)}</div>`;
      }
      html += `
        <button type="button" class="palette-row${index === active ? " is-active" : ""}" data-idx="${index}" role="option">
          <span class="palette-row-icon">${icon(item.icon, 14)}</span>
          <span class="palette-row-text">
            <b>${highlight(item.title, words)}</b>
            <small>${highlight(item.sub, words)}</small>
          </span>
          <span class="palette-row-hint">${index === active ? "Enter" : ""}</span>
        </button>`;
    });
    listEl.innerHTML = html;

    listEl.querySelectorAll<HTMLElement>("[data-idx]").forEach((node) => {
      node.addEventListener("click", () => {
        active = Number(node.dataset.idx);
        runActive();
      });
      node.addEventListener("pointermove", () => {
        const idx = Number(node.dataset.idx);
        if (idx === active) return;
        active = idx;
        syncActive();
      });
    });
    scrollActiveIntoView();
  };

  const syncActive = (): void => {
    listEl.querySelectorAll<HTMLElement>("[data-idx]").forEach((node) => {
      const on = Number(node.dataset.idx) === active;
      node.classList.toggle("is-active", on);
      const hint = node.querySelector<HTMLElement>(".palette-row-hint");
      if (hint) hint.textContent = on ? "Enter" : "";
    });
    scrollActiveIntoView();
  };

  const scrollActiveIntoView = (): void => {
    listEl.querySelector<HTMLElement>(".palette-row.is-active")?.scrollIntoView({ block: "nearest" });
  };

  const move = (delta: number): void => {
    if (!rows.length) return;
    active = (active + delta + rows.length) % rows.length;
    syncActive();
  };

  const runActive = (): void => {
    const item = rows[active];
    if (!item) return;
    close();
    item.run();
  };

  const onKey = (event: KeyboardEvent) => {
    // 面板开着时全局快捷键（Ctrl+Shift+K 等）不该抢键，这里统一截停
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if (event.key === "ArrowDown" || (event.key === "Tab" && !event.shiftKey)) {
      event.preventDefault();
      move(1);
      return;
    }
    if (event.key === "ArrowUp" || (event.key === "Tab" && event.shiftKey)) {
      event.preventDefault();
      move(-1);
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      runActive();
      return;
    }
    // 再按一次当前命令面板快捷键就收起（改键后旧组合不再生效）
    if (matchesBinding(event, shortcutBinding("palette.open"))) {
      event.preventDefault();
      close();
    }
  };

  document.addEventListener("keydown", onKey, true);
  mask.addEventListener("pointerdown", (event) => {
    if (event.target === mask) close();
  });
  input.addEventListener("input", () => {
    active = 0;
    render();
  });
  input.addEventListener("keydown", (event) => {
    // 输入框里的方向键只挪选择，不挪光标（面板的通用行为）
    if (event.key === "ArrowUp" || event.key === "ArrowDown") event.preventDefault();
  });

  render();
  input.focus();
}

/* ------------------------------------------------------------------ 数据 */

function collectItems(ctx: AppContext): PaletteItem[] {
  const items: PaletteItem[] = [];

  for (const tab of ctx.workspace.tabSnapshot()) {
    items.push({
      group: "标签",
      title: tab.title,
      sub: tab.status || (tab.kind === "settings" ? "设置" : "工具页"),
      icon: tab.kind === "term" ? "terminal" : tab.kind === "settings" ? "gear" : "layers",
      search: `${tab.title} ${tab.status} ${tab.active ? "当前" : ""}`.toLowerCase(),
      run: () => ctx.workspace.activateKey(tab.key),
    });
  }

  for (const host of ctx.getHosts()) {
    const tags = host.tags?.length ? ` · ${host.tags.join(" ")}` : "";
    const group = host.group ? ` · ${host.group}` : "";
    items.push({
      group: "主机",
      title: host.name,
      sub: `${host.username}@${host.host}:${host.port}${group}${tags}`,
      icon: "host",
      search: [host.name, host.host, host.username, host.group, ...(host.tags ?? []), host.note]
        .join(" ")
        .toLowerCase(),
      run: () => void ctx.openSession(host),
    });
  }

  // 历史：同一命令只留最近一次，否则搜 `git push` 会刷出一屏重复项
  const seen = new Set<string>();
  for (const entry of getHistory()) {
    const command = entry.command.trim();
    if (!command || seen.has(command)) continue;
    seen.add(command);
    const where = entry.hostName ? `${entry.hostName} · ` : "";
    items.push({
      group: "历史命令",
      title: command,
      sub: `${where}${relativeTime(entry.at)}${entry.exitCode ? ` · 退出码 ${entry.exitCode}` : ""}`,
      icon: "history",
      search: `${command} ${entry.hostName}`.toLowerCase(),
      run: () => fillTerminal(ctx, command),
    });
  }

  for (const snippet of getSnippets()) {
    items.push({
      group: "常用命令",
      title: snippet.name || snippet.command,
      sub: [snippet.command, snippet.group].filter(Boolean).join(" · "),
      icon: "snippets",
      search: `${snippet.name} ${snippet.command} ${snippet.group}`.toLowerCase(),
      run: () => {
        // 带参数占位符的命令先弹窗确认参数；取消则什么都不发
        void resolveSnippetCommand(snippet).then((command) => {
          if (command === null) return;
          if (fillTerminal(ctx, command)) void touchSnippet(snippet.id);
        });
      },
    });
  }

  return items;
}

/** 把命令填进当前终端（不回车）；没有会话时的提示由 sessions.send 负责 */
function fillTerminal(ctx: AppContext, command: string): boolean {
  const ok = ctx.sessions.send(command);
  if (ok) ctx.sessions.focusActive();
  return ok;
}

/* ------------------------------------------------------------------ 高亮 */

/** 把命中的片段包进 <mark>，其余部分转义（全部走 escapeHtml，避免主机名里的尖括号注入） */
function highlight(text: string, words: string[]): string {
  if (!words.length) return escapeHtml(text);
  const lower = text.toLowerCase();
  const ranges: Array<[number, number]> = [];
  // 上限只是防御极端长文本，超过就停止高亮（关键字本身很短，正常远达不到）
  outer: for (const word of words) {
    let from = 0;
    while (from <= lower.length) {
      const at = lower.indexOf(word, from);
      if (at < 0) break;
      ranges.push([at, at + word.length]);
      from = at + Math.max(1, word.length);
      if (ranges.length >= 256) break outer;
    }
  }
  if (!ranges.length) return escapeHtml(text);

  ranges.sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const range of ranges) {
    const last = merged[merged.length - 1];
    if (last && range[0] <= last[1]) last[1] = Math.max(last[1], range[1]);
    else merged.push([range[0], range[1]]);
  }

  let out = "";
  let cursor = 0;
  for (const [start, end] of merged) {
    out += escapeHtml(text.slice(cursor, start));
    out += `<mark>${escapeHtml(text.slice(start, end))}</mark>`;
    cursor = end;
  }
  return out + escapeHtml(text.slice(cursor));
}
