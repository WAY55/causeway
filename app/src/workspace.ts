/**
 * 舞台（标签页 + 内容区）。
 *
 * 标签是统一的：终端会话与「命令 / SFTP / 隧道 / 设置」工具页共用一条标签栏，
 * 这样多会话切换与工具页切换是同一套心智模型，不会出现两套导航。
 *
 * 分屏：一个终端标签可以持有 1–2 个会话（左右或上下），每个分屏是**独立会话**
 * （独立 SSH 连接、独立 xterm 实例），只是共享同一个标签位。之所以不做成
 * 「两个标签」：分屏的意义就是「同一件事的两个视角」，切走时应该一起走。
 */

import type { SearchAddon } from "@xterm/addon-search";

import { api, closeSelfWindow, type Host, type TabSpec } from "./api";
import { onBus } from "./bus";
import { getPrefs, shortcutBinding } from "./prefs";
import type { Sessions } from "./sessions";
import { displayCombo } from "./shortcuts";
import { openTerminalMenu } from "./term-menu";
import { findDecorations, resolveTheme } from "./theme";
import {
  closePopover,
  dialog,
  errorText,
  escapeHtml,
  icon,
  isPopoverOpen,
  popover,
  promptText,
  toast,
  type View,
} from "./ui";
import { mountCommand } from "./views/command";
import { openHighlightManager } from "./views/highlight-manager";
import { mountSettings } from "./views/settings";
import { mountSftp } from "./views/sftp";
import { mountTunnels } from "./views/tunnels";

export type ToolKey = "command" | "sftp" | "tunnels";

export const TOOL_META: Record<ToolKey, { label: string; icon: string }> = {
  command: { label: "命令", icon: "play" },
  sftp: { label: "SFTP", icon: "layers" },
  tunnels: { label: "隧道", icon: "refresh" },
};

/** 分屏方向：row = 左右并排，column = 上下堆叠 */
export type SplitDir = "row" | "column";

/**
 * 标签分组。
 *
 * 分组只活在标签栏里（会话关了组自然散掉），不落盘：它描述的是「这次
 * 工作怎么摆」，不是主机配置。`sync` 是组级的命令同步开关。
 */
interface TabGroup {
  id: string;
  name: string;
  /** 0–5，对应 styles.css 里的组色板 */
  color: number;
  sync: boolean;
  /** 折叠成一个胶囊：标签多时用来降噪 */
  collapsed: boolean;
}

/**
 * 标签拖拽的落点。
 *
 *   · `split`  —— 落在终端标签中央：把来源并入目标标签的第二屏（并排分屏）；
 *   · `group`  —— 落在组头胶囊上（或按住 Shift 拖到标签中央）：加入该分组；
 *   · `insert` —— 落在标签左右边缘：调整顺序，同时按锚点归属进出分组。
 */
type DropPlan =
  | { kind: "none" }
  | { kind: "split"; anchorKey: string }
  | { kind: "group"; groupId: string | null; anchorKey: string | null }
  | { kind: "insert"; anchorKey: string | null; before: boolean; group: string | null };

type TermTab = {
  key: string;
  kind: "term";
  /** 最多两个会话：[主屏, 拆分屏] */
  sessionIds: string[];
  split: SplitDir;
  group?: string;
};

type ToolTab = { key: string; kind: "tool"; hostId: string; tool: ToolKey; group?: string };
type SettingsTab = { key: string; kind: "settings"; group?: string };

type Tab = TermTab | ToolTab | SettingsTab;

const SETTINGS_KEY = "settings";

const GROUP_COLORS = 6;

/** 查找条上的三个开关，和 SearchAddon 的选项名一一对应 */
type FindOptions = { regex: boolean; caseSensitive: boolean; wholeWord: boolean };

export class Workspace {
  private tabs: Tab[] = [];
  private activeKey: string | null = null;
  private view: View | null = null;
  private viewKey: string | null = null;
  private mountSeq = 0;
  private lastActiveSession: string | null = null;
  /** 关闭某一分屏期间不要因为活动会话变化把标签页拽走 */
  private closingPane = false;
  /**
   * 正在按快照重建标签（拆窗失败回滚 / 跨窗口收编）。
   * 这期间会话记录会先于标签出现，`syncWithSessions` 的「补挂孤儿会话」
   * 必须让路，否则会先建出一堆单会话标签，再被真正的分屏标签覆盖。
   */
  private adopting = 0;
  /** 每个终端标签的分屏容器 */
  private termViews = new Map<string, HTMLElement>();

  /** 标签分组（顺序无关，标签通过 `group` 字段归属） */
  private groups = new Map<string, TabGroup>();
  private groupSeq = 0;
  /** 正在被拖动的标签 key（拖拽合并 / 调整顺序 / 拖出成窗口共用） */
  private dragKey: string | null = null;
  /** 本轮拖拽的落点计划：dragover 时算好，drop 时照着执行 */
  private dropPlan: DropPlan = { kind: "none" };
  /** 本轮拖拽是否已在标签栏内落过（drop 已处理），dragend 据此判断要不要拆窗 */
  private dropHandled = false;
  /** 本轮拖拽是否被 Esc 取消：取消不该被当成「拖到栏外松手」 */
  private dragCanceled = false;
  /** 拖拽期间被推迟的重绘（重绘会重建标签 DOM，把正在拖的元素换掉） */
  private renderPending = false;
  /** 主窗口还是独立窗口：独立窗口不提供「新建会话」，但保留标签栏 */
  private mode: "main" | "detached";

  private tabsEl!: HTMLElement;
  private tabbarEl!: HTMLElement;
  private mainEl!: HTMLElement;
  private emptyEl!: HTMLElement;
  private termPool!: HTMLElement;
  private toolHost!: HTMLElement;

  /* 查找条 */
  private findEl!: HTMLElement;
  private findInput!: HTMLInputElement;
  private findCount!: HTMLElement;
  private findTerm = "";
  private findTarget: string | null = null;
  private findAddon: SearchAddon | null = null;
  private findUnsub: (() => void) | null = null;
  /** 查找选项（一次查找的临时偏好，不落盘） */
  private findOptions: FindOptions = { regex: false, caseSensitive: false, wholeWord: false };
  /** 上一次动作是「查找全部」：计数按总数显示，而不是「第几个 / 共几个」 */
  private findAll = false;

  private sessions: Sessions;
  private getHosts: () => Host[];
  private listeners = new Set<() => void>();
  private unsubscribeSessions: () => void;
  private unsubscribeHosts: () => void;
  /** 挂在 document 上的拖拽监听（dispose 时移除） */
  private docListeners: Array<() => void> = [];

  constructor(
    stage: HTMLElement,
    sessions: Sessions,
    getHosts: () => Host[],
    options: { mode?: "main" | "detached" } = {},
  ) {
    this.sessions = sessions;
    this.getHosts = getHosts;
    this.mode = options.mode ?? "main";
    this.build(stage);
    sessions.attachPool(this.termPool);
    // 命令同步的唯一落点：Session 里敲回车 → 这里决定要不要转发给同组会话
    sessions.onCommand = (sessionId, lines) => this.broadcastCommand(sessionId, lines);
    // 终端里点右键：原生菜单在会话里没用，换成这一套菜单
    sessions.onTermContextMenu = (sessionId, event) => {
      openTerminalMenu({
        sessions: this.sessions,
        sessionId,
        x: event.clientX,
        y: event.clientY,
        find: () => this.openFind(),
        manageHighlights: () => openHighlightManager(this.sessions),
      });
    };
    this.unsubscribeSessions = sessions.onChange(() => this.syncWithSessions());
    // 主机是异步加载的：空状态里的「常去主机」要在数据到位后补上，
    // 否则首次启动（还没开过会话）时会看到一片空白卡片
    this.unsubscribeHosts = onBus("hosts", () => {
      if (!this.tabs.length) this.renderEmpty();
      // 主机改了「生产环境」标记：已开的终端角标要跟着变
      else this.renderTermViews();
    });
    this.render();
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }

  private build(stage: HTMLElement): void {
    stage.innerHTML = `
      <div class="tabbar">
        <div class="tabs" role="tablist"></div>
        <div class="tabbar-actions"></div>
      </div>
      <div class="stage-main">
        <div class="term-pool"></div>
        <div class="find-bar" id="term-find" hidden>
          <span class="find-icon">${icon("search", 13)}</span>
          <input data-find-input placeholder="在终端中查找" spellcheck="false" />
          <span class="find-count" data-find-count></span>
          <button type="button" class="icon-btn" data-find-prev title="查找上一个（Shift+Enter）">${icon("up", 13)}</button>
          <button type="button" class="icon-btn" data-find-next title="查找下一个（Enter）">${icon("down", 13)}</button>
          <button type="button" class="find-text" data-find-all title="高亮全部匹配，不移动视口">查找全部</button>
          <span class="find-sep"></span>
          <button type="button" class="find-toggle" data-find-opt="regex" title="使用正则表达式">.*</button>
          <button type="button" class="find-toggle" data-find-opt="caseSensitive" title="区分大小写">Aa</button>
          <button type="button" class="find-toggle" data-find-opt="wholeWord" title="全词匹配">ab|</button>
          <button type="button" class="icon-btn" data-find-close title="关闭（Esc）">${icon("close", 12)}</button>
        </div>
        <div class="tool-host" hidden></div>
      </div>
      <div class="stage-empty"></div>`;

    this.tabsEl = stage.querySelector<HTMLElement>(".tabs")!;
    this.tabbarEl = stage.querySelector<HTMLElement>(".tabbar")!;
    this.mainEl = stage.querySelector<HTMLElement>(".stage-main")!;
    this.termPool = stage.querySelector<HTMLElement>(".term-pool")!;
    this.toolHost = stage.querySelector<HTMLElement>(".tool-host")!;
    this.emptyEl = stage.querySelector<HTMLElement>(".stage-empty")!;
    this.findEl = stage.querySelector<HTMLElement>("#term-find")!;
    this.findInput = stage.querySelector<HTMLInputElement>("[data-find-input]")!;
    this.findCount = stage.querySelector<HTMLElement>("[data-find-count]")!;
    this.bindFindBar();

    this.tabsEl.addEventListener("click", (event) => {
      const target = event.target as HTMLElement;
      // 组头里的小三角只负责折叠/展开，不再弹组菜单
      const caret = target.closest<HTMLElement>("[data-group-toggle]");
      if (caret?.dataset.groupToggle) {
        this.toggleGroupCollapsed(caret.dataset.groupToggle);
        return;
      }
      const groupHead = target.closest<HTMLElement>("[data-group-head]");
      if (groupHead?.dataset.groupHead) {
        this.openGroupMenu(groupHead.dataset.groupHead, groupHead);
        return;
      }
      const tabNode = target.closest<HTMLElement>("[data-tab]");
      if (!tabNode) return;
      const key = tabNode.dataset.tab as string;
      if (target.closest("[data-tab-close]")) {
        void this.closeKey(key);
        return;
      }
      this.activateKey(key);
    });

    this.tabsEl.addEventListener("auxclick", (event) => {
      if (event.button !== 1) return;
      const tabNode = (event.target as HTMLElement).closest<HTMLElement>("[data-tab]");
      if (tabNode?.dataset.tab) void this.closeKey(tabNode.dataset.tab);
    });

    this.tabsEl.addEventListener("dblclick", async (event) => {
      const tabNode = (event.target as HTMLElement).closest<HTMLElement>("[data-tab]");
      if (!tabNode?.dataset.tab) return;
      await this.renameKey(tabNode.dataset.tab);
    });

    // 标签条只在横向排布，竖滚轮转成横滚（触控板与鼠标都好用）
    this.tabsEl.addEventListener(
      "wheel",
      (event) => {
        if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
        const room = this.tabsEl.scrollWidth - this.tabsEl.clientWidth;
        if (room <= 0) return;
        event.preventDefault();
        this.tabsEl.scrollLeft += event.deltaY;
      },
      { passive: false },
    );

    this.tabsEl.addEventListener("contextmenu", (event) => {
      const tabNode = (event.target as HTMLElement).closest<HTMLElement>("[data-tab]");
      if (!tabNode?.dataset.tab) return;
      event.preventDefault();
      this.openTabMenu(tabNode.dataset.tab, tabNode);
    });

    this.bindTabDrag();

    const actions = stage.querySelector<HTMLElement>(".tabbar-actions")!;

    const newButton = document.createElement("button");
    newButton.className = "tab-add";
    newButton.type = "button";
    const newCombo = shortcutBinding("session.new");
    newButton.title = newCombo ? `新建会话（${displayCombo(newCombo)}）` : "新建会话";
    newButton.innerHTML = icon("plus", 14);
    newButton.addEventListener("click", () => this.requestNewSession());
    // 独立窗口没有主机选择流程，不给「新建会话」入口
    if (this.mode === "main") actions.appendChild(newButton);

    const listButton = document.createElement("button");
    listButton.className = "icon-btn";
    listButton.type = "button";
    listButton.title = "所有标签";
    listButton.innerHTML = icon("sessions", 13);
    listButton.addEventListener("click", () => {
      if (isPopoverOpen(listButton)) {
        closePopover();
        return;
      }
      this.openTabList(listButton);
    });
    actions.appendChild(listButton);

    const closeButton = document.createElement("button");
    closeButton.className = "icon-btn";
    const closeCombo = shortcutBinding("tab.close");
    closeButton.title = closeCombo ? `关闭当前标签（${displayCombo(closeCombo)}）` : "关闭当前标签";
    closeButton.innerHTML = icon("close", 13);
    closeButton.addEventListener("click", () => void this.closeActive());
    actions.appendChild(closeButton);
  }

