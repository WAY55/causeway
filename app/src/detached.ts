/**
 * 独立窗口外壳。
 *
 * 只保留「标签栏 + 终端舞台」：没有主机 / 历史窗格，也没有菜单栏 —— 这是
 * 从主窗口拖出来的一块工作区，不是第二个完整应用。
 *
 * 会话连接一直挂在后端：这个窗口只做两件事 —— 用 `session_replay` 把
 * 拖出去之前的屏幕内容回放出来，然后照常接收全局的 `ssh:data`。
 */

import { api, onSessionsDeparted, onSessionsIncoming, type Host } from "./api";
import { bindDropHint } from "./drag-hint";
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
    <div class="drop-hint" id="drop-hint" hidden>
      松开鼠标，把这些会话放到这个窗口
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

  // 标签增删后同步归属：收回主窗口 / 直接关窗口时，后端要知道这批会话归谁。
  //
  // 这里必须等接管（adopt）完成后才能回写：窗口刚起来时本地一个会话都没有，
  // 首发的这次同步会把后端刚登记好的归属**覆盖成空数组**，随后 detached_list
  // 取回空列表 —— 独立窗口就永远是空的。这个门闩就是防这一手。
  let ownershipReady = false;
  const syncOwnership = () => {
    if (!ownershipReady) return;
    // 回写的是**标签快照**：主窗口收回时才知道这里有几个标签、谁和谁分屏、在哪个组
    void api.detachedSetSessions(label, workspace.tabSpecs()).catch(() => undefined);
  };
  workspace.onChange(syncOwnership);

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

  // 别的窗口（主窗口或另一个独立窗口）把标签拖进来松手：归属已在后端改好，
  // 这里只负责按快照重建终端；重建后 ownershipReady 的回写会把归属同步一致
  await onSessionsIncoming(({ tabs }) => {
    void workspace.adoptSessions(tabs);
  }).catch(() => undefined);

  // 这个窗口的标签被拖到别处：归属已改，本地标签按广播摘掉（搬空就自己关窗）
  await onSessionsDeparted(({ ids }) => workspace.forgetSessions(ids)).catch(() => undefined);

  // 光标压在这个窗口上时亮起「松手就放到这里」
  bindDropHint(document.getElementById("drop-hint")!);

  window.addEventListener("resize", () => workspace.refitActive());

  // 这个窗口该显示哪些标签，由源窗口建窗 / 移交时登记在后端
  const record = (await api.detachedList().catch(() => [])).find((item) => item.label === label);
  const tabs = record?.tabs ?? [];
  try {
    if (tabs.length) await workspace.adoptSessions(tabs);
    // 后端说这里该有会话，但一个都没接管上：多半是连接已经断了，
    // 直说比留个空窗口让人猜要强
    if (tabs.length && workspace.sessionIds().length === 0) {
      toast("接管会话失败：后端已找不到这些连接", true);
    }
  } finally {
    // 接管结束（哪怕失败）才允许回写归属，避免又把登记信息冲成空
    ownershipReady = true;
    syncOwnership();
  }
}
