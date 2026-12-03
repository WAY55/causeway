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

import type { Host } from "./api";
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

type TermTab = {
  key: string;
  kind: "term";
  /** 最多两个会话：[主屏, 拆分屏] */
  sessionIds: string[];
  split: SplitDir;
};

type ToolTab = { key: string; kind: "tool"; hostId: string; tool: ToolKey };
type SettingsTab = { key: string; kind: "settings" };

type Tab = TermTab | ToolTab | SettingsTab;

const SETTINGS_KEY = "settings";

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

  constructor(stage: HTMLElement, sessions: Sessions, getHosts: () => Host[]) {
    this.sessions = sessions;
    this.getHosts = getHosts;
    this.build(stage);
    sessions.attachPool(this.termPool);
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

    const actions = stage.querySelector<HTMLElement>(".tabbar-actions")!;

    const newButton = document.createElement("button");
    newButton.className = "tab-add";
    newButton.type = "button";
    newButton.title = "新建会话（Ctrl+Shift+T）";
    newButton.innerHTML = icon("plus", 14);
    newButton.addEventListener("click", () => this.requestNewSession());
    actions.appendChild(newButton);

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

  openTerminal(sessionId: string): void {
    const existing = this.findTabBySession(sessionId);
    const key = existing?.key ?? `term:${sessionId}`;
    if (!existing) {
      this.tabs.push({ key, kind: "term", sessionIds: [sessionId], split: "row" });
    }
    this.activateKey(key);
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

    popover(anchor, menu, { align: "left", width: 208 });
    menu.addEventListener("click", (event) => {
      const node = (event.target as HTMLElement).closest<HTMLElement>("[data-act]");
      const action = node?.dataset.act;
      if (!action || node?.hasAttribute("disabled")) return;
      closePopover();
      if (action === "rename") void this.renameKey(key);
      else if (action === "reconnect") void this.reconnectKey(key);
      else if (action === "split-right") {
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
    // 重绘会重置滚动位置：先记下来，再让活动标签兜底校正
    const scroll = this.tabsEl.scrollLeft;
    this.tabsEl.innerHTML = this.tabs.map((tab) => this.tabHtml(tab)).join("");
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

    return `
      <div class="tab${active ? " active" : ""}${closed ? " is-closed" : ""}" data-tab="${escapeHtml(tab.key)}" role="tab" aria-selected="${active}" title="${escapeHtml(meta.statusTitle || meta.title)}">
        ${meta.iconHtml}
        <span class="tab-title">${escapeHtml(meta.title)}</span>
        <button class="tab-close" data-tab-close title="关闭">${icon("close", 11)}</button>
      </div>`;
  }

  private renderEmpty(): void {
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
  }

  dispose(): void {
    this.findUnsub?.();
    this.findUnsub = null;
    this.unsubscribeHosts();
    this.unsubscribeSessions();
    this.disposeView();
  }
}
