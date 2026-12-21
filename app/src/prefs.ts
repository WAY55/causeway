/**
 * 界面状态：主题、窗格停靠/折叠/顺序/浮动位置、各停靠区尺寸。
 *
 * 唯一的持久化入口是后端 `ui.json`（跟着数据目录走，换机可用同一份状态），
 * 前端只维护内存副本 + 300ms 去抖写盘，避免拖拽分隔条时刷爆磁盘。
 *
 * 窗格模型（v3）：
 *   dock      停靠位。左/右 = 侧栏手风琴列；底 = 标签页面板；浮 = 应用内浮动窗格。
 *   order     同一停靠区内的排序（隐藏的窗格也占位，重新显示时位置不跳）。
 *   collapsed 侧栏里折叠成标题条；一个停靠区至少保留一个展开的窗格。
 *   rect      浮动窗格的位置（相对 .body 左上角）。
 */

import { api } from "./api";
import { normalizeSnippetGroup } from "./snippet-params";
import {
  normalizeCombo,
  normalizeShortcutOverrides,
  shortcutDef,
  type ShortcutId,
} from "./shortcuts";
import { isThemeChoice, type ThemeChoice } from "./theme";

export type PaneKey = "hosts" | "history" | "snippets" | "files";
export type Dock = "left" | "right" | "bottom" | "float";
/** 有实体停靠区的位置（浮动不算分区，拖拽检测用） */
export type Area = "left" | "right" | "bottom";

export const PANE_KEYS: PaneKey[] = ["hosts", "history", "snippets", "files"];

/** 文件窗格的呈现方式：详细信息列表 / 图标磁贴 */
export type FilesView = "list" | "grid";
/** 历史命令窗格的呈现方式：行列表 / 卡片块 */
export type HistoryView = "list" | "card";
export const AREAS: Area[] = ["left", "right", "bottom"];

/**
 * 终端高亮规则：一段文本 + 一个颜色。
 *
 * 规则是对**文本**而不是对某一行：终端里所有出现这段文本的位置都会上色，
 * 所以「标记后其它位置一起亮」不需要额外的状态。
 * `color` 只能是 `#RRGGBB` —— xterm 的装饰色不认别的格式。
 */
export interface HighlightRule {
  id: string;
  text: string;
  color: string;
}

/** 高亮规则条数上限 / 单条文本长度上限（太长的规则既画不出来也不实用） */
export const HIGHLIGHT_MAX = 40;
export const HIGHLIGHT_TEXT_MAX = 120;

/**
 * 可选的标记色。
 *
 * 只有这几档、而且都是固定 `#RRGGBB`：装饰色一旦允许任意输入，
 * 浅色主题上的对比度就没法保证，前端还得再算一遍前景色。
 */
export const HIGHLIGHT_COLORS: Array<{ color: string; label: string }> = [
  { color: "#F5D76E", label: "黄" },
  { color: "#7FD68C", label: "绿" },
  { color: "#6FC3FF", label: "蓝" },
  { color: "#C79BFF", label: "紫" },
  { color: "#FF9C9C", label: "红" },
  { color: "#6FE3D6", label: "青" },
];
export const DEFAULT_HIGHLIGHT_COLOR = HIGHLIGHT_COLORS[0].color;
/** 标记色都很浅，前景统一压成深色，深色主题下也读得清 */
export const HIGHLIGHT_FOREGROUND = "#14181f";

export const DOCK_LIMITS: Record<Area, { min: number; max: number; def: number }> = {
  left: { min: 200, max: 460, def: 272 },
  right: { min: 220, max: 520, def: 292 },
  bottom: { min: 120, max: 620, def: 196 },
};

/** 浮动窗格的最小/默认尺寸 */
export const FLOAT_MIN = { w: 260, h: 180 };
export const FLOAT_DEFAULT = { w: 340, h: 280 };
/** 侧栏展开窗格的最小高度（拖分隔条时的下限） */
export const PANE_MIN_H = 72;

/** 终端字号范围与默认值 */
export const TERM_FONT_MIN = 9;
export const TERM_FONT_MAX = 24;
export const TERM_FONT_DEFAULT = 13;

