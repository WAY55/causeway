/**
 * 终端高亮规则（文本 + 颜色）的读写入口。
 *
 * 规则存在 `ui.json` 里，跟着数据目录走：换窗口、重启终端都还在，
 * 也就意味着「在 A 主机里标记过的东西，在 B 主机里同样会上色」。
 * 这是有意的 —— 规则描述的是「什么文字值得注意」，而不是「哪一行」。
 *
 * 这份状态只有增删改，没有订阅：改动后 `prefs` 会发一次变更事件，
 * Sessions 拿引用比较就能知道该重画哪些终端（见 sessions.ts）。
 */

import {
  DEFAULT_HIGHLIGHT_COLOR,
  HIGHLIGHT_COLORS,
  HIGHLIGHT_MAX,
  HIGHLIGHT_TEXT_MAX,
  getPrefs,
  updatePrefs,
  type HighlightRule,
} from "../prefs";

export { DEFAULT_HIGHLIGHT_COLOR, HIGHLIGHT_COLORS };

export function highlightRules(): HighlightRule[] {
  return getPrefs().highlights;
}

export type AddResult = "added" | "updated" | "empty" | "too-long" | "full" | "multiline";

/**
 * 新增一条规则。
 *
 * 同一个文本再来一次不新建，只把颜色换掉 —— 用户对「同一处文字」应该只有
 * 一个印象，列表里出现两条只差颜色的规则会让人反复猜哪条在生效。
 */
export function addHighlight(text: string, color: string): AddResult {
  const value = text.trim();
  if (!value) return "empty";
  // 多行选中的文本没法逐行对齐：如果按整段去匹配，永远不会命中任何一行
  if (value.includes("\n")) return "multiline";
  if (value.length > HIGHLIGHT_TEXT_MAX) return "too-long";

  const rules = highlightRules();
  const key = value.toLowerCase();
  const existing = rules.find((rule) => rule.text.toLowerCase() === key);
  if (existing) {
    if (existing.color === color) return "updated";
    updatePrefs({
      highlights: rules.map((rule) => (rule.id === existing.id ? { ...rule, color } : rule)),
    });
    return "updated";
  }
  if (rules.length >= HIGHLIGHT_MAX) return "full";

  updatePrefs({ highlights: [...rules, { id: newRuleId(), text: value, color }] });
  return "added";
}

export function removeHighlight(id: string): void {
  const rules = highlightRules();
  if (!rules.some((rule) => rule.id === id)) return;
  updatePrefs({ highlights: rules.filter((rule) => rule.id !== id) });
}

export function clearHighlights(): void {
  if (!highlightRules().length) return;
  updatePrefs({ highlights: [] });
}

/** 改颜色（管理窗口里点色块） */
export function recolorHighlight(id: string, color: string): void {
  const rules = highlightRules();
  if (!rules.some((rule) => rule.id === id && rule.color !== color)) return;
  updatePrefs({
    highlights: rules.map((rule) => (rule.id === id ? { ...rule, color } : rule)),
  });
}

function newRuleId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `hl-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}
