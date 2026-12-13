/**
 * 独立窗口外壳。
 *
 * 只保留「标签栏 + 终端舞台」：没有主机 / 历史窗格，也没有菜单栏 —— 这是
 * 从主窗口拖出来的一块工作区，不是第二个完整应用。
 *
 * 会话连接一直挂在后端：这个窗口只做两件事 —— 用 `session_replay` 把
 * 拖出去之前的屏幕内容回放出来，然后照常接收全局的 `ssh:data`。
 */

import { api, type Host } from "./api";
import { getPrefs, loadPrefs } from "./prefs";
import { Sessions } from "./sessions";
import { applyTheme } from "./theme";
import { escapeHtml, errorText, icon, toast } from "./ui";
import { Workspace } from "./workspace";

export async function bootDetached(label: string): Promise<void> {
  const app = document.getElementById("app")!;
  app.className = "app is-detached";
  app.innerHTML = `
    <header class="detached-bar">
      <span class="brand">
        <span class="brand-dot"></span>
        <span class="brand-name">Causeway</span>
      </span>
      <span class="detached-tag">${icon("float", 12)}<span>独立会话</span></span>
      <span class="grow"></span>
      <button type="button" class="top-btn primary" id="detached-fold" title="把这些会话放回主窗口标签栏">${icon(
        "layers",
        14,
      )}收回主窗口</button>
    </header>
    <div class="body">
      <div class="stage" id="detached-stage"></div>
    </div>
    <footer class="statusbar">
      <div class="status-active" id="detached-status"></div>
      <span class="grow"></span>
      <div class="status-meta"><span id="detached-count"></span></div>
    </footer>`;

  await loadPrefs();
  applyTheme(getPrefs().theme);

  // 生产环境角标要按主机标记显示；拿不到主机列表就退化成「没有角标」
  let hosts: Host[] = [];
  try {
    hosts = await api.getHosts();
  } catch {
    /* 忽略：角标不是这个窗口的必需信息 */
  }

  const sessions = new Sessions();
  const stage = document.getElementById("detached-stage")!;
  const workspace = new Workspace(stage, sessions, () => hosts, { mode: "detached" });

  // 独立窗口不能清理「残留会话」：它要接管的正是这些看起来像残留的会话
  await sessions.init({ cleanupLeftovers: false });

  // 标签增删后同步归属：收回主窗口 / 直接关窗口时，后端要知道这批会话归谁
  const syncOwnership = () => {
    void api.detachedSetSessions(label, workspace.sessionIds()).catch(() => undefined);
  };
  workspace.onChange(syncOwnership);
  syncOwnership();

  const statusEl = document.getElementById("detached-status")!;
  const countEl = document.getElementById("detached-count")!;
  const refreshStatus = () => {
    const active = sessions.active();
    statusEl.innerHTML = active
      ? `<span class="status-dot is-${active.status}"></span>
         <span class="status-title">${escapeHtml(active.title)}</span>
         <span class="status-addr">${escapeHtml(active.address)}</span>`
      : `<span class="status-idle">这个窗口里还没有会话</span>`;
    const list = sessions.list();
    const online = list.filter((info) => info.status === "open").length;
    countEl.textContent = `会话 ${list.length} · 在线 ${online}`;
  };
  sessions.onChange(refreshStatus);
  workspace.onChange(refreshStatus);
  refreshStatus();

  document.getElementById("detached-fold")!.addEventListener("click", () => {
    // 后端会广播 detached:folded，主窗口收到后把这些会话收回标签栏
    void api.detachedFold(label).catch((error) => toast(errorText(error), true));
  });

  window.addEventListener("resize", () => workspace.refitActive());

  // 这个窗口该显示哪些会话，由主窗口建窗时登记在后端
  const record = (await api.detachedList().catch(() => [])).find((item) => item.label === label);
  const ids = record?.sessions ?? [];
  if (ids.length) await workspace.adoptSessions(ids);
}