export interface FloatRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PanePref {
  visible: boolean;
  dock: Dock;
  /** 侧栏里是否折叠成标题条（bottom / float 忽略） */
  collapsed: boolean;
  /** 同一停靠区内的排序，越小越靠前 */
  order: number;
  /**
   * 展开时的高度权重（px 量级）。同区多个窗格同时展开时按它分配高度，
   * 拖动窗格之间的分隔条会更新它，下次展开沿用同一比例。
   */
  height?: number;
  /** 浮动窗格的位置（相对 .body 左上角） */
  rect?: FloatRect;
}

export interface UiPrefs {
  theme: ThemeChoice;
  panes: Record<PaneKey, PanePref>;
  docks: Record<Area, number>;
  /** 是否把终端里输入的命令也记入历史 */
  captureTerminalHistory: boolean;
  /** 终端字号（px），9–24；缩放后全局生效 */
  termFontSize: number;
  /** 底部停靠区当前显示的标签 */
  bottomTab: PaneKey | null;
  /** 主机窗格里收起的分组（存路径，改名后会留下无效项，无害） */
  hostsCollapsed: string[];
  /** 常用命令里手动建过的分组（含空分组；存路径，多级路径会连同各级祖先一起登记） */
  snippetFolders: string[];
  /** 常用命令窗格里收起的分组（存路径） */
  snippetCollapsed: string[];
  /** rz/sz 下载时上次选的目录，下次弹目录框默认落在这里；空串 = 用系统默认 */
  downloadDir: string;
  /** 文件窗格的呈现方式 */
  filesView: FilesView;
  /** 文件窗格是否显示以 `.` 开头的条目 */
  filesShowHidden: boolean;
  /** 历史命令窗格的呈现方式 */
  historyView: HistoryView;
  /** 终端高亮规则（右键菜单「标记颜色」产生，重启后仍然生效） */
  highlights: HighlightRule[];
  /** 自定义快捷键覆盖表（动作 id → 组合键；空串 = 禁用该动作，缺省用默认值） */
  shortcuts: Record<string, string>;
  /** 已经弹过更新公告的应用版本；空串 = 首次安装（下次启动展示） */
  announcementSeen: string;
}

export const LAYOUT_PRESETS: Array<{
  id: string;
  name: string;
  hint: string;
  panes: Record<PaneKey, Pick<PanePref, "visible" | "dock">>;
}> = [
  {
    id: "classic",
    name: "经典三栏",
    hint: "主机左 · 历史下 · 常用右",
    panes: {
      hosts: { visible: true, dock: "left" },
      history: { visible: true, dock: "bottom" },
      snippets: { visible: true, dock: "right" },
      files: { visible: false, dock: "right" },
    },
  },
  {
    id: "terminal",
    name: "终端优先",
    hint: "主机左 · 历史下 · 收起常用",
    panes: {
      hosts: { visible: true, dock: "left" },
      history: { visible: true, dock: "bottom" },
      snippets: { visible: false, dock: "right" },
      files: { visible: false, dock: "right" },
    },
  },
  {
    id: "sidecar",
    name: "双侧栏",
    hint: "主机左 · 常用右 · 收起历史",
    panes: {
      hosts: { visible: true, dock: "left" },
      history: { visible: false, dock: "bottom" },
      snippets: { visible: true, dock: "right" },
      files: { visible: false, dock: "right" },
    },
  },
  {
    id: "focus",
    name: "专注",
    hint: "收起全部窗格",
    panes: {
      hosts: { visible: false, dock: "left" },
      history: { visible: false, dock: "bottom" },
      snippets: { visible: false, dock: "right" },
      files: { visible: false, dock: "right" },
    },
  },
];

