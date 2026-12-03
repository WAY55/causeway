/**
 * 主机窗格。
 *
 * 会话不再占用窗格：所有连接都以浏览器式标签常驻舞台（见 workspace.ts），
 * 这里只负责「从哪台机器开始」——列出全部已保存主机（按分组），
 * 点一下即新建会话，工具按钮可开命令 / SFTP / 隧道页。
 *
 * 行尾的小角标是这台主机当前在线的会话数：会话列表撤掉之后，
 * 「哪台机器还连着」仍然能一眼看见，不必去数标签。
 */

import type { Host } from "../api";
import type { AppContext } from "../context";
import type { PaneInstance } from "../layout";
import { onBus } from "../bus";
import { closePopover, escapeHtml, icon, popover } from "../ui";

function initials(name: string): string {
  return (name.trim()[0] ?? "?").toUpperCase();
}

export function createHostsPane(ctx: AppContext): PaneInstance {
  const el = document.createElement("div");
  el.className = "pane-inner";
  el.innerHTML = `
    <div class="pane-tools">
      <div class="pane-tool-row">
        <div class="filter">
          <span class="filter-icon">${icon("search", 13)}</span>
          <input
            data-filter
            placeholder="搜索主机 / 分组"
            title="可按名称、地址、用户名、分组、标签搜索"
            spellcheck="false"
          />
        </div>
        <button type="button" class="icon-btn" data-act="refresh" title="重新读取主机列表">${icon("refresh", 13)}</button>
      </div>
    </div>
    <div class="pane-list" data-list></div>
    <div class="pane-foot">
      <button type="button" class="mini" data-act="new-host">${icon("plus", 12)} 新建主机</button>
      <span class="grow"></span>
      <button type="button" class="mini" data-act="new-session" title="选择主机并新建会话">${icon("terminal", 12)} 会话</button>
    </div>`;

  const listEl = el.querySelector<HTMLElement>("[data-list]")!;
  const filterEl = el.querySelector<HTMLInputElement>("[data-filter]")!;
  let filter = "";

  const hostById = (id: string): Host | undefined => ctx.getHosts().find((host) => host.id === id);

  /** 主机 id → 当前在线会话数 */
  function onlineByHost(): Map<string, number> {
    const counts = new Map<string, number>();
    for (const info of ctx.sessions.list()) {
      if (info.status === "closed") continue;
      counts.set(info.hostId, (counts.get(info.hostId) ?? 0) + 1);
    }
    return counts;
  }

  function renderList(keyword: string): string {
    const hosts = ctx.getHosts().filter((host) => {
      if (!keyword) return true;
      return [host.name, host.host, host.username, host.group, ...host.tags]
        .join(" ")
        .toLowerCase()
        .includes(keyword);
    });

    if (!hosts.length) {
      // 空状态文案拆成两行：窄侧栏里再长一点的句子会被挤成一行截断
      return ctx.getHosts().length
        ? `<div class="pane-empty">没有匹配的主机</div>`
        : `<div class="pane-empty">还没有主机<br />点下方「新建主机」加一台</div>`;
    }

    const online = onlineByHost();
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
            .map((host) => {
              const open = online.get(host.id) ?? 0;
              return `
            <div class="host-row" data-host="${escapeHtml(host.id)}" title="单击新建会话">
              <span class="avatar">${escapeHtml(initials(host.name))}</span>
              <div class="row-main">
                <div class="row-title">${escapeHtml(host.name)}</div>
                <div class="row-sub">${escapeHtml(host.username)}@${escapeHtml(host.host)}:${host.port}</div>
              </div>
              ${
                open
                  ? `<span class="host-live" title="当前 ${open} 个在线会话"><i></i>${open}</span>`
                  : ""
              }
              ${
                host.production
                  ? `<span class="host-prod" title="生产环境主机">生产</span>`
                  : ""
              }
              <div class="row-actions">
                <button type="button" class="icon-btn" data-act="connect" title="新建会话">${icon("terminal", 14)}</button>
                <button type="button" class="icon-btn" data-act="tools" title="工具 / 编辑">${icon("right", 13)}</button>
              </div>
            </div>`;
            })
            .join("")}
        </div>`,
      )
      .join("");
  }

  function render(): void {
    listEl.innerHTML = renderList(filter.trim().toLowerCase());
    ctx.layout.refreshHeads();
  }

  /* -------------------------------------------------- 事件 */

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

  el.querySelector('[data-act="refresh"]')!.addEventListener("click", () => {
    void ctx.reloadHosts();
  });

  el.querySelector('[data-act="new-host"]')!.addEventListener("click", () => {
    void ctx.editHost(null);
  });

  el.querySelector('[data-act="new-session"]')!.addEventListener("click", () => {
    void ctx.workspace.requestNewSession();
  });

  listEl.addEventListener("click", (event) => {
    const target = event.target as HTMLElement;
    const action = target.closest<HTMLElement>("[data-act]");
    const hostRow = target.closest<HTMLElement>("[data-host]");
    if (!hostRow) return;
    const host = hostById(hostRow.dataset.host as string);
    if (!host) return;

    if (action?.dataset.act === "tools") {
      openToolMenu(host, action);
      return;
    }
    // 单击 / 「新建会话」都开一个新会话（同一主机允许多开）
    void ctx.openSession(host);
  });

  // 这里不要再加 dblclick：单击已经开会话，而双击会派发 click → click → dblclick，
  // 一次双击就是三条 SSH 连接（openSession 不做去重）

  function openToolMenu(host: Host, anchor: HTMLElement): void {
    const menu = document.createElement("div");
    menu.className = "menu";
    menu.innerHTML = `
      <div class="menu-head">${escapeHtml(host.name)}</div>
      <button type="button" data-tool="session">${icon("terminal", 13)} 新建会话</button>
      <button type="button" data-tool="command">${icon("play", 13)} 命令执行</button>
      <button type="button" data-tool="sftp">${icon("layers", 13)} SFTP 文件</button>
      <button type="button" data-tool="tunnels">${icon("refresh", 13)} 端口隧道</button>
      <div class="menu-sep"></div>
      <button type="button" data-tool="duplicate">${icon("copy", 13)} 复制主机</button>
      <button type="button" data-tool="edit">${icon("pencil", 13)} 编辑主机</button>
      <div class="menu-sep"></div>
      <button type="button" data-tool="delete" class="danger">${icon("trash", 13)} 删除主机</button>`;
    popover(anchor, menu, { width: 176 });
    menu.querySelectorAll<HTMLElement>("[data-tool]").forEach((button) => {
      button.addEventListener("click", () => {
        const tool = button.dataset.tool;
        if (tool === "delete") {
          void ctx.deleteHost(host);
        } else if (tool === "duplicate") {
          void ctx.duplicateHost(host);
        } else if (tool === "edit") {
          void ctx.editHost(host);
        } else if (tool === "session") {
          void ctx.openSession(host);
        } else {
          ctx.openTool(host.id, tool as "command" | "sftp" | "tunnels");
        }
        closePopover();
      });
    });
  }

  const offSessions = ctx.sessions.onChange(() => render());
  const offHosts = onBus("hosts", () => render());

  render();

  return {
    el,
    badge: () => String(ctx.getHosts().length),
    onShow: () => render(),
    dispose: () => {
      offSessions();
      offHosts();
    },
  };
}
