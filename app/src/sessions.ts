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
import { Terminal } from "@xterm/xterm";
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
import { getPrefs } from "./prefs";
import { pushHistory } from "./stores/history";
import { detectTerminal, resolveTheme, terminalTheme, type TerminalProfile } from "./theme";
import { dialog, errorText, escapeHtml, toast } from "./ui";
import { ZmodemChannel } from "./zmodem";

const FONT_FAMILY = 'ui-monospace, "Cascadia Code", "JetBrains Mono", Consolas, "Courier New", monospace';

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

/**
 * 追踪终端里的输入行，用于把「在终端里手敲的命令」也记进历史。
 * 只处理最常见的编辑键；遇到方向键等光标移动会把行标记为不可靠，
 * 但仍然记录（宁可偶尔记错，也不要漏掉命令）。
 */
class LineTracker {
  private buffer = "";

  /** 返回本次写入里所有执行过的行：一次 data 里可能含多条命令（粘贴/宏） */
  feed(data: string): string[] {
    const committed: string[] = [];
    for (const ch of Array.from(data)) {
      const code = ch.codePointAt(0) ?? 0;
      if (ch === "\r") {
        const line = this.buffer.trim();
        if (line.length) committed.push(line);
        this.buffer = "";
      } else if (ch === "\n" || ch === "\x1b") {
        // 换行与转义序列（方向键等）不进入缓冲：
        // 光标移动会让缓冲与屏幕上真正的一行不完全一致，宁可少记也不记脏数据
      } else if (code === 127 || code === 8) {
        this.buffer = this.buffer.slice(0, -1);
      } else if (code === 3 || code === 21) {
        this.buffer = "";
      } else if (code >= 32) {
        if (this.buffer.length < 4096) this.buffer += ch;
      }
    }
    return committed;
  }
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
      this.observer = new ResizeObserver(() => this.fitActive());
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
    const payload = `${line}\r`;
    void api
      .shellWrite(id, bytesToBase64(new TextEncoder().encode(payload)))
      .catch(() => undefined);
    return true;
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

    if (banner) term.writeln(banner);

    term.onData((data) => {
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
        if (data === "\r" || data === "\n") void this.reconnect(id);
        return;
      }
      void api
        .shellWrite(id, bytesToBase64(new TextEncoder().encode(data)))
        .catch(() => undefined);
      const lines = entry.tracker.feed(data);
      // 命令同步：Workspace 在这个回调里把整行发给同组的其它会话。
      // 广播走 `writeLine` 直达 pty，不经过它们的 onData，所以不会循环。
      if (lines.length) this.onCommand?.(id, lines);
      if (!lines.length || !getPrefs().captureTerminalHistory) return;
      for (const line of lines) {
        void pushHistory({
          command: line,
          hostId: record.hostId,
          hostName: record.hostName,
          source: "terminal",
        });
      }
    });

    term.onResize(({ cols, rows }) => {
      void api.shellResize(id, cols, rows).catch(() => undefined);
    });

    return entry;
  }

  /**
   * 多行粘贴确认。
   *
   * 在终端容器的捕获阶段拦下 paste：xterm 默认会把整段文本直接灌进 pty，
   * 从文档里粘 20 行 SQL 就是一口气执行 20 条。这里只拦「粘贴」这一个动作，
   * 正常键入、单行粘贴完全不受影响；确认后仍然交回 `term.paste()`，
   * 这样 bracketed paste 等终端能力保持原样。
   */
  private guardPaste(entry: TermEntry): void {
    entry.el.addEventListener(
      "paste",
      (event: ClipboardEvent) => {
        const text = event.clipboardData?.getData("text") ?? "";
        if (!text) return;
        if (this.pasteQuiet.has(entry.id)) return;
        const lines = countPasteLines(text);
        if (lines <= 1) return;
        event.preventDefault();
        event.stopPropagation();
        void this.confirmPaste(entry, text, lines);
      },
      true,
    );
  }

  private async confirmPaste(entry: TermEntry, text: string, lines: number): Promise<void> {
    const record = this.records.get(entry.id);
    const result = await dialog({
      title: "粘贴多行内容",
      body: `将向「${escapeHtml(record?.title ?? "当前会话")}」粘贴 <b>${lines}</b> 行文本。<br />
        多行内容会被一次性送到远端执行，请确认不是误操作。`,
      actions: [{ label: "取消" }, { label: "粘贴", primary: true }, { label: "本次会话不再提示" }],
    });
    if (!result || result.action === "取消") return;
    if (result.action === "本次会话不再提示") this.pasteQuiet.add(entry.id);
    // 弹窗期间会话可能已经被关掉，别往废弃实例里写
    if (this.terms.get(entry.id) !== entry) return;
    entry.term.paste(text);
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
    for (const entry of this.terms.values()) entry.term.dispose();
    this.terms.clear();
  }
}
