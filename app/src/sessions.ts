/**
 * 多会话终端池。
 *
 * 核心取舍：每个 SSH 会话配一个独立的 xterm 实例，**常驻内存不销毁**。
 * 切标签只是切换 CSS 显隐 + 重新 fit，所以后台会话仍在持续接收输出，
 * 切回来能看到中间发生的一切（滚动缓冲最多 1 万行）。
 * 后端每个会话是独立线程 + 独立 SSH 连接，因此多个会话是真正并行的：
 * 一个会话卡住（例如跑长任务）不会影响其它会话的输入输出。
 */

import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { Terminal, type IDecoration, type IMarker } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";

import {
  api,
  base64ToBytes,
  bytesToBase64,
  onSessionGone,
  onSessionStatus,
  onSshClosed,
  onSshData,
  type Host,
  type SessionInfo,
  type SessionStatus,
} from "./api";
import { clearPainted, findMatches, paintHighlights } from "./highlight-paint";
import { LineTracker } from "./line-tracker";
import { getPrefs, onPrefsChange, shortcutBinding } from "./prefs";
import { isTerminalPassthrough, matchShortcut } from "./shortcuts";
import { getHistory, pushHistory } from "./stores/history";
import { addHighlight, type AddResult } from "./stores/highlights";
import { detectTerminal, resolveTheme, terminalTheme, type TerminalProfile } from "./theme";
import { dialog, errorText, escapeHtml, toast } from "./ui";
import { ZmodemChannel } from "./zmodem";

const FONT_FAMILY = 'ui-monospace, "Cascadia Code", "JetBrains Mono", Consolas, "Courier New", monospace';

/** 选区快照：起始列、缓冲行与按单元格计的长度 */
interface SelectionSnapshot {
  col: number;
  row: number;
  length: number;
}

interface TermEntry {
  id: string;
  el: HTMLDivElement;
  term: Terminal;
  fit: FitAddon;
  search: SearchAddon;
  tracker: LineTracker;
  /** 后端协商到的终端类型决定的配色档位，连上之后以 SessionInfo.term 为准 */
  profile: TerminalProfile;
  /** rz / sz 的 ZMODEM 桥接：所有输出都要先经过它再上屏 */
  zmodem: ZmodemChannel;
  /** 断开提示只写一次 */
  notified: boolean;
  /**
   * 正在回放历史输出（从独立窗口收编 / adopt 时）。
   * 这期间实时数据先存进 `pending`，等历史写上去以后再按到达顺序补上，
   * 否则「后到的历史」会盖在「先到的实时输出」后面。
   */
  replaying: boolean;
  pending: Uint8Array[];
  /**
   * 已执行命令所在的行。用 marker 而不是行号：输出会把内容往下推、
   * 回滚被裁掉时 marker 会自动失效，「转到上一个命令」不需要跟着重算。
   */
  commandMarks: IMarker[];
  /** 「转到上/下一个命令」的游标；null = 跟着当前屏幕位置走 */
  commandCursor: number | null;
  /** 高亮装饰：重画前整批释放（marker 也一起释放，别让它们挂在缓冲区上） */
  painted: IDecoration[];
  /** 高亮重画的去抖定时器 */
  paintTimer: number;
  /** 历史命令模糊补全的上拉框状态；null = 未展开 */
  complete: CompletionState | null;
  /** 上拉框 DOM（挂在 .term-item 里，随终端一起隐藏） */
  completeEl: HTMLDivElement | null;
}

/** 一条模糊匹配结果（只记当前主机历史里的单行命令） */
interface CompletionItem {
  command: string;
  positions: number[];
  score: number;
  order: number;
}

interface CompletionState {
  items: CompletionItem[];
  /** 当前高亮下标；-1 表示还没用方向键选过 */
  index: number;
  query: string;
}

type Listener = () => void;

function newId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** 记住多少条「命令所在行」用于上下跳转：再多也没人会翻那么远 */
const COMMAND_MARK_LIMIT = 200;
/** 高亮重画的去抖：输出刷屏时不能每个 chunk 都全量扫一遍缓冲区 */
const PAINT_DEBOUNCE = 360;
/** 历史补全上拉框最多显示几条 */
const COMPLETION_LIMIT = 8;

/** 匹配档位：命令开头严格前缀 > 首部模糊前缀 > 词首前缀 */
const SCORE_PREFIX = 3000;
const SCORE_HEAD_FUZZY = 1500;
const SCORE_WORD = 800;

/**
 * 历史命令补全的匹配规则。
 *
 * 只认三种「有据可循」的命中，不再在整条命令里随便找子序列：
 * 1. 命令开头就是输入（git st → git status）—— 最可信；
 * 2. 首部模糊前缀：必须从命令第一个字符起按顺序命中，且跳过的字符有上限
 *    （gst → git status），不允许跨大半条命令东拼西凑；
 * 3. 词首前缀：输入是命令里某个词的开头（nginx → sudo systemctl restart nginx）。
 * 命中的字符下标用于上拉框高亮；已经完整输入的命令不再提示。
 */
function matchHistory(query: string, command: string): { score: number; positions: number[] } | null {
  const q = query.trim();
  const text = command;
  if (!q || !text) return null;
  const lowerQ = q.toLowerCase();
  const lowerT = text.toLowerCase();
  if (lowerT === lowerQ) return null;
  const aligned = lowerQ.length === q.length && lowerT.length === text.length;
  const head = (length: number, offset = 0): number[] =>
    aligned ? Array.from({ length }, (_, i) => offset + i) : [];

  // 1) 命令开头严格前缀
  if (lowerT.startsWith(lowerQ)) {
    return { score: SCORE_PREFIX, positions: head(q.length) };
  }

  const bare = !/\s/.test(q);

  // 2) 首部模糊前缀（单字符 / 两字符太容易乱配，至少 3 个字符才启用）
  if (bare && q.length >= 3) {
    const positions = anchoredFuzzy(lowerQ, lowerT);
    if (positions) {
      const last = positions[positions.length - 1];
      const skipped = last + 1 - positions.length;
      return { score: SCORE_HEAD_FUZZY - skipped * 12 - last, positions: aligned ? positions : [] };
    }
  }

  // 3) 词首前缀：输入词是命令里某个词的开头（至少 2 个字符）
  if (bare && q.length >= 2) {
    const at = tokenStartWith(lowerQ, lowerT);
    if (at >= 0) {
      return { score: SCORE_WORD - Math.min(at, 60) * 0.5, positions: head(q.length, at) };
    }
  }
  return null;
}

/**
 * 首部模糊匹配：q[0] 必须落在命令首字符，其余字符按顺序在命令前段找到。
 * 相邻命中之间最多跳 4 个字符、累计最多跳 5 个，整个命中跨度不超过 q 的两倍加 2。
 */
function anchoredFuzzy(q: string, t: string): number[] | null {
  if (!q || q[0] !== t[0]) return null;
  const positions = [0];
  let from = 1;
  let skipped = 0;
  for (let i = 1; i < q.length; i += 1) {
    let found = -1;
    const limit = Math.min(t.length - 1, from + 4);
    for (let k = from; k <= limit; k += 1) {
      if (t[k] === q[i]) {
        found = k;
        break;
      }
    }
    if (found < 0) return null;
    skipped += found - from;
    if (skipped > 5) return null;
    positions.push(found);
    from = found + 1;
  }
  const span = positions[positions.length - 1] + 1;
  if (span > q.length * 2 + 2) return null;
  return positions;
}

/** 找到某个以空白分隔的词，它的开头就是 q；返回词首下标，找不到返回 -1 */
function tokenStartWith(q: string, t: string): number {
  for (let i = 1; i < t.length; i += 1) {
    if (!/\s/.test(t[i - 1])) continue;
    if (t.startsWith(q, i)) return i;
  }
  return -1;
}

