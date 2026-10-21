import { api, onMcpConfirm, type ConfirmRequest, type Host } from "./api";
import { errorText, escapeHtml, toast, type View } from "./ui";
import { mountCommand } from "./views/command";
import { openHostEditor } from "./views/host-editor";
import { mountSettings } from "./views/settings";
import { mountSftp } from "./views/sftp";
import { mountTerminal } from "./views/terminal";
import { mountTunnels } from "./views/tunnels";

type Tab = "terminal" | "command" | "sftp" | "tunnels";

const TABS: Array<{ key: Tab; label: string }> = [
  { key: "terminal", label: "终端" },
  { key: "command", label: "命令" },
  { key: "sftp", label: "SFTP" },
  { key: "tunnels", label: "隧道" },
];

const app = document.getElementById("app")!;
app.innerHTML = `
  <aside class="sidebar">
    <div class="brand"><span class="dot"></span> Causeway</div>
    <div class="search"><input id="host-filter" placeholder="搜索名称、地址、分组" /></div>
    <div class="host-list" id="host-list"></div>
    <footer>
      <button id="btn-new">新建主机</button>
      <button id="btn-settings" class="ghost">设置</button>
    </footer>
  </aside>
  <main class="main"><div class="empty">选择左侧主机开始</div></main>
`;

let hosts: Host[] = [];
let selected: Host | null = null;
let tab: Tab = "terminal";
let settingsOpen = false;
let filter = "";
let view: View | null = null;

const listEl = document.getElementById("host-list")!;
const mainEl = document.querySelector<HTMLElement>(".main")!;

function initials(name: string): string {
  return (name.trim()[0] ?? "?").toUpperCase();
}

function renderSidebar(): void {
  const keyword = filter.trim().toLowerCase();
  const visible = hosts.filter((h) => {
    if (!keyword) return true;
    return [h.name, h.host, h.group, ...h.tags]
      .join(" ")
      .toLowerCase()
      .includes(keyword);
  });

  if (!visible.length) {
    listEl.innerHTML = `<div class="hint" style="padding:12px">${hosts.length ? "无匹配主机" : "还没有主机，点击下方新建"}</div>`;
    return;
  }

  listEl.innerHTML = visible
    .map(
      (h) => `
      <div class="host-item${selected?.id === h.id ? " active" : ""}" data-id="${h.id}">
        <div class="avatar">${escapeHtml(initials(h.name))}</div>
        <div class="meta">
          <div class="name">${escapeHtml(h.name)}</div>
          <div class="sub">${escapeHtml(h.username)}@${escapeHtml(h.host)}:${h.port}</div>
        </div>
      </div>`,
    )
    .join("");

  listEl.querySelectorAll<HTMLElement>(".host-item").forEach((node) => {
    node.addEventListener("click", () => {
      const host = hosts.find((h) => h.id === node.dataset.id);
      if (!host) return;
      selected = host;
      tab = "terminal";
      settingsOpen = false;
      void renderMain();
      renderSidebar();
    });
  });
}

function disposeView(): void {
  if (view) {
    try {
      view.dispose();
    } catch {
      /* 忽略释放异常 */
    }
    view = null;
  }
}