export function defaultPrefs(): UiPrefs {
  return {
    // 默认跟随系统深浅色，首次启动不会突然亮/暗一下
    theme: "auto",
    panes: {
      hosts: { visible: true, dock: "left", collapsed: false, order: 0 },
      history: { visible: true, dock: "bottom", collapsed: false, order: 1 },
      snippets: { visible: true, dock: "right", collapsed: false, order: 2 },
      // 默认不打扰既有布局：从「查看 → 文件管理」或 Ctrl+Shift+M 打开，
      // 打开后停靠在右侧，与常用命令同区（手风琴列）
      files: { visible: false, dock: "right", collapsed: false, order: 3 },
    },
    docks: { left: 272, right: 292, bottom: 196 },
    captureTerminalHistory: true,
    termFontSize: TERM_FONT_DEFAULT,
    bottomTab: "history",
    hostsCollapsed: [],
    snippetFolders: [],
    snippetCollapsed: [],
    downloadDir: "",
    filesView: "list",
    filesShowHidden: true,
    // 默认跟底部停靠区的紧凑行一致；卡片块更适合侧栏或浮动窗格
    historyView: "list",
    // 高亮规则默认没有：右键「标记颜色」才会往里加
    highlights: [],
    // 快捷键默认全用内置组合；这里只存用户改过的项
    shortcuts: {},
    // 首次安装还没有看过任何版本的公告
    announcementSeen: "",
  };
}

/** 字号钳制：非法值回落默认，越界夹到 9–24 */
export function clampFontSize(value: unknown): number {
  const num = typeof value === "number" && Number.isFinite(value) ? Math.round(value) : TERM_FONT_DEFAULT;
  return Math.min(TERM_FONT_MAX, Math.max(TERM_FONT_MIN, num));
}

function clampDock(dock: Area, value: unknown): number {
  const limits = DOCK_LIMITS[dock];
  const num = typeof value === "number" && Number.isFinite(value) ? value : limits.def;
  return Math.min(limits.max, Math.max(limits.min, Math.round(num)));
}

function isDock(value: unknown): value is Dock {
  return value === "left" || value === "right" || value === "bottom" || value === "float";
}

function isArea(value: unknown): value is Area {
  return value === "left" || value === "right" || value === "bottom";
}

/**
 * 高亮规则收敛：丢掉空文本/颜色非法的项，按文本（不区分大小写）去重，
 * 条数与单条长度都夹在上限内。`id` 只在界面里当列表键用，缺失时补一个。
 */
function clampHighlights(value: unknown): HighlightRule[] {
  if (!Array.isArray(value)) return [];
  const out: HighlightRule[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (out.length >= HIGHLIGHT_MAX) break;
    if (!item || typeof item !== "object") continue;
    const source = item as Partial<HighlightRule>;
    const text = typeof source.text === "string" ? source.text.trim() : "";
    if (!text || text.length > HIGHLIGHT_TEXT_MAX) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const color =
      typeof source.color === "string" && /^#[0-9a-fA-F]{6}$/.test(source.color)
        ? source.color.toUpperCase()
        : DEFAULT_HIGHLIGHT_COLOR;
    const id = typeof source.id === "string" && source.id ? source.id : `hl${out.length + 1}`;
    out.push({ id, text, color });
  }
  return out;
}

function clampRect(value: unknown): FloatRect | undefined {
  if (!value || typeof value !== "object") return undefined;
  const source = value as Partial<FloatRect>;
  const num = (input: unknown): number | null =>
    typeof input === "number" && Number.isFinite(input) ? Math.round(input) : null;
  const x = num(source.x);
  const y = num(source.y);
  const w = num(source.w);
  const h = num(source.h);
  if (x === null || y === null || w === null || h === null) return undefined;
  return { x, y, w: Math.max(FLOAT_MIN.w, w), h: Math.max(FLOAT_MIN.h, h) };
}

/**
 * 把磁盘上的任意 JSON 收敛成合法状态：字段缺失/非法都回落到默认值。
 *
 * 迁移策略是「按字段存在性嗅探」而不是版本号分支——见下面 v1 的 `sessions` → `hosts`。
 * 之所以不维护 version：这份配置只做纯增量演进，旧字段能直接映射，加版本号反而
 * 需要一个永远只写不读的字段（历史上就残留过一个 `version`，已删除）。
 */
