/**
 * 快捷键表、解析匹配与录制。
 *
 * 这里只负责「组合键 ↔ 键盘事件」的纯逻辑与完整动作清单；当前绑定值由
 * `prefs.ts` 的 `shortcuts` 覆盖表提供，动作执行留在各自的入口（main / sessions / 视图）。
 *
 * 参数约定：
 *   Ctrl 表示主修饰键（Windows/Linux 的 Ctrl，macOS 的 Cmd），匹配时两者等价；
 *   终端里「纯 Ctrl+字母」不拦截，原样交给远端 shell / readline —— 这是输入的一部分。
 *   因此需要终端内可用的动作（`terminal.find`、所有终端动作、加锁）拒绝绑定这种组合。
 */

export type ShortcutScope = "global" | "terminal" | "context";
export type ShortcutGroup = "global" | "panes" | "terminal" | "tool";

export type ShortcutId =
  | "palette.open"
  | "session.new"
  | "tab.next"
  | "tab.prev"
  | "tab.close"
  | "lock.now"
  | "split.row"
  | "split.column"
  | "pane.hosts"
  | "pane.history"
  | "pane.snippets"
  | "pane.files"
  | "font.zoomIn"
  | "font.zoomOut"
  | "font.reset"
  | "terminal.find"
  | "term.copy"
  | "term.paste"
  | "term.pasteSelection"
  | "term.selectAll"
  | "term.clearScreen"
  | "term.prevCommand"
  | "term.nextCommand"
  | "term.acceptCompletion"
  | "term.acceptCompletionAlt"
  | "command.run";

export interface ShortcutDef {
  id: ShortcutId;
  group: ShortcutGroup;
  label: string;
  desc: string;
  /** 规范化写法：Ctrl/Shift/Alt 顺序固定，字母大写，特殊键用完整名称（交付展示时再转符号） */
  defaultCombo: string;
  scope: ShortcutScope;
  /** 终端内必须可用：拒绝绑定纯 Ctrl+字母（否则会被让给远端，绑了也不生效） */
  terminalFriendly?: boolean;
}

export const SHORTCUT_GROUP_ORDER: Array<{ id: ShortcutGroup; title: string; hint: string }> = [
  {
    id: "global",
    title: "会话与导航",
    hint: "全局生效；终端聚焦时，纯 Ctrl+字母 会交给远端输入，其余组合照常触发",
  },
  {
    id: "panes",
    title: "窗格、布局与字号",
    hint: "显示 / 隐藏窗格、分屏和终端字号缩放",
  },
  {
    id: "terminal",
    title: "终端",
    hint: "焦点在终端内时生效；纯 Ctrl+字母 属于远端输入，不可占用",
  },
  {
    id: "tool",
    title: "工具页",
    hint: "只在对应工具页的输入框里生效",
  },
];