/** 只从当前主机的历史里找候选：按主机隔离，且同一命令只留最近一条 */
function fuzzyHistory(query: string, hostId: string, limit: number): CompletionItem[] {
  // 连续空白按一个空格算：git  st 与 git st 同样能补全
  const q = query.trim().replace(/\s+/g, " ");
  if (!q) return [];
  const matches: CompletionItem[] = [];
  const seen = new Set<string>();
  const entries = getHistory();
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if ((entry.hostId || "") !== (hostId || "")) continue;
    const command = entry.command.trim();
    if (!command || command.includes("\n") || command.includes("\r")) continue;
    if (seen.has(command)) continue;
    seen.add(command);
    const hit = matchHistory(q, command);
    if (!hit) continue;
    matches.push({ command, positions: hit.positions, score: hit.score, order: i });
  }
  matches.sort((a, b) => b.score - a.score || a.order - b.order);
  return matches.slice(0, limit);
}

/** 把命令里命中的字符包进 <mark>，其余按原样转义 */
function highlightCommand(command: string, positions: number[]): string {
  if (!positions.length) return escapeHtml(command);
  const hits = new Set(positions);
  let out = "";
  for (let i = 0; i < command.length; i += 1) {
    const ch = escapeHtml(command[i]);
    out += hits.has(i) ? `<mark>${ch}</mark>` : ch;
  }
  return out;
}

/**
 * 掐掉行首的提示符。
 *
 * bash / zsh / fish 的提示符形状几乎是无穷的（用户名、主机、路径、git 分支、
 * 颜色、换行）。这里只处理最常见的「以 `$ # % > ❯` 结尾、后面跟空格」这一档，
 * 认不出来就原样返回 —— 多返回一段路径也好过把命令本身截掉。
 */
