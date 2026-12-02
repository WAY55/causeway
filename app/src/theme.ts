/**
 * 主题系统。
 *
 * 颜色只在一处定义：CSS 里每个主题用 `[data-theme="..."]` 覆盖一套设计令牌，
 * 终端配色（xterm 不能读 CSS 变量）在这里以同样的取值单独维护，
 * 两者通过 `THEMES` 的元数据对齐，切换主题时同时更新 `<html data-theme>`
 * 与已存在的 xterm 实例，不会出现「界面变亮、终端还黑着」的割裂。
 *
 * 终端的 16–255 号色（`ls --color`、htop、bat 之类会用到）不写死，
 * 而是按会话声明的 TERM 决定档位、按主题底色现场算出对比度安全的色板，
 * 见下面「终端颜色能力」一节。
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

/* ------------------------------------------------------------------ *
 * 终端颜色能力
 *
 * 「终端类型」指后端申请 pty 时声明的 TERM（`src-tauri/src/ssh/svc.rs` 的
 * `PTY_TERM`，随 SessionInfo 回传）。它决定远端程序用哪一档颜色编码输出，
 * 也就决定了我们该准备哪一套色板：
 *
 *   truecolor / 256  → 主题 16 色 + 16–255 扩展色板（逐色校正对比度）
 *   基础 16 色族      → 只用主题的 16 色板，不上扩展
 *   未知 / dumb      → 安全默认配色（不跟随装饰主题，深浅各一套）
 *
 * 检测只解析 TERM 字符串，不探测远端：TERM 是唯一可信输入，
 * 拿不到就按本应用自己声明的默认值走，不去猜「大概是 256 色」。
 * ------------------------------------------------------------------ */

export type ColorDepth = "truecolor" | "256" | "16" | "mono";

export type TerminalFamily =
  | "xterm"
  | "screen"
  | "tmux"
  | "rxvt"
  | "vt"
  | "linux"
  | "ansi"
  | "dumb"
  | "unknown";

export interface TerminalProfile {
  /** 原始 TERM（已小写）；空串表示后端没给，已按默认值解析 */
  term: string;
  family: TerminalFamily;
  /** 远端程序会使用的颜色档位 */
  depth: ColorDepth;
  /** 是否给 xterm 装上 16–255 的扩展色板 */
  extended: boolean;
  /** 未知或无色彩终端：改用安全默认配色 */
  safe: boolean;
}

/** 必须与 `src-tauri/src/ssh/svc.rs` 的 `PTY_TERM` 一致，改一边就要改另一边。 */
export const DEFAULT_TERM = "xterm-256color";

/** 现代终端即使 TERM 不带 256 后缀也默认支持 256 色（`xterm-kitty` 这类也算） */
const MODERN_TERM = /^(xterm-)?(kitty|alacritty|wezterm|foot|contour|ghostty|rio|iterm2?|vscode)/;

/** 真彩色终端：`xterm-direct`、`xterm-24bit` 之类 */
const TRUECOLOR_TERM = /(^|-)(direct|truecolor|24bit)$/;

/** 已知终端族。匹配不到的名字一律按「未知」处理，走安全默认配色。 */
const KNOWN_FAMILIES: Array<[RegExp, TerminalFamily]> = [
  [/^(xterm|kitty|alacritty|wezterm|foot|contour|ghostty|rio|iterm|vscode)/, "xterm"],
  [/^(putty|cygwin|gnome|konsole|vte|st)(-|$)/, "xterm"],
  [/^screen/, "screen"],
  [/^tmux/, "tmux"],
  [/^rxvt/, "rxvt"],
  [/^vt\d*/, "vt"],
  [/^linux/, "linux"],
  [/^ansi/, "ansi"],
];