export const SHORTCUT_DEFS: readonly ShortcutDef[] = [
  {
    id: "palette.open",
    group: "global",
    label: "命令面板",
    desc: "搜索标签、主机、历史命令、常用命令；终端聚焦时默认 Ctrl+K 仍让给远端",
    defaultCombo: "Ctrl+K",
    scope: "global",
  },
  {
    id: "session.new",
    group: "global",
    label: "新建会话",
    desc: "打开主机选择器，新建一条 SSH 会话",
    defaultCombo: "Ctrl+Shift+T",
    scope: "global",
    terminalFriendly: true,
  },
  {
    id: "tab.next",
    group: "global",
    label: "下一个标签",
    desc: "在已打开的标签之间循环切换",
    defaultCombo: "Ctrl+Tab",
    scope: "global",
    terminalFriendly: true,
  },
  {
    id: "tab.prev",
    group: "global",
    label: "上一个标签",
    desc: "反向循环切换标签",
    defaultCombo: "Ctrl+Shift+Tab",
    scope: "global",
    terminalFriendly: true,
  },
  {
    id: "tab.close",
    group: "global",
    label: "关闭当前标签 / 分屏",
    desc: "标签内分屏时关闭当前分屏，否则关闭当前标签",
    defaultCombo: "Ctrl+Shift+W",
    scope: "global",
    terminalFriendly: true,
  },
  {
    id: "lock.now",
    group: "global",
    label: "立即加锁",
    desc: "软件锁启用后立即锁屏；空绑定表示不设置快捷键",
    defaultCombo: "Ctrl+Alt+L",
    scope: "global",
    terminalFriendly: true,
  },
  {
    id: "split.row",
    group: "panes",
    label: "左右分屏",
    desc: "把当前会话分成左右两屏",
    defaultCombo: "Ctrl+Shift+D",
    scope: "global",
    terminalFriendly: true,
  },
  {
    id: "split.column",
    group: "panes",
    label: "上下分屏",
    desc: "把当前会话分成上下两屏",
    defaultCombo: "Ctrl+Shift+E",
    scope: "global",
    terminalFriendly: true,
  },
  {
    id: "pane.hosts",
    group: "panes",
    label: "主机窗格",
    desc: "显示 / 隐藏主机窗格",
    defaultCombo: "Ctrl+Shift+B",
    scope: "global",
    terminalFriendly: true,
  },
  {
    id: "pane.history",
    group: "panes",
    label: "历史命令窗格",
    desc: "显示 / 隐藏历史命令窗格",
    defaultCombo: "Ctrl+Shift+J",
    scope: "global",
    terminalFriendly: true,
  },
  {
    id: "pane.snippets",
    group: "panes",
    label: "常用命令窗格",
    desc: "显示 / 隐藏常用命令窗格",
    defaultCombo: "Ctrl+Shift+K",
    scope: "global",
    terminalFriendly: true,
  },
  {
    id: "pane.files",
    group: "panes",
    label: "文件管理窗格",
    desc: "显示 / 隐藏文件管理窗格",
    defaultCombo: "Ctrl+Shift+M",
    scope: "global",
    terminalFriendly: true,
  },
  {
    id: "font.zoomIn",
    group: "panes",
    label: "放大终端字号",
    desc: "所有终端一起放大 1px（9–24px）",
    defaultCombo: "Ctrl+=",
    scope: "global",
    terminalFriendly: true,
  },
  {
    id: "font.zoomOut",
    group: "panes",
    label: "缩小终端字号",
    desc: "所有终端一起缩小 1px（9–24px）",
    defaultCombo: "Ctrl+-",
    scope: "global",
    terminalFriendly: true,
  },
  {
    id: "font.reset",
    group: "panes",
    label: "复位终端字号",
    desc: "终端字号恢复为默认 13px",
    defaultCombo: "Ctrl+0",
    scope: "global",
    terminalFriendly: true,
  },
  {
    id: "terminal.find",
    group: "terminal",
    label: "终端内查找",
    desc: "打开底部查找条，高亮全部命中；不再占用 Ctrl+F，避免抢走 shell / readline 的输入",
    defaultCombo: "Ctrl+Shift+F",
    scope: "global",
    terminalFriendly: true,
  },
  {
    id: "term.copy",
    group: "terminal",
    label: "复制选区",
    desc: "把当前选中的终端文本复制到系统剪贴板",
    defaultCombo: "Shift+Delete",
    scope: "terminal",
  },
  {
    id: "term.paste",
    group: "terminal",
    label: "粘贴",
    desc: "把系统剪贴板内容粘贴到终端（多行会先确认）",
    defaultCombo: "Shift+Insert",
    scope: "terminal",
  },
  {
    id: "term.pasteSelection",
    group: "terminal",
    label: "粘贴选中的文本",
    desc: "把当前选区再写回终端（等价 X11 中键粘贴）",
    defaultCombo: "Ctrl+Shift+X",
    scope: "terminal",
  },
  {
    id: "term.selectAll",
    group: "terminal",
    label: "全选",
    desc: "选中当前终端缓冲区的全部内容",
    defaultCombo: "Ctrl+Shift+A",
    scope: "terminal",
  },
  {
    id: "term.clearScreen",
    group: "terminal",
    label: "清屏",
    desc: "把当前输入行顶到首行，不删除回滚内容；全屏程序（vim / less）里不接管",
    defaultCombo: "Ctrl+Shift+L",
    scope: "terminal",
  },
  {
    id: "term.prevCommand",
    group: "terminal",
    label: "转到上一个命令",
    desc: "滚动到上一条命令所在行并选中",
    defaultCombo: "Ctrl+Shift+ArrowLeft",
    scope: "terminal",
  },
  {
    id: "term.nextCommand",
    group: "terminal",
    label: "转到下一个命令",
    desc: "滚动到下一条命令所在行并选中",
    defaultCombo: "Ctrl+Shift+ArrowRight",
    scope: "terminal",
  },
  {
    id: "term.acceptCompletion",
    group: "terminal",
    label: "填入历史补全",
    desc: "把历史补全当前高亮项填入输入行（没展开时按当前输入现算）",
    defaultCombo: "Alt+Enter",
    scope: "terminal",
  },
  {
    id: "term.acceptCompletionAlt",
    group: "terminal",
    label: "填入历史补全（备用键）",
    desc: "与「填入历史补全」相同，默认保留 Alt+→ 习惯",
    defaultCombo: "Alt+ArrowRight",
    scope: "terminal",
  },
  {
    id: "command.run",
    group: "tool",
    label: "执行命令页命令",
    desc: "在「工具 → 执行命令」的输入框里运行当前命令",
    defaultCombo: "Ctrl+Enter",
    scope: "context",
  },
];