export function normalizePrefs(raw: unknown): UiPrefs {
  const base = defaultPrefs();
  if (!raw || typeof raw !== "object") return base;
  const source = raw as Partial<UiPrefs> & {
    panes?: Record<string, Partial<PanePref>>;
    docks?: Record<string, number>;
  };

  if (isThemeChoice(source.theme)) base.theme = source.theme;
  if (typeof source.captureTerminalHistory === "boolean") {
    base.captureTerminalHistory = source.captureTerminalHistory;
  }
  // 老配置没有这个字段：回落默认字号即可，不做版本迁移
  base.termFontSize = clampFontSize(source.termFontSize);

  if (typeof source.downloadDir === "string") base.downloadDir = source.downloadDir.trim();

  // 文件窗格：未知取值一律回落默认，不做版本迁移
  if (source.filesView === "list" || source.filesView === "grid") {
    base.filesView = source.filesView;
  }
  if (typeof source.filesShowHidden === "boolean") {
    base.filesShowHidden = source.filesShowHidden;
  }

  // 历史窗格同理：未知取值回落列表视图，不做版本迁移
  if (source.historyView === "list" || source.historyView === "card") {
    base.historyView = source.historyView;
  }

  base.highlights = clampHighlights(source.highlights);
  base.shortcuts = normalizeShortcutOverrides(source.shortcuts);
  if (typeof source.announcementSeen === "string") {
    base.announcementSeen = source.announcementSeen.trim();
  }

  // 主机分组折叠状态：只认字符串路径，顺手去重（旧路径找不到分组时自然被忽略）。
  // 空串是「未分组」这一伪分组的路径，必须保留，不能按 falsy 过滤掉。
  if (Array.isArray(source.hostsCollapsed)) {
    base.hostsCollapsed = Array.from(
      new Set(
        source.hostsCollapsed
          .filter((item): item is string => typeof item === "string")
          .map((item) => item.trim()),
      ),
    );
  }

  // 常用命令的空分组与折叠状态：统一按分组路径规范（`/` 分段、去空段），
  // 免得界面里存进 `/运维/` 这类写法后跟命令自带的 group 对不上。
  const clampPaths = (value: unknown): string[] =>
    Array.isArray(value)
      ? Array.from(
          new Set(
            value
              .filter((item): item is string => typeof item === "string")
              .map((item) => normalizeSnippetGroup(item))
              .filter(Boolean),
          ),
        )
      : [];
  base.snippetFolders = clampPaths(source.snippetFolders);
  base.snippetCollapsed = clampPaths(source.snippetCollapsed);

  // v1 的左侧窗格叫 sessions（会话 + 主机两段）；v2 起改为 hosts。
  // 把旧字段的显隐/停靠位继承过来，用户升级后布局不会跳回默认。
  const panes = { ...(source.panes ?? {}) } as Record<string, Partial<PanePref> | undefined>;
  if (!panes.hosts && panes.sessions) panes.hosts = panes.sessions;

  for (const [index, key] of PANE_KEYS.entries()) {
    const pane = panes[key];
    const pref = base.panes[key];
    pref.order = index; // 缺省按内置顺序
    if (!pane) continue;
    if (typeof pane.visible === "boolean") pref.visible = pane.visible;
    if (isDock(pane.dock)) pref.dock = pane.dock;
    if (typeof pane.collapsed === "boolean") pref.collapsed = pane.collapsed;
    if (typeof pane.order === "number" && Number.isFinite(pane.order)) pref.order = Math.round(pane.order);
    pref.rect = clampRect(pane.rect);
    if (typeof pane.height === "number" && Number.isFinite(pane.height)) {
      pref.height = Math.max(PANE_MIN_H, Math.round(pane.height));
    }
  }

  for (const area of AREAS) {
    if (source.docks && source.docks[area] !== undefined) {
      base.docks[area] = clampDock(area, source.docks[area]);
    }
  }

  // 底部标签：旧字段缺失/非法时回落到第一个可见的底部窗格
  const rawTab = source.bottomTab as PaneKey | null | undefined;
  const bottomVisible = PANE_KEYS.filter((key) => base.panes[key].dock === "bottom" && base.panes[key].visible);
  if (rawTab && PANE_KEYS.includes(rawTab) && bottomVisible.includes(rawTab)) {
    base.bottomTab = rawTab;
  } else {
    base.bottomTab = bottomVisible[0] ?? null;
  }

  return base;
}

/* ------------------------------------------------------------------ 状态访问 */