  /** 新建会话的回调由 main 注入（需要主机选择逻辑） */
  onNewSession: (() => void) | null = null;

  /** 按主机开会话的回调由 main 注入（重连、空状态快捷键都走这条） */
  onOpenHost: ((host: Host) => void) | null = null;

  /**
   * 分屏时按主机再开一个独立会话，返回会话 id；main 注入，避免 workspace 直接建连接。
   * 是异步的：没记住口令的主机要先让用户输入，取消时返回 null。
   */
  onCreateSessionFor: ((hostId: string) => Promise<string | null>) | null = null;

  requestNewSession(): void {
    this.onNewSession?.();
  }

  private findTab(key: string): Tab | undefined {
    return this.tabs.find((tab) => tab.key === key);
  }

  private findTabBySession(sessionId: string): TermTab | undefined {
    return this.tabs.find(
      (tab): tab is TermTab => tab.kind === "term" && tab.sessionIds.includes(sessionId),
    );
  }

  /* -------------------------------------------------- 标签操作 */

  openTerminal(sessionId: string, activate = true): void {
    const existing = this.findTabBySession(sessionId);
    const key = existing?.key ?? `term:${sessionId}`;
    if (!existing) {
      this.tabs.push({ key, kind: "term", sessionIds: [sessionId], split: "row" });
    }
    if (activate) this.activateKey(key);
  }

  openTool(hostId: string, tool: ToolKey): void {
    const key = `tool:${hostId}:${tool}`;
    if (!this.findTab(key)) this.tabs.push({ key, kind: "tool", hostId, tool });
    this.activateKey(key);
  }

  openSettings(): void {
    if (!this.findTab(SETTINGS_KEY)) this.tabs.push({ key: SETTINGS_KEY, kind: "settings" });
    this.activateKey(SETTINGS_KEY);
  }

  activateKey(key: string): void {
    const tab = this.findTab(key);
    if (!tab) return;
    this.activeKey = key;
    if (tab.kind === "term") {
      // 分屏标签：回到「上次聚焦的那一半」，没有就取主屏
      const focused = this.sessions.activeSessionId();
      const target = focused && tab.sessionIds.includes(focused) ? focused : tab.sessionIds[0];
      // 整块标签都算「看过了」：分屏的另一半有新输出也一并清掉
      this.sessions.clearUnreadMany(tab.sessionIds);
      this.sessions.activate(target);
    }
    // 折叠的组里点进来一个标签：组自动展开，否则活动标签会被藏起来
    if (tab.group) {
      const group = this.groups.get(tab.group);
      if (group?.collapsed) group.collapsed = false;
    }
    this.render();
    this.mountActiveTab();
    this.emit();
  }

  async closeKey(key: string): Promise<void> {
    const tab = this.findTab(key);
    if (!tab) return;
    const index = this.tabs.findIndex((item) => item.key === key);
    const wasActive = this.activeKey === key;
    this.tabs = this.tabs.filter((item) => item.key !== key);
    this.pruneGroups();

    if (wasActive) {
      // 先决定下一个标签，避免会话关闭事件里再次改 activeKey
      const next = this.tabs[Math.min(index, this.tabs.length - 1)] ?? null;
      this.activeKey = next?.key ?? null;
      if (!next) this.disposeView();
    }
    this.render();

    if (tab.kind === "term") {
      // 关闭期间会话还活在后端（await 中途），孤儿兜底不能把它补回标签
      this.park(tab.sessionIds);
      this.closingPane = true;
      try {
        for (const sessionId of [...tab.sessionIds]) await this.sessions.close(sessionId);
      } finally {
        this.closingPane = false;
        this.unpark(tab.sessionIds);
      }
    }

    if (this.activeKey) {
      this.activateKey(this.activeKey);
    } else {
      this.disposeView();
      this.render();
    }
    this.emit();
  }

  async closeActive(): Promise<void> {
    if (this.activeKey) await this.closeKey(this.activeKey);
  }

  /** 菜单栏 / 快捷键用：重连当前标签（已断开的会话才有效果） */
  async reconnectActive(): Promise<void> {
    if (!this.activeKey) return;
    await this.reconnectKey(this.activeKey);
  }

  /* -------------------------------------------------- 分屏 */

  /** 当前标签里「聚焦的那一屏」的会话 id；不是终端标签时为 null */
  activeSessionId(): string | null {
    const tab = this.activeTab();
    if (!tab || tab.kind !== "term") return null;
    const focused = this.sessions.activeSessionId();
    return focused && tab.sessionIds.includes(focused) ? focused : (tab.sessionIds[0] ?? null);
  }

  canSplitActive(): boolean {
    const tab = this.activeTab();
    return Boolean(tab && tab.kind === "term" && tab.sessionIds.length < 2);
  }

  isSplitActive(): boolean {
    const tab = this.activeTab();
    return Boolean(tab && tab.kind === "term" && tab.sessionIds.length > 1);
  }

  /** 菜单用：当前标签里是否有断开的会话（分屏时任一屏断开都算） */
  hasClosedSession(): boolean {
    const tab = this.activeTab();
    if (!tab || tab.kind !== "term") return false;
    return tab.sessionIds.some((id) => this.sessions.get(id)?.status === "closed");
  }

  /**
   * 把当前标签拆成两屏：新开一条独立 SSH 会话（不是复制终端），
   * 两边各自跑自己的命令，标签位只多出一半宽度，不多一个标签。
   */
  async splitActive(dir: SplitDir): Promise<void> {
    const tab = this.activeTab();
    if (!tab || tab.kind !== "term") {
      toast("先切到一个终端标签再分屏");
      return;
    }
    if (tab.sessionIds.length >= 2) {
      toast("当前标签已经分屏，先关掉一半再拆");
      return;
    }
    const record = this.sessions.get(tab.sessionIds[0]);
    if (!record) return;
    if (record.status === "closed") {
      toast("当前会话未连接，先重连再分屏", true);
      return;
    }
    // 这里可能要弹口令框，await 期间用户仍能切标签 / 关标签，所以回来后重新取
    const freshId = await this.onCreateSessionFor?.(record.hostId);
    if (!freshId) return;
    const live = this.findTab(tab.key);
    if (live?.kind !== "term" || live.sessionIds.length >= 2) {
      // 原标签已经不在了（或被别人拆过），新会话没地方挂，关掉它别留幽灵会话
      void this.sessions.close(freshId);
      return;
    }
    live.sessionIds.push(freshId);
    live.split = dir;
    this.render();
    this.mountActiveTab();
    this.emit();
    window.requestAnimationFrame(() => this.fitActiveTab());
  }

  /** 关闭分屏里的一屏；剩下一屏自动占满整个标签 */
  async closePane(tabKey: string, sessionId: string): Promise<void> {
    const tab = this.findTab(tabKey);
    if (tab?.kind !== "term") return;
    const rest = tab.sessionIds.filter((id) => id !== sessionId);
    if (!rest.length) {
      await this.closeKey(tabKey);
      return;
    }
    this.park([sessionId]);
    this.closingPane = true;
    try {
      await this.sessions.close(sessionId);
    } finally {
      this.closingPane = false;
      this.unpark([sessionId]);
    }
    const still = this.findTab(tabKey);
    if (still?.kind === "term") {
      still.sessionIds = rest;
      this.activeKey = tabKey;
      this.sessions.activate(rest[0]);
    }
    this.render();
    this.mountActiveTab();
    this.fitActiveTab();
  }

  /** 菜单 / 快捷键：有关闭目标时关一屏，否则关整个标签 */
  closeActivePane(): void {
    const tab = this.activeTab();
    const sessionId = this.activeSessionId();
    if (!tab || tab.kind !== "term" || !sessionId || tab.sessionIds.length < 2) {
      void this.closeActive();
      return;
    }
    void this.closePane(tab.key, sessionId);
  }

  async closeAll(): Promise<void> {
    if (!this.tabs.length) return;
    const keys = this.tabs.map((tab) => tab.key);
    if (!(await this.confirmCloseMany("关闭全部标签", keys, "全部关闭"))) return;
    for (const key of keys) await this.closeKey(key);
  }

  /** 关掉除 keep 之外的标签（右键菜单用） */
  async closeOthers(keep: string): Promise<void> {
    const keys = this.tabs.filter((tab) => tab.key !== keep).map((tab) => tab.key);
    if (!keys.length) {
      this.activateKey(keep);
      return;
    }
    if (!(await this.confirmCloseMany("关闭其它标签", keys, "关闭其它"))) return;
    for (const key of keys) await this.closeKey(key);
    this.activateKey(keep);
  }

  /**
   * 批量关闭前算一份「将要失去什么」：会话数 + 前几个标签名。
   * 关掉标签 = 断开远端连接，正在跑的命令会被中断，这一步必须让人看见。
   */
  private closeTargets(keys: string[]): { sessions: number; names: string[] } {
    const wanted = new Set(keys);
    let sessions = 0;
    const names: string[] = [];
    for (const tab of this.tabs) {
      if (!wanted.has(tab.key)) continue;
      if (tab.kind === "term") sessions += tab.sessionIds.length;
      if (names.length < 3) names.push(this.tabMeta(tab).title);
    }
    return { sessions, names };
  }