function stripPrompt(line: string): string {
  const trimmed = line.trimEnd();
  const match = /^(?:.*?[$#%>❯»])\s+(.+)$/.exec(trimmed);
  if (match) return match[1].trim();
  // 整行只剩一个提示符（光标后面什么都没有）：没有命令可复制
  return /[$#%>❯»]$/.test(trimmed) ? "" : trimmed;
}

/** 和 stripPrompt 同规则，但认不出提示符时返回 null，避免把整行连提示符记成命令 */
function stripPromptStrict(line: string): string | null {
  const trimmed = line.trimEnd();
  const match = /^(?:.*?[$#%>❯»])\s+(.+)$/.exec(trimmed);
  if (match) return match[1].trim();
  return /[$#%>❯»]$/.test(trimmed) ? "" : null;
}

/**
 * 读出光标所在的逻辑输入行（含折行）。
 *
 * `endAtCursor` 为真时只读到光标列：Tab 补全可能在行尾补一个空格，
 * 按列截到光标才能保住这个空格（后续继续输入还靠它分词）。
 * 为假时读整行 —— 回车提交时即使光标停在行中间，执行/记录的也是整行。
 */
function readCursorLine(term: Terminal, endAtCursor: boolean): string | null {
  const buffer = term.buffer.active;
  // 备用缓冲区（vim / less）里没有「提示符行」这回事
  if (buffer.type !== "normal") return null;
  const row = buffer.baseY + buffer.cursorY;
  if (!buffer.getLine(row)) return null;
  let top = row;
  // isWrapped 的连续行属于同一条逻辑行：长命令折行后要拼回来
  while (top > 0 && buffer.getLine(top)?.isWrapped) top--;
  // 最多回收到一屏之内，避免异常缓冲把更早的输出也拼进来
  top = Math.max(top, row - term.rows + 1, 0);
  let text = "";
  for (let r = top; r <= row; r++) {
    const line = buffer.getLine(r);
    if (!line) continue;
    if (r < row) text += line.translateToString(false);
    else if (endAtCursor) text += line.translateToString(false, 0, buffer.cursorX);
    else text += line.translateToString(true);
  }
  return text;
}

/**
 * 按已知输入锚点从屏幕上取当前输入行。
 *
 * 提示符样式千奇百怪，不靠正则猜边界：用户已经敲进去的内容（补全前的缓冲）
 * 在原样保留时会出现在输入起始处，从它开始切片即可。
 * 返回 null 表示这一屏还不可信（例如 Tab 列出候选的中间态）或缺锚点。
 */
function readScreenInputByAnchor(term: Terminal, anchor: string, endAtCursor: boolean): string | null {
  const raw = readCursorLine(term, endAtCursor);
  if (raw === null) return null;
  const a = anchor.trim();
  if (!a) return null;
  const at = raw.lastIndexOf(a);
  if (at < 0) return null;
  return endAtCursor ? raw.slice(at) : raw.slice(at).trim();
}

/**
 * 回车提交时以屏幕为准取整条命令：优先用输入锚点定位，锚点对不上
 * （菜单循环补全改写了前缀等）再退回提示符识别；都认不出时返回 null，
 * 让调用方沿用 LineTracker 的结果，宁可残缺也不记进提示符。
 */
function readSubmittedCommand(term: Terminal, anchor: string): string | null {
  const raw = readCursorLine(term, false);
  if (raw === null) return null;
  const trimmed = raw.trimEnd();
  const a = anchor.trim();
  if (a) {
    const at = trimmed.lastIndexOf(a);
    if (at >= 0) return trimmed.slice(at).trim();
  }
  return stripPromptStrict(trimmed);
}

/** 剪贴板文本的行数（忽略结尾换行，纯空白视为 0 行） */
function countPasteLines(text: string): number {
  const normalized = text.replace(/\r\n?/g, "\n").replace(/\n+$/, "");
  if (!normalized.trim()) return 0;
  return normalized.split("\n").length;
}

/**
 * 按新的终端档位换配色。
 *
 * 档位没变（同一会话重连、TERM 相同）就不动 options.theme：
 * 每次赋值都会让 xterm 重建颜色缓存并整屏重绘，没必要。
 */
function applyProfile(entry: TermEntry, next: TerminalProfile): void {
  if (entry.profile.depth === next.depth && entry.profile.safe === next.safe) {
    entry.profile = next;
    return;
  }
  entry.profile = next;
  entry.term.options.theme = terminalTheme(resolveTheme(getPrefs().theme), next);
}

export class Sessions {
  private records = new Map<string, SessionInfo>();
  private order: string[] = [];
  private terms = new Map<string, TermEntry>();
  private activeId: string | null = null;
  private pool: HTMLElement | null = null;
  private listeners = new Set<Listener>();
  private disposers: Array<() => void> = [];
  private observer: ResizeObserver | null = null;
  /** 用户点了「本次会话不再提示」的会话（只活在内存里，重开窗口就恢复提醒） */
  private pasteQuiet = new Set<string>();
  /** 正在走重连流程的会话：连按回车不能开出两条连接 */
  private reconnecting = new Set<string>();
  /** 后台会话有新输出、用户还没切回去（标签栏的「有新内容」亮点） */
  private unread = new Set<string>();

  /**
   * 断线终端里按回车时的重连入口，由 main 注入（它才知道主机列表与口令询问）。
   * 返回 true 表示已发起连接；false 表示用户取消 / 主机已删除。
   */
  onReconnectRequest: ((sessionId: string) => Promise<boolean>) | null = null;

  /**
   * 用户在某个会话里敲下回车时的回调（参数是该次输入里提交的整行命令）。
   * 分组「命令同步」由 Workspace 注入实现：它知道哪些会话在同一个组里。
   */
  onCommand: ((sessionId: string, lines: string[]) => void) | null = null;

  /**
   * 终端里按下右键时由 Workspace 注入：它负责弹自定义菜单。
   * 这里只负责屏蔽浏览器原生菜单并把位置交出去。
   */
  onTermContextMenu: ((sessionId: string, event: MouseEvent) => void) | null = null;

  /**
   * @param options.cleanupLeftovers 启动时清掉后端残留会话。
   *   主窗口固定为 true（webview 重载后旧终端已不可恢复）；
   *   独立窗口必须传 false —— 它要接管的正是这些「看起来像残留」的会话。
   */
  async init(options: { cleanupLeftovers?: boolean } = {}): Promise<void> {
    this.disposers.push(
      await onSshData((sessionId, bytes) => {
        const entry = this.terms.get(sessionId);
        if (!entry) return;
        if (entry.replaying) {
          entry.pending.push(bytes);
          return;
        }
        // 后台会话收到了新输出：只在这一刻发一次通知，别按字节刷标签栏
        if (sessionId !== this.activeId && !this.unread.has(sessionId)) {
          this.unread.add(sessionId);
          this.emit();
        }
        // 先过 ZMODEM 探测器：普通输出它会原样交回（to_terminal），
        // 远端 rz / sz 的握手帧则被它吃掉，不会在屏幕上刷乱码
        entry.zmodem.consume(bytes);
      }),
    );
    this.disposers.push(
      await onSshClosed((sessionId, reason) => {
        this.markClosed(sessionId, reason);
      }),
    );
    // 会话在别的窗口被关掉：这边只收标签，不去再关一次（后端已经关了）
    this.disposers.push(
      await onSessionGone((sessionId) => {
        this.forget(sessionId);
      }),
    );
    this.disposers.push(
      await onSessionStatus((patch) => {
        const current = this.records.get(patch.sessionId);
        if (!current) return;
        if (patch.session) {
          this.records.set(patch.sessionId, { ...current, ...patch.session, title: current.title });
        } else {
          current.status = patch.status;
          current.message = patch.message;
        }
        if (patch.status === "closed") {
          this.markClosed(patch.sessionId, patch.message);
        } else {
          this.emit();
        }
      }),
    );

    // 高亮规则改了（新增 / 删除 / 换色）：所有终端立刻重画一遍。
    // 比较引用就够了 —— prefs 每次修改都会换一个新数组，不用深比。
    let rules = getPrefs().highlights;
    this.disposers.push(
      onPrefsChange((next) => {
        if (next.highlights === rules) return;
        rules = next.highlights;
        for (const id of this.terms.keys()) this.paintNow(id);
      }),
    );

    if (options.cleanupLeftovers === false) return;
    // webview 重载后旧终端已不可恢复，清掉后端残留会话，避免列表里出现幽灵连接
    try {
      const leftovers = await api.sessionList();
      await Promise.all(leftovers.map((info) => api.shellClose(info.id).catch(() => undefined)));
    } catch {
      /* 忽略 */
    }
  }

  attachPool(pool: HTMLElement): void {
    this.pool = pool;
    for (const entry of this.terms.values()) pool.appendChild(entry.el);
    if (!this.observer) {
      this.observer = new ResizeObserver(() => {
        this.fitActive();
        this.repositionCompletions();
      });
      this.observer.observe(pool);
    }
  }

  onChange(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }

  list(): SessionInfo[] {
    return this.order.map((id) => this.records.get(id)).filter((s): s is SessionInfo => Boolean(s));
  }

  get(id: string): SessionInfo | undefined {
    return this.records.get(id);
  }

  active(): SessionInfo | null {
    return this.activeId ? this.records.get(this.activeId) ?? null : null;
  }

  activeSessionId(): string | null {
    return this.activeId;
  }

  isActive(id: string): boolean {
    return this.activeId === id;
  }

  /** 供历史/常用命令窗格使用：往活动会话里写内容。 */
  send(text: string, enter = false): boolean {
    const id = this.activeId;
    if (!id) {
      toast("先打开一个会话，再发送命令");
      return false;
    }
    const record = this.records.get(id);
    if (!record || record.status === "closed") {
      toast("当前会话已断开，在终端里按 Enter 重新连接", true);
      return false;
    }
    const payload = enter ? `${text}\r` : text;
    // 带回车 = 真的执行了一条命令：记下位置，「转到上一个命令」要认得它
    if (enter) this.markCommand(id);
    void api
      .shellWrite(id, bytesToBase64(new TextEncoder().encode(payload)))
      .catch((error) => toast(errorText(error), true));
    if (enter) this.terms.get(id)?.term.focus();
    return true;
  }

  /**
   * 直接建会话并连接。注意：绕过了 main.ts 的口令询问，
   * 界面上开会话请走 `main.ts::openSession`（它会先 requestCredentials）。
   */
  async open(host: Host): Promise<string> {
    const id = this.create(host);
    await this.connect(id, host);
    return id;
  }

  /** 先登记会话并建好终端（同步，标签能立刻出现），再连远端。 */
  create(host: Host): string {
    const id = newId();
    const record: SessionInfo = {
      id,
      hostId: host.id,
      hostName: host.name,
      address: `${host.username}@${host.host}:${host.port}`,
      title: this.uniqueTitle(host.name),
      kind: "shell",
      status: "connecting",
      since: new Date().toISOString(),
      message: "",
    };
    this.records.set(id, record);
    this.order.push(id);
    this.createTerm(id, `\x1b[2m正在连接 ${host.username}@${host.host}:${host.port} …\x1b[0m`);
    this.setActive(id);
    this.emit();
    return id;
  }

  /**
   * 同一台主机开多个会话时自动加序号：默认标题全是主机名的话，
   * 标签栏里会出现一排无法区分的同名标签。
   */
  private uniqueTitle(base: string): string {
    const used = new Set(
      [...this.records.values()].filter((info) => info.hostName === base).map((info) => info.title),
    );
    if (!used.has(base)) return base;
    let n = 2;
    while (used.has(`${base} · ${n}`)) n += 1;
    return `${base} · ${n}`;
  }

  /**
   * 连远端。返回 null 表示成功，否则返回失败原因（供调用方判断是否该重问口令）。
   * 同一条会话允许在断开后再次 connect（会话 id 不变，终端缓冲区保留）。
   */
  async connect(id: string, host: Host): Promise<string | null> {
    const record = this.records.get(id);
    const entry = this.terms.get(id);
    if (!record || !entry) return "会话不存在";
    // 重连（口令重试）时也要能再打印一次断开原因
    entry.notified = false;
    try {
      const info = await api.shellOpen(host.id, entry.term.cols, entry.term.rows, id, record.title);
      // 后端把实际申请的 TERM 回传了，颜色档位以它为准（新建终端时只能按默认值先上一套）
      if (this.terms.get(id) === entry) applyProfile(entry, detectTerminal(info.term));
      const merged = { ...record, ...info, title: record.title };
      this.records.set(id, merged);
      this.emit();
      return null;
    } catch (error) {
      const message = errorText(error);
      this.markClosed(id, message);
      return message;
    }
  }

  /**
   * 断线重连：**原地**复用同一个会话 id 与终端实例，
   * 滚动缓冲、标签位置、标签标题都不动（对比标签菜单的「重新连接」是关旧开新）。
   * 口令询问与主机查找在注入的回调里完成；返回是否真的发起了连接。
   */
  async reconnect(id: string): Promise<boolean> {
    const entry = this.terms.get(id);
    const record = this.records.get(id);
    if (!entry || !record || record.status !== "closed" || this.reconnecting.has(id)) return false;
    this.reconnecting.add(id);
    entry.term.write("\r\n\x1b[2m[正在重新连接…]\x1b[0m\r\n");
    try {
      const started = (await this.onReconnectRequest?.(id)) ?? false;
      // 等口令框期间用户可能已经关掉这个标签，别再往废弃实例里写
      if (!started && this.terms.get(id) === entry) {
        entry.term.write("\x1b[2m[已取消重连]\x1b[0m\r\n");
      }
      return started;
    } catch (error) {
      if (this.terms.get(id) === entry) {
        entry.term.write(`\x1b[2m[重连失败：${errorText(error)}]\x1b[0m\r\n`);
      }
      return false;
    } finally {
      this.reconnecting.delete(id);
    }
  }

  async close(id: string): Promise<void> {
    try {
      await api.shellClose(id);
    } catch {
      /* 后端可能已断开 */
    }
    this.forget(id);
  }

  /**
   * 在**已经连上**的会话上重建终端：标签从独立窗口收编回来时用。
   *
   * 连接挂在后端，这里只补两件事：新的 xterm 实例，以及把拖出去之前的
   * 屏幕内容用后端缓冲回放上去。`ssh:data` 是全局广播，回放完成后
   * 实时输出自然接上。
   */
  async adopt(info: SessionInfo): Promise<void> {
    if (this.terms.has(info.id)) {
      this.activate(info.id);
      return;
    }
    // 记录还在、终端没了（上一次接管只做了一半）：先把残留清掉再建，
    // 否则 `order` 里会留下两个同 id，会话列表把同一个会话数两遍。
    if (this.records.has(info.id)) this.forget(info.id);
    // 先发快照请求再建终端：此后到达的实时数据都在 pending 里排队，
    // 与快照内容不重叠（快照截止于请求那一刻）
    const snapshot = api.sessionReplay(info.id).catch(() => null);
    const record: SessionInfo = { ...info, title: info.title || info.hostName };
    this.records.set(info.id, record);
    this.order.push(info.id);
    const entry = this.createTerm(info.id);
    entry.replaying = true;
    this.setActive(info.id);
    this.emit();

    const encoded = await snapshot;
    // 等快照期间用户可能已经关掉/又拖走这个标签
    if (this.terms.get(info.id) !== entry) return;
    if (encoded) {
      const bytes = base64ToBytes(encoded);
      if (bytes.length) entry.term.write(bytes);
    }
    entry.replaying = false;
    const queued = entry.pending;
    entry.pending = [];
    for (const chunk of queued) entry.zmodem.consume(chunk);
    window.requestAnimationFrame(() => {
      this.fit(info.id);
      entry.term.focus();
    });
  }

  /**
   * 放弃本地终端但**不关会话**：标签拖出成独立窗口时用。
   * 会话仍然活在后端，由新窗口重新接管。
   */
  release(id: string): void {
    this.forget(id);
  }

  /** 往指定会话写一行命令（命令同步用；enter 固定为真：行尾补 \r） */
  writeLine(id: string, line: string): boolean {
    const record = this.records.get(id);
    if (!record || record.status === "closed") return false;
    this.markCommand(id);
    const payload = `${line}\r`;
    void api
      .shellWrite(id, bytesToBase64(new TextEncoder().encode(payload)))
      .catch(() => undefined);
    return true;
  }

  /* -------------------------------------------------- 终端内的操作 */

  hasSelection(id: string): boolean {
    return Boolean(this.terms.get(id)?.term.hasSelection());
  }

  selectionText(id: string): string {
    return this.terms.get(id)?.term.getSelection() ?? "";
  }

  /** 复制选中内容到系统剪贴板；返回是否真的写成功了 */
  async copySelection(id: string): Promise<boolean> {
    const entry = this.terms.get(id);
    const text = entry?.term.getSelection() ?? "";
    if (!entry || !text) return false;
    const snap = this.selectionSnapshot(entry.term);
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return false;
    } finally {
      // 剪贴板操作期间选区不应消失（例如焦点变化引发的清理）
      if (this.terms.get(id) === entry) this.restoreSelectionSnapshot(entry.term, snap);
    }
  }

  /** 记录当前选区，配合 restoreSelectionSnapshot 在操作后保住选中的内容 */
  private selectionSnapshot(term: Terminal): SelectionSnapshot | null {
    if (!term.hasSelection()) return null;
    const pos = term.getSelectionPosition();
    if (!pos) return null;
    const length = (pos.end.y - pos.start.y) * term.cols + (pos.end.x - pos.start.x);
    if (length <= 0) return null;
    return { col: pos.start.x, row: pos.start.y, length };
  }

  private restoreSelectionSnapshot(term: Terminal, snap: SelectionSnapshot | null): void {
    if (!snap || term.hasSelection()) return;
    const maxRow = term.buffer.active.length - 1;
    if (snap.row < 0 || snap.row > maxRow) return;
    const length = Math.min(snap.length, (maxRow - snap.row + 1) * term.cols - snap.col);
    if (length > 0) term.select(snap.col, snap.row, length);
  }

  /**
   * 当前「还没提交的命令」文本。
   *
   * 首选行内缓冲（用户一个字一个字敲进来的，提示符已经被自然排除了）；
   * 没有缓冲时（刚重连、命令是从历史窗格发出去的）退化成「把光标前的整行
   * 掐掉提示符」—— 提示符形状千奇百怪，只认最常见的 `$ # % > ❯` 结尾。
   */
  commandText(id: string): string {
    const entry = this.terms.get(id);
    if (!entry) return "";
    const pending = entry.tracker.pending().trim();
    if (pending) return pending;
    const buffer = entry.term.buffer.active;
    const line = buffer.getLine(buffer.baseY + buffer.cursorY);
    if (!line) return "";
    return stripPrompt(line.translateToString(true, 0, buffer.cursorX).trim());
  }

  /* -------------------------------------------------- 历史命令补全 */

  /** 收起上拉框（不动终端里的输入内容） */
  private hideCompletion(id: string): void {
    const entry = this.terms.get(id);
    if (!entry) return;
    entry.complete = null;
    if (entry.completeEl) {
      entry.completeEl.remove();
      entry.completeEl = null;
    }
  }

  /**
   * Tab 补全后的行缓冲校准：shell 把补出来的字符回显到屏幕，
   * 等这块输出落屏后，用屏幕上的输入行覆盖缓冲。
   *
   * 只按「补全前已输入的内容」做锚点：锚点找不到时说明屏幕正处于
   * 列出候选 / 重画的中间态，先不动，等下一块输出或回车时再兜底。
   */
  private syncTrackerFromScreen(entry: TermEntry): void {
    if (!entry.tracker.needsSync()) return;
    const input = readScreenInputByAnchor(entry.term, entry.tracker.pending(), true);
    if (input === null) return;
    entry.tracker.sync(input);
  }

  /** 按当前输入行重新计算模糊匹配并画出上拉框；输入被清空/没有命中就收起 */
  private refreshCompletion(id: string, data: string): void {
    const entry = this.terms.get(id);
    if (!entry) return;
    if (entry.zmodem.isBusy() || entry.replaying || entry.term.buffer.active.type !== "normal") {
      this.hideCompletion(id);
      return;
    }
    // 方向键 / Tab / Ctrl 组合等控制字符会破坏「行缓冲 = 当前输入」的假设：直接收起。
    // 退格 0x7f 例外，它只是删字符，输入行仍可信。
    for (const ch of data) {
      const code = ch.codePointAt(0) ?? 0;
      if (code < 32) {
        this.hideCompletion(id);
        return;
      }
    }
    const record = this.records.get(id);
    if (!record || record.status === "closed") {
      this.hideCompletion(id);
      return;
    }
    const query = entry.tracker.pending().trim();
    if (!query) {
      this.hideCompletion(id);
      return;
    }
    const items = fuzzyHistory(query, record.hostId, COMPLETION_LIMIT);
    if (!items.length) {
      this.hideCompletion(id);
      return;
    }
    entry.complete = { items, index: -1, query };
    this.renderCompletion(entry);
  }

  private renderCompletion(entry: TermEntry): void {
    const state = entry.complete;
    if (!state || !state.items.length) {
      if (entry.completeEl) {
        entry.completeEl.remove();
        entry.completeEl = null;
      }
      return;
    }
    if (!entry.completeEl) {
      const box = document.createElement("div");
      box.className = "hist-complete";
      box.setAttribute("role", "listbox");
      box.setAttribute("aria-label", "历史命令补全");
      // 鼠标操作不抢走终端焦点
      box.addEventListener("mousedown", (event) => event.preventDefault());
      box.addEventListener("click", (event) => {
        const row = (event.target as HTMLElement).closest<HTMLElement>("[data-i]");
        if (!row) return;
        this.acceptCompletion(entry.id, Number(row.dataset.i));
      });
      entry.el.appendChild(box);
      entry.completeEl = box;
    }
    const rows = state.items
      .map((item, index) => {
        const active = index === state.index;
        return `
          <div class="hist-complete-row${active ? " is-active" : ""}" data-i="${index}"
               role="option" aria-selected="${active}">
            <span class="hist-complete-index">${index + 1}</span>
            <span class="hist-complete-cmd">${highlightCommand(item.command, item.positions)}</span>
          </div>`;
      })
      .join("");
    entry.completeEl.innerHTML = `${rows}
      <div class="hist-complete-foot">
        <span>↑↓ 选择</span><span>Enter / Alt+Enter 填入</span><span>Esc 关闭</span>
      </div>`;
    entry.completeEl.querySelector<HTMLElement>(".is-active")?.scrollIntoView({ block: "nearest" });
    this.positionCompletion(entry);
  }

  /**
   * 按输入行（光标）在终端里的实际位置决定上拉框朝上还是朝下：
   * 光标在终端上半屏 → 向下展开；在下半屏 → 向上展开。
   * 两边都能放下时选空间更大的一边，只有一边放得下就用那边；
   * 都放不下也选空间大的一边并压缩高度，保证菜单不盖住输入行、不超出终端。
   */
  private positionCompletion(entry: TermEntry): void {
    const box = entry.completeEl;
    if (!box) return;
    const screen = entry.term.element?.querySelector<HTMLElement>(".xterm-screen");
    const host = entry.el.getBoundingClientRect();
    if (!screen || host.width <= 0 || host.height <= 0) return;
    const rect = screen.getBoundingClientRect();
    const cols = Math.max(1, entry.term.cols);
    const rows = Math.max(1, entry.term.rows);
    const cellW = rect.width / cols;
    const cellH = rect.height / rows;
    const screenTop = rect.top - host.top;
    const screenBottom = rect.bottom - host.top;
    const screenLeft = rect.left - host.left;
    const screenRight = rect.right - host.left;

    // 优先用屏幕上的光标元素取真实位置：它已经处理了行高、字体度量与滚轮偏移；
    // 取不到时再按缓冲区行号换算（cursorY 是绝对行号，要减去视口顶行 baseY）。
    const cursorEl = entry.term.element?.querySelector<HTMLElement>(".xterm-cursor");
    let cursorTop: number;
    let cursorBottom: number;
    let cursorLeft: number;
    if (cursorEl) {
      const cr = cursorEl.getBoundingClientRect();
      cursorTop = Math.min(screenBottom - 1, Math.max(screenTop, cr.top - host.top));
      cursorBottom = cursorTop + (cr.height || cellH);
      cursorLeft = Math.min(screenRight - 1, Math.max(screenLeft, cr.left - host.left));
    } else {
      const buffer = entry.term.buffer.active;
      const cursorRow = Math.min(rows - 1, Math.max(0, buffer.cursorY - buffer.baseY));
      const cursorCol = Math.min(cols - 1, Math.max(0, buffer.cursorX));
      cursorTop = screenTop + cursorRow * cellH;
      cursorBottom = cursorTop + cellH;
      cursorLeft = screenLeft + cursorCol * cellW;
    }
    const margin = 8;
    const gap = 4;
    const MAX_H = 250;

    // 水平方向：优先对齐光标，超出终端时夹在屏幕范围内
    const boxW = box.offsetWidth || 280;
    const left = Math.min(
      Math.max(screenLeft + margin, cursorLeft),
      Math.max(screenLeft + margin, screenRight - boxW - margin),
    );
    box.style.left = `${Math.round(left)}px`;

    // 菜单的自然高度（scrollHeight 含 padding；上一轮内联的 max-height 不影响它）
    const natural = Math.min(MAX_H, Math.ceil(box.scrollHeight) + 2);
    const above = Math.max(0, cursorTop - screenTop - gap);
    const below = Math.max(0, screenBottom - cursorBottom - gap);
    const fitsAbove = above >= natural;
    const fitsBelow = below >= natural;
    const placeAbove = fitsAbove && fitsBelow
      ? above >= below
      : fitsAbove || (!fitsBelow && above >= below);

    box.dataset.placement = placeAbove ? "above" : "below";
    if (placeAbove) {
      box.style.top = "auto";
      box.style.bottom = `${Math.round(host.height - cursorTop + gap)}px`;
    } else {
      box.style.bottom = "auto";
      box.style.top = `${Math.round(cursorBottom + gap)}px`;
    }
    const room = placeAbove ? above : below;
    box.style.maxHeight = `${Math.max(0, Math.min(MAX_H, Math.floor(room)))}px`;
    // 选中项滚进可视区（菜单高度变了以后，原来的位置可能把它裁掉）
    box.querySelector<HTMLElement>(".is-active")?.scrollIntoView({ block: "nearest" });
  }

  /** 终端缩放 / 滚动后，仍展开的上拉框跟着输入行重新定位 */
  private repositionCompletions(): void {
    for (const entry of this.terms.values()) {
      if (entry.completeEl) this.positionCompletion(entry);
    }
  }

  private moveCompletion(id: string, delta: number): void {
    const entry = this.terms.get(id);
    const state = entry?.complete;
    if (!entry || !state || !state.items.length) return;
    const count = state.items.length;
    if (state.index < 0) state.index = delta > 0 ? 0 : count - 1;
    else state.index = (state.index + delta + count) % count;
    this.renderCompletion(entry);
  }

  /** 把选中的历史命令填进当前输入行（不回车，用户确认后再按回车执行） */
  private acceptCompletion(id: string, pick?: number): void {
    const entry = this.terms.get(id);
    const state = entry?.complete;
    if (!entry || !state) return;
    const index = pick ?? (state.index >= 0 ? state.index : 0);
    const item = state.items[index];
    if (!item) return;
    this.hideCompletion(id);
    const record = this.records.get(id);
    if (!record || record.status === "closed" || entry.zmodem.isBusy()) return;
    const current = entry.tracker.pending();
    // 退格删掉已输入的内容再写入候选命令；只走 pty 写入，不额外回车
    const payload = "\x7f".repeat(Array.from(current).length) + item.command;
    void api
      .shellWrite(id, bytesToBase64(new TextEncoder().encode(payload)))
      .catch(() => undefined);
    // 同步行缓冲：退格与写入都按普通输入喂一遍，后续补全仍以真实输入为准
    entry.tracker.feed(payload);
    entry.term.focus();
  }

  /** 从系统剪贴板粘贴（读不到就提示，不静默失败） */
  async pasteFromClipboard(id: string): Promise<void> {
    const entry = this.terms.get(id);
    const snap = entry ? this.selectionSnapshot(entry.term) : null;
    let text = "";
    try {
      text = await navigator.clipboard.readText();
    } catch {
      toast("读不到剪贴板内容：系统拒绝了剪贴板访问，可改用 Ctrl+V / Shift+Insert 粘贴", true);
      return;
    }
    if (entry && this.terms.get(id) === entry) this.restoreSelectionSnapshot(entry.term, snap);
    if (!text) {
      toast("剪贴板是空的");
      return;
    }
    await this.pasteInto(id, text);
  }

  /**
   * 把一段文本写进终端（右键「粘贴」「粘贴选中的文本」共用）。
   * 多行内容仍然要经过确认：一次性粘贴 20 行就是一口气执行 20 条命令。
   */
  async pasteInto(id: string, text: string): Promise<void> {
    const entry = this.terms.get(id);
    if (!entry || !text) return;
    const lines = countPasteLines(text);
    if (lines > 1 && !this.pasteQuiet.has(id)) {
      const record = this.records.get(id);
      const result = await dialog({
        title: "粘贴多行内容",
        body: `将向「${escapeHtml(record?.title ?? "当前会话")}」粘贴 <b>${lines}</b> 行文本。<br />
          多行内容会被一次性送到远端执行，请确认不是误操作。`,
        preview: text,
        actions: [{ label: "取消" }, { label: "粘贴", primary: true }, { label: "本次会话不再提示" }],
      });
      if (!result || result.action === "取消") return;
      if (result.action === "本次会话不再提示") this.pasteQuiet.add(id);
    }
    // 等弹窗期间会话可能已经被关掉，别往废弃实例里写
    if (this.terms.get(id) !== entry) return;
    this.pasteText(entry, text);
    entry.term.focus();
  }

  /**
   * 把文本按 xterm 的粘贴规则写进终端。
   *
   * 不走 `term.paste()`：xterm 会把它当作用户输入触发 onUserInput，
   * 顺手清掉当前选区。复制 / 粘贴 / 粘贴选中的文本都不应该让已选中的内容消失，
   * 所以这里自己处理换行归一化与 bracketed paste，再从输入出口送给远端。
   */
  private pasteText(entry: TermEntry, text: string): void {
    const term = entry.term;
    const normalized = text.replace(/\r?\n/g, "\r");
    const payload = term.modes.bracketedPasteMode
      ? `\x1b[200~${normalized}\x1b[201~`
      : normalized;
    // 与 xterm 的 scrollOnUserInput 一致：粘贴前把视口带回底部
    const buffer = term.buffer.active;
    if (buffer.viewportY !== buffer.baseY) term.scrollToBottom();
    this.handleTermData(entry.id, entry, payload);
  }

  /**
   * 终端输入的统一出口：xterm 的 onData（键盘 / IME）与粘贴共用。
   */
  private handleTermData(id: string, entry: TermEntry, data: string): void {
    // 传输期间整条通道归 ZMODEM 用，敲键盘只会把二进制流冲坏；
    // 只放行 Ctrl+C（取消传输）
    if (entry.zmodem.isBusy()) {
      entry.zmodem.onUserKey(data);
      return;
    }
    const record = this.records.get(id);
    // 已断开：pty 那头已经没有会话了，输入送过去只会拿到「会话不存在」。
    // 这时只认回车 —— 它是终端里的「重建连接」键；其它按键静默丢弃，
    // 免得用户以为命令还在往下发。
    if (!record || record.status === "closed") {
      this.hideCompletion(id);
      if (data === "\r" || data === "\n") void this.reconnect(id);
      return;
    }
    void api
      .shellWrite(id, bytesToBase64(new TextEncoder().encode(data)))
      .catch(() => undefined);
    // Tab 补全改写的字符只从 pty 回显到屏幕：提交前先读屏幕上的完整命令
    const submitted =
      data === "\r" && entry.tracker.needsSync()
        ? readSubmittedCommand(entry.term, entry.tracker.pending())
        : null;
    const lines = entry.tracker.feed(data);
    if (submitted !== null) {
      // data 就是单个回车：以屏幕上的整行为准（空串表示这一行其实没内容）
      lines.length = 0;
      if (submitted) lines.push(submitted);
    }
    // 命令同步：Workspace 在这个回调里把整行发给同组的其它会话。
    // 广播走 `writeLine` 直达 pty，不经过它们的 onData，所以不会循环。
    if (lines.length) {
      this.hideCompletion(id);
      this.markCommand(id);
      this.onCommand?.(id, lines);
      if (getPrefs().captureTerminalHistory) {
        for (const line of lines) {
          void pushHistory({
            command: line,
            hostId: record.hostId,
            hostName: record.hostName,
            source: "terminal",
          });
        }
      }
    } else {
      // 没提交整行（还在敲）：按当前输入行刷新历史模糊补全上拉框
      this.refreshCompletion(id, data);
    }
  }

  selectAll(id: string): void {
    this.terms.get(id)?.term.selectAll();
  }

  clearSelection(id: string): void {
    this.terms.get(id)?.term.clearSelection();
  }

  /**
   * 清屏：**不删任何文本**，只把视口滚到「当前输入行成为第一行」。
   *
   * 终端里没有「只滚不删」的接口：光标行就是缓冲区最后一行，再往下滚不动。
   * 所以先在光标下面补几行空白（纯本地写入，不发给远端），缓冲区变长之后
   * 这一行才有可能成为底部页的首行；补完把光标移回原处，用户接着打字
   * 就落在第一行，历史全部留在回滚里，往上滚还能看到。
   * 备用缓冲区（vim / less 这类全屏程序）不动 —— 那里没有「提示符行」。
   */
  clearScreen(id: string): void {
    const entry = this.terms.get(id);
    if (!entry) return;
    const term = entry.term;
    const buffer = term.buffer.active;
    if (buffer.type !== "normal") return;
    const rows = term.rows;
    const line = buffer.baseY + buffer.cursorY;
    const filler = Math.max(0, line + rows - buffer.length);
    entry.commandCursor = null;
    if (!filler) {
      this.scrollToRow(entry, line);
      return;
    }
    // 用 LF 而不是 CRLF：保留列位置，补完再整体上移，光标回到原来的字符旁
    term.write(`${"\n".repeat(filler)}\x1b[${filler}A`, () => this.scrollToRow(entry, line));
  }

  /** 全部清除：整个缓冲区（含回滚）连同高亮装饰一起丢掉 */
  clearAll(id: string): void {
    const entry = this.terms.get(id);
    if (!entry) return;
    clearPainted(entry.painted);
    for (const mark of entry.commandMarks) mark.dispose();
    entry.commandMarks = [];
    entry.commandCursor = null;
    entry.term.clear();
    entry.term.clearSelection();
  }

  /** 有没有可供「转到上 / 下一个命令」的位置 */
  hasCommandMarks(id: string): boolean {
    return Boolean(this.terms.get(id)?.commandMarks.some((mark) => mark.line >= 0));
  }

  /**
   * 转到上 / 下一个命令。
   *
   * 位置来自「敲回车那一刻」埋下的 marker，所以不需要识别提示符。
   * 跳完把游标停在落点：再按一次才会继续往同方向走一步；
   * 用户滚过滚轮就把游标清零，下次重新从光标位置起算。
   */
  jumpCommand(id: string, direction: -1 | 1): boolean {
    const entry = this.terms.get(id);
    if (!entry) return false;
    const rows = entry.commandMarks
      .filter((mark) => mark.line >= 0)
      .map((mark) => mark.line)
      .sort((a, b) => a - b);
    if (!rows.length) return false;

    const buffer = entry.term.buffer.active;
    // 游标 = 上一次跳到的行；没跳过就从光标所在行起算（刚敲完的命令在光标上方一行）。
    // 用户自己滚过滚轮后游标清零（见 createTerm 的 wheel 监听），重新跟着光标走。
    const base = entry.commandCursor ?? buffer.baseY + buffer.cursorY;
    const target =
      direction < 0 ? [...rows].reverse().find((row) => row < base) : rows.find((row) => row > base);
    if (target === undefined) {
      if (direction > 0) {
        entry.commandCursor = null;
        entry.term.scrollToBottom();
      }
      return false;
    }
    entry.commandCursor = target;
    this.scrollToRow(entry, target);
    // 落点还在屏幕内时视口滚不动，靠选中这一行给出可见的反馈，
    // 顺手也把「跳到的那条命令」变成可以直接复制的
    const line = buffer.getLine(target);
    if (line) {
      entry.term.select(
        0,
        target,
        Math.max(1, Math.min(entry.term.cols, line.translateToString(true).length)),
      );
    }
    return true;
  }

  /** 把当前选中的单行文本加成一条高亮规则（同文本的其它位置会一起上色） */
  markSelection(id: string, color: string): AddResult {
    const entry = this.terms.get(id);
    if (!entry?.term.hasSelection()) return "empty";
    return addHighlight(entry.term.getSelection(), color);
  }

  /** 高亮管理窗口用：某段文本在**当前**会话里有多少处 */
  highlightCount(text: string): number {
    const entry = this.activeId ? this.terms.get(this.activeId) : undefined;
    if (!entry || !text.trim()) return 0;
    return findMatches(entry.term, text, 500).length;
  }

  /** 查找条用：当前视口顶部在缓冲区里的行号 */
  viewportLine(id: string): number {
    return this.terms.get(id)?.term.buffer.active.viewportY ?? 0;
  }

  scrollToLine(id: string, line: number): void {
    const entry = this.terms.get(id);
    if (entry) this.scrollToRow(entry, line);
  }

  /**
   * 把视口滚到缓冲区的某一行。
   *
   * 不走 `Terminal.scrollToLine()`：那份实现依赖 xterm 自己同步滚动位置，
   * 在当前版本上实测下来视口纹丝不动。DOM 渲染器里的视口就是个真滚动容器，
   * 直接设 `scrollTop` 反而最可靠 —— 它本来就是鼠标滚轮走的那条路径，
   * 设完之后 xterm 会自己把缓冲区位置与画面同步过来。
   */
  private scrollToRow(entry: TermEntry, line: number): void {
    const viewport = entry.el.querySelector<HTMLElement>(".xterm-viewport");
    const buffer = entry.term.buffer.active;
    // scrollHeight 正好等于「缓冲区行数 × 行高」，用它换算行高，
    // 不用去碰 xterm 的私有尺寸字段
    const rowHeight = viewport && buffer.length > 0 ? viewport.scrollHeight / buffer.length : 0;
    if (!viewport || !rowHeight) {
      entry.term.scrollToLine(line);
      return;
    }
    const max = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
    viewport.scrollTop = Math.min(max, Math.max(0, Math.round(line * rowHeight)));
  }

  /** 某个会话是否有「用户还没看过」的新输出 */
  hasUnread(id: string): boolean {
    return this.unread.has(id);
  }

  /** 把某个会话标回已读（切到它、或切到它所在的标签时调用） */
  clearUnread(id: string): void {
    if (this.unread.delete(id)) this.emit();
  }

  clearUnreadMany(ids: string[]): void {
    let changed = false;
    for (const id of ids) if (this.unread.delete(id)) changed = true;
    if (changed) this.emit();
  }

  /** 当前挂在本地终端池里的会话 id（独立窗口同步归属用） */
  sessionIds(): string[] {
    return [...this.order];
  }

  /** 只清理本地状态：终端、记录、顺序。不碰后端会话 */
  private forget(id: string): void {
    const index = this.order.indexOf(id);
    const entry = this.terms.get(id);
    if (!entry && !this.records.has(id)) return;
    if (entry) {
      // 先撤掉自己挂上去的东西：定时器、装饰、marker 都跟着这个实例走
      if (entry.paintTimer) window.clearTimeout(entry.paintTimer);
      clearPainted(entry.painted);
      for (const mark of entry.commandMarks) mark.dispose();
      entry.commandMarks = [];
      entry.completeEl?.remove();
      entry.completeEl = null;
      entry.complete = null;
    }
    entry?.zmodem.dispose();
    entry?.term.dispose();
    entry?.el.remove();
    this.terms.delete(id);
    this.records.delete(id);
    this.pasteQuiet.delete(id);
    this.unread.delete(id);
    this.order = this.order.filter((item) => item !== id);
    if (this.activeId === id) {
      this.activeId = this.order[Math.min(index, this.order.length - 1)] ?? null;
      this.syncActiveDom();
    }
    this.emit();
  }

  async closeAll(): Promise<void> {
    for (const id of [...this.order]) await this.close(id);
  }

  activate(id: string): void {
    if (!this.records.has(id)) return;
    this.setActive(id);
    this.emit();
  }

  async rename(id: string, title: string): Promise<void> {
    const trimmed = title.trim();
    if (!trimmed) return;
    try {
      const info = await api.sessionRename(id, trimmed);
      const current = this.records.get(id);
      if (current) this.records.set(id, { ...current, ...info });
      this.emit();
    } catch (error) {
      toast(errorText(error), true);
    }
  }

  applyTheme(): void {
    const theme = resolveTheme(getPrefs().theme);
    for (const entry of this.terms.values()) {
      entry.term.options.theme = terminalTheme(theme, entry.profile);
    }
  }

  /** 字号变更后统一应用并重排（会话不断开，后端 reshell 也不需要） */
  applyFontSize(size: number): void {
    for (const entry of this.terms.values()) {
      entry.term.options.fontSize = size;
      // 字号变了行列数就变了，必须重新 fit 并同步给远端 pty
      if (entry.el.offsetParent) this.fit(entry.id);
    }
  }

  fitActive(): void {
    if (this.activeId) this.fit(this.activeId);
  }

  /** 把键盘焦点还给当前会话（命令面板关闭、填入命令之后用） */
  focusActive(): void {
    if (this.activeId) this.terms.get(this.activeId)?.term.focus();
  }

  /** 分屏时一次 fit 一个标签里的所有会话（隐藏的会被跳过） */
  fitMany(ids: string[]): void {
    for (const id of ids) this.fit(id);
  }

  /** 终端实例对应的挂载点：由 Workspace 决定放进哪个分屏容器 */
  termElement(id: string): HTMLElement | undefined {
    return this.terms.get(id)?.el;
  }

  /** 查找条用：拿到某个会话的搜索能力 */
  searchAddon(id: string): SearchAddon | undefined {
    return this.terms.get(id)?.search;
  }

  private fit(id: string): void {
    const entry = this.terms.get(id);
    if (!entry || !entry.el.offsetParent) return;
    try {
      entry.fit.fit();
    } catch {
      /* 容器尚未完成布局 */
    }
  }

  private createTerm(id: string, banner?: string): TermEntry {
    const el = document.createElement("div");
    el.className = "term-item";
    el.dataset.session = id;

    // 终端实例建在前、shell_open 在后，此刻还不知道本次协商的 TERM，
    // 先按本应用声明的默认类型上色；连上后 applyProfile 会按实际情况修正。
    const profile = detectTerminal(null);

    const term = new Terminal({
      fontFamily: FONT_FAMILY,
      fontSize: getPrefs().termFontSize,
      lineHeight: 1.24,
      cursorBlink: true,
      scrollback: 10000,
      theme: terminalTheme(resolveTheme(getPrefs().theme), profile),
      // 查找高亮用的是 decoration（xterm 里仍标记为 proposed），
      // 这个开关只影响我们自己创建实例的行为，不放宽任何外部输入
      allowProposedApi: true,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    const search = new SearchAddon();
    term.loadAddon(search);
    term.open(el);
    this.pool?.appendChild(el);

    const entry: TermEntry = {
      id,
      el,
      term,
      fit,
      search,
      tracker: new LineTracker(),
      profile,
      // 每次 connect 都复用同一个终端实例，探测器也跟着复用：
      // 断线重连后不用重新初始化，rz / sz 照样能用
      zmodem: new ZmodemChannel({
        writeTerminal: (data) => term.write(data),
        writePty: (data) => {
          void api.shellWrite(id, bytesToBase64(data)).catch(() => undefined);
        },
        pendingBytes: () => api.shellPending(id),
        onBusyChange: (busy) => {
          if (!busy) window.requestAnimationFrame(() => term.focus());
        },
      }),
      notified: false,
      replaying: false,
      pending: [],
      commandMarks: [],
      commandCursor: null,
      painted: [],
      paintTimer: 0,
      complete: null,
      completeEl: null,
    };
    this.terms.set(id, entry);

    // 分屏后点哪一半就把焦点给哪一半；也保证状态栏、标签标题跟着切换
    el.addEventListener(
      "pointerdown",
      () => {
        if (this.activeId !== id) this.activate(id);
      },
      true,
    );

    this.guardPaste(entry);

    // 终端快捷键：与右键菜单一一对应（菜单右侧的提示读的是当前配置）。
    //
    // 自定义处理器返回 false 时 xterm 不再处理这个按键，也就不会写进 pty；
    // 同时显式 preventDefault —— 否则 Ctrl+Shift+A（浏览器「搜索标签页」）
    // 这类默认行为会从 WebView 那一层接过去。
    term.attachCustomKeyEventHandler((event) => {
      if (event.type !== "keydown") return true;
      const key = event.key;
      const mod = event.ctrlKey || event.metaKey;
      const shift = event.shiftKey;

      const run = (action: () => void): boolean => {
        event.preventDefault();
        action();
        return false;
      };

      const completionOpen = Boolean(entry.complete?.items.length);

      // Alt+1…9：直接填入对应序号的候选（补全列表的固定上下文按键）
      if (event.altKey && !mod && !shift && key.length === 1 && key >= "1" && key <= "9") {
        if (completionOpen) {
          const index = Number(key) - 1;
          if (index < (entry.complete?.items.length ?? 0)) {
            return run(() => this.acceptCompletion(id, index));
          }
        }
      }

      // 历史补全上拉框打开时，方向键 / Esc / Enter 优先服务补全；
      // Tab 留给终端自己的 shell 补全，不用来填入历史候选
      if (completionOpen && !mod && !event.altKey) {
        if (key === "ArrowDown") return run(() => this.moveCompletion(id, 1));
        if (key === "ArrowUp") return run(() => this.moveCompletion(id, -1));
        if (key === "Escape") return run(() => this.hideCompletion(id));
        if (key === "Enter" && (entry.complete?.index ?? -1) >= 0) {
          return run(() => this.acceptCompletion(id));
        }
        // 左右移动光标后行缓冲与输入不再一一对应，先收起上拉框，按键照常交给终端
        if (key === "ArrowLeft" || key === "ArrowRight" || key === "Home" || key === "End") {
          this.hideCompletion(id);
          return true;
        }
      }

      // 纯 Ctrl+字母 是远端 shell / readline / 程序自己的输入，一律放行；
      // 其余组合才按「快捷键表 → 终端动作」匹配，提示文案与右键菜单共用同一份绑定
      if (isTerminalPassthrough(event)) return true;
      const action = matchShortcut(event, "terminal", shortcutBinding);
      if (!action) return true;

      switch (action) {
        // Alt+Enter / Alt+→（默认）：自动填入历史补全当前高亮项（没选就取第一条）；
        // 上拉框还没打开时先按当前输入现算一次
        case "term.acceptCompletion":
        case "term.acceptCompletionAlt":
          if (!completionOpen) this.refreshCompletion(id, "");
          return run(() => {
            if (entry.complete?.items.length) this.acceptCompletion(id);
          });
        // Shift+Del / Shift+Ins：Windows 上这对组合是「剪切 / 粘贴」，
        // 终端里没有剪切，落到「复制」才是用户真正想要的
        case "term.copy":
          return run(() =>
            void this.copySelection(id).then((ok) => {
              if (!ok) toast("复制失败：系统拒绝了剪贴板访问", true);
            }),
          );
        case "term.paste":
          return run(() => void this.pasteFromClipboard(id));
        case "term.pasteSelection":
          return run(() => {
            const text = this.selectionText(id);
            if (text) void this.pasteInto(id, text);
          });
        case "term.selectAll":
          return run(() => this.selectAll(id));
        // 清屏只在普通缓冲区接管：vim / less 这类全屏程序自己要用它重绘，
        // 而且那边也没有「提示符行」可顶
        case "term.clearScreen":
          if (this.terms.get(id)?.term.buffer.active.type !== "normal") return true;
          return run(() => this.clearScreen(id));
        case "term.prevCommand":
          return run(() => {
            if (!this.jumpCommand(id, -1)) toast("已经到最早的一条命令了");
          });
        case "term.nextCommand":
          return run(() => {
            if (!this.jumpCommand(id, 1)) toast("已经到最新一条命令了");
          });
        default:
          return true;
      }
    });

    // 原生右键菜单在终端里毫无用处（复制粘贴都有自己的实现），
    // 一律换成自定义菜单：位置就取鼠标落点。
    el.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.activate(id);
      entry.term.focus();
      this.onTermContextMenu?.(id, event);
    });

    // 输出落屏后补画高亮：新打印出来的内容也要上色（去抖，别按 chunk 扫缓冲区）
    term.onWriteParsed(() => {
      this.schedulePaint(id);
      this.syncTrackerFromScreen(entry);
    });

    // 用户自己滚轮翻过页：「转到上/下一个命令」的游标就失效了，
    // 下次从当前光标位置重新起算（否则会从上次的落点继续，看起来跳错地方）
    el.addEventListener(
      "wheel",
      () => {
        entry.commandCursor = null;
      },
      { passive: true },
    );

    if (banner) term.writeln(banner);

    term.onData((data) => this.handleTermData(id, entry, data));

    term.onResize(({ cols, rows }) => {
      void api.shellResize(id, cols, rows).catch(() => undefined);
      if (entry.completeEl) this.positionCompletion(entry);
    });
    // 滚轮翻看回滚缓冲区后，光标行在视口里的位置会变，补全框要跟着换方向/换位置
    term.onScroll(() => {
      if (entry.completeEl) this.positionCompletion(entry);
    });

    return entry;
  }

  /**
   * 终端粘贴统一入口：捕获阶段拦下 DOM 的 paste 事件（Ctrl+V 等）。
   *
   * 全部交给自己的 `pasteInto`：
   * - 多行内容先弹确认（从文档里粘 20 行 SQL 不能一口气执行 20 条）；
   * - 单行也不放给 xterm 自带的粘贴处理，因为那会触发 onUserInput
   *   把当前选区清掉，而粘贴不该让已选中的内容消失。
   * 换行归一化与 bracketed paste 仍按 xterm 的规则在 `pasteText` 里处理。
   */
  private guardPaste(entry: TermEntry): void {
    entry.el.addEventListener(
      "paste",
      (event: ClipboardEvent) => {
        const text = event.clipboardData?.getData("text") ?? "";
        if (!text) return;
        event.preventDefault();
        event.stopPropagation();
        void this.pasteInto(entry.id, text);
      },
      true,
    );
  }

  /**
   * 记一个「命令所在行」。
   * 用 marker 而不是行号：之后的输出会把内容往下推、回滚超限时整行会被裁掉，
   * marker 会跟着走 / 自动失效，跳转逻辑不用做任何补偿。
   */
  private markCommand(id: string): void {
    const entry = this.terms.get(id);
    if (!entry) return;
    const buffer = entry.term.buffer.active;
    // 备用缓冲区（vim / less）里没有「提示符行」这回事
    if (buffer.type !== "normal") return;
    const marker = entry.term.registerMarker(0);
    if (!marker) return;
    entry.commandMarks.push(marker);
    if (entry.commandMarks.length > COMMAND_MARK_LIMIT) entry.commandMarks.shift()?.dispose();
    entry.commandCursor = null;
  }

  /** 去抖重画高亮：没有规则时什么都不做 */
  private schedulePaint(id: string): void {
    const entry = this.terms.get(id);
    if (!entry || !getPrefs().highlights.length) return;
    if (entry.paintTimer) window.clearTimeout(entry.paintTimer);
    entry.paintTimer = window.setTimeout(() => {
      entry.paintTimer = 0;
      this.paintNow(id);
    }, PAINT_DEBOUNCE);
  }

  private paintNow(id: string): void {
    const entry = this.terms.get(id);
    if (!entry) return;
    if (entry.paintTimer) {
      window.clearTimeout(entry.paintTimer);
      entry.paintTimer = 0;
    }
    clearPainted(entry.painted);
    entry.painted = paintHighlights(entry.term, getPrefs().highlights);
  }

  private setActive(id: string | null): void {
    this.activeId = id;
    if (id) this.unread.delete(id);
    this.syncActiveDom();
    if (!id) return;
    window.requestAnimationFrame(() => {
      this.fit(id);
      this.terms.get(id)?.term.focus();
    });
  }

  private syncActiveDom(): void {
    for (const [key, entry] of this.terms) {
      entry.el.classList.toggle("active", key === this.activeId);
    }
  }

  private markClosed(id: string, reason: string): void {
    const record = this.records.get(id);
    const entry = this.terms.get(id);
    if (record) {
      record.status = "closed" as SessionStatus;
      if (reason) record.message = reason;
    }
    if (entry && !entry.notified) {
      entry.notified = true;
      this.hideCompletion(id);
      // 连接断了，正在跑的 rz / sz 不可能再继续，先把进度卡片收掉
      entry.zmodem.abortTransfer();
      const suffix = reason ? `：${reason}` : "";
      entry.term.write(
        `\r\n\x1b[2m[连接已断开${suffix}]\x1b[0m\r\n\x1b[2m[按 Enter 重新连接]\x1b[0m\r\n`,
      );
    }
    this.emit();
  }

  dispose(): void {
    this.disposers.forEach((fn) => fn());
    this.disposers = [];
    this.observer?.disconnect();
    for (const entry of this.terms.values()) {
      if (entry.paintTimer) window.clearTimeout(entry.paintTimer);
      entry.term.dispose();
    }
    this.terms.clear();
  }
}
