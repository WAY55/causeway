/**
 * 界面状态：主题、窗格可见性/停靠位、各停靠区尺寸。
 *
 * 唯一的持久化入口是后端 `ui.json`（跟着数据目录走，换机可用同一份状态），
 * 前端只维护内存副本 + 300ms 去抖写盘，避免拖拽分隔条时刷爆磁盘。
 */

import { api } from "./api";
import { isThemeChoice, type ThemeChoice } from "./theme";

export type PaneKey = "sessions" | "history" | "snippets";
export type Dock = "left" | "right" | "bottom";

export const PANE_KEYS: PaneKey[] = ["sessions", "history", "snippets"];

export const DOCK_LIMITS: Record<Dock, { min: number; max: number; def: number }> = {
  left: { min: 200, max: 460, def: 272 },
  right: { min: 220, max: 520, def: 292 },
  bottom: { min: 120, max: 620, def: 196 },
};

export interface PanePref {
  visible: boolean;
  dock: Dock;
}

export interface UiPrefs {
  version: number;
  theme: ThemeChoice;
  panes: Record<PaneKey, PanePref>;
  docks: Record<Dock, number>;
  /** 是否把终端里输入的命令也记入历史 */
  captureTerminalHistory: boolean;
  /** 会话窗格里上次停留的分段 */
  sessionsSegment: "sessions" | "hosts";
  /** 上次套用的布局预设 id，自定义时为 custom */
  preset: string;
}

export const LAYOUT_PRESETS: Array<{
  id: string;
  name: string;
  hint: string;
  panes: Record<PaneKey, PanePref>;
}> = [
  {
    id: "classic",
    name: "经典三栏",
    hint: "会话左 · 历史下 · 常用右",
    panes: {
      sessions: { visible: true, dock: "left" },
      history: { visible: true, dock: "bottom" },
      snippets: { visible: true, dock: "right" },
    },
  },
  {
    id: "terminal",
    name: "终端优先",
    hint: "会话左 · 历史下 · 收起常用",
    panes: {
      sessions: { visible: true, dock: "left" },
      history: { visible: true, dock: "bottom" },
      snippets: { visible: false, dock: "right" },
    },
  },
  {
    id: "sidecar",
    name: "双侧栏",
    hint: "会话左 · 常用右 · 收起历史",
    panes: {
      sessions: { visible: true, dock: "left" },
      history: { visible: false, dock: "bottom" },
      snippets: { visible: true, dock: "right" },
    },
  },
  {
    id: "focus",
    name: "专注",
    hint: "收起全部窗格",
    panes: {
      sessions: { visible: false, dock: "left" },
      history: { visible: false, dock: "bottom" },
      snippets: { visible: false, dock: "right" },
    },
  },
];

export function defaultPrefs(): UiPrefs {
  return {
    version: 1,
    // 默认跟随系统深浅色，首次启动不会突然亮/暗一下
    theme: "auto",
    panes: {
      sessions: { visible: true, dock: "left" },
      history: { visible: true, dock: "bottom" },
      snippets: { visible: true, dock: "right" },
    },
    docks: { left: 272, right: 292, bottom: 196 },
    captureTerminalHistory: true,
    sessionsSegment: "sessions",
    preset: "classic",
  };
}

function clampDock(dock: Dock, value: unknown): number {
  const limits = DOCK_LIMITS[dock];
  const num = typeof value === "number" && Number.isFinite(value) ? value : limits.def;
  return Math.min(limits.max, Math.max(limits.min, Math.round(num)));
}

function isDock(value: unknown): value is Dock {
  return value === "left" || value === "right" || value === "bottom";
}

/** 把磁盘上的任意 JSON 收敛成合法状态：字段缺失/非法都回落到默认值。 */
export function normalizePrefs(raw: unknown): UiPrefs {
  const base = defaultPrefs();
  if (!raw || typeof raw !== "object") return base;
  const source = raw as Partial<UiPrefs> & { panes?: Record<string, Partial<PanePref>>; docks?: Record<string, number> };

  if (isThemeChoice(source.theme)) base.theme = source.theme;
  if (source.sessionsSegment === "sessions" || source.sessionsSegment === "hosts") {
    base.sessionsSegment = source.sessionsSegment;
  }
  if (typeof source.captureTerminalHistory === "boolean") {
    base.captureTerminalHistory = source.captureTerminalHistory;
  }
  if (typeof source.preset === "string") base.preset = source.preset;

  for (const key of PANE_KEYS) {
    const pane = source.panes?.[key];
    if (!pane) continue;
    if (typeof pane.visible === "boolean") base.panes[key].visible = pane.visible;
    if (isDock(pane.dock)) base.panes[key].dock = pane.dock;
  }
  for (const dock of ["left", "right", "bottom"] as Dock[]) {
    if (source.docks && source.docks[dock] !== undefined) {
      base.docks[dock] = clampDock(dock, source.docks[dock]);
    }
  }
  return base;
}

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

export function updatePrefs(patch: Partial<UiPrefs>): void {
  prefs = { ...prefs, ...patch };
  emit();
  persist.schedule();
}

export function setPane(key: PaneKey, patch: Partial<PanePref>): void {
  prefs = { ...prefs, panes: { ...prefs.panes, [key]: { ...prefs.panes[key], ...patch } }, preset: "custom" };
  emit();
  persist.schedule();
}

export function togglePane(key: PaneKey): boolean {
  const next = !prefs.panes[key].visible;
  setPane(key, { visible: next });
  return next;
}

export function setDock(key: PaneKey, dock: Dock): void {
  setPane(key, { dock, visible: true });
}

export function setDockSize(dock: Dock, size: number, persistNow = false): void {
  prefs = { ...prefs, docks: { ...prefs.docks, [dock]: clampDock(dock, size) } };
  emit();
  if (persistNow) persist.flush();
  else persist.schedule();
}

export function applyPreset(id: string): void {
  const preset = LAYOUT_PRESETS.find((p) => p.id === id);
  if (!preset) return;
  prefs = {
    ...prefs,
    preset: preset.id,
    panes: {
      sessions: { ...preset.panes.sessions },
      history: { ...preset.panes.history },
      snippets: { ...preset.panes.snippets },
    },
  };
  emit();
  persist.schedule();
}

export function toggleAllPanes(hide: boolean): void {
  prefs = {
    ...prefs,
    preset: "custom",
    panes: {
      sessions: { ...prefs.panes.sessions, visible: !hide },
      history: { ...prefs.panes.history, visible: !hide },
      snippets: { ...prefs.panes.snippets, visible: !hide },
    },
  };
  emit();
  persist.schedule();
}

export async function loadPrefs(): Promise<UiPrefs> {
  try {
    prefs = normalizePrefs(await api.uiGet());
  } catch {
    prefs = defaultPrefs();
  }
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
