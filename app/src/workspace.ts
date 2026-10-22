/**
 * 舞台（标签页 + 内容区）。
 *
 * 标签是统一的：终端会话与「命令 / SFTP / 隧道 / 设置」工具页共用一条标签栏，
 * 这样多会话切换与工具页切换是同一套心智模型，不会出现两套导航。
 */

import type { Host } from "./api";
import type { Sessions } from "./sessions";
import { errorText, escapeHtml, icon, promptText, toast, type View } from "./ui";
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

type Tab =
  | { key: string; kind: "term"; sessionId: string }
  | { key: string; kind: "tool"; hostId: string; tool: ToolKey }
  | { key: string; kind: "settings" };

const SETTINGS_KEY = "settings";

export class Workspace {
  private tabs: Tab[] = [];
  private activeKey: string | null = null;
  private view: View | null = null;
  private viewKey: string | null = null;
  private mountSeq = 0;
  private lastActiveSession: string | null = null;

  private tabsEl!: HTMLElement;
  private tabbarEl!: HTMLElement;
  private mainEl!: HTMLElement;
  private emptyEl!: HTMLElement;
  private termPool!: HTMLElement;
  private toolHost!: HTMLElement;

  private sessions: Sessions;
  private getHosts: () => Host[];
  private listeners = new Set<() => void>();
  private unsubscribeSessions: () => void;