/** 把 TERM 解析成配色档位。空值按本应用的默认 TERM 解析。 */
export function detectTerminal(raw?: string | null): TerminalProfile {
  const term = (raw ?? "").trim().toLowerCase();
  if (!term) return detectTerminal(DEFAULT_TERM);

  if (term === "dumb" || term === "unknown") {
    // 远端明确表示「别上色」，我们只留一套中性配色兜底
    return {
      term,
      family: term === "dumb" ? "dumb" : "unknown",
      depth: "mono",
      extended: false,
      safe: true,
    };
  }

  const family = familyOf(term);
  if (TRUECOLOR_TERM.test(term)) {
    return { term, family, depth: "truecolor", extended: true, safe: false };
  }
  if (term.includes("256") || MODERN_TERM.test(term)) {
    return { term, family, depth: "256", extended: true, safe: false };
  }
  if (family !== "unknown") {
    return { term, family, depth: "16", extended: false, safe: false };
  }
  // 认不出来的终端：不敢假定它支持扩展色，降级 + 安全配色
  return { term, family: "unknown", depth: "16", extended: false, safe: true };
}

function familyOf(term: string): TerminalFamily {
  for (const [pattern, family] of KNOWN_FAMILIES) {
    if (pattern.test(term)) return family;
  }
  return "unknown";
}

/* ------------------------------------------------------------------ *
 * 颜色运算：只为扩展色板服务
 * ------------------------------------------------------------------ */

type Rgb = [number, number, number];

/**
 * 扩展色板的最低对比度。
 *
 * 3:1 是 WCAG 对大字与 UI 元素的阈值：再高会把 256 色的层次全部压平，
 * 再低则深色底上的深蓝、浅色底上的亮黄会糊成一片。
 */
const EXT_MIN_CONTRAST = 3;

/** xterm 256 色的 6×6×6 立方电平 */
const CUBE_STEPS = [0, 95, 135, 175, 215, 255];

