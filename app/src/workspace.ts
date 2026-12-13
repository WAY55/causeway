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

import { api, closeSelfWindow, type Host } from "./api";
import { onBus } from "./bus";
import { getPrefs } from "./prefs";
import type { Sessions } from "./sessions";
import { findDecorations, resolveTheme } from "./theme";
import { closePopover, errorText, escapeHtml, icon, isPopoverOpen, popover, promptText, toast, type View } from "./ui";
import { mountCommand } from "./views/command";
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
}

/**
 * 标签拖拽的落点。
 *
 * `merge` = 并进目标所在组（目标没有组就现建）；`insert` = 插到锚点前/后，
 * 同时按锚点的归属决定来源是加入该组（`group` 非空）还是脱离分组（`group` 为空）。
 */
type DropPlan =
  | { kind: "none" }
  | { kind: "merge"; anchorKey: string; group: string | null }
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

export class Workspace {
  private tabs: Tab[] = [];
  private activeKey: string | null = null;
  private view: View | null = null;
  private viewKey: string | null = null;
  private mountSeq = 0;
  private lastActiveSession: string | null = null;
  /** 关闭某一分屏期间不要因为活动会话变化把标签页拽走 */
  private closingPane = false;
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
          <button type="button" class="icon-btn" data-find-prev title="上一个（Shift+Enter）">${icon("up", 13)}</button>
          <button type="button" class="icon-btn" data-find-next title="下一个（Enter）">${icon("down", 13)}</button>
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
    newButton.title = "新建会话（Ctrl+Shift+T）";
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
    closeButton.title = "关闭当前标签（Ctrl+Shift+W）";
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
      this.sessions.activate(target);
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
      this.closingPane = true;
      try {
        for (const sessionId of [...tab.sessionIds]) await this.sessions.close(sessionId);
      } finally {
        this.closingPane = false;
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
    this.closingPane = true;
    try {
      await this.sessions.close(sessionId);
    } finally {
      this.closingPane = false;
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
    for (const tab of [...this.tabs]) await this.closeKey(tab.key);
  }

  /** 关掉除 keep 之外的标签（右键菜单用） */
  async closeOthers(keep: string): Promise<void> {
    for (const tab of [...this.tabs]) {
      if (tab.key !== keep) await this.closeKey(tab.key);
    }
    this.activateKey(keep);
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

  /** 已断开的会话：关掉旧标签，按同一主机重开一个。 */
  private async reconnectKey(key: string): Promise<void> {
    const tab = this.findTab(key);
    if (tab?.kind !== "term") return;
    // 分屏时只重连「当前聚焦」的那一屏，另一屏保持不动
    const focused = this.sessions.activeSessionId();
    const target = focused && tab.sessionIds.includes(focused) ? focused : tab.sessionIds[0];
    const record = this.sessions.get(target);
    if (!record || record.status !== "closed") return;
    const host = this.getHosts().find((item) => item.id === record.hostId);
    if (!host) {
      toast("主机已被删除", true);
      return;
    }
    if (tab.sessionIds.length > 1) {
      const freshId = await this.onCreateSessionFor?.(host.id);
      // null：用户取消了口令输入（主机被删的情况 main 会自己提示），保持现状
      if (!freshId) return;
      tab.sessionIds = tab.sessionIds.map((id) => (id === target ? freshId : id));
      await this.sessions.close(target);
      this.render();
      this.mountActiveTab();
      this.fitActiveTab();
      return;
    }
    await this.closeKey(key);
    this.onOpenHost?.(host);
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
      this.dropPlan = this.planDrop(event.clientX);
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
   * 按指针横坐标算落点。
   *
   * 标签中央 30%–70% 是「合并带」，两侧是「插入带」：标签本身不宽，
   * 边缘留 30% 已经够瞄准，再窄就不好点了。
   */
  private planDrop(x: number): DropPlan {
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
      // 工具标签不进组，也不接受合并
      if (!tab || tab.kind !== "term") return { kind: "none" };
      const ratio = (x - hit.rect.left) / Math.max(1, hit.rect.width);
      if (ratio > 0.3 && ratio < 0.7) {
        return { kind: "merge", anchorKey: hit.key, group: tab.group ?? null };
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

  private paintDropPlan(plan: DropPlan): void {
    const nodes = [...this.tabsEl.querySelectorAll<HTMLElement>(".tab")];
    for (const node of nodes) {
      node.classList.remove("is-drop-target", "is-drop-before", "is-drop-after");
    }
    if (plan.kind === "none") return;
    const node = nodes.find((item) => item.dataset.tab === plan.anchorKey);
    if (!node) return;
    if (plan.kind === "merge") node.classList.add("is-drop-target");
    else node.classList.add(plan.before ? "is-drop-before" : "is-drop-after");
  }

  /** 把落点变成真实操作：合并成组，或按位置插入并顺带进出分组 */
  private applyDrop(sourceKey: string, plan: DropPlan): void {
    if (plan.kind === "none") return;
    const source = this.findTab(sourceKey);
    if (!source || source.kind !== "term") return;

    if (plan.kind === "merge") {
      this.mergeTabInto(sourceKey, plan.anchorKey);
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

  /** 把来源标签并入目标标签所在的分组；目标不在组里就现建一个 */
  private mergeTabInto(sourceKey: string, targetKey: string): void {
    const source = this.findTab(sourceKey);
    const target = this.findTab(targetKey);
    if (!source || !target || source.kind !== "term" || target.kind !== "term") return;
    if (source.group && source.group === target.group) {
      this.activateKey(sourceKey);
      return;
    }

    let gid = target.group && this.groups.has(target.group) ? target.group : null;
    if (!gid) {
      gid = this.createGroup(this.groupNameFor(target));
      // 关键：目标自己先进组，再把来源并进来。只放来源的话，组里只剩来源，
      // 被拖上去的那个标签反而留在组外
      this.placeInGroup(targetKey, gid);
    }
    this.placeInGroup(sourceKey, gid);
    this.pruneGroups();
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
    const terminals = members.filter((tab) => tab.kind === "term").length;

    const menu = document.createElement("div");
    menu.className = "menu";
    menu.innerHTML = `
      <div class="menu-head">${escapeHtml(group.name)} · ${members.length} 个标签</div>
      <button type="button" data-act="sync" ${terminals < 2 ? "disabled" : ""}>
        <span class="menu-row-check">${group.sync ? icon("check", 12) : ""}</span>
        ${icon("refresh", 13)} 命令同步${group.sync ? "（已开启）" : ""}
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
      else if (action === "rename") void this.renameGroup(gid);
      else if (action === "ungroup") this.ungroup(gid);
      else if (action === "close-group") void this.closeGroup(gid);
    });
  }

  private toggleGroupSync(gid: string): void {
    const group = this.groups.get(gid);
    if (!group) return;
    const terminals = this.tabs.filter((tab) => tab.group === gid && tab.kind === "term");
    if (!group.sync && terminals.length < 2) {
      toast("组内至少要有两个会话才能开启命令同步", true);
      return;
    }
    group.sync = !group.sync;
    this.render();
    if (group.sync) {
      toast(`「${group.name}」已开启命令同步：任一会话里按回车，命令会同时发给组内其余会话`, false);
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
    const keys = this.tabs.filter((tab) => tab.group === gid).map((tab) => tab.key);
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
   * 把标签拆成独立窗口：本地终端先释放（不关会话），新窗口按同一份
   * 后端会话重建终端并回放缓冲。建窗失败就把会话收回标签栏。
   */
  async detachKey(key: string): Promise<void> {
    const tab = this.findTab(key);
    if (!tab || tab.kind !== "term" || !tab.sessionIds.length) return;

    const ids = [...tab.sessionIds];
    const infos = ids
      .map((id) => this.sessions.get(id))
      .filter((info): info is NonNullable<typeof info> => Boolean(info));

    this.removeTabLocally(key);
    for (const id of ids) this.sessions.release(id);

    try {
      await api.detachedOpen(ids);
    } catch (error) {
      toast(`拆出独立窗口失败：${errorText(error)}`, true);
      for (const info of infos) await this.sessions.adopt(info);
      if (infos[0]) this.openTerminal(infos[0].id);
      return;
    }
    this.closeIfEmpty();
  }

  /**
   * 标签拖到标签栏以外松手。
   *
   * 关掉 OLE 拖放处理器后，拖到别的窗口上时那个窗口收不到任何 drop 事件，
   * 只能反过来问系统光标压在谁身上：有别的 Causeway 窗口就把会话移过去，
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
   * 和拆窗同一条路子：本地先摘标签、释放终端（会话不关），后端改归属后由目标
   * 窗口用 `session_replay` 重建终端。失败则原地把会话接回来，不留断口。
   */
  private async moveKeyToWindow(key: string, target: string): Promise<void> {
    const tab = this.findTab(key);
    if (!tab || tab.kind !== "term" || !tab.sessionIds.length) return;

    const ids = [...tab.sessionIds];
    const infos = ids
      .map((id) => this.sessions.get(id))
      .filter((info): info is NonNullable<typeof info> => Boolean(info));

    this.removeTabLocally(key);
    for (const id of ids) this.sessions.release(id);

    try {
      await api.sessionsMove(ids, target);
    } catch (error) {
      toast(`移动到另一个窗口失败：${errorText(error)}`, true);
      for (const info of infos) await this.sessions.adopt(info);
      if (infos[0]) this.openTerminal(infos[0].id);
      return;
    }
    toast(target === "main" ? "会话已移到主窗口" : "会话已移到那个窗口");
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
   * 收编会话（独立窗口拖回标签栏 / 主窗口重建）。
   * 会话在后端一直活着，这里只是重建终端；`adopt` 内含缓冲回放。
   */
  async adoptSessions(ids: string[]): Promise<void> {
    if (!ids.length) return;
    let list: Awaited<ReturnType<typeof api.sessionList>> = [];
    try {
      list = await api.sessionList();
    } catch {
      /* 拿不到列表就只能放弃这一批，不影响已有标签 */
    }
    const infos = ids
      .map((id) => list.find((info) => info.id === id))
      .filter((info): info is NonNullable<typeof info> => Boolean(info));
    for (const info of infos) await this.sessions.adopt(info);
    for (const info of infos) this.openTerminal(info.id, false);
    if (infos[0]) this.activateKey(`term:${infos[0].id}`);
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
    const gid = this.createGroup(name, sync);
    this.tabs = this.tabs.filter((tab) => !keys.includes(tab.key)).concat(ordered);
    for (const tab of ordered) tab.group = gid;
    this.pruneGroups();

    this.activateKey(keys[keys.length - 1]);
    if (sync) {
      toast(`已开启命令同步：「${name}」里的 ${ordered.length} 个会话将同时执行命令`, false);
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

  /** 标签右键菜单：重命名 / 重连 / 关闭这一组，替代原来的会话列表操作。 */
  private openTabMenu(key: string, anchor: HTMLElement): void {
    const tab = this.findTab(key);
    if (!tab) return;
    const focused = this.sessions.activeSessionId();
    const closed = tab.kind === "term" && tab.sessionIds.some((id) => this.sessions.get(id)?.status === "closed");
    const splittable = tab.kind === "term" && tab.sessionIds.length < 2;
    const splitPane = tab.kind === "term" && tab.sessionIds.length > 1;

    const menu = document.createElement("div");
    menu.className = "menu";
    menu.innerHTML = `
      ${tab.kind === "term" ? `<button type="button" data-act="rename">${icon("pencil", 13)} 重命名</button>` : ""}
      ${closed ? `<button type="button" data-act="reconnect">${icon("refresh", 13)} 重新连接</button>` : ""}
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
               splitPane && focused
                 ? `<button type="button" data-act="close-pane">${icon("close", 13)} 关闭当前分屏（1/2）</button>`
                 : ""
             }`
          : ""
      }
      <div class="menu-sep"></div>
      <button type="button" data-act="close">${icon("close", 13)} 关闭</button>
      <button type="button" data-act="close-others">${icon("layers", 13)} 关闭其它标签</button>
      <button type="button" data-act="close-all">${icon("trash", 13)} 关闭全部标签</button>`;

    popover(anchor, menu, { align: "left", width: 232 });
    menu.addEventListener("click", (event) => {
      const node = (event.target as HTMLElement).closest<HTMLElement>("[data-act]");
      const action = node?.dataset.act;
      if (!action || node?.hasAttribute("disabled")) return;
      closePopover();
      if (action === "rename") void this.renameKey(key);
      else if (action === "reconnect") void this.reconnectKey(key);
      else if (action === "detach") void this.detachKey(key);
      else if (action === "ungroup-tab") {
        const live = this.findTab(key);
        if (live?.group) delete live.group;
        this.pruneGroups();
        this.render();
        this.emit();
      } else if (action === "split-right") {
        this.activateKey(key);
        this.splitActive("row");
      } else if (action === "split-down") {
        this.activateKey(key);
        this.splitActive("column");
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
      out.push(this.groupHtml(group, members));
    }
    return out.join("");
  }

  private groupHtml(group: TabGroup, members: Tab[]): string {
    const sync = group.sync
      ? `<span class="tab-group-sync" title="命令同步已开启">${icon("refresh", 10)}</span>`
      : "";
    const title = `${group.name} · ${members.length} 个标签${group.sync ? " · 命令同步" : ""}`;
    return `
      <div class="tab-group" data-group="${escapeHtml(group.id)}" data-color="${group.color}">
        <button type="button" class="tab-group-head" data-group-head="${escapeHtml(group.id)}" title="${escapeHtml(title)}">
          <span class="tab-group-name">${escapeHtml(group.name)}</span>${sync}
        </button>
        ${members.map((tab) => this.tabHtml(tab)).join("")}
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

  /** 标签的统一信息源：标题、状态点/工具图标、悬浮提示 */
  private tabMeta(tab: Tab): { title: string; statusClass: string; statusTitle: string; iconHtml: string } {
    if (tab.kind === "term") {
      const focusedId = this.sessions.activeSessionId();
      const focusedIndex = focusedId ? tab.sessionIds.indexOf(focusedId) : -1;
      const index = focusedIndex >= 0 ? focusedIndex : 0;
      const primary = this.sessions.get(tab.sessionIds[0]);
      const record = this.sessions.get(tab.sessionIds[index]) ?? primary;
      const split = tab.sessionIds.length > 1;
      const statusClass = record ? `is-${record.status}` : "is-closed";
      const baseTitle =
        record?.status === "open"
          ? `已连接 · ${record.address}`
          : record?.status === "connecting"
            ? "连接中…"
            : `已断开${record?.message ? `：${record.message}` : ""}`;
      const statusTitle = split ? `${baseTitle}（第 ${index + 1}/${tab.sessionIds.length} 屏）` : baseTitle;
      const splitIcon = split ? icon(tab.split === "row" ? "dockRight" : "dockBottom", 11) : "";
      return {
        // 分屏时标题带上「第几屏/共几屏」，一眼能看出这个标签里有两块终端
        title: `${primary?.title ?? "会话"}${split ? ` · ${index + 1}/${tab.sessionIds.length}` : ""}`,
        statusClass,
        statusTitle,
        iconHtml: `<span class="tab-dot ${statusClass}" title="${escapeHtml(statusTitle)}"></span>${
          split ? `<span class="tab-split" title="已分屏">${splitIcon}</span>` : ""
        }`,
      };
    }
    if (tab.kind === "tool") {
      const host = this.getHosts().find((item) => item.id === tab.hostId);
      return {
        title: `${host?.name ?? "主机"} · ${TOOL_META[tab.tool].label}`,
        statusClass: "",
        statusTitle: "",
        iconHtml: `<span class="tab-tool">${icon(TOOL_META[tab.tool].icon, 13)}</span>`,
      };
    }
    return {
      title: "设置",
      statusClass: "",
      statusTitle: "",
      iconHtml: `<span class="tab-tool">${icon("gear", 13)}</span>`,
    };
  }

  private tabHtml(tab: Tab): string {
    const active = tab.key === this.activeKey;
    const meta = this.tabMeta(tab);
    const closed = meta.statusClass === "is-closed";
    // 只有终端标签可拖动：拖到别的标签上合并分组，拖出窗口拆成独立窗口
    const drag = tab.kind === "term" ? ` draggable="true"` : "";

    return `
      <div class="tab${active ? " active" : ""}${closed ? " is-closed" : ""}${tab.group ? " is-grouped" : ""}" data-tab="${escapeHtml(tab.key)}"${drag} role="tab" aria-selected="${active}" title="${escapeHtml(meta.statusTitle || meta.title)}">
        ${meta.iconHtml}
        <span class="tab-title">${escapeHtml(meta.title)}</span>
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
    this.findEl.querySelector("[data-find-close]")!.addEventListener("click", () => this.closeFind());
  }

  /** Ctrl+F：在当前聚焦的终端上打开查找条（不动滚动位置，除非跳到命中） */
  openFind(): void {
    if (!this.activeSessionId()) {
      toast("先打开一个会话再查找");
      return;
    }
    this.findEl.hidden = false;
    // 查找条占着右上角：分屏角标往下让一格，两者都能点到
    this.mainEl.classList.add("is-finding");
    this.syncFindTarget(true);
    this.findInput.focus();
    this.findInput.select();
  }

  /** 查找条是否开着（外壳用它决定 Esc 归谁） */
  isFinding(): boolean {
    return !this.findEl.hidden;
  }

  closeFind(): void {    this.findAddon?.clearDecorations();
    this.findUnsub?.();
    this.findUnsub = null;
    this.findAddon = null;
    this.findTarget = null;
    this.findTerm = "";
    this.findInput.value = "";
    this.findCount.textContent = "";
    this.findCount.classList.remove("is-empty");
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
    this.findCount.textContent = "";
    this.findCount.classList.remove("is-empty");

    if (this.findAddon) {
      const sub = this.findAddon.onDidChangeResults(({ resultIndex, resultCount }) => {
        if (!this.findTerm) return;
        const empty = resultCount === 0;
        this.findCount.textContent = empty
          ? "无匹配"
          : resultIndex < 0
            ? `${resultCount} 处`
            : `${resultIndex + 1}/${resultCount}`;
        this.findCount.classList.toggle("is-empty", empty);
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
    if (!term) {
      addon.clearDecorations();
      this.findCount.textContent = "";
      this.findCount.classList.remove("is-empty");
      return;
    }
    const options = { incremental, decorations: findDecorations(resolveTheme(getPrefs().theme)) };
    const hit = forward ? addon.findNext(term, options) : addon.findPrevious(term, options);
    if (!hit) {
      this.findCount.textContent = "无匹配";
      this.findCount.classList.add("is-empty");
    }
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