async function renderMain(): Promise<void> {
  disposeView();
  mainEl.innerHTML = "";

  if (settingsOpen) {
    mainEl.innerHTML = `
      <div class="topbar"><h2>设置</h2><div class="spacer"></div></div>
      <div class="view" id="view-root"></div>`;
    const root = mainEl.querySelector<HTMLElement>("#view-root")!;
    view = await mountSettings(root);
    return;
  }

  if (!selected) {
    mainEl.innerHTML = `<div class="empty">选择左侧主机开始<br /><span class="hint">或先新建一台主机</span></div>`;
    return;
  }

  const host = selected;
  mainEl.innerHTML = `
    <div class="topbar">
      <h2>${escapeHtml(host.name)}</h2>
      <span class="addr">${escapeHtml(host.username)}@${escapeHtml(host.host)}:${host.port}</span>
      <div class="spacer"></div>
      <button class="ghost" id="btn-edit">编辑</button>
      <button class="ghost" id="btn-probe">测试连接</button>
    </div>
    <div class="tabs">
      ${TABS.map(
        (t) => `<button class="tab${t.key === tab ? " active" : ""}" data-tab="${t.key}">${t.label}</button>`,
      ).join("")}
    </div>
    <div class="view" id="view-root"></div>`;

  mainEl.querySelectorAll<HTMLElement>("[data-tab]").forEach((node) => {
    node.addEventListener("click", () => {
      const next = node.dataset.tab as Tab;
      if (next === tab) return;
      tab = next;
      void renderMain();
    });
  });

  mainEl.querySelector("#btn-edit")!.addEventListener("click", async () => {
    const result = await openHostEditor(host);
    if (!result) return;
    await reloadHosts();
    if (result === "deleted") {
      selected = null;
    } else {
      selected = hosts.find((h) => h.id === host.id) ?? null;
    }
    renderSidebar();
    void renderMain();
  });

  mainEl.querySelector("#btn-probe")!.addEventListener("click", async (event) => {
    const button = event.currentTarget as HTMLButtonElement;
    button.disabled = true;
    const label = button.textContent;
    button.textContent = "测试中…";
    try {
      const elapsed = await api.testConnection(host.id);
      toast(`连接成功，耗时 ${elapsed} ms`);
    } catch (error) {
      toast(errorText(error), true);
    } finally {
      button.disabled = false;
      button.textContent = label;
    }
  });

  const root = mainEl.querySelector<HTMLElement>("#view-root")!;
  switch (tab) {
    case "terminal":
      view = await mountTerminal(root, host);
      break;
    case "command":
      view = mountCommand(root, host);
      break;
    case "sftp":
      view = mountSftp(root, host);
      break;
    case "tunnels":
      view = mountTunnels(root, host);
      break;
  }
}

async function reloadHosts(): Promise<void> {
  hosts = await api.getHosts();
  renderSidebar();
}

function showConfirm(request: ConfirmRequest): void {
  const mask = document.createElement("div");
  mask.className = "modal-mask";
  mask.innerHTML = `
    <div class="modal" style="width:min(480px,100%)">
      <h3>AI 请求执行写操作</h3>
      <div class="hint" style="margin-bottom:8px">工具 <code>${escapeHtml(request.tool)}</code></div>
      <div class="panel" style="margin-bottom:4px">${escapeHtml(request.summary)}</div>
      <div class="hint" style="margin-top:10px">120 秒内未处理将自动拒绝。</div>
      <div class="actions">
        <button class="ghost" data-deny>拒绝</button>
        <button class="primary" data-allow>允许</button>
      </div>
    </div>`;
  document.body.appendChild(mask);

  const finish = async (allow: boolean) => {
    mask.remove();
    try {
      await api.mcpConfirm(request.id, allow);
    } catch (error) {
      toast(errorText(error), true);
    }
  };

  mask.querySelector("[data-allow]")!.addEventListener("click", () => void finish(true));
  mask.querySelector("[data-deny]")!.addEventListener("click", () => void finish(false));
}

document.getElementById("host-filter")!.addEventListener("input", (event) => {
  filter = (event.target as HTMLInputElement).value;
  renderSidebar();
});

document.getElementById("btn-new")!.addEventListener("click", async () => {
  const result = await openHostEditor(null);
  if (result !== "saved") return;
  await reloadHosts();
  renderSidebar();
});

document.getElementById("btn-settings")!.addEventListener("click", () => {
  settingsOpen = true;
  void renderMain();
});

window.addEventListener("beforeunload", () => disposeView());

async function boot(): Promise<void> {
  try {
    await reloadHosts();
    await onMcpConfirm(showConfirm);
    void renderMain();
  } catch (error) {
    mainEl.innerHTML = `<div class="empty">初始化失败：${escapeHtml(errorText(error))}</div>`;
  }
}

void boot();