  /** 批量关闭确认；只关工具页（不含任何会话）时不打扰 */
  private async confirmCloseMany(title: string, keys: string[], confirmLabel: string): Promise<boolean> {
    const { sessions, names } = this.closeTargets(keys);
    if (!sessions) return true;
    const extra = keys.length > names.length ? `<br />…等 ${keys.length} 个标签` : "";
    const result = await dialog({
      title,
      body: `将断开 <b>${sessions}</b> 个会话的远端连接，正在运行的命令会被中断：<br />· ${names
        .map((name) => escapeHtml(name))
        .join("<br />· ")}${extra}`,
      actions: [{ label: "取消" }, { label: confirmLabel, primary: true, danger: true }],
    });
    return Boolean(result && result.action === confirmLabel);
  }

  private async renameKey(key: string): Promise<void> {
    const tab = this.findTab(key);
    if (tab?.kind !== "term") return;
    // 分屏时改「当前聚焦的那一屏」，符合「点到哪就改哪」的直觉
    const focused = this.sessions.activeSessionId();
    const sessionId = focused && tab.sessionIds.includes(focused) ? focused : tab.sessionIds[0];
    const record = this.sessions.get(sessionId);
    if (!record) return;
    const title = await promptText("重命名会话", record.title, "会话标题");
    if (title) await this.sessions.rename(sessionId, title);
  }

  /**
   * 重新连接：**原地**复用同一个会话 id 与终端实例。
   *
   * 这里必须和终端里按回车走同一条路径（`Sessions.reconnect`）。早先是
   * 「关旧标签再按主机重开」，结果是标签跳到末尾、分组丢失、滚动缓冲清空 ——
   * 用户看到的是「重连把会话弄丢了」。分屏时把断开的屏逐块接回来，没断的不动。
   */
  private async reconnectKey(key: string): Promise<void> {
    const tab = this.findTab(key);
    if (tab?.kind !== "term") return;
    const closed = tab.sessionIds.filter((id) => this.sessions.get(id)?.status === "closed");
    if (!closed.length) {
      toast("这个标签里的会话都还连着，不需要重连");
      return;
    }
    for (const id of closed) await this.sessions.reconnect(id);
  }

  /* -------------------------------------------------- 标签分组与拖拽 */

  /**
   * 标签拖拽。两种落点：
   *   · 落在另一个标签上 → 合并成一个分组（同组标签在数组里保持连续）；
   *   · 落在标签栏外松手 → 拆成独立窗口（真 OS 窗口，会话不断）。
   *
   * 用原生 drag & drop 就够了：合并是同一个窗口内的操作；拆窗口不靠 drop
   * 事件交接，而是主窗口自己调后端建窗，再把会话交出去。
   */
  private bindTabDrag(): void {
    const bar = this.tabbarEl;

    bar.addEventListener("dragstart", (event) => {
      const node = (event.target as HTMLElement).closest<HTMLElement>("[data-tab]");
      const key = node?.dataset.tab;
      if (!node || !key) return;
      const tab = this.findTab(key);
      // 只拖终端标签：工具页依附于某台主机，拖进会话组 / 拆成独立窗口都没有意义
      if (tab?.kind !== "term") {
        event.preventDefault();
        return;
      }
      this.dragKey = key;
      this.dropPlan = { kind: "none" };
      this.dropHandled = false;
      this.dragCanceled = false;
      node.classList.add("is-dragging");
      event.dataTransfer?.setData("text/plain", key);
      if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
      // 告诉后端「有一次拖拽在路上」：其它窗口据此开始盯光标，准备接收落点
      void api.dragBegin(tab.sessionIds).catch(() => undefined);
    });

    // 指针还在标签栏上就一律接下这次拖放：这样「栏内松手」一定能收到 drop，
    // 而栏外（终端区 / 窗口外）收不到 —— 只有那边松手才拆成独立窗口。
    bar.addEventListener("dragover", (event) => {
      if (!this.dragKey) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
      this.dropPlan = this.planDrop(event.clientX, event.clientY, event.shiftKey);
      this.paintDropPlan(this.dropPlan);
    });

    bar.addEventListener("dragleave", (event) => {
      if (!this.dragKey) return;
      // 在标签栏内部元素之间移动也会发 dragleave，只有真的离开标签栏才清提示
      const to = event.relatedTarget as Node | null;
      if (to && bar.contains(to)) return;
      this.paintDropPlan({ kind: "none" });
    });

    bar.addEventListener("drop", (event) => {
      const source = this.dragKey;
      event.preventDefault();
      this.dropHandled = true;
      const plan = this.dropPlan;
      this.clearDragUi();
      if (!source) return;
      this.applyDrop(source, plan);
    });

    bar.addEventListener("dragend", () => {
      const source = this.dragKey;
      const handled = this.dropHandled;
      const canceled = this.dragCanceled;
      this.clearDragUi();
      if (!source || handled || canceled) {
        void api.dragEnd().catch(() => undefined);
        return;
      }
      // 剩下这一种：拖到标签栏以外松手 —— 落在别的窗口上就移过去，
      // 落在自己窗口的终端区或桌面空白处就拆成新窗口。
      // 落点判定要在 drag:end 之前做：那一发会把「拖拽中」的标记清掉。
      void this.settleOutsideDrop(source);
    });

    // Esc 取消拖拽时浏览器同样会发 dragend，用这个标记把它和「栏外松手」分开
    const onKeyDown = (event: KeyboardEvent) => {
      if (this.dragKey && event.key === "Escape") this.dragCanceled = true;
    };
    document.addEventListener("keydown", onKeyDown, true);
    this.docListeners.push(() => document.removeEventListener("keydown", onKeyDown, true));
  }

  /**
   * 按指针位置算落点。
   *
   *   · 组头胶囊 → 加入这个分组（组头是唯一「整组」的可见目标）；
   *   · 标签中央 30%–70% → **并入分屏**（Shift 改成加入分组）；
   *   · 标签左右边缘 30% → 插入排序。
   *
   * 中央带之所以默认给分屏：把 A 拖到 B 上，用户的预期是「这两个并在一起」，
   * 而不是「给它们套一个框、视图不变」。分组仍有明确入口（组头 / Shift）。
   */
  private planDrop(x: number, y: number, shift: boolean): DropPlan {
    const head = this.groupHeadAt(x, y);
    if (head) return { kind: "group", groupId: head, anchorKey: null };

    const nodes = [...this.tabsEl.querySelectorAll<HTMLElement>("[data-tab]")];
    const items = nodes.map((node) => ({
      key: node.dataset.tab ?? "",
      rect: node.getBoundingClientRect(),
    }));
    if (!items.length) return { kind: "none" };

    const hit = items.find((item) => x >= item.rect.left && x <= item.rect.right);
    if (hit) {
      if (hit.key === this.dragKey) return { kind: "none" };
      const tab = this.findTab(hit.key);
      // 工具标签既不并屏也不进组
      if (!tab || tab.kind !== "term") return { kind: "none" };
      const ratio = (x - hit.rect.left) / Math.max(1, hit.rect.width);
      if (ratio > 0.3 && ratio < 0.7) {
        return shift
          ? { kind: "group", groupId: tab.group ?? null, anchorKey: hit.key }
          : { kind: "split", anchorKey: hit.key };
      }
      return {
        kind: "insert",
        anchorKey: hit.key,
        before: ratio <= 0.3,
        group: tab.group ?? null,
      };
    }

    // 没压在标签上：贴着某个标签（组内空隙 / 2px 缝）仍然按插入算
    let nearest: { key: string; rect: DOMRect } | null = null;
    let distance = Number.POSITIVE_INFINITY;
    for (const item of items) {
      const gap =
        x < item.rect.left ? item.rect.left - x : x > item.rect.right ? x - item.rect.right : 0;
      if (gap < distance) {
        distance = gap;
        nearest = item;
      }
    }
    if (nearest && distance <= 16 && nearest.key !== this.dragKey) {
      const tab = this.findTab(nearest.key);
      if (tab?.kind === "term") {
        return {
          kind: "insert",
          anchorKey: nearest.key,
          before: x < nearest.rect.left + nearest.rect.width / 2,
          group: tab.group ?? null,
        };
      }
    }
    // 标签栏空白处：挪到末尾，同时脱离原来的分组
    return { kind: "insert", anchorKey: null, before: false, group: null };
  }

