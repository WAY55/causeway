/**
 * 主题系统。
 *
 * 颜色只在一处定义：CSS 里每个主题用 `[data-theme="..."]` 覆盖一套设计令牌，
 * 终端配色（xterm 不能读 CSS 变量）在这里以同样的取值单独维护，
 * 两者通过 `THEMES` 的元数据对齐，切换主题时同时更新 `<html data-theme>`
 * 与已存在的 xterm 实例，不会出现「界面变亮、终端还黑着」的割裂。
 */

import type { ISearchDecorationOptions } from "@xterm/addon-search";
import type { ITheme } from "@xterm/xterm";

export type ThemeId = "midnight" | "dusk" | "daylight" | "mist";
export type ThemeChoice = ThemeId | "auto";

export interface ThemeMeta {
  id: ThemeChoice;
  name: string;
  desc: string;
  scheme: "dark" | "light";
  /** 选择器里的三个色块：底色、面板、强调色 */
  swatch: [string, string, string];
}

export const THEMES: ThemeMeta[] = [
  {
    id: "midnight",
    name: "午夜",
    desc: "深蓝黑，长时间盯屏不累",
    scheme: "dark",
    swatch: ["#0a0d12", "#141a22", "#6ea8fe"],
  },
  {
    id: "dusk",
    name: "暮色",
    desc: "暖调紫灰，低蓝光",
    scheme: "dark",
    swatch: ["#171319", "#221c26", "#e0a072"],
  },
  {
    id: "daylight",
    name: "日光",
    desc: "纯白中性，明亮办公室",
    scheme: "light",
    swatch: ["#fbfbfc", "#ffffff", "#2f6fed"],
  },
  {
    id: "mist",
    name: "薄雾",
    desc: "冷灰纸感，柔和对比",
    scheme: "light",
    swatch: ["#eef2f6", "#f9fbfc", "#0d8f84"],
  },
  {
    id: "auto",
    name: "跟随系统",
    desc: "浅色系统用日光，深色系统用午夜",
    scheme: "dark",
    swatch: ["#fbfbfc", "#0a0d12", "#7c8798"],
  },
];

const DARK_ANSI = {
  black: "#1f2430",
  red: "#f07178",
  green: "#7ec699",
  yellow: "#e6c07b",
  blue: "#6ea8fe",
  magenta: "#c792ea",
  cyan: "#56c8d8",
  white: "#c8d3e0",
  brightBlack: "#5c6a7d",
  brightRed: "#ff8b94",
  brightGreen: "#9ee7b8",
  brightYellow: "#f2d49b",
  brightBlue: "#8fc0ff",
  brightMagenta: "#dcb0ff",
  brightCyan: "#7fe0ec",
  brightWhite: "#eef3f9",
};

const LIGHT_ANSI = {
  black: "#24292f",
  red: "#cf222e",
  green: "#1a7f37",
  yellow: "#8a5a00",
  blue: "#0969da",
  magenta: "#8250df",
  cyan: "#1b7c83",
  white: "#6e7781",
  brightBlack: "#57606a",
  brightRed: "#a40e26",
  brightGreen: "#116329",
  brightYellow: "#6b4400",
  brightBlue: "#0550ae",
  brightMagenta: "#6639ba",
  brightCyan: "#0b6c74",
  brightWhite: "#8c959f",
};

const TERM_PALETTE: Record<ThemeId, ITheme> = {
  midnight: {
    background: "#0a0d12",
    foreground: "#d7dee9",
    cursor: "#6ea8fe",
    cursorAccent: "#0a0d12",
    selectionBackground: "#2b4468",
    ...DARK_ANSI,
  },
  dusk: {
    background: "#171319",
    foreground: "#e6dee6",
    cursor: "#e0a072",
    cursorAccent: "#171319",
    selectionBackground: "#4a3040",
    ...DARK_ANSI,
  },
  daylight: {
    background: "#fbfbfc",
    foreground: "#1f2937",
    cursor: "#2f6fed",
    cursorAccent: "#fbfbfc",
    selectionBackground: "#cfdffb",
    ...LIGHT_ANSI,
  },
  mist: {
    background: "#f2f5f8",
    foreground: "#1c2732",
    cursor: "#0d8f84",
    cursorAccent: "#f2f5f8",
    selectionBackground: "#c8e8e3",
    ...LIGHT_ANSI,
  },
};

export function isThemeChoice(value: unknown): value is ThemeChoice {
  return typeof value === "string" && THEMES.some((t) => t.id === value);
}

export function resolveTheme(choice: ThemeChoice): ThemeId {
  if (choice !== "auto") return choice;
  return systemPrefersLight() ? "daylight" : "midnight";
}

export function systemPrefersLight(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-color-scheme: light)").matches
  );
}

/** 把主题写到根节点，返回实际生效的具体主题（auto 会被解析）。 */
/** 首帧用的主题缓存键（index.html 里的内联脚本会读它） */
const THEME_CACHE_KEY = "causeway.theme";

export function applyTheme(choice: ThemeChoice): ThemeId {
  const resolved = resolveTheme(choice);
  const root = document.documentElement;
  root.dataset.theme = resolved;
  root.dataset.themeChoice = choice;
  const scheme = THEMES.find((t) => t.id === resolved)?.scheme ?? "dark";
  root.style.colorScheme = scheme;
  // 记住实际解析结果，下次启动首帧直接用它，不闪白
  try {
    localStorage.setItem(THEME_CACHE_KEY, resolved);
  } catch {
    /* 隐私模式下写不进去就算了 */
  }
  return resolved;
}

export function terminalTheme(theme: ThemeId): ITheme {
  return { ...TERM_PALETTE[theme] };
}

/**
 * 终端内查找的高亮配色。
 *
 * xterm 的装饰色只接受 #RRGGBB（不能用 CSS 变量），所以跟着主题深浅分两套：
 * 深色底用暗金色，浅色底用亮黄，保证被高亮的文字仍然读得清。
 */
export function findDecorations(theme: ThemeId): ISearchDecorationOptions {
  const light = THEMES.find((item) => item.id === theme)?.scheme === "light";
  return light
    ? {
        matchBackground: "#ffe08a",
        matchBorder: "#e0a800",
        matchOverviewRuler: "#e0a800",
        activeMatchBackground: "#ffb020",
        activeMatchBorder: "#b46a00",
        activeMatchColorOverviewRuler: "#b46a00",
      }
    : {
        matchBackground: "#4a3c12",
        matchBorder: "#8a6a10",
        matchOverviewRuler: "#8a6a10",
        activeMatchBackground: "#8a6a10",
        activeMatchBorder: "#d9a520",
        activeMatchColorOverviewRuler: "#d9a520",
      };
}

export function themeMeta(choice: ThemeChoice): ThemeMeta {
  return THEMES.find((t) => t.id === choice) ?? THEMES[0];
}

/** 监听系统深浅色变化（仅在「跟随系统」时有意义）。 */
export function watchSystemTheme(onChange: () => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return () => undefined;
  }
  const query = window.matchMedia("(prefers-color-scheme: light)");
  const listener = () => onChange();
  query.addEventListener("change", listener);
  return () => query.removeEventListener("change", listener);
}