let prefs: UiPrefs = defaultPrefs();
const listeners = new Set<(next: UiPrefs) => void>();

export function getPrefs(): UiPrefs {
  return prefs;
}

export function onPrefsChange(listener: (next: UiPrefs) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function emit(): void {
  for (const listener of listeners) listener(prefs);
}

/**
 * 某个停靠区里的全部窗格（含隐藏），按 order 排序。
 * state 显式传入：构造 draft 期间必须传 draft，否则读到的是还没替换的旧值。
 */
export function panesIn(dock: Dock, state: UiPrefs = prefs): PaneKey[] {
  return PANE_KEYS.filter((key) => state.panes[key].dock === dock).sort(
    (a, b) => state.panes[a].order - state.panes[b].order,
  );
}

/** 某个停靠区里可见的窗格，按 order 排序 */
export function visiblePanesIn(dock: Dock, state: UiPrefs = prefs): PaneKey[] {
  return panesIn(dock, state).filter((key) => state.panes[key].visible);
}

/** 把一个停靠区的 order 收敛成连续的 0..n-1（在 draft 上原地操作） */
function normalizeOrdersIn(dock: Dock, state: UiPrefs): void {
  const list = PANE_KEYS.filter((key) => state.panes[key].dock === dock).sort(
    (a, b) => state.panes[a].order - state.panes[b].order,
  );
  list.forEach((key, index) => {
    state.panes[key] = { ...state.panes[key], order: index };
  });
}

/**
 * 侧栏高度规则：同区可以有多个展开窗格，它们按 `height` 权重分配高度；
 * 这里只保证「至少有一个展开」，不做强制收起——收放由用户决定。
 */
function applyAccordion(dock: Dock, state: UiPrefs): void {
  if (!isArea(dock)) return;
  const visible = PANE_KEYS.filter((key) => state.panes[key].dock === dock && state.panes[key].visible);
  if (!visible.length) return;
  if (visible.some((key) => !state.panes[key].collapsed)) return;
  state.panes[visible[0]] = { ...state.panes[visible[0]], collapsed: false };
}

const persist = (() => {
  let timer: number | undefined;
  let pending = false;
  const write = () => {
    timer = undefined;
    if (!pending) return;
    pending = false;
    // 写盘失败只影响下次启动的恢复，不打断操作
    void api.uiSave(prefs).catch(() => undefined);
  };
  return {
    schedule() {
      pending = true;
      if (timer) window.clearTimeout(timer);
      timer = window.setTimeout(write, 300);
    },
    flush() {
      if (timer) {
        window.clearTimeout(timer);
        write();
      }
    },
  };
})();

function commit(): void {
  emit();
  persist.schedule();
}

/* ------------------------------------------------------------------ 修改操作 */

export function updatePrefs(patch: Partial<UiPrefs>): void {
  prefs = { ...prefs, ...patch };
  commit();
}

/* ------------------------------------------------------------------ 快捷键绑定 */

/** 当前生效的组合键：有覆盖用覆盖（空串 = 禁用），否则回落到动作默认值 */
export function shortcutBinding(id: ShortcutId): string {
  if (Object.prototype.hasOwnProperty.call(prefs.shortcuts, id)) {
    return prefs.shortcuts[id] ?? "";
  }
  return shortcutDef(id).defaultCombo;
}

/** 是否被用户显式改过（含清空为禁用）；界面据此决定是否显示「恢复默认」 */
export function hasShortcutOverride(id: ShortcutId): boolean {
  return Object.prototype.hasOwnProperty.call(prefs.shortcuts, id);
}

/**
 * 写入某个动作的绑定。
 * 改回默认值时直接删掉覆盖项，保持 ui.json 精简；空串表示禁用该快捷键。
 */
export function setShortcutBinding(id: ShortcutId, combo: string): void {
  const def = shortcutDef(id);
  const raw = combo.trim();
  const normalized = raw === "" ? "" : normalizeCombo(raw) ?? "";
  const next = { ...prefs.shortcuts };
  if (normalized === def.defaultCombo) delete next[id];
  else next[id] = normalized;
  prefs = { ...prefs, shortcuts: next };
  commit();
}

export function resetShortcutBinding(id: ShortcutId): void {
  if (!hasShortcutOverride(id)) return;
  const next = { ...prefs.shortcuts };
  delete next[id];
  prefs = { ...prefs, shortcuts: next };
  commit();
}

export function resetAllShortcuts(): void {
  if (!Object.keys(prefs.shortcuts).length) return;
  prefs = { ...prefs, shortcuts: {} };
  commit();
}

/**
 * 设置终端字号（步长 1，钳在 9–24）。
 * 返回实际生效的字号，调用方据此决定是否还要重排终端。
 */
export function setTermFontSize(size: number): number {
  const next = clampFontSize(size);
  if (next === prefs.termFontSize) return next;
  prefs = { ...prefs, termFontSize: next };
  commit();
  return next;
}

export function setPane(key: PaneKey, patch: Partial<PanePref>): void {
  prefs = {
    ...prefs,
    panes: { ...prefs.panes, [key]: { ...prefs.panes[key], ...patch } },
  };
  commit();
}

/** 显隐切换：显示时展开该窗格，同区已展开的窗格不受影响（高度按权重重新分配） */
export function togglePane(key: PaneKey): boolean {
  const pane = prefs.panes[key];
  const next = !pane.visible;
  const draft: UiPrefs = {
    ...prefs,
    panes: { ...prefs.panes, [key]: { ...pane, visible: next } },
  };

  if (next) {
    if (isArea(pane.dock)) draft.panes[key] = { ...draft.panes[key], collapsed: false };
    if (pane.dock === "bottom") draft.bottomTab = key;
  } else {
    if (isArea(pane.dock)) {
      const remaining = visiblePanesIn(pane.dock, draft).filter((k) => k !== key);
      if (remaining.length && remaining.every((k) => draft.panes[k].collapsed)) {
        draft.panes[remaining[0]] = { ...draft.panes[remaining[0]], collapsed: false };
      }
    }
    if (prefs.bottomTab === key) {
      draft.bottomTab = visiblePanesIn("bottom", draft).find((k) => k !== key) ?? null;
    }
  }

  prefs = draft;
  for (const area of AREAS) applyAccordion(area, prefs);
  commit();
  return next;
}

/** 侧栏标题条点击：折叠 / 展开（底部与浮动忽略） */
export function toggleCollapsed(key: PaneKey): void {
  const pane = prefs.panes[key];
  if (!isArea(pane.dock)) return;
  const visible = visiblePanesIn(pane.dock);
  // 当前是折叠的，这一下就是展开
  const expanding = pane.collapsed;

  // 折叠时同一区里至少要留一个展开的窗格（否则整栏只剩标题条）
  if (!expanding && visible.every((k) => k === key || prefs.panes[k].collapsed)) return;

  // 展开时其余窗格保持不动：高度由 layout 按各自的 height 权重重新分配
  setPane(key, { collapsed: !expanding });
}

/**
 * 记录侧栏窗格的展开高度（权重，px 量级）。
 * 拖动窗格之间的分隔条结束时调用，下次展开沿用同一比例。
 */
export function setPaneHeight(key: PaneKey, height: number, persistNow = false): void {
  const pane = prefs.panes[key];
  if (!isArea(pane.dock)) return;
  const value = Math.max(PANE_MIN_H, Math.round(height));
  prefs = { ...prefs, panes: { ...prefs.panes, [key]: { ...pane, height: value } } };
  emit();
  if (persistNow) persist.flush();
  else persist.schedule();
}

/**
 * 把窗格移动到另一个停靠位 / 调整同区内的顺序。
 *
 * insertAt 是目标停靠区「可见窗格」里的插入位置（拖拽落点算出来的），
 * null 表示追加到末尾；同区的隐藏窗格保持相对顺序排在后面。
 */
export function movePane(key: PaneKey, dock: Dock, insertAt: number | null, rect?: FloatRect): void {
  const pane = prefs.panes[key];
  const draft: UiPrefs = { ...prefs };
  draft.panes = { ...draft.panes, [key]: { ...pane, dock, visible: true } };

  // 这里必须读 draft：key 的停靠位刚被改过，用 prefs 算出来的是旧列表
  const others = panesIn(dock, draft).filter((k) => k !== key);
  const visibleOthers = others.filter((k) => draft.panes[k].visible);
  const index = insertAt === null ? visibleOthers.length : Math.max(0, Math.min(insertAt, visibleOthers.length));
  const sequence = [
    ...visibleOthers.slice(0, index),
    key,
    ...visibleOthers.slice(index),
    ...others.filter((k) => !draft.panes[k].visible),
  ];
  sequence.forEach((k, i) => {
    draft.panes[k] = { ...draft.panes[k], order: i };
  });

  if (dock === "float") {
    draft.panes[key] = { ...draft.panes[key], collapsed: false, rect: rect ?? draft.panes[key].rect };
  } else if (isArea(dock)) {
    // 侧栏：移入的窗格展开，同区其它窗格保持原状（高度按权重重新分配）
    draft.panes[key] = { ...draft.panes[key], collapsed: false };
    if (dock === "bottom") draft.bottomTab = key;
  }

  prefs = draft;
  normalizeOrdersIn(dock, prefs);
  commit();
}

/** 底部面板的标签切换 */
export function setBottomTab(key: PaneKey): void {
  const pane = prefs.panes[key];
  if (pane.dock !== "bottom" || !pane.visible || prefs.bottomTab === key) return;
  updatePrefs({ bottomTab: key });
}

/** 浮动窗格拖动/缩放后的位置回写（抬手才落盘） */
export function setFloatRect(key: PaneKey, rect: FloatRect, persistNow = false): void {
  const pane = prefs.panes[key];
  if (pane.dock !== "float") return;
  prefs = { ...prefs, panes: { ...prefs.panes, [key]: { ...pane, rect } } };
  emit();
  if (persistNow) persist.flush();
  else persist.schedule();
}

/** 窗格头「切换停靠位」菜单的落位 */
export function setDock(key: PaneKey, dock: Dock, rect?: FloatRect): void {
  if (prefs.panes[key].dock === dock) return;
  movePane(key, dock, null, rect);
}

export function setDockSize(dock: Area, size: number, persistNow = false): void {
  prefs = { ...prefs, docks: { ...prefs.docks, [dock]: clampDock(dock, size) } };
  emit();
  if (persistNow) persist.flush();
  else persist.schedule();
}

export function applyPreset(id: string): void {
  const preset = LAYOUT_PRESETS.find((p) => p.id === id);
  if (!preset) return;
  const draft: UiPrefs = { ...prefs };
  draft.panes = { ...draft.panes };
  for (const key of PANE_KEYS) {
    // 预设是「回到标准排布」，同时清掉自定义的窗格高度比例
    draft.panes[key] = { ...draft.panes[key], ...preset.panes[key], collapsed: false, height: undefined };
  }
  for (const area of AREAS) normalizeOrdersIn(area, draft);

  const bottomVisible = visiblePanesIn("bottom", draft);
  draft.bottomTab = bottomVisible[0] ?? null;
  prefs = draft;
  commit();
}

export function toggleAllPanes(hide: boolean): void {
  const draft: UiPrefs = { ...prefs };
  draft.panes = { ...draft.panes };
  for (const key of PANE_KEYS) {
    draft.panes[key] = { ...draft.panes[key], visible: !hide };
  }
  if (!hide) {
    for (const area of AREAS) applyAccordion(area, draft);
    draft.bottomTab = visiblePanesIn("bottom", draft)[0] ?? null;
  }
  prefs = draft;
  commit();
}

export async function loadPrefs(): Promise<UiPrefs> {
  try {
    prefs = normalizePrefs(await api.uiGet());
  } catch {
    prefs = defaultPrefs();
  }
  for (const area of AREAS) applyAccordion(area, prefs);
  emit();
  return prefs;
}

export function flushPrefs(): void {
  persist.flush();
}

/** 当前布局是否与某个预设完全一致 */
export function matchedPreset(): string {
  const match = LAYOUT_PRESETS.find((preset) =>
    PANE_KEYS.every(
      (key) =>
        preset.panes[key].visible === prefs.panes[key].visible &&
        preset.panes[key].dock === prefs.panes[key].dock,
    ),
  );
  return match?.id ?? "custom";
}