/** 历史补全列表 / 查找条等上下文按键：属于输入框与列表交互，不开放重绑 */
export const FIXED_SHORTCUTS: ReadonlyArray<{ keys: string; desc: string }> = [
  { keys: "Esc", desc: "关闭菜单 / 弹层 / 查找条，取消快捷键录制" },
  { keys: "Enter", desc: "确认输入框、查找下一个；命令面板执行当前项" },
  { keys: "Shift+Enter", desc: "查找上一个" },
  { keys: "↑ / ↓", desc: "命令面板、历史补全列表里移动选中项" },
  { keys: "Alt+1…9", desc: "历史补全展开时直接填入第 N 项" },
  { keys: "Ctrl+S", desc: "设置页 / 文件编辑器里保存当前内容" },
  { keys: "Backspace", desc: "黑名单输入框为空时删除最后一条" },
];

export const SHORTCUT_BY_ID: ReadonlyMap<ShortcutId, ShortcutDef> = new Map(
  SHORTCUT_DEFS.map((def) => [def.id, def]),
);

export function shortcutDef(id: ShortcutId): ShortcutDef {
  const def = SHORTCUT_BY_ID.get(id);
  if (!def) throw new Error(`unknown shortcut: ${id}`);
  return def;
}

/* ------------------------------------------------------------------ 组合键解析 */

export interface ParsedCombo {
  ctrl: boolean;
  shift: boolean;
  alt: boolean;
  key: string;
}

const MODIFIER_KEYS = new Set(["Control", "Shift", "Alt", "Meta", "AltGraph", "OS"]);
const F_KEYS = /^F([1-9]|1[0-2])$/;
const PUNCTUATION = new Set(["=", "-", "[", "]", "\\", ";", "'", ",", ".", "/", "`"]);
const SHIFT_ONLY_KEYS = new Set([
  "Delete",
  "Insert",
  "ArrowLeft",
  "ArrowRight",
  "ArrowUp",
  "ArrowDown",
  "Tab",
  "Home",
  "End",
  "PageUp",
  "PageDown",
]);

const KEY_ALIASES: Record<string, string> = {
  del: "Delete",
  delete: "Delete",
  ins: "Insert",
  insert: "Insert",
  left: "ArrowLeft",
  arrowleft: "ArrowLeft",
  right: "ArrowRight",
  arrowright: "ArrowRight",
  up: "ArrowUp",
  arrowup: "ArrowUp",
  down: "ArrowDown",
  arrowdown: "ArrowDown",
  esc: "Escape",
  escape: "Escape",
  return: "Enter",
  enter: "Enter",
  space: "Space",
  spacebar: "Space",
  tab: "Tab",
  backspace: "Backspace",
  home: "Home",
  end: "End",
  pgup: "PageUp",
  pageup: "PageUp",
  pgdn: "PageDown",
  pagedown: "PageDown",
};

const CODE_KEYS: Record<string, string> = {
  Equal: "=",
  Minus: "-",
  BracketLeft: "[",
  BracketRight: "]",
  Backslash: "\\",
  Semicolon: ";",
  Quote: "'",
  Comma: ",",
  Period: ".",
  Slash: "/",
  Backquote: "`",
  Space: "Space",
  Tab: "Tab",
  Enter: "Enter",
  NumpadEnter: "Enter",
  Escape: "Escape",
  Backspace: "Backspace",
  Delete: "Delete",
  Insert: "Insert",
  Home: "Home",
  End: "End",
  PageUp: "PageUp",
  PageDown: "PageDown",
  ArrowLeft: "ArrowLeft",
  ArrowRight: "ArrowRight",
  ArrowUp: "ArrowUp",
  ArrowDown: "ArrowDown",
  NumpadAdd: "=",
  NumpadSubtract: "-",
  NumpadMultiply: "*",
  NumpadDivide: "/",
  NumpadDecimal: ".",
};

const DISPLAY_KEYS: Record<string, string> = {
  ArrowLeft: "←",
  ArrowRight: "→",
  ArrowUp: "↑",
  ArrowDown: "↓",
  Delete: "Del",
  Insert: "Ins",
  Escape: "Esc",
  PageUp: "PgUp",
  PageDown: "PgDn",
};

