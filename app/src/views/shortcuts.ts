/**
 * 快捷键管理窗口：完整快捷键表 + 逐项录制 / 恢复默认。
 *
 * 用独立遮罩而不是 `dialog()`：每改一项就立刻生效并写盘，不需要「确定」才保存；
 * 与「高亮文本」管理窗口一样是单例，重复点菜单只把已有窗口闪一下。
 */

import { setLockShortcut } from "../lock";
import {
  getPrefs,
  hasShortcutOverride,
  resetAllShortcuts,
  resetShortcutBinding,
  setShortcutBinding,
  shortcutBinding,
} from "../prefs";
import {
  FIXED_SHORTCUTS,
  SHORTCUT_DEFS,
  SHORTCUT_GROUP_ORDER,
  captureShortcut,
  displayCombo,
  isCapturingShortcut,
  shortcutDef,
  validateShortcutChange,
  type ShortcutDef,
  type ShortcutId,
} from "../shortcuts";
import { confirmDialog, escapeHtml, icon, toast } from "../ui";

const MASK_CLASS = "shortcut-mask";
let openMask: HTMLElement | null = null;

export function isShortcutManagerOpen(): boolean {
  return openMask !== null;
}

function keycapsHtml(combo: string): string {
  return displayCombo(combo)
    .split("+")
    .map((part) => `<kbd>${escapeHtml(part)}</kbd>`)
    .join("");
}

function rowHtml(def: ShortcutDef): string {
  const combo = shortcutBinding(def.id);
  const overridden = hasShortcutOverride(def.id);
  const defaultText = displayCombo(def.defaultCombo);
  return `
    <div class="sc-row" data-sc-row="${def.id}">
      <div class="sc-info">
        <span class="sc-label">${escapeHtml(def.label)}</span>
        <span class="sc-desc">${escapeHtml(def.desc)}</span>
      </div>
      <button type="button" class="shortcut-capture sc-btn${combo ? "" : " is-empty"}"
        data-shortcut-capture data-sc-edit="${def.id}"
        title="点击后按下新组合键${combo ? `（当前：${escapeHtml(displayCombo(combo))}）` : ""}">
        ${combo ? keycapsHtml(combo) : `<span class="sc-unset">未设置</span>`}
      </button>
      <button type="button" class="icon-btn sc-reset" data-sc-reset="${def.id}"
        title="恢复默认（${escapeHtml(defaultText)}）" aria-label="恢复默认"
        ${overridden ? "" : "disabled"}>${icon("refresh", 12)}</button>
    </div>`;
}