  /** 指针是否压在某个组头胶囊上（组头不是标签，planDrop 单独判） */
  private groupHeadAt(x: number, y: number): string | null {
    for (const node of this.tabsEl.querySelectorAll<HTMLElement>("[data-group-head]")) {
      const rect = node.getBoundingClientRect();
      if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) {
        return node.dataset.groupHead || null;
      }
    }
    return null;
  }

  private paintDropPlan(plan: DropPlan): void {
    const nodes = [...this.tabsEl.querySelectorAll<HTMLElement>(".tab")];
    for (const node of nodes) {
      node.classList.remove("is-drop-target", "is-drop-before", "is-drop-after", "is-drop-split");
    }
    this.tabsEl
      .querySelectorAll<HTMLElement>(".tab-group")
      .forEach((node) => node.classList.remove("is-drop-target"));
    if (plan.kind === "none") return;

    if (plan.kind === "split") {
      nodes.find((item) => item.dataset.tab === plan.anchorKey)?.classList.add("is-drop-split");
      return;
    }
    if (plan.kind === "group") {
      if (plan.anchorKey) {
        nodes.find((item) => item.dataset.tab === plan.anchorKey)?.classList.add("is-drop-target");
      } else if (plan.groupId) {
        this.tabsEl
          .querySelector<HTMLElement>(`.tab-group[data-group="${plan.groupId}"]`)
          ?.classList.add("is-drop-target");
      }
      return;
    }
    const node = plan.anchorKey
      ? nodes.find((item) => item.dataset.tab === plan.anchorKey)
      : undefined;
    if (node) node.classList.add(plan.before ? "is-drop-before" : "is-drop-after");
  }

  /** 把落点变成真实操作：并入分屏 / 加入分组 / 按位置插入并顺带进出分组 */
  private applyDrop(sourceKey: string, plan: DropPlan): void {
    if (plan.kind === "none") return;
    const source = this.findTab(sourceKey);
    if (!source || source.kind !== "term") return;

    if (plan.kind === "split") {
      this.mergeIntoSplit(sourceKey, plan.anchorKey);
      return;
    }
    if (plan.kind === "group") {
      this.joinGroup(sourceKey, plan.groupId, plan.anchorKey);
      return;
    }

    const anchor = plan.anchorKey ? this.findTab(plan.anchorKey) : null;
    const rest = this.tabs.filter((tab) => tab.key !== sourceKey);
    let index = rest.length;
    if (anchor) {
      const at = rest.findIndex((tab) => tab.key === anchor.key);
      if (at >= 0) index = at + (plan.before ? 0 : 1);
    }
    // 落在某个组员旁 = 加入那个组；落在组外或空白 = 脱离分组
    source.group = plan.group ?? undefined;
    rest.splice(index, 0, source);
    this.tabs = rest;
    this.pruneGroups();
    this.render();
    this.emit();
  }

  private clearDragUi(): void {
    this.dragKey = null;
    this.dropPlan = { kind: "none" };
    this.tabsEl
      .querySelectorAll(".is-dragging")
      .forEach((el) => el.classList.remove("is-dragging"));
    this.paintDropPlan({ kind: "none" });
    // 拖拽期间被推迟的重绘在这里补上（放到微任务，先让 drop/dragend 把手头的逻辑跑完）
    if (this.renderPending) {
      this.renderPending = false;
      queueMicrotask(() => this.render());
    }
  }

  /** 加入已有分组；目标还没进组时现建一个并把它一起拉进来 */
  private joinGroup(sourceKey: string, groupId: string | null, anchorKey: string | null): void {
    const source = this.findTab(sourceKey);
    if (!source) return;
    if (!groupId) {
      if (anchorKey) this.mergeTabInto(sourceKey, anchorKey);
      return;
    }
    if (source.group === groupId) {
      this.activateKey(sourceKey);
      return;
    }
    this.placeInGroup(sourceKey, groupId);
    const group = this.groups.get(groupId);
    // 拖到折叠组的胶囊上：加进去之后要能看见结果
    if (group?.collapsed) group.collapsed = false;
    this.pruneGroups();
    this.activateKey(sourceKey);
    toast(`已合并到「${group?.name ?? "会话组"}」`);
  }

  /**
   * 把来源标签并入目标标签的第二屏（「合并两个标签」的直觉实现）。
   *
   * 只搬**最后一块**会话：标签 key 取 `sessionIds[0]`，搬最后一块不会让来源的
   * key 变化；来源搬空就整块消失，还剩一块就继续留在原位。目标已两屏时拒绝，
   * 免得把别人的一块挤掉。
   */
  private mergeIntoSplit(sourceKey: string, targetKey: string): void {
    const source = this.findTab(sourceKey);
    const target = this.findTab(targetKey);
    if (!source || !target || source.kind !== "term" || target.kind !== "term") return;
    if (sourceKey === targetKey) return;
    if (target.sessionIds.length >= 2) {
      toast("目标标签已经分屏，拖到它的左右边缘可以调整顺序", true);
      return;
    }
    const moved = source.sessionIds[source.sessionIds.length - 1];
    if (!moved) return;

    source.sessionIds = source.sessionIds.slice(0, -1);
    target.sessionIds.push(moved);
    if (target.sessionIds.length > 1) target.split = source.sessionIds.length ? source.split : "row";
    if (!source.sessionIds.length) this.tabs = this.tabs.filter((tab) => tab.key !== sourceKey);
    this.pruneGroups();

    this.activeKey = targetKey;
    // 并入的那一块直接拿到焦点：用户拖过去就是要在它上面操作
    this.sessions.activate(moved);
    this.render();
    this.mountActiveTab();
    this.fitActiveTab();
    this.emit();
    toast(`已并入分屏：${this.sessions.get(moved)?.title ?? "会话"} 放在第 2 屏`);
  }

  /** 改分屏方向（建好之后也能换，不用关掉重来） */
  private setSplitDir(key: string, dir: SplitDir): void {
    const tab = this.findTab(key);
    if (tab?.kind !== "term" || tab.sessionIds.length < 2) return;
    if (tab.split === dir) return;
    tab.split = dir;
    this.render();
    this.fitActiveTab();
  }

  /** 交换两屏的位置（主屏 ↔ 第二屏），会话与缓冲都不动 */
  private swapPanes(key: string): void {
    const tab = this.findTab(key);
    if (tab?.kind !== "term" || tab.sessionIds.length < 2) return;
    const previousKey = tab.key;
    tab.sessionIds = [...tab.sessionIds].reverse();
    // 标签 key 取自 sessionIds[0]，交换后必须重新挂一次，否则按 key 找不到它
    this.rekey(previousKey, `term:${tab.sessionIds[0]}`);
    this.activeKey = tab.key;
    this.sessions.activate(tab.sessionIds[0]);
    this.render();
    this.mountActiveTab();
    this.fitActiveTab();
    this.emit();
  }

  /** 标签 key 变更：活动标签、终端容器、工具页视图都要跟着改指针 */
  private rekey(from: string, to: string): void {
    if (from === to) return;
    const tab = this.findTab(from);
    if (!tab) return;
    tab.key = to;
    if (this.activeKey === from) this.activeKey = to;
    if (this.viewKey === from) this.viewKey = to;
    const view = this.termViews.get(from);
    if (view) {
      this.termViews.delete(from);
      view.dataset.tabKey = to;
      this.termViews.set(to, view);
    }
  }

  /** 把来源标签并入目标标签所在的分组；目标不在组里就现建一个 */
  private mergeTabInto(sourceKey: string, targetKey: string): void {
    const source = this.findTab(sourceKey);
    const target = this.findTab(targetKey);
    if (!source || !target || source.kind !== "term" || target.kind !== "term") return;
    if (sourceKey === targetKey) return;
    if (source.group && source.group === target.group) {
      this.activateKey(sourceKey);
      return;
    }

    if (target.group && this.groups.has(target.group)) {
      const gid = target.group;
      this.placeInGroup(sourceKey, gid);
      this.pruneGroups();
      this.activateKey(sourceKey);
      toast(`已合并到「${this.groups.get(gid)?.name ?? "会话组"}」`);
      return;
    }

    // 目标还没有组：在**目标原位**生成新组，而不是甩到标签栏末尾 ——
    // 合并瞬间两个标签一起跳到最右边，用户会丢失空间记忆。
    const gid = this.createGroup(this.groupNameFor(target));
    target.group = gid;
    source.group = gid;
    const targetIndex = this.tabs.findIndex((tab) => tab.key === targetKey);
    const before = this.tabs
      .slice(0, Math.max(0, targetIndex))
      .filter((tab) => tab.key !== sourceKey).length;
    const rest = this.tabs.filter((tab) => tab.key !== sourceKey && tab.key !== targetKey);
    rest.splice(before, 0, target, source);
    this.tabs = rest;
    this.activateKey(sourceKey);
    toast(`已合并到「${this.groups.get(gid)?.name ?? "会话组"}」`);
  }

  private groupNameFor(tab: Tab): string {
    if (tab.kind !== "term") return "会话组";
    const record = this.sessions.get(tab.sessionIds[0]);
    return record?.hostName || record?.title || "会话组";
  }

  private createGroup(name: string, sync = false): string {
    const id = `g${++this.groupSeq}`;
    this.groups.set(id, {
      id,
      name: name.trim() || "会话组",
      color: this.groups.size % GROUP_COLORS,
      sync,
      collapsed: false,
    });
    return id;
  }

  /**
   * 把标签挪到组内末尾。
   * 渲染时按「数组里连续的同一组」聚合成一个容器，所以同组标签必须连续：
   * 插入点固定取最后一个组员之后，而不是就地插在目标旁边。
   */
  private placeInGroup(key: string, gid: string): void {
    const tab = this.findTab(key);
    if (!tab) return;
    tab.group = gid;
    const rest = this.tabs.filter((item) => item.key !== key);
    let last = -1;
    rest.forEach((item, index) => {
      if (item.group === gid) last = index;
    });
    rest.splice(last >= 0 ? last + 1 : rest.length, 0, tab);
    this.tabs = rest;
  }

  /** 标签关掉后清掉已经空掉的组，免得组菜单里残留幽灵条目 */
  private pruneGroups(): void {
    const used = new Set(this.tabs.map((tab) => tab.group).filter(Boolean));
    for (const id of [...this.groups.keys()]) {
      if (!used.has(id)) this.groups.delete(id);
    }
  }

  private openGroupMenu(gid: string, anchor: HTMLElement): void {
    const group = this.groups.get(gid);
    if (!group) return;
    const members = this.tabs.filter((tab) => tab.group === gid);
    // 同步的作用对象是**会话**，不是标签：一个两屏标签就是两个会话
    const sessions = members.reduce(
      (sum, tab) => sum + (tab.kind === "term" ? tab.sessionIds.length : 0),
      0,
    );

    const menu = document.createElement("div");
    menu.className = "menu";
    menu.innerHTML = `
      <div class="menu-head">${escapeHtml(group.name)} · ${members.length} 个标签 · ${sessions} 个会话</div>
      <button type="button" data-act="sync" ${sessions < 2 && !group.sync ? "disabled" : ""}>
        <span class="menu-row-check">${group.sync ? icon("check", 12) : ""}</span>
        ${icon("refresh", 13)} 命令同步${group.sync ? "（已开启）" : ""}
      </button>
      <button type="button" data-act="collapse">
        ${icon(group.collapsed ? "down" : "right", 13)} ${group.collapsed ? "展开分组" : "折叠分组"}
      </button>
      <button type="button" data-act="rename">${icon("pencil", 13)} 重命名分组…</button>
      <div class="menu-sep"></div>
      <button type="button" data-act="ungroup">${icon("layers", 13)} 解散分组</button>
      <button type="button" data-act="close-group" class="danger">${icon("close", 13)} 关闭组内全部标签</button>`;

    popover(anchor, menu, { align: "left", width: 236 });
    menu.addEventListener("click", (event) => {
      const node = (event.target as HTMLElement).closest<HTMLElement>("[data-act]");
      const action = node?.dataset.act;
      if (!action || node?.hasAttribute("disabled")) return;
      closePopover();
      if (action === "sync") this.toggleGroupSync(gid);
      else if (action === "collapse") this.toggleGroupCollapsed(gid);
      else if (action === "rename") void this.renameGroup(gid);
      else if (action === "ungroup") this.ungroup(gid);
      else if (action === "close-group") void this.closeGroup(gid);
    });
  }

  /** 折叠 / 展开一个分组：折叠后只留组头胶囊与数量，标签多时用来降噪 */
  private toggleGroupCollapsed(gid: string): void {
    const group = this.groups.get(gid);
    if (!group) return;
    group.collapsed = !group.collapsed;
    // 折叠时活动标签在里面的话先切到组外，避免「当前标签被藏起来」
    if (group.collapsed) {
      const active = this.activeKey ? this.findTab(this.activeKey) : null;
      if (active?.group === gid) {
        const outside = this.tabs.find((tab) => tab.group !== gid);
        if (outside) {
          this.activeKey = outside.key;
          this.render();
          this.mountActiveTab();
          this.fitActiveTab();
          this.emit();
          return;
        }
      }
    }
    this.render();
    this.emit();
  }

  private toggleGroupSync(gid: string): void {
    const group = this.groups.get(gid);
    if (!group) return;
    const sessions = this.tabs
      .filter((tab): tab is TermTab => tab.group === gid && tab.kind === "term")
      .reduce((sum, tab) => sum + tab.sessionIds.length, 0);
    if (!group.sync && sessions < 2) {
      toast("组内至少要有两个会话才能开启命令同步", true);
      return;
    }
    group.sync = !group.sync;
    this.render();
    if (group.sync) {
      toast(
        `「${group.name}」已开启命令同步：任一会话里按回车，命令会同时发给组内其余 ${sessions - 1} 个会话`,
        false,
      );
    } else {
      toast(`「${group.name}」已关闭命令同步`);
    }
  }

  private async renameGroup(gid: string): Promise<void> {
    const group = this.groups.get(gid);
    if (!group) return;
    const name = await promptText("重命名分组", group.name, "分组名称");
    const trimmed = name?.trim();
    if (!trimmed) return;
    group.name = trimmed;
    this.render();
  }

  private ungroup(gid: string): void {
    for (const tab of this.tabs) if (tab.group === gid) delete tab.group;
    this.groups.delete(gid);
    this.render();
    this.emit();
  }

  private async closeGroup(gid: string): Promise<void> {
    const group = this.groups.get(gid);
    const keys = this.tabs.filter((tab) => tab.group === gid).map((tab) => tab.key);
    if (!keys.length) return;
    if (!(await this.confirmCloseMany(`关闭「${group?.name ?? "分组"}」`, keys, "全部关闭"))) return;
    for (const key of keys) await this.closeKey(key);
  }

  /**
   * 命令同步的落点。
   *
   * 只在「本会话提交了一行」时触发（回车），不是逐字符镜像：逐字符会让
   * 各会话的 readline 状态互相干扰，密码输入也会被复制出去；按行同步
   * 对应的是「在组内所有机器上执行同一条命令」这个真实用法。
   * 广播走 `writeLine` 直写 pty，不回到 onData，所以不会自己转发给自己。
   */
  private broadcastCommand(sessionId: string, lines: string[]): void {
    const tab = this.findTabBySession(sessionId);
    if (!tab?.group) return;
    const group = this.groups.get(tab.group);
    if (!group?.sync) return;
    const targets = new Set<string>();
    for (const item of this.tabs) {
      if (item.kind !== "term" || item.group !== tab.group) continue;
      for (const id of item.sessionIds) if (id !== sessionId) targets.add(id);
    }
    if (!targets.size) return;
    for (const id of targets) {
      for (const line of lines) this.sessions.writeLine(id, line);
    }
  }

  /* -------------------------------------------------- 独立窗口 */

  /**
   * 把标签拆成独立窗口：本地终端先释放（不关会话），新窗口按同一份**标签快照**
   * 重建终端与分屏。只传会话 id 的话，一个两屏标签到了新窗口会变成两个标签，
   * 分组也会散掉。建窗失败就按快照原样收回标签栏。
   */
  async detachKey(key: string): Promise<void> {
    const tab = this.findTab(key);
    if (!tab || tab.kind !== "term" || !tab.sessionIds.length) return;

    const specs = this.specsOf(tab);
    const ids = specs.flatMap((spec) => spec.sessions);
    this.park(ids);
    this.removeTabLocally(key);
    for (const id of ids) this.sessions.release(id);

    try {
      await api.detachedOpen(specs);
      this.unpark(ids);
    } catch (error) {
      toast(`拆出独立窗口失败：${errorText(error)}`, true);
      this.unpark(ids);
      await this.adoptSessions(specs);
      return;
    }
    this.closeIfEmpty();
  }

  /**
   * 标签拖到标签栏以外松手。
   *
   * 关掉 OLE 拖放处理器后，拖到别的窗口上时那个窗口收不到任何 drop 事件，
   * 只能反过来问系统光标压在谁身上：有别的 Causeway 窗口就把标签移过去，
   * 没有（桌面空白 / 自己窗口的终端区）就拆成新窗口。
   */
  private async settleOutsideDrop(key: string): Promise<void> {
    const target = await api.cursorWindow().catch(() => null);
    void api.dragEnd().catch(() => undefined);
    if (target) {
      await this.moveKeyToWindow(key, target);
      return;
    }
    await this.detachKey(key);
  }

  /**
   * 把标签移交给另一个窗口（主窗口 ↔ 独立窗口、独立窗口之间）。
   *
   * 与拆窗同一条路子，搬的是标签快照：分屏结构与分组名一起过去。
   * 失败则原地按快照接回来，不留断口。
   */
  private async moveKeyToWindow(key: string, target: string): Promise<void> {
    const tab = this.findTab(key);
    if (!tab || tab.kind !== "term" || !tab.sessionIds.length) return;

    const specs = this.specsOf(tab);
    const ids = specs.flatMap((spec) => spec.sessions);
    this.park(ids);
    this.removeTabLocally(key);
    for (const id of ids) this.sessions.release(id);

    try {
      await api.sessionsMove(specs, target);
      this.unpark(ids);
    } catch (error) {
      toast(`移动到另一个窗口失败：${errorText(error)}`, true);
      this.unpark(ids);
      await this.adoptSessions(specs);
      return;
    }
    toast(target === "main" ? "已移到主窗口" : "已移到那个窗口");
    this.closeIfEmpty();
  }

  /**
   * 归属已经改到别的窗口：本地立刻摘标签（`sessions:departed` 的落点）。
   *
   * 与 `moveKeyToWindow` 里那次「先摘再移」互为兜底：正常情况下这里什么也不用做
   * （标签已经没了，会话记录也 release 过），但只要有一次本地摘除没走到，
   * 这条广播就会把多余的标签收掉 —— 同一个会话在两个窗口各有一个终端，
   * 两边都会收到同一份 `ssh:data`，屏幕内容一模一样，也就是用户看到的「两个一样的会话」。
   */
  forgetSessions(ids: string[]): void {
    const gone = new Set(ids.filter(Boolean));
    if (!gone.size) return;

    // 摘标签到 release 之间有一段「记录还在、标签已经没了」的空档：
    // 这段时间正好有别的接管在跑的话，孤儿兜底会把它们补成单会话标签
    const list = [...gone];
    this.park(list);
    let touched = false;
    try {
      for (const tab of [...this.tabs]) {
        if (tab.kind !== "term") continue;
        const left = tab.sessionIds.filter((id) => !gone.has(id));
        if (left.length === tab.sessionIds.length) continue;
        touched = true;
        if (!left.length) {
          this.removeTabLocally(tab.key);
          continue;
        }
        // 只搬走了一部分（正常搬运以整标签为单位，这里是防御性处理）：
        // 留住剩下的屏，key 跟着首屏走，别留一个指向已搬走会话的旧 key
        tab.sessionIds = left;
        if (left.length === 1) tab.split = "row";
        tab.key = `term:${left[0]}`;
      }
      for (const id of gone) this.sessions.release(id);
    } finally {
      this.unpark(list);
    }
    if (touched) {
      this.pruneGroups();
      this.render();
      if (this.activeKey) this.mountActiveTab();
      else this.disposeView();
      this.emit();
    }
    this.closeIfEmpty();
  }

  /** 本地摘标签：不动后端会话，拆窗 / 跨窗口移交共用 */
  private removeTabLocally(key: string): void {
    const index = this.tabs.findIndex((item) => item.key === key);
    this.tabs = this.tabs.filter((item) => item.key !== key);
    if (this.activeKey === key) {
      this.activeKey = this.tabs[Math.min(index, this.tabs.length - 1)]?.key ?? null;
    }
    this.pruneGroups();
    this.render();
    if (this.activeKey) this.mountActiveTab();
    else this.disposeView();
    this.emit();
  }

  /** 独立窗口把最后一个会话送走后自己收掉，别留个空壳窗口 */
  private closeIfEmpty(): void {
    if (this.mode !== "detached" || this.tabs.length) return;
    void closeSelfWindow();
  }

  /**
   * 按标签快照重建（独立窗口拖回标签栏 / 建窗失败回滚 / 跨窗口移交）。
   *
   * 一个快照 = 一个标签：`sessions` 的顺序就是主屏与第二屏的顺序，
   * 同名分组会按名字重建（分组 id 只在各自窗口里有效）。
   *
   * **同一窗口内的接管必须串行**：两次接管交错跑，都会在 `sessionList()` 那个
   * await 之后才建标签，谁也看不见对方刚建的，于是同一个会话被建成两个标签
   * （两个终端收同一份 `ssh:data`，屏幕一模一样）。窗口刚起来时「接管已登记的
   * 标签」与「拖进来一个新标签」正好会撞上，这条队列就是为此。
   */
  adoptSessions(specs: TabSpec[]): Promise<void> {
    const run = this.adoptQueue.then(() => this.adoptSessionsOnce(specs));
    this.adoptQueue = run.catch(() => undefined);
    return run;
  }

  private adoptQueue: Promise<void> = Promise.resolve();

  private async adoptSessionsOnce(specs: TabSpec[]): Promise<void> {
    const wanted = specs
      .map((spec) => ({
        sessions: [...new Set(spec.sessions.filter(Boolean))],
        split: (spec.split === "column" ? "column" : "row") as SplitDir,
        group: spec.group?.trim() || null,
        sync: Boolean(spec.sync),
      }))
      .filter((spec) => spec.sessions.length);
    if (!wanted.length) return;

    let list: Awaited<ReturnType<typeof api.sessionList>> = [];
    try {
      list = await api.sessionList();
    } catch {
      /* 拿不到列表就只能放弃这一批，不影响已有标签 */
    }
    const byId = new Map(list.map((info) => [info.id, info]));

    let firstKey: string | null = null;
    // 本窗口已经显示的会话：**同一个会话不能挂到第二个标签上**。
    // 两个标签会同时收同一份 `ssh:data`，屏幕上就是两个一模一样的会话；
    // 跨窗口搬运时源窗口的标签要是漏摘了，到岸这一侧也靠这条守住。
    const owned = new Set<string>();
    for (const tab of this.tabs) {
      if (tab.kind !== "term") continue;
      for (const id of tab.sessionIds) owned.add(id);
    }

    this.adopting += 1;
    try {
      for (const spec of wanted) {
        const fresh = spec.sessions.filter((id) => !owned.has(id));
        if (!fresh.length) {
          const existing = this.findTabBySession(spec.sessions[0]);
          if (existing && !firstKey) firstKey = existing.key;
          continue;
        }
        const infos = fresh
          .map((id) => byId.get(id))
          .filter((info): info is NonNullable<typeof info> => Boolean(info));
        if (!infos.length) continue;

        for (const info of infos) await this.sessions.adopt(info);

        const tab: TermTab = {
          key: `term:${infos[0].id}`,
          kind: "term",
          sessionIds: infos.map((info) => info.id),
          split: infos.length > 1 ? spec.split : "row",
        };
        for (const info of infos) owned.add(info.id);
        if (spec.group) {
          const gid = this.groupByName(spec.group) ?? this.createGroup(spec.group, spec.sync);
          tab.group = gid;
          const group = this.groups.get(gid);
          if (group && spec.sync) group.sync = true;
        }
        this.tabs.push(tab);
        this.unpark(tab.sessionIds);
        if (!firstKey) firstKey = tab.key;
      }
    } finally {
      this.adopting -= 1;
    }

    // 收编进来的标签可能是「同名分组不相邻」的（例如主窗口的组在中间），
    // 压平一次，保证同组标签在数组里连续 —— 渲染按连续段聚合
    this.compactGroups();
    this.pruneGroups();
    // 兜底：快照里没覆盖到的会话也别让它变成「有连接、没标签」的幽灵
    this.attachOrphans();
    if (firstKey && this.findTab(firstKey)) this.activateKey(firstKey);
    else {
      this.render();
      this.emit();
    }
  }

  /** 会话正在被有意移出标签（关闭中 / 搬运中）：孤儿兜底不要把它们补回来 */
  private parked = new Set<string>();

  private park(ids: string[]): void {
    for (const id of ids) this.parked.add(id);
  }

  private unpark(ids: string[]): void {
    for (const id of ids) this.parked.delete(id);
  }

  /**
   * 孤儿兜底：会话记录还在、但没有任何标签挂它（搬运回滚漏挂、广播丢失）。
   * 不补的话，状态栏与主机角标会多出一个点不开的会话，用户只能重启应用。
   */
  private attachOrphans(): boolean {
    if (this.adopting) return false;
    let added = false;
    for (const info of this.sessions.list()) {
      if (this.parked.has(info.id)) continue;
      if (this.findTabBySession(info.id)) continue;
      this.tabs.push({ key: `term:${info.id}`, kind: "term", sessionIds: [info.id], split: "row" });
      added = true;
    }
    if (!added) return false;
    this.pruneGroups();
    this.render();
    this.emit();
    return true;
  }

  private groupByName(name: string): string | null {
    for (const [id, group] of this.groups) if (group.name === name) return id;
    return null;
  }

  /**
   * 把同一组的标签压成连续段（保持组内相对顺序）。
   * 渲染按「数组里连续」聚合，散开的同名组会画成两个胶囊。
   */
  private compactGroups(): void {
    const out: Tab[] = [];
    const done = new Set<string>();
    for (const tab of this.tabs) {
      if (!tab.group) {
        out.push(tab);
        continue;
      }
      if (done.has(tab.group)) continue;
      done.add(tab.group);
      for (const member of this.tabs) if (member.group === tab.group) out.push(member);
    }
    this.tabs = out;
  }

  /** 一个标签的搬运快照：会话顺序、分屏方向、分组名与同步开关 */
  private specsOf(tab: TermTab): TabSpec[] {
    const group = tab.group ? this.groups.get(tab.group) : undefined;
    return [
      {
        sessions: [...tab.sessionIds],
        split: tab.split,
        group: group?.name ?? null,
        sync: Boolean(group?.sync),
      },
    ];
  }

  /** 整个标签栏的快照（独立窗口回写归属用：后端要知道每个标签里是谁） */
  tabSpecs(): TabSpec[] {
    return this.tabs
      .filter((tab): tab is TermTab => tab.kind === "term")
      .flatMap((tab) => this.specsOf(tab));
  }

  /**
   * 把一批会话放进同一个新分组（主机窗格「打开分组全部连接」用）。
   * 不经过 openTerminal：那样每开一个都会切一次活动标签，闪屏。
   */
  groupSessions(sessionIds: string[], name: string, sync = false): void {
    const keys: string[] = [];
    for (const id of sessionIds) {
      const existing = this.findTabBySession(id);
      if (existing) {
        keys.push(existing.key);
        continue;
      }
      const key = `term:${id}`;
      this.tabs.push({ key, kind: "term", sessionIds: [id], split: "row" });
      keys.push(key);
    }
    if (!keys.length) return;

    const ordered = keys
      .map((key) => this.findTab(key))
      .filter((tab): tab is TermTab => Boolean(tab));
    const total = ordered.reduce((sum, tab) => sum + tab.sessionIds.length, 0);
    // 同名组已存在就复用：重复点「打开全部连接」不该出现两个「生产」胶囊
    const gid = this.groupByName(name) ?? this.createGroup(name);
    const group = this.groups.get(gid);
    // 只有 1 个会话时开同步没有对象，别在组头上显示一个假的「已同步」
    if (group && sync && total >= 2) group.sync = true;
    for (const tab of ordered) tab.group = gid;
    // 压平一次：新开的标签落到已有组的连续段里，而不是另起一段
    this.compactGroups();
    this.pruneGroups();

    this.activateKey(keys[keys.length - 1]);
    if (group?.sync) {
      toast(`已开启命令同步：「${group.name}」里的 ${total} 个会话将同时执行命令`, false);
    }
  }

  /** 当前标签栏里所有终端会话（独立窗口同步归属用） */
  sessionIds(): string[] {
    return this.tabs
      .filter((tab): tab is TermTab => tab.kind === "term")
      .flatMap((tab) => tab.sessionIds);
  }

  /** 主窗口把自己标签栏的屏幕位置报给后端，供「拖着窗口回来」判定落点 */
  private reportTabbar(): void {
    if (this.mode !== "main") return;
    const rect = this.tabsEl.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    void api.setTabbarHit(rect.left, rect.top, rect.width, rect.height).catch(() => undefined);
  }

  /** 标签右键菜单：重命名 / 重连 / 分屏操作 / 关闭这一组 */
  private openTabMenu(key: string, anchor: HTMLElement): void {
    const tab = this.findTab(key);
    if (!tab) return;
    const focusedRaw = this.sessions.activeSessionId();
    // 只认「确实属于这个标签」的焦点会话：右键别的标签时焦点可能在别处
    const focused =
      tab.kind === "term" && focusedRaw && tab.sessionIds.includes(focusedRaw) ? focusedRaw : null;
    const focusedIndex = focused && tab.kind === "term" ? tab.sessionIds.indexOf(focused) : -1;
    // 逐屏看重连：分屏里「没聚焦的那一屏断开」也要能修，不能只认当前焦点
    const closedPanes =
      tab.kind === "term"
        ? tab.sessionIds
            .map((id, index) => ({ id, index, closed: this.sessions.get(id)?.status === "closed" }))
            .filter((pane) => pane.closed)
        : [];
    const splittable = tab.kind === "term" && tab.sessionIds.length < 2;
    const splitPane = tab.kind === "term" && tab.sessionIds.length > 1;

    const reconnectHtml = closedPanes
      .map(
        (pane) =>
          `<button type="button" data-act="reconnect" data-pane="${pane.id}">${icon("refresh", 13)} 重新连接${
            splitPane ? `第 ${pane.index + 1} 屏` : ""
          }</button>`,
      )
      .join("");

    const menu = document.createElement("div");
    menu.className = "menu";
    menu.innerHTML = `
      ${tab.kind === "term" ? `<button type="button" data-act="rename">${icon("pencil", 13)} 重命名</button>` : ""}
      ${reconnectHtml}
      ${
        tab.kind === "term" && this.mode === "main"
          ? `<button type="button" data-act="detach">${icon("float", 13)} 在独立窗口中打开</button>`
          : ""
      }
      ${
        tab.group
          ? `<button type="button" data-act="ungroup-tab">${icon("layers", 13)} 移出分组</button>`
          : ""
      }
      ${
        tab.kind === "term"
          ? `<div class="menu-sep"></div>
             <button type="button" data-act="split-right" ${splittable ? "" : "disabled"}>${icon("dockRight", 13)} 左右分屏</button>
             <button type="button" data-act="split-down" ${splittable ? "" : "disabled"}>${icon("dockBottom", 13)} 上下分屏</button>
             ${
               splitPane
                 ? `<button type="button" data-act="toggle-dir">${icon(
                     tab.split === "row" ? "dockBottom" : "dockRight",
                     13,
                   )} 改为${tab.split === "row" ? "上下" : "左右"}分屏</button>
                    <button type="button" data-act="swap-panes">${icon("refresh", 13)} 交换两屏</button>`
                 : ""
             }
             ${
               splitPane && focused
                 ? `<button type="button" data-act="close-pane">${icon("close", 13)} 关闭当前分屏（${
                     focusedIndex + 1
                   }/${tab.sessionIds.length}）</button>`
                 : ""
             }`
          : ""
      }
      <div class="menu-sep"></div>
      <button type="button" data-act="close">${icon("close", 13)} 关闭</button>
      <button type="button" data-act="close-others">${icon("layers", 13)} 关闭其它标签</button>
      <button type="button" data-act="close-all">${icon("trash", 13)} 关闭全部标签</button>`;

    popover(anchor, menu, { align: "left", width: 236 });
    menu.addEventListener("click", (event) => {
      const node = (event.target as HTMLElement).closest<HTMLElement>("[data-act]");
      const action = node?.dataset.act;
      if (!action || node?.hasAttribute("disabled")) return;
      closePopover();
      if (action === "rename") void this.renameKey(key);
      else if (action === "reconnect") {
        const pane = node.dataset.pane;
        if (pane) void this.sessions.reconnect(pane);
      } else if (action === "detach") void this.detachKey(key);
      else if (action === "ungroup-tab") {
        const live = this.findTab(key);
        if (live?.group) delete live.group;
        this.pruneGroups();
        this.render();
        this.emit();
      } else if (action === "split-right") {
        this.activateKey(key);
        void this.splitActive("row");
      } else if (action === "split-down") {
        this.activateKey(key);
        void this.splitActive("column");
      } else if (action === "toggle-dir") {
        const live = this.findTab(key);
        if (live?.kind === "term") this.setSplitDir(key, live.split === "row" ? "column" : "row");
      } else if (action === "swap-panes") {
        this.swapPanes(key);
      } else if (action === "close-pane") {
        if (focused) void this.closePane(key, focused);
      } else if (action === "close") void this.closeKey(key);
      else if (action === "close-others") void this.closeOthers(key);
      else if (action === "close-all") void this.closeAll();
    });
  }

  /** 「所有标签」下拉：标签多到挤不下时也能直接跳转 / 关闭。 */
  private openTabList(anchor: HTMLElement): void {
    if (!this.tabs.length) {
      toast("还没有打开的标签");
      return;
    }

    const menu = document.createElement("div");
    menu.className = "menu tab-menu";
    menu.innerHTML = `
      <div class="menu-head">已打开 ${this.tabs.length} 个标签</div>
      ${this.tabs
        .map((tab) => {
          const active = tab.key === this.activeKey;
          const meta = this.tabMeta(tab);
          return `
          <div class="tab-menu-row${active ? " active" : ""}" data-pick="${escapeHtml(tab.key)}">
            ${meta.iconHtml}
            <span class="tab-menu-title" title="${escapeHtml(meta.statusTitle || meta.title)}">${escapeHtml(meta.title)}</span>
            <button type="button" class="icon-btn" data-pick-close title="关闭">${icon("close", 11)}</button>
          </div>`;
        })
        .join("")}`;

    popover(anchor, menu, { align: "right", width: 260 });
    menu.addEventListener("click", (event) => {
      const target = event.target as HTMLElement;
      const row = target.closest<HTMLElement>("[data-pick]");
      if (!row?.dataset.pick) return;
      const key = row.dataset.pick;
      if (target.closest("[data-pick-close]")) {
        closePopover();
        void this.closeKey(key);
        return;
      }
      closePopover();
      this.activateKey(key);
    });
  }

  cycle(delta: number): void {
    if (this.tabs.length < 2) return;
    const current = this.tabs.findIndex((tab) => tab.key === this.activeKey);
    const next = (current + delta + this.tabs.length) % this.tabs.length;
    this.activateKey(this.tabs[next].key);
  }

  activeTab(): Tab | null {
    return this.activeKey ? this.findTab(this.activeKey) ?? null : null;
  }

  /** 命令面板用：标签快照（标题与状态即时计算，不缓存） */
  tabSnapshot(): Array<{ key: string; kind: Tab["kind"]; title: string; status: string; active: boolean }> {
    return this.tabs.map((tab) => {
      const meta = this.tabMeta(tab);
      return {
        key: tab.key,
        kind: tab.kind,
        title: meta.title,
        status: meta.statusTitle,
        active: tab.key === this.activeKey,
      };
    });
  }

  /* -------------------------------------------------- 渲染 */

  private syncWithSessions(): void {
    // 会话被关闭：同步移除对应标签 / 从分屏里摘掉
    const alive = new Set(this.sessions.list().map((info) => info.id));
    const before = this.tabs.length;
    this.tabs = this.tabs.flatMap<Tab>((tab) => {
      if (tab.kind !== "term") return [tab];
      const kept = tab.sessionIds.filter((id) => alive.has(id));
      if (!kept.length) return [];
      if (kept.length === tab.sessionIds.length) return [tab];
      return [{ ...tab, sessionIds: kept }];
    });
    const dropped = this.tabs.length !== before;
    if (dropped) this.pruneGroups();
    if (dropped && this.activeKey && !this.findTab(this.activeKey)) {
      this.activeKey = this.tabs[this.tabs.length - 1]?.key ?? null;
    }

    // 活动会话在别处被换掉（例如新建会话 / 点分屏的另一半）：标签栏跟着切；
    // 只有「活动会话 id 真的变了」才切，避免工具页被后台会话的状态更新拽走
    const activeSession = this.sessions.activeSessionId();
    const changed = activeSession !== this.lastActiveSession;
    this.lastActiveSession = activeSession;
    if (activeSession && changed && !this.closingPane) {
      const owner = this.findTabBySession(activeSession);
      if (owner && this.activeKey !== owner.key) {
        this.activeKey = owner.key;
        // 活动标签整体算「看过了」：分屏的另一半不该继续挂未读点
        this.sessions.clearUnreadMany(owner.sessionIds);
        this.render();
        this.mountActiveTab();
        this.emit();
        return;
      }
    }

    this.render();
    if (dropped && this.activeKey) this.mountActiveTab();
  }

  render(): void {
    // 拖拽期间不能重建标签 DOM：被拖的元素一换掉，浏览器会直接取消这次拖拽
    if (this.dragKey) {
      this.renderPending = true;
      return;
    }
    // 重绘会重置滚动位置：先记下来，再让活动标签兜底校正
    const scroll = this.tabsEl.scrollLeft;
    this.tabsEl.innerHTML = this.tabsHtml();
    this.tabsEl.scrollLeft = scroll;
    const hasTabs = this.tabs.length > 0;
    this.tabbarEl.classList.toggle("is-empty", !hasTabs);
    this.mainEl.hidden = !hasTabs;
    this.emptyEl.hidden = hasTabs;
    if (!hasTabs) this.renderEmpty();
    this.ensureActiveVisible();
    this.renderTermViews();
    this.syncToolHost();
    this.syncFindTarget();
    this.reportTabbar();
  }

  /**
   * 标签栏 HTML：同组的相邻标签聚合成一个 `.tab-group` 容器。
   * 分组靠「数组里连续」来保证，`placeInGroup` 负责把标签挪到组尾。
   */
  private tabsHtml(): string {
    const out: string[] = [];
    let index = 0;
    while (index < this.tabs.length) {
      const tab = this.tabs[index];
      const group = tab.group ? this.groups.get(tab.group) : undefined;
      if (!group) {
        // 组记录不在了（正常会被 pruneGroups 收掉）：按散标签画，不改状态
        out.push(this.tabHtml(tab));
        index += 1;
        continue;
      }
      const members: Tab[] = [];
      while (index < this.tabs.length && this.tabs[index].group === group.id) {
        members.push(this.tabs[index]);
        index += 1;
      }
      // 折叠的组里如果就是当前标签，按展开渲染：不能把正在用的标签藏起来
      const collapsed = group.collapsed && !members.some((tab) => tab.key === this.activeKey);
      out.push(this.groupHtml(group, members, collapsed));
    }
    return out.join("");
  }

  private groupHtml(group: TabGroup, members: Tab[], collapsed: boolean): string {
    const sync = group.sync
      ? `<span class="tab-group-sync" title="命令同步已开启">${icon("refresh", 10)}</span>`
      : "";
    const title = `${group.name} · ${members.length} 个标签${group.sync ? " · 命令同步" : ""}${
      collapsed ? "（已折叠，点击标题展开）" : ""
    }`;
    return `
      <div class="tab-group${collapsed ? " is-collapsed" : ""}" data-group="${escapeHtml(group.id)}" data-color="${group.color}">
        <button type="button" class="tab-group-head" data-group-head="${escapeHtml(group.id)}" title="${escapeHtml(title)}">
          <span class="tab-group-caret" data-group-toggle="${escapeHtml(group.id)}" role="button" aria-label="${
            collapsed ? "展开分组" : "折叠分组"
          }">${icon(collapsed ? "right" : "down", 10)}</span>
          <span class="tab-group-name">${escapeHtml(group.name)}</span>${
            collapsed ? `<span class="tab-group-count">${members.length}</span>` : sync
          }
        </button>
        ${collapsed ? "" : members.map((tab) => this.tabHtml(tab)).join("")}
      </div>`;
  }

  /* -------------------------------------------------- 终端分屏容器 */

  /**
   * 每个终端标签一个 `.term-view`，里面按会话数放 1–2 个 `.term-slot`。
   * xterm 实例本身不动，只是被挪到对应 slot 里：切标签 = 切显隐，绝不重建。
   */
  private renderTermViews(): void {
    const alive = new Set<string>();
    for (const tab of this.tabs) {
      if (tab.kind !== "term") continue;
      alive.add(tab.key);
      let view = this.termViews.get(tab.key);
      if (!view) {
        view = document.createElement("div");
        view.className = "term-view";
        view.dataset.tabKey = tab.key;
        this.termPool.appendChild(view);
        this.termViews.set(tab.key, view);
      }
      view.classList.toggle("is-active", tab.key === this.activeKey);
      view.classList.toggle("is-split", tab.sessionIds.length > 1);
      view.classList.toggle("split-row", tab.split === "row");
      view.classList.toggle("split-column", tab.split === "column");

      // 先摘掉已经不存在的分屏
      const wanted = tab.sessionIds;
      for (const slot of Array.from(view.children)) {
        if (!(slot instanceof HTMLElement)) continue;
        const id = slot.dataset.session;
        if (!id || !wanted.includes(id)) slot.remove();
      }

      wanted.forEach((sessionId, index) => {
        let slot = Array.from(view.children).find(
          (node): node is HTMLElement =>
            node instanceof HTMLElement && node.dataset.session === sessionId,
        );
        if (!slot) {
          slot = document.createElement("div");
          slot.className = "term-slot";
          slot.dataset.session = sessionId;
          slot.innerHTML = `
            <div class="term-prod-badge" hidden>${icon("alert", 11)}<span>生产环境</span></div>
            <div class="term-slot-head" hidden>
              <span class="term-slot-index"></span>
              <button type="button" class="icon-btn" data-slot-close title="关闭这一屏">${icon("close", 11)}</button>
            </div>`;
          slot.querySelector<HTMLElement>("[data-slot-close]")!.addEventListener("click", (event) => {
            event.stopPropagation();
            void this.closePane(tab.key, sessionId);
          });
        }
        // 顺序可能变了（主屏/副屏对调）：只在位置真的不对时才搬动，
        // 无条件 appendChild 会每次渲染都重排 DOM，进而触发 xterm 重新测量
        if (view.children[index] !== slot) {
          view.insertBefore(slot, view.children[index] ?? null);
        }

        const el = this.sessions.termElement(sessionId);
        if (el && el.parentElement !== slot) slot.appendChild(el);

        const head = slot.querySelector<HTMLElement>(".term-slot-head")!;
        const split = wanted.length > 1;
        head.hidden = !split;
        if (split) {
          slot.querySelector<HTMLElement>(".term-slot-index")!.textContent = `${index + 1}/${wanted.length}`;
        }
        slot.classList.toggle("is-focused", this.sessions.isActive(sessionId));

        // 生产环境角标常驻右上角：按会话所属主机现查一次，主机改了标记也能同步
        const record = this.sessions.get(sessionId);
        const production = Boolean(record && this.isProductionHost(record.hostId));
        slot.classList.toggle("is-prod", production);
        slot.querySelector<HTMLElement>(".term-prod-badge")!.hidden = !production;
      });
    }

    // 标签关掉了：连同容器一起收走
    for (const [key, view] of [...this.termViews]) {
      if (alive.has(key)) continue;
      view.remove();
      this.termViews.delete(key);
    }
  }

  /** 会话所属主机是否被标记为生产环境。每次现查主机列表，主机改完标记即时生效 */
  private isProductionHost(hostId: string): boolean {
    return this.getHosts().some((host) => host.id === hostId && host.production);
  }

  /** 活动标签自动滚进可见区（标签多到超出标签条时） */
  private ensureActiveVisible(): void {
    const node = this.tabsEl.querySelector<HTMLElement>(".tab.active");
    if (!node) return;
    const strip = this.tabsEl;
    const left = node.offsetLeft;
    const right = left + node.offsetWidth;
    if (left < strip.scrollLeft) strip.scrollLeft = Math.max(0, left - 8);
    else if (right > strip.scrollLeft + strip.clientWidth) {
      strip.scrollLeft = right - strip.clientWidth + 8;
    }
  }

  syncToolHost(): void {
    const tab = this.activeTab();
    const isTool = Boolean(tab && tab.kind !== "term");
    this.toolHost.hidden = !isTool;
    this.termPool.hidden = isTool;
  }

  /** 标签的统一信息源：标题、状态点/工具图标、悬浮提示、未读标记 */
  private tabMeta(tab: Tab): {
    title: string;
    statusClass: string;
    statusTitle: string;
    iconHtml: string;
    unread: boolean;
  } {
    if (tab.kind === "term") {
      const records = tab.sessionIds
        .map((id) => this.sessions.get(id))
        .filter((info): info is NonNullable<typeof info> => Boolean(info));
      const split = tab.sessionIds.length > 1;
      // 分屏时状态取**最严重**的那一半：有一半断了，整个标签就不该显示「已连接」
      const severity = (status?: string) => (status === "closed" ? 3 : status === "connecting" ? 2 : 1);
      const worst = records.length
        ? records.reduce((a, b) => (severity(b.status) > severity(a.status) ? b : a))
        : undefined;
      const statusClass = worst ? `is-${worst.status}` : "is-closed";
      const paneText = records.map((record, index) => {
        const state =
          record.status === "open"
            ? `已连接 · ${record.address}`
            : record.status === "connecting"
              ? "连接中…"
              : `已断开${record.message ? `：${record.message}` : ""}`;
        return split ? `第 ${index + 1} 屏：${state}` : state;
      });
      const statusTitle = paneText.length ? paneText.join(" ｜ ") : "会话";
      const splitIcon = split ? icon(tab.split === "row" ? "dockRight" : "dockBottom", 11) : "";
      return {
        // 分屏标题把两屏都写出来：只显示主屏的名字时，标签看起来「只有一半」
        title: split
          ? records.map((record) => record.title).join(" | ")
          : (records[0]?.title ?? "会话"),
        statusClass,
        statusTitle,
        iconHtml: `<span class="tab-dot ${statusClass}" title="${escapeHtml(statusTitle)}"></span>${
          split ? `<span class="tab-split" title="已分屏">${splitIcon}</span>` : ""
        }`,
        unread: tab.sessionIds.some((id) => this.sessions.hasUnread(id)),
      };
    }
    if (tab.kind === "tool") {
      const host = this.getHosts().find((item) => item.id === tab.hostId);
      return {
        title: `${host?.name ?? "主机"} · ${TOOL_META[tab.tool].label}`,
        statusClass: "",
        statusTitle: "",
        iconHtml: `<span class="tab-tool">${icon(TOOL_META[tab.tool].icon, 13)}</span>`,
        unread: false,
      };
    }
    return {
      title: "设置",
      statusClass: "",
      statusTitle: "",
      iconHtml: `<span class="tab-tool">${icon("gear", 13)}</span>`,
      unread: false,
    };
  }

  private tabHtml(tab: Tab): string {
    const active = tab.key === this.activeKey;
    const meta = this.tabMeta(tab);
    const closed = meta.statusClass === "is-closed";
    // 只有终端标签可拖动：拖到别的标签上并屏 / 成组，拖出窗口拆成独立窗口
    const drag = tab.kind === "term" ? ` draggable="true"` : "";
    // 活动标签不需要提示「有新内容」：用户正看着它
    const unread = meta.unread && !active;

    return `
      <div class="tab${active ? " active" : ""}${closed ? " is-closed" : ""}${
        tab.group ? " is-grouped" : ""
      }${unread ? " has-unread" : ""}" data-tab="${escapeHtml(tab.key)}"${drag} role="tab" aria-selected="${active}" title="${escapeHtml(meta.statusTitle || meta.title)}">
        ${meta.iconHtml}
        <span class="tab-title">${escapeHtml(meta.title)}</span>
        ${unread ? `<span class="tab-new" title="有新输出"></span>` : ""}
        <button class="tab-close" data-tab-close title="关闭">${icon("close", 11)}</button>
      </div>`;
  }

  private renderEmpty(): void {
    if (this.mode === "detached") {
      this.emptyEl.innerHTML = `
        <div class="empty-card">
          <div class="empty-mark">${icon("terminal", 26)}</div>
          <h2>这个独立窗口没有会话</h2>
          <p>可以直接关闭窗口，或在主窗口把标签拖出来。</p>
        </div>`;
      return;
    }
    const hosts = this.getHosts().slice(0, 6);
    const chips = hosts
      .map(
        (host) =>
          `<button class="host-chip" data-empty-host="${escapeHtml(host.id)}">
             <span class="chip-name">${escapeHtml(host.name)}</span>
             <span class="chip-addr">${escapeHtml(host.host)}</span>
           </button>`,
      )
      .join("");

    this.emptyEl.innerHTML = `
      <div class="empty-card">
        <div class="empty-mark">${icon("terminal", 26)}</div>
        <h2>还没有打开的会话</h2>
        <p>每个会话都是上面标签栏里的一个标签，像浏览器那样并行挂着、随时切换。在「主机」窗格点一下，或直接选下面的主机开始。</p>
        <div class="empty-hosts">${chips}</div>
        <div class="empty-keys">
          <span><kbd>Ctrl</kbd><kbd>Shift</kbd><kbd>T</kbd> 新建会话</span>
          <span><kbd>Ctrl</kbd><kbd>Shift</kbd><kbd>B</kbd> 主机窗格</span>
          <span><kbd>Ctrl</kbd><kbd>Shift</kbd><kbd>J</kbd> 历史命令</span>
        </div>
      </div>`;

    this.emptyEl.querySelectorAll<HTMLElement>("[data-empty-host]").forEach((node) => {
      node.addEventListener("click", () => {
        const host = this.getHosts().find((item) => item.id === node.dataset.emptyHost);
        if (host) this.onOpenHost?.(host);
      });
    });
  }

  /* -------------------------------------------------- 视图挂载 */

  private disposeView(): void {
    if (this.view) {
      try {
        this.view.dispose();
      } catch {
        /* 忽略释放异常 */
      }
      this.view = null;
    }
    this.viewKey = null;
    this.toolHost.innerHTML = "";
  }

  private mountActiveTab(): void {
    const tab = this.activeTab();
    if (!tab || tab.kind === "term") {
      this.disposeView();
      this.syncToolHost();
      window.requestAnimationFrame(() => this.fitActiveTab());
      return;
    }
    if (this.viewKey === tab.key) return;

    this.disposeView();
    this.viewKey = tab.key;
    const seq = ++this.mountSeq;
    const root = document.createElement("div");
    root.className = "tool-view";
    this.toolHost.appendChild(root);
    this.syncToolHost();

    const finish = (view: View) => {
      if (seq !== this.mountSeq) {
        view.dispose();
        return;
      }
      this.view = view;
    };

    if (tab.kind === "settings") {
      void mountSettings(root).then(finish).catch((error) => {
        root.innerHTML = `<div class="empty">设置加载失败：${escapeHtml(errorText(error))}</div>`;
      });
      return;
    }

    const host = this.getHosts().find((item) => item.id === tab.hostId);
    if (!host) {
      root.innerHTML = `<div class="empty">主机已不存在</div>`;
      return;
    }
    try {
      if (tab.tool === "command") finish(mountCommand(root, host));
      else if (tab.tool === "sftp") finish(mountSftp(root, host));
      else finish(mountTunnels(root, host));
    } catch (error) {
      toast(errorText(error), true);
    }
  }

  /* -------------------------------------------------- 终端内查找 */

  private bindFindBar(): void {
    this.findInput.addEventListener("input", () => {
      this.findTerm = this.findInput.value;
      this.runFind(true, true);
    });
    this.findInput.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        this.closeFind();
        return;
      }
      if (event.key === "Enter") {
        event.preventDefault();
        event.stopPropagation();
        this.runFind(!event.shiftKey, false);
        return;
      }
      // ↑↓ 在输入框里挪光标，不要泄漏给标签切换
      if (event.key === "ArrowUp" || event.key === "ArrowDown") event.stopPropagation();
    });
    this.findEl.querySelector("[data-find-prev]")!.addEventListener("click", () => this.runFind(false, false));
    this.findEl.querySelector("[data-find-next]")!.addEventListener("click", () => this.runFind(true, false));
    this.findEl.querySelector("[data-find-all]")!.addEventListener("click", () => this.runFindAll());
    this.findEl.querySelector("[data-find-close]")!.addEventListener("click", () => this.closeFind());

    // 三个开关：改了立刻按新语义重跑一遍（词没变，但命中集合变了）
    this.findEl.querySelectorAll<HTMLElement>("[data-find-opt]").forEach((node) => {
      node.addEventListener("click", () => {
        const key = node.dataset.findOpt as keyof FindOptions;
        if (!(key in this.findOptions)) return;
        const next = { ...this.findOptions };
        next[key] = !next[key];
        this.findOptions = next;
        this.paintFindOptions();
        if (this.findTerm) this.runFind(true, false);
        this.findInput.focus();
      });
    });
    this.paintFindOptions();
  }

  private paintFindOptions(): void {
    this.findEl.querySelectorAll<HTMLElement>("[data-find-opt]").forEach((node) => {
      const key = node.dataset.findOpt as keyof FindOptions;
      const on = Boolean(this.findOptions[key]);
      node.classList.toggle("is-on", on);
      node.setAttribute("aria-pressed", String(on));
    });
  }

  private setFindCount(text: string, empty = false): void {
    this.findCount.textContent = text;
    this.findCount.classList.toggle("is-empty", empty);
  }

  /**
   * 一次查找的全部选项。
   * 正则/大小写/全词直接交给 SearchAddon 的原生实现，自己重写一遍容易在
   * 宽字符与折断行上出错；高亮色按当前主题取，深浅两套才不会互相糊成一片。
   */
  private searchOptions(incremental: boolean): {
    regex: boolean;
    caseSensitive: boolean;
    wholeWord: boolean;
    incremental: boolean;
    decorations: ReturnType<typeof findDecorations>;
  } {
    return {
      ...this.findOptions,
      incremental,
      decorations: findDecorations(resolveTheme(getPrefs().theme)),
    };
  }

  /** 终端内查找（默认 Ctrl+Shift+F）：在当前聚焦的终端上打开查找条（不动滚动位置，除非跳到命中） */
  openFind(): void {
    if (!this.activeSessionId()) {
      toast("先打开一个会话再查找");
      return;
    }
    this.findEl.hidden = false;
    // 查找条占住底部一条：终端区域跟着让出来，当前输入行不会被盖住
    this.mainEl.classList.add("is-finding");
    this.syncFindTarget(true);
    window.requestAnimationFrame(() => this.fitActiveTab());
    this.findInput.focus();
    this.findInput.select();
  }

  /** 查找条是否开着（外壳用它决定 Esc 归谁） */
  isFinding(): boolean {
    return !this.findEl.hidden;
  }

  closeFind(): void {
    this.findAddon?.clearDecorations();
    this.findUnsub?.();
    this.findUnsub = null;
    this.findAddon = null;
    this.findTarget = null;
    this.findTerm = "";
    this.findAll = false;
    this.findInput.value = "";
    this.setFindCount("");
    this.findEl.hidden = true;
    this.mainEl.classList.remove("is-finding");
    this.fitActiveTab();
    // 关掉查找条后把键盘交还终端，否则后续输入会继续落在输入框里
    const sessionId = this.activeSessionId();
    if (sessionId) this.sessions.activate(sessionId);
  }

  /** 切换标签 / 分屏后，把查找条重新绑到当前聚焦的终端上 */
  private syncFindTarget(force = false): void {
    if (this.findEl.hidden) return;
    const sessionId = this.activeSessionId();
    if (!sessionId) {
      this.closeFind();
      return;
    }
    if (!force && sessionId === this.findTarget) return;

    this.findUnsub?.();
    this.findUnsub = null;
    this.findAddon = this.sessions.searchAddon(sessionId) ?? null;
    this.findTarget = sessionId;
    this.findAll = false;
    this.setFindCount("");

    if (this.findAddon) {
      const sub = this.findAddon.onDidChangeResults(({ resultIndex, resultCount }) => {
        if (!this.findTerm) return;
        if (this.findAll) {
          this.setFindCount(resultCount ? `全部 ${resultCount} 处` : "无匹配", resultCount === 0);
          return;
        }
        this.setFindCount(
          resultCount === 0
            ? "无匹配"
            : resultIndex < 0
              ? `${resultCount} 处`
              : `${resultIndex + 1}/${resultCount}`,
          resultCount === 0,
        );
      });
      this.findUnsub = () => sub.dispose();
    }

    // 换了目标终端：把已有搜索词重新跑一遍，保持「同一个词在两屏里都能看到结果」
    if (this.findTerm) this.runFind(true, false);
  }

  private runFind(forward: boolean, incremental: boolean): void {
    const addon = this.findAddon;
    if (!addon) return;
    const term = this.findInput.value;
    this.findTerm = term;
    this.findAll = false;
    if (!term) {
      addon.clearDecorations();
      this.setFindCount("");
      return;
    }
    let hit = false;
    try {
      const options = this.searchOptions(incremental);
      hit = forward ? addon.findNext(term, options) : addon.findPrevious(term, options);
    } catch {
      // SearchAddon 不吞异常：正则写错（`[`、`(` 没配对）会直接抛出来
      this.setFindCount("正则无效", true);
      return;
    }
    if (!hit) this.setFindCount("无匹配", true);
  }

  /**
   * 查找全部：把所有命中一起高亮，但**不移动视口**。
   * 「全部」回答的是「哪里还有」，位置要留在用户原来在看的地方；
   * findNext 会顺手跳到第一个并选中它，这两步都撤销掉。
   */
  private runFindAll(): void {
    const addon = this.findAddon;
    if (!addon) return;
    const term = this.findInput.value;
    this.findTerm = term;
    if (!term) {
      addon.clearDecorations();
      this.setFindCount("");
      return;
    }
    const target = this.findTarget;
    const top = target ? this.sessions.viewportLine(target) : null;
    this.findAll = true;
    let hit = false;
    try {
      hit = addon.findNext(term, this.searchOptions(false));
    } catch {
      this.findAll = false;
      this.setFindCount("正则无效", true);
      return;
    }
    if (!hit) {
      this.setFindCount("无匹配", true);
      return;
    }
    if (!target) return;
    addon.clearActiveDecoration();
    this.sessions.clearSelection(target);
    if (top !== null) this.sessions.scrollToLine(target, top);
  }

  /** 活动标签里所有终端一起重排（分屏时两屏都要 fit） */
  private fitActiveTab(): void {
    const tab = this.activeTab();
    if (tab?.kind === "term") this.sessions.fitMany(tab.sessionIds);
    else this.sessions.fitActive();
  }

  /** 窗口尺寸 / 字号变化后由外壳调用 */
  refitActive(): void {
    this.fitActiveTab();
    // 窗口挪动/缩放后标签栏在屏幕上的位置变了，重新上报给后端
    this.reportTabbar();
  }

  dispose(): void {
    this.findUnsub?.();
    this.findUnsub = null;
    for (const off of this.docListeners) off();
    this.docListeners = [];
    this.unsubscribeHosts();
    this.unsubscribeSessions();
    this.disposeView();
  }
}