function canonicalKeyToken(raw: string): string | null {
  if (!raw) return null;
  const alias = KEY_ALIASES[raw.toLowerCase()];
  if (alias) return alias;
  if (/^[a-zA-Z]$/.test(raw)) return raw.toUpperCase();
  if (/^[0-9]$/.test(raw)) return raw;
  if (PUNCTUATION.has(raw)) return raw;
  const upper = raw.toUpperCase();
  if (F_KEYS.test(upper)) return upper;
  return null;
}

/** 键盘事件 → 规范化键名（优先按物理键位，Shift+数字/标点不改变主键身份） */
function keyTokenFromEvent(event: KeyboardEvent): string | null {
  const code = event.code || "";
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  if (/^Numpad[0-9]$/.test(code)) return code.slice(6);
  if (F_KEYS.test(code)) return code;
  const mapped = CODE_KEYS[code];
  if (mapped) return mapped;

  const key = event.key;
  if (MODIFIER_KEYS.has(key)) return null;
  if (/^[a-zA-Z]$/.test(key)) return key.toUpperCase();
  if (/^[0-9]$/.test(key)) return key;
  if (key === "+") return "=";
  if (key === "_") return "-";
  if (PUNCTUATION.has(key)) return key;
  return canonicalKeyToken(key);
}

function isAllowedParsed(parsed: ParsedCombo): boolean {
  if (parsed.key === "Escape") return false;
  if (parsed.ctrl || parsed.alt) return true;
  if (parsed.shift && SHIFT_ONLY_KEYS.has(parsed.key)) return true;
  return F_KEYS.test(parsed.key);
}

function formatParsed(parsed: ParsedCombo): string {
  const mods: string[] = [];
  if (parsed.ctrl) mods.push("Ctrl");
  if (parsed.shift) mods.push("Shift");
  if (parsed.alt) mods.push("Alt");
  return [...mods, parsed.key].join("+");
}

/** 解析 `Ctrl+Shift+←` / `Shift+Delete` 这类写法；非法组合返回 null */
export function parseCombo(text: string): ParsedCombo | null {
  const parts = text
    .split("+")
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length < 2) return null;

  const parsed: ParsedCombo = { ctrl: false, shift: false, alt: false, key: "" };
  for (const part of parts.slice(0, -1)) {
    switch (part.toLowerCase()) {
      case "ctrl":
      case "control":
      case "meta":
      case "cmd":
      case "command":
      case "win":
      case "super":
        parsed.ctrl = true;
        break;
      case "shift":
        parsed.shift = true;
        break;
      case "alt":
      case "option":
        parsed.alt = true;
        break;
      default:
        return null;
    }
  }
  const key = canonicalKeyToken(parts[parts.length - 1]);
  if (!key) return null;
  parsed.key = key;
  return parsed;
}

/** 规范化绑定写法；不合法或规则不允许时返回 null */
export function normalizeCombo(raw: string): string | null {
  const parsed = parseCombo(raw);
  if (!parsed || !isAllowedParsed(parsed)) return null;
  return formatParsed(parsed);
}

/** 展示用写法：修饰键 + 符号化按键（←、Del、Ins 等） */
export function displayCombo(raw: string): string {
  const parsed = parseCombo(raw);
  if (!parsed) return raw;
  const mods: string[] = [];
  if (parsed.ctrl) mods.push("Ctrl");
  if (parsed.shift) mods.push("Shift");
  if (parsed.alt) mods.push("Alt");
  return [...mods, DISPLAY_KEYS[parsed.key] ?? parsed.key].join("+");
}

/** 键盘事件 → 规范化组合；不是合法的可绑定组合时返回 null */
export function comboFromEvent(event: KeyboardEvent): string | null {
  if (MODIFIER_KEYS.has(event.key)) return null;
  const key = keyTokenFromEvent(event);
  if (!key) return null;
  const shift = key === "=" || key === "-" ? false : event.shiftKey;
  const parsed: ParsedCombo = {
    ctrl: event.ctrlKey || event.metaKey,
    shift,
    alt: event.altKey,
    key,
  };
  if (!isAllowedParsed(parsed)) return null;
  return formatParsed(parsed);
}

/** 当前事件是否与某个绑定一致 */
export function matchesBinding(event: KeyboardEvent, binding: string): boolean {
  const parsed = parseCombo(binding);
  if (!parsed || !isAllowedParsed(parsed)) return false;
  const key = keyTokenFromEvent(event);
  if (!key || key !== parsed.key) return false;
  if ((event.ctrlKey || event.metaKey) !== parsed.ctrl) return false;
  if (event.altKey !== parsed.alt) return false;
  // 兼容旧习惯：Ctrl++ / Ctrl+_ 与 Ctrl+= / Ctrl+- 视为同一绑定
  if (parsed.key !== "=" && parsed.key !== "-" && event.shiftKey !== parsed.shift) return false;
  return true;
}