  constructor(stage: HTMLElement, sessions: Sessions, getHosts: () => Host[]) {
    this.sessions = sessions;
    this.getHosts = getHosts;
    this.build(stage);
    sessions.attachPool(this.termPool);
    this.unsubscribeSessions = sessions.onChange(() => this.syncWithSessions());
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
        <div class="tool-host" hidden></div>
      </div>
      <div class="stage-empty"></div>`;

    this.tabsEl = stage.querySelector<HTMLElement>(".tabs")!;
    this.tabbarEl = stage.querySelector<HTMLElement>(".tabbar")!;
    this.mainEl = stage.querySelector<HTMLElement>(".stage-main")!;
    this.termPool = stage.querySelector<HTMLElement>(".term-pool")!;
    this.toolHost = stage.querySelector<HTMLElement>(".tool-host")!;
    this.emptyEl = stage.querySelector<HTMLElement>(".stage-empty")!;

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
      const tab = this.findTab(tabNode.dataset.tab);
      if (tab?.kind !== "term") return;
      const record = this.sessions.get(tab.sessionId);
      if (!record) return;
      const title = await promptText("重命名会话", record.title, "会话标题");
      if (title) await this.sessions.rename(tab.sessionId, title);
    });

    const actions = stage.querySelector<HTMLElement>(".tabbar-actions")!;
    const newButton = document.createElement("button");
    newButton.className = "icon-btn";
    newButton.title = "新建会话（Ctrl+Shift+T）";
    newButton.innerHTML = icon("plus", 14);
    newButton.addEventListener("click", () => this.requestNewSession());
    actions.appendChild(newButton);

    const closeButton = document.createElement("button");
    closeButton.className = "icon-btn";
    closeButton.title = "关闭当前标签（Ctrl+Shift+W）";
    closeButton.innerHTML = icon("close", 13);
    closeButton.addEventListener("click", () => void this.closeActive());
    actions.appendChild(closeButton);
  }

  /** 新建会话的回调由 main 注入（需要主机选择逻辑） */
  onNewSession: (() => void) | null = null;

  requestNewSession(): void {
    this.onNewSession?.();
  }

  private findTab(key: string): Tab | undefined {
    return this.tabs.find((tab) => tab.key === key);
  }

  /* -------------------------------------------------- 标签操作 */

  openTerminal(sessionId: string): void {
    const key = `term:${sessionId}`;
    if (!this.findTab(key)) this.tabs.push({ key, kind: "term", sessionId });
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

  /** 从会话窗格跳到某个会话：没有标签就补一个，有就切过去。 */
  focusSession(sessionId: string): void {
    const key = `term:${sessionId}`;
    if (!this.findTab(key)) {
      if (!this.sessions.get(sessionId)) return;
      this.openTerminal(sessionId);
      return;
    }
    this.activateKey(key);
  }

  activateKey(key: string): void {
    const tab = this.findTab(key);
    if (!tab) return;
    this.activeKey = key;
    if (tab.kind === "term") {
      this.sessions.activate(tab.sessionId);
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

    if (tab.kind === "term") await this.sessions.close(tab.sessionId);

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

  async closeAll(): Promise<void> {
    for (const tab of [...this.tabs]) await this.closeKey(tab.key);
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

  /* -------------------------------------------------- 渲染 */

  private syncWithSessions(): void {
    // 会话被关闭：同步移除对应标签
    const alive = new Set(this.sessions.list().map((info) => info.id));
    const before = this.tabs.length;
    this.tabs = this.tabs.filter((tab) => tab.kind !== "term" || alive.has(tab.sessionId));
    const dropped = this.tabs.length !== before;
    if (dropped && this.activeKey && !this.findTab(this.activeKey)) {
      this.activeKey = this.tabs[this.tabs.length - 1]?.key ?? null;
    }

    // 活动会话在别处被换掉（例如新建会话）：标签栏跟着切；
    // 只有「活动会话 id 真的变了」才切，避免工具页被后台会话的状态更新拽走
    const activeSession = this.sessions.activeSessionId();
    const changed = activeSession !== this.lastActiveSession;
    this.lastActiveSession = activeSession;
    if (activeSession && changed) {
      const key = `term:${activeSession}`;
      if (this.findTab(key) && this.activeKey !== key) {
        this.activeKey = key;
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
    this.tabsEl.innerHTML = this.tabs.map((tab) => this.tabHtml(tab)).join("");
    const hasTabs = this.tabs.length > 0;
    this.tabbarEl.classList.toggle("is-empty", !hasTabs);
    this.mainEl.hidden = !hasTabs;
    this.emptyEl.hidden = hasTabs;
    if (!hasTabs) this.renderEmpty();
    this.syncToolHost();
  }

  syncToolHost(): void {
    const tab = this.activeTab();
    const isTool = Boolean(tab && tab.kind !== "term");
    this.toolHost.hidden = !isTool;
    this.termPool.hidden = isTool;
  }

  private tabHtml(tab: Tab): string {
    const active = tab.key === this.activeKey;
    let title = "";
    let iconHtml = "";
    let statusClass = "";
    let statusTitle = "";

    if (tab.kind === "term") {
      const record = this.sessions.get(tab.sessionId);
      title = record?.title ?? "会话";
      statusClass = record ? `is-${record.status}` : "is-closed";
      statusTitle =
        record?.status === "open"
          ? `已连接 · ${record.address}`
          : record?.status === "connecting"
            ? "连接中…"
            : `已断开${record?.message ? `：${record.message}` : ""}`;
      iconHtml = `<span class="tab-dot ${statusClass}" title="${escapeHtml(statusTitle)}"></span>`;
    } else if (tab.kind === "tool") {
      const host = this.getHosts().find((item) => item.id === tab.hostId);
      title = `${host?.name ?? "主机"} · ${TOOL_META[tab.tool].label}`;
      iconHtml = `<span class="tab-tool">${icon(TOOL_META[tab.tool].icon, 13)}</span>`;
    } else {
      title = "设置";
      iconHtml = `<span class="tab-tool">${icon("gear", 13)}</span>`;
    }

    return `
      <div class="tab${active ? " active" : ""}" data-tab="${escapeHtml(tab.key)}" role="tab" title="${escapeHtml(title)}">
        ${iconHtml}
        <span class="tab-title">${escapeHtml(title)}</span>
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
        <p>在「会话」窗格里点一下主机就能连接，也可以直接选下面的主机快速开始。多个会话会并行保持连接，随时切换。</p>
        <div class="empty-hosts">${chips}</div>
        <div class="empty-keys">
          <span><kbd>Ctrl</kbd><kbd>Shift</kbd><kbd>T</kbd> 新建会话</span>
          <span><kbd>Ctrl</kbd><kbd>Shift</kbd><kbd>B</kbd> 会话窗格</span>
          <span><kbd>Ctrl</kbd><kbd>Shift</kbd><kbd>J</kbd> 历史命令</span>
        </div>
      </div>`;

    this.emptyEl.querySelectorAll<HTMLElement>("[data-empty-host]").forEach((node) => {
      node.addEventListener("click", () => {
        const host = this.getHosts().find((item) => item.id === node.dataset.emptyHost);
        if (!host) return;
        void (async () => {
          const id = await this.sessions.open(host);
          this.openTerminal(id);
        })();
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
      window.requestAnimationFrame(() => this.sessions.fitActive());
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

  dispose(): void {
    this.unsubscribeSessions();
    this.disposeView();
  }
}