function parseHex(hex: string): Rgb {
  const value = Number.parseInt(hex.replace("#", "").slice(0, 6), 16);
  return [(value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff];
}

function toHex([r, g, b]: Rgb): string {
  const part = (channel: number) =>
    Math.round(Math.min(255, Math.max(0, channel)))
      .toString(16)
      .padStart(2, "0");
  return `#${part(r)}${part(g)}${part(b)}`;
}

function channelLuminance(channel: number): number {
  const s = channel / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

function luminance([r, g, b]: Rgb): number {
  return 0.2126 * channelLuminance(r) + 0.7152 * channelLuminance(g) + 0.0722 * channelLuminance(b);
}

function contrastRatio(a: Rgb, b: Rgb): number {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/**
 * 把颜色朝白色（深色底）或黑色（浅色底）方向混合，直到与背景达到 `minRatio`。
 *
 * 逐通道线性插值时亮度是单调的，所以用二分找「刚好够用」的比例：
 * 既不牺牲色相方向，也不会把原本能看清的颜色一起洗淡。
 * 够用的颜色原样返回，扩展色板的主体因此保持 xterm 的标准取值。
 */
function fitContrast(hex: string, background: Rgb, minRatio: number): string {
  const rgb = parseHex(hex);
  if (contrastRatio(rgb, background) >= minRatio) return hex;

  const up = luminance(background) < 0.35;
  const target: Rgb = up ? [255, 255, 255] : [0, 0, 0];
  const blend = (amount: number): Rgb => [
    rgb[0] + (target[0] - rgb[0]) * amount,
    rgb[1] + (target[1] - rgb[1]) * amount,
    rgb[2] + (target[2] - rgb[2]) * amount,
  ];

  let lo = 0;
  let hi = 1;
  for (let step = 0; step < 16; step += 1) {
    const mid = (lo + hi) / 2;
    if (contrastRatio(blend(mid), background) >= minRatio) hi = mid;
    else lo = mid;
  }

  // 取整方向必须和混合方向一致：向上的取上整、向下的取下整，
  // 否则四舍五入可能把刚好达标的颜色再拉回阈值以下。
  const final = blend(hi).map((channel) =>
    up ? Math.ceil(channel) : Math.floor(channel),
  ) as Rgb;
  return toHex(final);
}

/** 标准 xterm 256 色的第 `index` 号（16–255）。16 号单独按主题的基础黑处理。 */
function cubeColor(index: number): string {
  if (index >= 232) {
    const level = 8 + (index - 232) * 10;
    return toHex([level, level, level]);
  }
  const offset = index - 16;
  return toHex([
    CUBE_STEPS[Math.floor(offset / 36)],
    CUBE_STEPS[Math.floor((offset % 36) / 6)],
    CUBE_STEPS[offset % 6],
  ]);
}

const extendedCache = new Map<ThemeId, string[]>();

/**
 * 16–255 的 240 色扩展板。
 *
 * 不能直接照抄 xterm 默认值：那套颜色是按「纯黑底 + 纯色」定的，
 * 深色主题里 `#000000` / `#00005f` 和底色几乎重合，浅色主题里
 * `#ffffff` / `#ffff00` 直接糊在白底上。这里按主题底色逐色校正对比度，
 * 让 256 色的程序在两深两浅四套主题里都能读。
 *
 * 16 号（扩展黑）跟随主题的基础黑，而不是硬拉高对比度：拿它当背景的 TUI
 * （htop 面板之类）不会突然多出一块灰，同时 `\e[38;5;16m` 也还看得见。
 */
function extendedPalette(theme: ThemeId): string[] {
  const cached = extendedCache.get(theme);
  if (cached) return cached;

  const palette = TERM_PALETTE[theme];
  const background = parseHex(palette.background ?? "#000000");
  const colors: string[] = [palette.black ?? "#000000"];
  for (let index = 17; index < 256; index += 1) {
    colors.push(fitContrast(cubeColor(index), background, EXT_MIN_CONTRAST));
  }
  // 同一份数组会被多个 xterm 实例共享，冻住防止谁顺手改坏缓存
  Object.freeze(colors);
  extendedCache.set(theme, colors);
  return colors;
}

/**
 * 安全默认配色：TERM 认不出来（或明确是 dumb）时用。
 *
 * 取值是 Tango 配色的深浅两版，长期在各种底色上验证过；不跟随主题的装饰色，
 * 只按主题深浅挑一套，目标是「至少不出错」而不是「好看」。
 */
const SAFE_ANSI: Record<"dark" | "light", ITheme> = {
  dark: {
    black: "#2e3436",
    red: "#cc0000",
    green: "#4e9a06",
    yellow: "#c4a000",
    blue: "#3465a4",
    magenta: "#8b5a92",
    cyan: "#06989a",
    white: "#d3d7cf",
    brightBlack: "#6b6f68",
    brightRed: "#ef2929",
    brightGreen: "#8ae234",
    brightYellow: "#fce94f",
    brightBlue: "#729fcf",
    brightMagenta: "#d0a0d8",
    brightCyan: "#34e2e2",
    brightWhite: "#eeeeec",
  },
  light: {
    black: "#1b1f23",
    red: "#a40000",
    green: "#3f7f00",
    yellow: "#8f5902",
    blue: "#204a87",
    magenta: "#5c3566",
    cyan: "#0b6c74",
    white: "#6b7280",
    brightBlack: "#4a5560",
    brightRed: "#cc0000",
    brightGreen: "#2d6a00",
    brightYellow: "#7a4d00",
    brightBlue: "#1b3f73",
    brightMagenta: "#7a4a86",
    brightCyan: "#075b63",
    brightWhite: "#4b5563",
  },
};

function isLightTheme(theme: ThemeId): boolean {
  return THEMES.find((item) => item.id === theme)?.scheme === "light";
}

export const DEFAULT_PROFILE: TerminalProfile = detectTerminal(DEFAULT_TERM);

/**
 * 生成某个主题下、某个终端档位可用的 xterm 配色。
 *
 * - 有扩展能力（truecolor / 256）：16 色板 + 240 色扩展板
 * - 只有基础 16 色：只给主题色板，**不**设置 `extendedAnsi`，
 *   让 xterm 用自己的默认值，避免我们替一个用不到扩展色的终端做决定
 * - 未知终端：跟主题底色/前景保持一致（界面不割裂），但 ANSI 换成安全配色
 */
export function terminalTheme(theme: ThemeId, profile: TerminalProfile = DEFAULT_PROFILE): ITheme {
  const base: ITheme = { ...TERM_PALETTE[theme] };
  if (profile.safe) {
    return { ...base, ...SAFE_ANSI[isLightTheme(theme) ? "light" : "dark"] };
  }
  if (!profile.extended) return base;
  return { ...base, extendedAnsi: extendedPalette(theme) };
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