/**
 * 终端里纯 Ctrl+字母 属于远端输入（readline / 程序快捷键），必须放行。
 * 只认物理 Ctrl：macOS 的 Cmd 不是终端输入，仍应照常触发应用快捷键。
 */
export function isTerminalPassthrough(event: KeyboardEvent): boolean {
  if (!event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return false;
  const key = keyTokenFromEvent(event);
  return Boolean(key && /^[A-Z]$/.test(key));
}

export type ShortcutBindingLookup = (id: ShortcutId) => string;

/** 按作用域匹配出当前按键对应的动作（未命中返回 null） */
export function matchShortcut(
  event: KeyboardEvent,
  scope: ShortcutScope,
  bindingOf: ShortcutBindingLookup,
): ShortcutId | null {
  for (const def of SHORTCUT_DEFS) {
    if (def.scope !== scope) continue;
    const binding = bindingOf(def.id);
    if (binding && matchesBinding(event, binding)) return def.id;
  }
  return null;
}

/* ------------------------------------------------------------------ 校验 / 录制 */

/** 预持久化映射：只保留已知动作，非法键名/组合丢弃（空串保留 = 禁用该快捷键） */
export function normalizeShortcutOverrides(value: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return out;
  for (const [id, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!SHORTCUT_BY_ID.has(id as ShortcutId) || typeof raw !== "string") continue;
    if (raw.trim() === "") {
      out[id] = "";
      continue;
    }
    const normalized = normalizeCombo(raw);
    if (normalized) out[id] = normalized;
  }
  return out;
}

/** 录制前校验：终端保留组合、与其它动作冲突都给出提示；合法返回 null */
export function validateShortcutChange(
  id: ShortcutId,
  combo: string,
  bindingOf: ShortcutBindingLookup,
): string | null {
  const def = SHORTCUT_BY_ID.get(id);
  if (!def) return "未知的快捷键动作";
  const normalized = normalizeCombo(combo);
  if (!normalized) return "这个按键组合不能用作快捷键";
  const parsed = parseCombo(normalized)!;
  const primaryLetter = parsed.ctrl && !parsed.alt && !parsed.shift && /^[A-Z]$/.test(parsed.key);
  if ((def.scope === "terminal" || def.terminalFriendly) && primaryLetter) {
    return "终端里 Ctrl+字母 会直接交给远端输入，请改用带 Shift 或 Alt 的组合";
  }
  for (const other of SHORTCUT_DEFS) {
    if (other.id === id) continue;
    const binding = bindingOf(other.id);
    if (!binding) continue;
    const otherNorm = normalizeCombo(binding) ?? binding;
    if (otherNorm === normalized) return `「${displayCombo(normalized)}」已被「${other.label}」占用`;
  }
  return null;
}

export interface CaptureShortcutOptions {
  /** 不合法时返回错误文案；录制不结束，用户可继续换一个组合 */
  validate?: (combo: string) => string | null;
  onInvalid?: (message: string) => void;
}

let capturing = false;

/** 是否正在录制快捷键：外壳的全局处理器必须整段让路 */
export function isCapturingShortcut(): boolean {
  return capturing;
}

/**
 * 录制快捷键：返回 Promise，`Esc` 或点别处取消（resolve null）。
 * 录制期间捕获阶段拦下所有按键，避免先触发原动作。
 */
export function captureShortcut(options: CaptureShortcutOptions = {}): Promise<string | null> {
  if (capturing) return Promise.resolve(null);
  capturing = true;
  return new Promise((resolve) => {
    const done = (value: string | null) => {
      capturing = false;
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("blur", onBlur);
      resolve(value);
    };
    const onKey = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat) return;
      if (event.key === "Escape") {
        done(null);
        return;
      }
      if (MODIFIER_KEYS.has(event.key)) return;
      const combo = comboFromEvent(event);
      if (!combo) return;
      const error = options.validate?.(combo) ?? null;
      if (error) {
        options.onInvalid?.(error);
        return;
      }
      done(combo);
    };
    const onDown = (event: PointerEvent) => {
      // 点录制按钮本身不算「点别处」（否则按下的瞬间就取消了）
      if (event.target instanceof Element && event.target.closest("[data-shortcut-capture]")) return;
      done(null);
    };
    const onBlur = () => done(null);
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("pointerdown", onDown, true);
    window.addEventListener("blur", onBlur);
  });
}
