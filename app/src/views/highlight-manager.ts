/**
 * 「高亮文本」管理窗口：查看已标记项，新增 / 删除 / 清空。
 *
 * 用独立遮罩而不是 `dialog()`：这是一份「列表 + 就地增删」的界面，
 * dialog 那套只能在关掉时拿到一次结果，删一条就得重新打开一次。
 *
 * 窗口是单例：重复点「高亮文本」只把已有窗口提到前面，不叠第二层。
 */

import { HIGHLIGHT_MAX, HIGHLIGHT_TEXT_MAX } from "../prefs";
import type { Sessions } from "../sessions";
import {
  DEFAULT_HIGHLIGHT_COLOR,
  HIGHLIGHT_COLORS,
  addHighlight,
  clearHighlights,
  highlightRules,
  recolorHighlight,
  removeHighlight,
} from "../stores/highlights";
import { escapeHtml, icon } from "../ui";

const MASK_CLASS = "hl-mask";

export function openHighlightManager(sessions: Sessions): void {
  const existing = document.querySelector<HTMLElement>(`.${MASK_CLASS}`);
  if (existing) {
    existing.classList.add("is-front");
    window.setTimeout(() => existing.classList.remove("is-front"), 240);
    return;
  }

  let draftColor = DEFAULT_HIGHLIGHT_COLOR;

  const mask = document.createElement("div");
  mask.className = `modal-mask ${MASK_CLASS}`;
  mask.innerHTML = `
    <div class="modal hl-modal">
      <div class="modal-head">
        <h3>高亮文本</h3>
        <button type="button" class="icon-btn" data-close title="关闭（Esc）">${icon("close", 13)}</button>
      </div>
      <p class="hl-intro">
        被标记的文本会在<b>所有终端</b>里同步上色 —— 只要屏幕上出现同样的字符就亮起来。
        规则保存在本机，重启后依然有效。
      </p>
      <form class="hl-add" data-add>
        <input data-text placeholder="要高亮的文本" maxlength="${HIGHLIGHT_TEXT_MAX}" spellcheck="false" />
        <div class="hl-colors" data-colors>
          ${HIGHLIGHT_COLORS.map(
            (item) => `<button type="button" class="hl-swatch" data-pick="${item.color}"
              title="${item.label}色" aria-label="${item.label}色"
              style="--swatch:${item.color}"></button>`,
          ).join("")}
        </div>
        <button type="submit" class="primary mini">新增</button>
      </form>
      <div class="hl-list" data-list></div>
      <div class="hl-foot">
        <span class="hl-note" data-note></span>
        <div class="hl-foot-actions">
          <button type="button" class="mini" data-clear>${icon("trash", 13)} 清空全部</button>
          <button type="button" class="primary mini" data-close>关闭</button>
        </div>
      </div>
    </div>`;
  document.body.appendChild(mask);

  const input = mask.querySelector<HTMLInputElement>("[data-text]")!;
  const colorRow = mask.querySelector<HTMLElement>("[data-colors]")!;
  const list = mask.querySelector<HTMLElement>("[data-list]")!;
  const note = mask.querySelector<HTMLElement>("[data-note]")!;

  const paintColors = () => {
    colorRow.querySelectorAll<HTMLElement>("[data-pick]").forEach((node) => {
      node.classList.toggle("is-on", node.dataset.pick === draftColor);
    });
  };

  const render = () => {
    const rules = highlightRules();
    // 数量按**当前会话**统计：这是用户眼下唯一能看到的地方，
    // 全终端加起来的总数反而没法验证对不对
    list.innerHTML = rules.length
      ? rules
          .map((rule) => {
            const count = sessions.highlightCount(rule.text);
            return `
              <div class="hl-row" data-rule="${escapeHtml(rule.id)}">
                <span class="hl-dot" style="background:${rule.color}"></span>
                <span class="hl-text" title="${escapeHtml(rule.text)}">${escapeHtml(rule.text)}</span>
                <span class="hl-count">${count ? `${count} 处` : "当前会话未见"}</span>
                <button type="button" class="icon-btn" data-recolor title="换个颜色">${icon("palette", 12)}</button>
                <button type="button" class="icon-btn" data-remove title="删除这条">${icon("close", 12)}</button>
              </div>`;
          })
          .join("")
      : `<div class="hl-empty">还没有标记任何文本。在终端里选中一段文字，右键「标记颜色」即可。</div>`;
    note.textContent = `共 ${rules.length} / ${HIGHLIGHT_MAX} 条`;
    mask.querySelector<HTMLButtonElement>("[data-clear]")!.disabled = rules.length === 0;
    paintColors();
  };

  render();
  input.focus();

  mask.querySelector("[data-add]")!.addEventListener("submit", (event) => {
    event.preventDefault();
    const text = input.value;
    if (!text.trim()) return;
    const result = addHighlight(text, draftColor);
    if (result === "added" || result === "updated") {
      input.value = "";
      render();
      input.focus();
      return;
    }
    note.textContent =
      result === "full"
        ? `最多 ${HIGHLIGHT_MAX} 条，先删掉几条再新增`
        : result === "too-long"
          ? `最多 ${HIGHLIGHT_TEXT_MAX} 个字符`
          : "请输入要高亮的文本";
  });

  colorRow.addEventListener("click", (event) => {
    const node = (event.target as HTMLElement).closest<HTMLElement>("[data-pick]");
    if (!node?.dataset.pick) return;
    draftColor = node.dataset.pick;
    paintColors();
  });

  list.addEventListener("click", (event) => {
    const target = event.target as HTMLElement;
    const row = target.closest<HTMLElement>("[data-rule]");
    const id = row?.dataset.rule;
    if (!row || !id) return;
    if (target.closest("[data-remove]")) {
      removeHighlight(id);
      render();
      return;
    }
    if (target.closest("[data-recolor]")) {
      const rule = highlightRules().find((item) => item.id === id);
      if (!rule) return;
      // 点一次换下一档颜色：没必要为「改个色」再开一层菜单
      const index = HIGHLIGHT_COLORS.findIndex((item) => item.color === rule.color);
      const next = HIGHLIGHT_COLORS[(index + 1) % HIGHLIGHT_COLORS.length];
      recolorHighlight(id, next.color);
      render();
    }
  });

  mask.querySelector("[data-clear]")!.addEventListener("click", () => {
    clearHighlights();
    render();
  });

  const close = () => {
    mask.remove();
    document.removeEventListener("keydown", onKey, true);
  };
  const onKey = (event: KeyboardEvent) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    close();
  };
  document.addEventListener("keydown", onKey, true);

  mask.querySelectorAll("[data-close]").forEach((node) => node.addEventListener("click", close));
  mask.addEventListener("pointerdown", (event) => {
    if (event.target === mask) close();
  });
}