export function openShortcutManager(): void {
  if (openMask) {
    openMask.classList.add("is-front");
    const node = openMask;
    window.setTimeout(() => node.classList.remove("is-front"), 240);
    return;
  }

  const mask = document.createElement("div");
  mask.className = `modal-mask ${MASK_CLASS}`;
  mask.innerHTML = `
    <div class="modal shortcut-modal" role="dialog" aria-modal="true" aria-label="快捷键管理">
      <div class="modal-head">
        <h3>快捷键</h3>
        <button type="button" class="icon-btn" data-close title="关闭（Esc）" aria-label="关闭">${icon("close", 13)}</button>
      </div>
      <p class="sc-intro">
        点击右侧的组合键后按下新快捷键即可改绑；<kbd>Esc</kbd> 取消录制，点别处也会取消。
        修改立即生效并保存到 <code>ui.json</code>，无需重启。
        <b>终端里纯 Ctrl+字母</b> 属于远端 shell / readline 的输入，不会再被全局快捷键占用；
        需要终端内可用的动作必须搭配 <kbd>Shift</kbd> 或 <kbd>Alt</kbd>。
      </p>
      <div class="sc-list" data-sc-list></div>
      <div class="sc-fixed">
        <div class="sc-fixed-head">
          <h4>固定按键</h4>
          <span>界面交互与输入框上下文按键，不开放重绑</span>
        </div>
        <div class="sc-fixed-grid">
          ${FIXED_SHORTCUTS.map(
            (item) => `
            <div class="sc-fixed-row">
              <span class="sc-fixed-keys">${item.keys
                .split(" / ")
                .map((part) => `<kbd>${escapeHtml(part)}</kbd>`)
                .join(" / ")}</span>
              <span>${escapeHtml(item.desc)}</span>
            </div>`,
          ).join("")}
        </div>
      </div>
      <div class="sc-foot">
        <span class="hint">共 ${SHORTCUT_DEFS.length} 项可自定义 · 默认组合可随时恢复</span>
        <div class="sc-foot-actions">
          <button type="button" class="ghost mini" data-reset-all>${icon("refresh", 12)} 恢复全部默认</button>
          <button type="button" class="primary mini" data-close>关闭</button>
        </div>
      </div>
    </div>`;
  document.body.appendChild(mask);
  openMask = mask;

  const listEl = mask.querySelector<HTMLElement>("[data-sc-list]")!;

  const render = () => {
    listEl.innerHTML = SHORTCUT_GROUP_ORDER.map((group) => {
      const items = SHORTCUT_DEFS.filter((def) => def.group === group.id);
      if (!items.length) return "";
      return `
        <section class="sc-section" data-sc-group="${group.id}">
          <div class="sc-head">
            <h4>${escapeHtml(group.title)}</h4>
            <span>${escapeHtml(group.hint)}</span>
          </div>
          <div class="sc-rows">${items.map(rowHtml).join("")}</div>
        </section>`;
    }).join("");
  };

  const close = () => {
    if (openMask !== mask) return;
    openMask = null;
    document.removeEventListener("keydown", onKey, true);
    mask.remove();
  };

  const onKey = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || isCapturingShortcut()) return;
    // 上面还压着确认框之类的弹窗时，Esc 归最上层那个
    if (document.querySelector(".modal-mask:not(.shortcut-mask)")) return;
    event.preventDefault();
    event.stopPropagation();
    close();
  };
  document.addEventListener("keydown", onKey, true);

  const startCapture = async (id: ShortcutId, button: HTMLButtonElement) => {
    if (isCapturingShortcut()) return;
    const def = shortcutDef(id);
    const previous = button.innerHTML;
    button.classList.add("is-capturing");
    button.innerHTML = `<span class="sc-recording">按下新组合…</span>`;
    listEl.querySelectorAll<HTMLButtonElement>("[data-sc-edit]").forEach((node) => {
      if (node !== button) node.disabled = true;
    });
    const combo = await captureShortcut({
      validate: (next) => validateShortcutChange(id, next, shortcutBinding),
      onInvalid: (message) => toast(message, true),
    });
    button.classList.remove("is-capturing");
    listEl.querySelectorAll<HTMLButtonElement>("[data-sc-edit]").forEach((node) => {
      node.disabled = false;
    });
    if (!combo) {
      button.innerHTML = previous;
      return;
    }
    if (id === "lock.now") await setLockShortcut(combo);
    else setShortcutBinding(id, combo);
    toast(`「${def.label}」已设为 ${displayCombo(combo)}`);
    render();
  };

  listEl.addEventListener("click", (event) => {
    const target = event.target as Element;
    const reset = target.closest<HTMLButtonElement>("[data-sc-reset]");
    if (reset) {
      if (reset.hasAttribute("disabled")) return;
      const id = reset.dataset.scReset as ShortcutId | undefined;
      if (!id) return;
      resetShortcutBinding(id);
      toast(`已恢复默认：${shortcutDef(id).label}`);
      render();
      return;
    }
    const edit = target.closest<HTMLButtonElement>("[data-sc-edit]");
    if (!edit || edit.hasAttribute("disabled")) return;
    const id = edit.dataset.scEdit as ShortcutId | undefined;
    if (id) void startCapture(id, edit);
  });

  mask.querySelectorAll<HTMLButtonElement>("[data-close]").forEach((button) => {
    button.addEventListener("click", close);
  });
  mask.addEventListener("pointerdown", (event) => {
    if (event.target !== mask || isCapturingShortcut()) return;
    close();
  });

  mask.querySelector<HTMLButtonElement>("[data-reset-all]")!.addEventListener("click", async () => {
    if (isCapturingShortcut()) return;
    if (!Object.keys(getPrefs().shortcuts).length) {
      toast("所有快捷键已经是默认设置");
      return;
    }
    const ok = await confirmDialog(
      "恢复默认快捷键",
      "将清除所有自定义快捷键，全部恢复为默认组合？",
      "恢复默认",
    );
    if (!ok) return;
    const lockChanged = hasShortcutOverride("lock.now");
    resetAllShortcuts();
    if (lockChanged) await setLockShortcut(shortcutBinding("lock.now"));
    render();
    toast("已恢复全部默认快捷键");
  });

  render();
}
