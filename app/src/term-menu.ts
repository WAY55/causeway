/**
 * 终端右键菜单。
 *
 * 终端里能做的事情几乎都不在浏览器原生菜单里（复制粘贴有自己的语义，
 * 清屏 / 跳命令更是），所以终端区域一律屏蔽原生菜单，换成这一套。
 *
 * 菜单开在鼠标落点（`contextMenu`），不挂在某个元素上：终端里右键的位置
 * 就是用户注意力的位置，菜单从那里长出来最不容易找错。
 * 每个动作都作用在**当前这一屏**的会话上，分屏时不会误伤另一半。
 */

import type { Sessions } from "./sessions";
import { shortcutBinding } from "./prefs";
import { displayCombo, type ShortcutId } from "./shortcuts";
import { HIGHLIGHT_COLORS, clearHighlights, highlightRules, type AddResult } from "./stores/highlights";
import { HIGHLIGHT_MAX, HIGHLIGHT_TEXT_MAX } from "./prefs";
import { closePopover, confirmDialog, contextMenu, escapeHtml, icon, popover, toast } from "./ui";

export interface TerminalMenuContext {
  sessions: Sessions;
  sessionId: string;
  /** 鼠标落点（视口坐标） */
  x: number;
  y: number;
  /** 打开底部查找条（与快捷键同一条路径） */
  find(): void;
  /** 打开「高亮文本」管理窗口 */
  manageHighlights(): void;
}

/** 菜单右侧的快捷键提示：读当前配置，改键后立刻跟着变；空串/禁用不显示 */
function accelHtml(id: ShortcutId): string {
  const combo = shortcutBinding(id);
  return combo ? `<span class="menu-accel">${escapeHtml(displayCombo(combo))}</span>` : "";
}

export function openTerminalMenu(ctx: TerminalMenuContext): void {
  const { sessions, sessionId } = ctx;
  const record = sessions.get(sessionId);
  const hasSelection = sessions.hasSelection(sessionId);
  const command = sessions.commandText(sessionId);
  const marks = sessions.hasCommandMarks(sessionId);
  const highlightCount = highlightRules().length;

  const menu = document.createElement("div");
  menu.className = "menu term-menu";
  menu.innerHTML = `
    <div class="menu-head">${escapeHtml(record?.title ?? "会话")}</div>
    <button type="button" data-act="copy" ${hasSelection ? "" : "disabled"}>
      ${icon("copy", 13)} 复制${accelHtml("term.copy")}
    </button>
    <button type="button" data-act="copy-command" ${command ? "" : "disabled"}>
      ${icon("play", 13)} 复制命令
    </button>
    <button type="button" data-act="paste">${icon("paste", 13)} 粘贴${accelHtml("term.paste")}</button>
    <button type="button" data-act="paste-selection" ${hasSelection ? "" : "disabled"}>
      ${icon("import", 13)} 粘贴选中的文本${accelHtml("term.pasteSelection")}
    </button>
    <button type="button" data-act="select-all">${icon("selectAll", 13)} 全选${accelHtml("term.selectAll")}</button>
    <div class="menu-sep"></div>
    <button type="button" data-act="find">
      ${icon("search", 13)} 查找${accelHtml("terminal.find")}
    </button>
    <button type="button" data-act="prev-command" ${marks ? "" : "disabled"}>
      ${icon("up", 13)} 转到上一个命令${accelHtml("term.prevCommand")}
    </button>
    <button type="button" data-act="next-command" ${marks ? "" : "disabled"}>
      ${icon("down", 13)} 转到下一个命令${accelHtml("term.nextCommand")}
    </button>
    <div class="menu-sep"></div>
    <button type="button" data-act="color" ${hasSelection ? "" : "disabled"}>
      ${icon("marker", 13)} 标记颜色<span class="menu-arrow">${icon("right", 11)}</span>
    </button>
    <button type="button" data-act="manage">${icon("palette", 13)} 高亮文本…</button>
    <button type="button" data-act="clear-highlights" ${highlightCount ? "" : "disabled"}>
      ${icon("eraser", 13)} 清空高亮${highlightCount ? `<span class="menu-accel">${highlightCount}</span>` : ""}
    </button>
    <div class="menu-sep"></div>
    <button type="button" data-act="clear-screen">${icon("refresh", 13)} 清屏${accelHtml("term.clearScreen")}</button>
    <button type="button" data-act="clear-all">${icon("trash", 13)} 全部清除</button>`;

  contextMenu(ctx.x, ctx.y, menu);
  menu.addEventListener("click", (event) => {
    const node = (event.target as HTMLElement).closest<HTMLElement>("[data-act]");
    const act = node?.dataset.act;
    if (!node || !act || node.hasAttribute("disabled")) return;

    // 换一层菜单：popover() 会先关掉当前这个，不必自己关
    if (act === "color") {
      openColorMenu(node, ctx);
      return;
    }
    closePopover();
    runAction(ctx, act, command);
  });
}

