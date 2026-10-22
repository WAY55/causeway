/**
 * 会话列表窗格。
 *
 * 两段内容：
 *   会话 —— 当前所有连接（含已断开），按主机分组，展示状态与在线时长；
 *   主机 —— 全量主机清单，点一下即新建会话，工具按钮可开命令/SFTP/隧道页。
 * 多会话的管理动作（切换、重命名、关闭、重连）都收在这一处。
 */

import type { Host } from "../api";
import type { AppContext } from "../context";
import type { PaneInstance } from "../layout";
import { getPrefs, updatePrefs } from "../prefs";
import { onBus } from "../bus";
import { durationSince, escapeHtml, icon, popover, promptText, toast } from "../ui";

type Segment = "sessions" | "hosts";

function initials(name: string): string {
  return (name.trim()[0] ?? "?").toUpperCase();
}

export function createSessionsPane(ctx: AppContext): PaneInstance {
  const el = document.createElement("div");
  el.className = "pane-inner";
  el.innerHTML = `
    <div class="pane-tools">
      <div class="seg" role="tablist">
        <button type="button" data-seg="sessions">会话<span class="seg-count" data-count-sessions></span></button>
        <button type="button" data-seg="hosts">主机<span class="seg-count" data-count-hosts></span></button>
      </div>
      <div class="filter">
        <span class="filter-icon">${icon("search", 13)}</span>
        <input data-filter placeholder="搜索…" spellcheck="false" />
      </div>
    </div>
    <div class="pane-list" data-list></div>
    <div class="pane-foot">
      <button type="button" class="mini" data-act="new-session">${icon("plus", 12)} 会话</button>
      <button type="button" class="mini" data-act="new-host">${icon("host", 12)} 主机</button>
    </div>`;

  const listEl = el.querySelector<HTMLElement>("[data-list]")!;
  const filterEl = el.querySelector<HTMLInputElement>("[data-filter]")!;
  const segEls = Array.from(el.querySelectorAll<HTMLButtonElement>("[data-seg]"));
  let filter = "";

  const segment = (): Segment => getPrefs().sessionsSegment;

  const switchSegment = (next: Segment) => {
    updatePrefs({ sessionsSegment: next });
    render();
  };

  const hostById = (id: string): Host | undefined => ctx.getHosts().find((host) => host.id === id);

  function renderHosts(keyword: string): string {
    const hosts = ctx.getHosts().filter((host) => {
      if (!keyword) return true;
      return [host.name, host.host, host.username, host.group, ...host.tags]
        .join(" ")
        .toLowerCase()
        .includes(keyword);
    });

    if (!hosts.length) {
      return `<div class="pane-empty">${
        ctx.getHosts().length ? "没有匹配的主机" : "还没有主机，点下方「主机」新建"
      }</div>`;
    }

    const groups = new Map<string, Host[]>();
    for (const host of hosts) {
      const group = host.group.trim() || "未分组";
      const bucket = groups.get(group);
      if (bucket) bucket.push(host);
      else groups.set(group, [host]);
    }

    return Array.from(groups.entries())
      .sort(([a], [b]) => a.localeCompare(b, "zh-CN"))
      .map(
        ([group, list]) => `
        <div class="group">
          <div class="group-head"><span>${escapeHtml(group)}</span><span class="group-count">${list.length}</span></div>
          ${list
            .map(
              (host) => `
            <div class="host-row" data-host="${escapeHtml(host.id)}" title="单击新建会话">
              <span class="avatar">${escapeHtml(initials(host.name))}</span>
              <div class="row-main">
                <div class="row-title">${escapeHtml(host.name)}</div>
                <div class="row-sub">${escapeHtml(host.username)}@${escapeHtml(host.host)}:${host.port}</div>
              </div>
              <div class="row-actions">
                <button type="button" class="icon-btn" data-act="connect" title="新建会话">${icon("terminal", 14)}</button>
                <button type="button" class="icon-btn" data-act="tools" title="工具">${icon("right", 13)}</button>
              </div>
            </div>`,
            )
            .join("")}
        </div>`,
      )
      .join("");
  }

  function renderSessions(keyword: string): string {
    const sessions = ctx.sessions.list().filter((info) => {
      if (!keyword) return true;
      return [info.title, info.hostName, info.address].join(" ").toLowerCase().includes(keyword);
    });

    if (!sessions.length) {
      return `<div class="pane-empty">${
        ctx.sessions.list().length ? "没有匹配的会话" : "还没有连接。切到「主机」点一下就能开始"
      }</div>`;
    }

    const groups = new Map<string, typeof sessions>();
    for (const info of sessions) {
      const bucket = groups.get(info.hostId);
      if (bucket) bucket.push(info);
      else groups.set(info.hostId, [info]);
    }

    return Array.from(groups.entries())
      .map(([hostId, list]) => {
        const host = hostById(hostId);
        return `
        <div class="group">
          <div class="group-head">
            <span>${escapeHtml(host?.name ?? list[0]?.hostName ?? "未知主机")}</span>
            <span class="group-count">${list.length}</span>
            <span class="grow"></span>
            ${
              host
                ? `<button type="button" class="icon-btn" data-act="connect-host" data-host="${escapeHtml(hostId)}" title="再开一个会话">${icon("plus", 12)}</button>`
                : ""
            }
          </div>
          ${list
            .map((info) => {
              const active = ctx.sessions.isActive(info.id);
              const closed = info.status === "closed";
              const statusText = closed
                ? `已断开${info.message ? ` · ${escapeHtml(info.message)}` : ""}`
                : info.status === "connecting"
                  ? "连接中…"
                  : `已连接 ${durationSince(info.since)}`;
              return `
              <div class="session-row${active ? " active" : ""}${closed ? " closed" : ""}" data-session="${escapeHtml(info.id)}">
                <span class="status-dot is-${info.status}"></span>
                <div class="row-main">
                  <div class="row-title">${escapeHtml(info.title)}</div>
                  <div class="row-sub">${escapeHtml(statusText)}</div>
                </div>
                <div class="row-actions">
                  ${
                    closed
                      ? `<button type="button" class="icon-btn" data-act="reconnect" title="重新连接">${icon("refresh", 13)}</button>`
                      : `<button type="button" class="icon-btn" data-act="rename" title="重命名">${icon("pencil", 13)}</button>`
                  }
                  <button type="button" class="icon-btn" data-act="close" title="关闭会话">${icon("close", 12)}</button>
                </div>
              </div>`;
            })
            .join("")}
        </div>`;
      })
      .join("");
  }

  function render(): void {
    const key = filter.trim().toLowerCase();
    segEls.forEach((button) => {
      const isActive = button.dataset.seg === segment();
      button.classList.toggle("active", isActive);
      button.setAttribute("aria-selected", String(isActive));
    });
    el.querySelector<HTMLElement>("[data-count-sessions]")!.textContent = String(ctx.sessions.list().length);
    el.querySelector<HTMLElement>("[data-count-hosts]")!.textContent = String(ctx.getHosts().length);

    listEl.innerHTML = segment() === "sessions" ? renderSessions(key) : renderHosts(key);
    ctx.layout.refreshHeads();
  }

  /* -------------------------------------------------- 事件 */

  segEls.forEach((button) => {
    button.addEventListener("click", () => switchSegment(button.dataset.seg as Segment));
  });

  filterEl.addEventListener("input", () => {
    filter = filterEl.value;
    render();
  });

  filterEl.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      filterEl.value = "";
      filter = "";
      render();
    }
  });

  el.querySelector('[data-act="new-session"]')!.addEventListener("click", () => {
    void ctx.workspace.requestNewSession();
  });

  el.querySelector('[data-act="new-host"]')!.addEventListener("click", () => {
    void ctx.editHost(null);
  });

  listEl.addEventListener("click", (event) => {
    const target = event.target as HTMLElement;
    const action = target.closest<HTMLElement>("[data-act]");

    const sessionRow = target.closest<HTMLElement>("[data-session]");
    if (sessionRow) {
      const id = sessionRow.dataset.session as string;
      const record = ctx.sessions.get(id);
      if (!record) return;
      if (action?.dataset.act === "close") {
        void ctx.workspace.closeKey(`term:${id}`);
        return;
      }
      if (action?.dataset.act === "rename") {
        void (async () => {
          const title = await promptText("重命名会话", record.title, "会话标题");
          if (title) await ctx.sessions.rename(id, title);
        })();
        return;
      }
      if (action?.dataset.act === "reconnect") {
        const host = hostById(record.hostId);
        if (!host) {
          toast("主机已被删除", true);
          return;
        }
        void (async () => {
          await ctx.workspace.closeKey(`term:${id}`);
          await ctx.openSession(host);
        })();
        return;
      }
      // 单击切换：标签栏与会话列表都跟着走
      ctx.workspace.focusSession(id);
      return;
    }

    const hostRow = target.closest<HTMLElement>("[data-host]");
    if (hostRow) {
      const host = hostById(hostRow.dataset.host as string);
      if (!host) return;
      if (action?.dataset.act === "tools") {
        openToolMenu(host, action);
        return;
      }
      if (action?.dataset.act === "connect" || !action) {
        void ctx.openSession(host);
      }
      return;
    }

    const connectButton = target.closest<HTMLElement>('[data-act="connect-host"]');
    if (connectButton?.dataset.host) {
      const host = hostById(connectButton.dataset.host);
      if (host) void ctx.openSession(host);
    }
  });

  listEl.addEventListener("dblclick", (event) => {
    const hostRow = (event.target as HTMLElement).closest<HTMLElement>("[data-host]");
    if (!hostRow) return;
    const host = hostById(hostRow.dataset.host as string);
    if (host) void ctx.openSession(host);
  });

  function openToolMenu(host: Host, anchor: HTMLElement): void {
    const menu = document.createElement("div");
    menu.className = "menu";
    menu.innerHTML = `
      <div class="menu-head">${escapeHtml(host.name)}</div>
      <button type="button" data-tool="command">${icon("play", 13)} 命令执行</button>
      <button type="button" data-tool="sftp">${icon("layers", 13)} SFTP 文件</button>
      <button type="button" data-tool="tunnels">${icon("refresh", 13)} 端口隧道</button>
      <div class="menu-sep"></div>
      <button type="button" data-tool="edit">${icon("pencil", 13)} 编辑主机</button>`;
    popover(anchor, menu, { width: 176 });
    menu.querySelectorAll<HTMLElement>("[data-tool]").forEach((button) => {
      button.addEventListener("click", () => {
        const tool = button.dataset.tool;
        if (tool === "edit") {
          void ctx.editHost(host);
        } else {
          ctx.openTool(host.id, tool as "command" | "sftp" | "tunnels");
        }
        document.querySelector<HTMLElement>(".popover-layer")?.remove();
      });
    });
  }

  const offSessions = ctx.sessions.onChange(() => render());
  const offHosts = onBus("hosts", () => render());

  render();

  return {
    el,
    badge: () => String(ctx.sessions.list().length),
    onShow: () => render(),
    dispose: () => {
      offSessions();
      offHosts();
    },
  };
}