function runAction(ctx: TerminalMenuContext, act: string, command: string): void {
  const { sessions, sessionId } = ctx;
  switch (act) {
    case "copy":
      void sessions.copySelection(sessionId).then((ok) => {
        if (ok) toast("选中内容已复制");
        else toast("复制失败：系统拒绝了剪贴板访问", true);
      });
      break;
    case "copy-command":
      void navigator.clipboard
        .writeText(command)
        .then(() => toast(`已复制命令：${clip(command)}`))
        .catch(() => toast("复制失败：系统拒绝了剪贴板访问", true));
      break;
    case "paste":
      void sessions.pasteFromClipboard(sessionId);
      break;
    case "paste-selection": {
      const text = sessions.selectionText(sessionId);
      if (text) void sessions.pasteInto(sessionId, text);
      break;
    }
    case "find":
      ctx.find();
      break;
    case "prev-command":
      if (!sessions.jumpCommand(sessionId, -1)) toast("已经到最早的一条命令了");
      break;
    case "next-command":
      if (!sessions.jumpCommand(sessionId, 1)) toast("已经到最新一条命令了");
      break;
    case "manage":
      ctx.manageHighlights();
      break;
    case "clear-highlights":
      void clearAllHighlights();
      break;
    case "clear-screen":
      sessions.clearScreen(sessionId);
      break;
    case "clear-all":
      sessions.clearAll(sessionId);
      break;
    case "select-all":
      sessions.selectAll(sessionId);
      break;
    default:
      break;
  }
}

/**
 * 标记颜色的二级菜单。
 *
 * 不做「点一下就用默认色」：标记是给文字上色，颜色本身就是这次操作的内容，
 * 少一次点选换不来什么，反倒让人不知道刚才点成了什么颜色。
 */
function openColorMenu(anchor: HTMLElement, ctx: TerminalMenuContext): void {
  const menu = document.createElement("div");
  menu.className = "menu color-menu";
  menu.innerHTML = `
    <div class="menu-head">标记选中的文本</div>
    ${HIGHLIGHT_COLORS.map(
      (item) => `<button type="button" data-color="${item.color}">
        <span class="hl-dot" style="background:${item.color}"></span>${item.label}色
      </button>`,
    ).join("")}
    <div class="menu-sep"></div>
    <button type="button" data-act="manage">${icon("palette", 13)} 管理高亮项…</button>`;

  popover(anchor, menu, { align: "left", width: 168 });
  menu.addEventListener("click", (event) => {
    const node = (event.target as HTMLElement).closest<HTMLElement>("[data-color],[data-act]");
    if (!node) return;
    closePopover();
    if (node.dataset.act === "manage") {
      ctx.manageHighlights();
      return;
    }
    const color = node.dataset.color;
    if (!color) return;
    reportMark(ctx.sessions.markSelection(ctx.sessionId, color));
  });
}

/**
 * 清空高亮：删掉**全部**规则。
 *
 * 规则是全局的（同一段文字在所有终端一起亮），所以这一下会把别的窗口里
 * 的颜色也一起抹掉 —— 不可撤销，先问一次。规则没了就没什么可清的，菜单里
 * 直接置灰，避免点开一个什么都干不了的确认框。
 */
async function clearAllHighlights(): Promise<void> {
  const count = highlightRules().length;
  if (!count) return;
  const ok = await confirmDialog(
    "清空高亮",
    `将删除全部 ${count} 条高亮规则，所有终端里已经上色的文本都会恢复原样。此操作不可撤销，想只删某一条请用「高亮文本…」逐条删除。`,
    "清空",
  );
  if (!ok) return;
  clearHighlights();
  toast(`已清空 ${count} 条高亮规则`);
}

function reportMark(result: AddResult): void {
  if (result === "added") toast("已标记：终端里相同的文本会一起高亮");
  else if (result === "updated") toast("这段文本已经标记过，已换成新颜色");
  else if (result === "multiline") toast("只能标记单行文本：选中的内容跨了行", true);
  else if (result === "too-long") toast(`一次最多标记 ${HIGHLIGHT_TEXT_MAX} 个字符`, true);
  else if (result === "full") toast(`最多 ${HIGHLIGHT_MAX} 条高亮规则，先在管理窗口里删几条`, true);
  else toast("没有选中文本", true);
}

/** 提示里只放一小段命令，长的截断（整条命令出现在提示条里会把屏幕糊住） */
function clip(text: string): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > 36 ? `${oneLine.slice(0, 36)}…` : oneLine;
}
