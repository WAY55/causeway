/**
 * 主机导出弹窗。
 *
 * 三种挑法共用一棵树：
 *   · 全部主机   —— 不勾选，整库导出；
 *   · 按分组     —— 勾分组即含整棵子树（勾了上层就不再单独勾后代）；
 *   · 手动选择   —— 逐台勾主机。
 *
 * 搜索同时匹配主机（名称 / 地址 / 用户名 / 分组 / 标签）与分组路径，
 * 「按分组」下搜主机名也能把它所在的分组带出来。
 *
 * 敏感项：**默认一个都不导出**（口令连哈希都不带，私钥也不带）。
 * 两个勾选各自控制一样东西，都由后端 export.rs 现读现写：
 *   · 「导出明文密码」：口令以**明文**写进文件；
 *   · 「导出私钥」：把私钥**内容**写进文件（导入时落成 keys/<id>.pem）。
 * 两者都意味着「拿到文件就能登录」，必须把后果写在勾选项底下，而不是藏在帮助里。
 *
 * 可选的导出密码：勾选后整份文件用 AES-256-GCM 加密（v3 信封），
 * 导入时必须输入同一密码才能预览与导入。
 */

import { save as pickSavePath } from "@tauri-apps/plugin-dialog";
import { api, type GroupBook, type Host } from "../api";
import {
  buildHostTree,
  displayPath,
  isWithinPath,
  normalizePath,
  parentPath,
  type GroupNode,
} from "../stores/groups";
import { dialog, escapeHtml, errorText, icon, toast } from "../ui";

type ScopeMode = "all" | "groups" | "manual";

export interface HostExportOptions {
  hosts: Host[];
  book: GroupBook;
  /** 从分组右键菜单进来：预选这个分组（空串表示「未分组」） */
  presetGroup?: string;
  /** 预留：把当前选中的主机直接带进来 */
  presetHosts?: string[];
}

const INDENT = 14;
/** 摘要里最多列几个分组 / 主机名，再多折叠成 +N */
const CHIP_LIMIT = 5;

function initials(name: string): string {
  return (name.trim()[0] ?? "?").toUpperCase();
}

function nowStamp(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

function hostMatches(host: Host, kw: string): boolean {
  if (!kw) return true;
  return [host.name, host.host, host.username, host.group, ...host.tags]
    .join(" ")
    .toLowerCase()
    .includes(kw);
}

/** 树里的全部主机，按界面顺序（未分组在前，分组内先主机后子分组） */
function flattenHosts(node: GroupNode): Host[] {
  const out: Host[] = [...node.hosts];
  const walk = (item: GroupNode) => {
    for (const child of item.children) {
      out.push(...child.hosts);
      walk(child);
    }
  };
  walk(node);
  return out;
}

/** 关键词过滤：分组路径命中则整棵子树保留；否则只留命中主机与它们的祖先分组 */
function prune(node: GroupNode, kw: string): GroupNode | null {
  if (!kw) return node;
  const selfHit = node.path.toLowerCase().includes(kw) || (!node.path && "未分组".includes(kw));
  if (selfHit) return node;
  const hosts = node.hosts.filter((host) => hostMatches(host, kw));
  const children = node.children
    .map((child) => prune(child, kw))
    .filter((child): child is GroupNode => child !== null);
  if (!hosts.length && !children.length) return null;
  return {
    ...node,
    hosts,
    children,
    count: hosts.length + children.reduce((sum, child) => sum + child.count, 0),
  };
}

export function openHostExport(options: HostExportOptions): Promise<void> {
  const hosts = options.hosts;
  const book = options.book;

  let mode: ScopeMode = "all";
  let keyword = "";
  /** 勾过的分组路径；空串代表「未分组」这个伪分组 */
  const selectedGroups = new Set<string>();
  /** 手动勾的主机 id */
  const selectedHosts = new Set<string>();
  /** 折叠的分组（默认全展开） */
  const collapsed = new Set<string>();

  if (options.presetGroup !== undefined) {
    mode = "groups";
    selectedGroups.add(normalizePath(options.presetGroup));
  }
  if (options.presetHosts?.length) {
    mode = "manual";
    for (const id of options.presetHosts) selectedHosts.add(id);
  }

  const mask = document.createElement("div");
  mask.className = "modal-mask";
  mask.innerHTML = `
    <div class="modal export-modal" role="dialog" aria-modal="true" aria-label="导出主机">
      <div class="modal-head">
        <h3>导出主机</h3>
        <button type="button" class="icon-btn" data-close title="关闭">${icon("close", 14)}</button>
      </div>

      <div class="export-tabs" role="tablist">
        <button type="button" data-mode="all" role="tab">全部主机</button>
        <button type="button" data-mode="groups" role="tab">按分组</button>
        <button type="button" data-mode="manual" role="tab">手动选择</button>
      </div>

      <div class="export-search filter" data-search-row>
        <span class="filter-icon">${icon("search", 13)}</span>
        <input data-filter placeholder="搜索主机 / 分组" spellcheck="false" />
      </div>

      <div class="export-toolbar" data-toolbar>
        <span class="export-scope-label" data-scope-label></span>
        <span class="grow"></span>
        <button type="button" class="mini" data-act="select-all">全选可见</button>
        <button type="button" class="mini" data-act="clear">清空</button>
      </div>

      <div class="pick-tree" data-tree></div>
      <div class="export-summary" data-summary></div>

      <label class="check-row export-password">
        <input type="checkbox" data-password />
        <span>
          导出明文密码
          <span class="prod-hint">文件里是明文口令，导入后可直接登录</span>
        </span>
      </label>
      <label class="check-row export-password">
        <input type="checkbox" data-key />
        <span>
          导出私钥
          <span class="prod-hint">把私钥内容写进文件，导入后即可直接连接</span>
        </span>
      </label>
      <label class="check-row export-password">
        <input type="checkbox" data-encrypt />
        <span>
          用密码加密导出文件
          <span class="prod-hint">AES-256-GCM 加密，导入时需要输入同一密码</span>
        </span>
      </label>
      <div class="export-lock" data-lock-fields hidden>
        <div class="export-lock-row">
          <input type="password" data-pw placeholder="设置导出密码" autocomplete="new-password" spellcheck="false" />
          <input type="password" data-pw2 placeholder="再次输入密码" autocomplete="new-password" spellcheck="false" />
        </div>
        <div class="field-hint">密码只用于加密本次导出文件，忘记后无法恢复；请单独保管好密码。</div>
      </div>
      <div class="export-warning" data-warning hidden>
        ${icon("alert", 13)}
        <span data-warning-text></span>
      </div>

      <div class="modal-actions">
        <button type="button" data-cancel>取消</button>
        <button type="button" class="primary" data-export>选择位置并导出…</button>
      </div>
    </div>`;
  document.body.appendChild(mask);

  const treeEl = mask.querySelector<HTMLElement>("[data-tree]")!;
  const summaryEl = mask.querySelector<HTMLElement>("[data-summary]")!;
  const scopeLabelEl = mask.querySelector<HTMLElement>("[data-scope-label]")!;
  const searchRow = mask.querySelector<HTMLElement>("[data-search-row]")!;
  const toolbarEl = mask.querySelector<HTMLElement>("[data-toolbar]")!;
  const filterEl = mask.querySelector<HTMLInputElement>("[data-filter]")!;
  const passwordEl = mask.querySelector<HTMLInputElement>("[data-password]")!;
  const keyEl = mask.querySelector<HTMLInputElement>("[data-key]")!;
  const encryptEl = mask.querySelector<HTMLInputElement>("[data-encrypt]")!;
  const lockFieldsEl = mask.querySelector<HTMLElement>("[data-lock-fields]")!;
  const pwEl = mask.querySelector<HTMLInputElement>("[data-pw]")!;
  const pw2El = mask.querySelector<HTMLInputElement>("[data-pw2]")!;
  const warningTextEl = mask.querySelector<HTMLElement>("[data-warning-text]")!;
  const warningEl = mask.querySelector<HTMLElement>("[data-warning]")!;
  const exportBtn = mask.querySelector<HTMLButtonElement>("[data-export]")!;

  /* -------------------------------------------------- 选择范围 */

  const coveredByAncestor = (path: string): boolean => {
    let parent = parentPath(path);
    while (parent) {
      if (selectedGroups.has(parent)) return true;
      parent = parentPath(parent);
    }
    return false;
  };

  function scopeIds(): string[] {
    const ordered = flattenHosts(buildHostTree(hosts, book, ""));
    if (mode === "all") return ordered.map((host) => host.id);
    if (mode === "groups") {
      if (!selectedGroups.size) return [];
      return ordered
        .filter((host) => {
          const group = normalizePath(host.group);
          for (const selected of selectedGroups) {
            if (selected === "") {
              if (!group) return true;
            } else if (isWithinPath(group, selected)) {
              return true;
            }
          }
          return false;
        })
        .map((host) => host.id);
    }
    return ordered.filter((host) => selectedHosts.has(host.id)).map((host) => host.id);
  }

  function toggleGroup(path: string): void {
    if (selectedGroups.has(path)) {
      selectedGroups.delete(path);
      render();
      return;
    }
    if (!path) {
      // 「未分组」是伪分组，没有后代，单独记一笔即可
      selectedGroups.add("");
      render();
      return;
    }
    // 勾上层即含整棵子树：先把后代的选择收掉，保持「已选项不会再被祖先覆盖」
    for (const selected of [...selectedGroups]) {
      if (selected && isWithinPath(selected, path)) selectedGroups.delete(selected);
    }
    selectedGroups.add(path);
    render();
  }

  function toggleHost(id: string): void {
    if (selectedHosts.has(id)) selectedHosts.delete(id);
    else selectedHosts.add(id);
    render();
  }

  function selectAllVisible(): void {
    const root = prune(buildHostTree(hosts, book, ""), keyword.trim().toLowerCase());
    if (!root) return;
    if (mode === "groups") {
      const paths: string[] = [];
      const walk = (node: GroupNode, isRoot: boolean) => {
        if (isRoot) {
          if (node.hosts.length) paths.push("");
        } else {
          paths.push(node.path);
        }
        for (const child of node.children) walk(child, false);
      };
      walk(root, true);
      // 先序：祖先先入集合，后代随后被 coveredByAncestor 跳过
      for (const path of paths) {
        if (path && coveredByAncestor(path)) continue;
        selectedGroups.add(path);
      }
    } else if (mode === "manual") {
      for (const host of flattenHosts(root)) selectedHosts.add(host.id);
    }
    render();
  }

  /* -------------------------------------------------- 渲染 */

  function groupCheckRow(
    path: string,
    name: string,
    count: number,
    depth: number,
    ungrouped = false,
  ): string {
    const covered = ungrouped ? selectedGroups.has("") : selectedGroups.has(path);
    const inherited = ungrouped ? false : coveredByAncestor(path);
    const expanded = !collapsed.has(path);
    return `
      <div class="pick-row is-group${ungrouped ? " is-ungrouped" : ""}"
           data-grow="${escapeHtml(path)}" style="padding-left:${6 + depth * INDENT}px">
        <input type="checkbox" data-gcheck="${escapeHtml(path)}"${covered || inherited ? " checked" : ""}
               ${inherited ? "disabled" : ""} title="${inherited ? "已包含在上一层分组的选择里" : "勾选即导出该分组全部主机"}" />
        <button type="button" class="pick-caret" data-gtoggle="${escapeHtml(path)}"
                title="${expanded ? "收起" : "展开"}" aria-expanded="${expanded}">
          ${icon(expanded ? "down" : "right", 12)}
        </button>
        <span class="gname">${escapeHtml(name)}</span>
        <span class="gcount">${count}</span>
      </div>`;
  }

  /** 手动模式的分组头：不参与勾选，只当分隔与「组里有几台」用 */
  function groupHeadRow(path: string, name: string, count: number, depth: number): string {
    const expanded = !collapsed.has(path);
    return `
      <div class="pick-row is-group is-info" style="padding-left:${6 + depth * INDENT}px">
        <span class="pick-spacer"></span>
        <button type="button" class="pick-caret" data-gtoggle="${escapeHtml(path)}"
                title="${expanded ? "收起" : "展开"}" aria-expanded="${expanded}">
          ${icon(expanded ? "down" : "right", 12)}
        </button>
        <span class="gname">${escapeHtml(name)}</span>
        <span class="gcount">${count}</span>
      </div>`;
  }

  function hostRow(host: Host, depth: number, checkable: boolean): string {
    const tags: string[] = [];
    if (host.hasPassword) {
      tags.push(`<span class="pick-tag" title="已保存口令：勾选「导出明文密码」时以明文写入文件">口令</span>`);
    }
    if (host.privateKeyPath) {
      tags.push(`<span class="pick-tag" title="配了私钥：勾选「导出私钥」时把密钥内容写入文件">密钥</span>`);
    }
    const tag = tags.join("");
    return `
      <div class="pick-row is-host${checkable ? "" : " is-info"}"
           data-hrow="${escapeHtml(host.id)}" style="padding-left:${6 + depth * INDENT}px">
        ${
          checkable
            ? `<input type="checkbox" data-hcheck="${escapeHtml(host.id)}"${
                selectedHosts.has(host.id) ? " checked" : ""
              } />`
            : `<span class="pick-spacer"></span>`
        }
        <span class="avatar pick-avatar">${escapeHtml(initials(host.name))}</span>
        <span class="pick-host-main">
          <span class="pick-host-name">${escapeHtml(host.name)}</span>
          <span class="pick-host-addr">${escapeHtml(host.username)}@${escapeHtml(host.host)}:${host.port}</span>
        </span>
        ${tag}
      </div>`;
  }

  const emptyHtml = `<div class="pane-empty">没有匹配的主机 / 分组</div>`;

  function groupsHtml(
    root: GroupNode,
    realCount: Map<string, number>,
    ungroupedTotal: number,
  ): string {
    const parts: string[] = [];
    const walk = (node: GroupNode, depth: number, isRoot: boolean) => {
      if (isRoot) {
        if (node.hosts.length) {
          // 计数给真实值：搜索把树剪小以后，「这个组一共几台」不该跟着变
          parts.push(groupCheckRow("", "未分组", ungroupedTotal, 0, true));
          if (!collapsed.has("")) {
            for (const host of node.hosts) parts.push(hostRow(host, 1, false));
          }
        }
        for (const child of node.children) walk(child, 0, false);
        return;
      }
      parts.push(groupCheckRow(node.path, node.name, realCount.get(node.path) ?? node.count, depth));
      if (collapsed.has(node.path)) return;
      for (const host of node.hosts) parts.push(hostRow(host, depth + 1, false));
      for (const child of node.children) walk(child, depth + 1, false);
    };
    walk(root, 0, true);
    return parts.join("") || emptyHtml;
  }

  function manualHtml(root: GroupNode): string {
    const parts: string[] = [];
    if (root.hosts.length) {
      parts.push(groupHeadRow("", "未分组", root.hosts.length, 0));
      if (!collapsed.has("")) {
        for (const host of root.hosts) parts.push(hostRow(host, 1, true));
      }
    }
    const walk = (node: GroupNode, depth: number) => {
      parts.push(groupHeadRow(node.path, node.name, node.count, depth));
      if (collapsed.has(node.path)) return;
      for (const host of node.hosts) parts.push(hostRow(host, depth + 1, true));
      for (const child of node.children) walk(child, depth + 1);
    };
    for (const child of root.children) walk(child, 0);
    return parts.join("") || emptyHtml;
  }

  function chips(items: string[], render: (item: string) => string): string {
    const shown = items.slice(0, CHIP_LIMIT).map(
      (item) => `<span class="export-chip" title="${escapeHtml(item)}">${render(item)}</span>`,
    );
    const rest = items.length - shown.length;
    return `${shown.join("")}${rest > 0 ? `<span class="export-chip more">+${rest}</span>` : ""}`;
  }

  function scopeText(ids: string[]): string {
    if (mode === "all") return "全部主机";
    if (mode === "groups") {
      if (!selectedGroups.size) return "尚未选择分组";
      return `${selectedGroups.size} 个分组`;
    }
    return `${ids.length} 台主机（手动勾选）`;
  }

  function renderSummary(ids: string[]): void {
    const detail =
      mode === "groups" && selectedGroups.size
        ? chips([...selectedGroups], (path) => escapeHtml(displayPath(path)))
        : mode === "manual" && ids.length
          ? chips(
              hosts.filter((host) => selectedHosts.has(host.id)).map((host) => host.name),
              (name) => escapeHtml(name),
            )
          : "";
    summaryEl.innerHTML = `
      <div class="export-summary-row">
        <span class="export-summary-label">已选范围</span>
        <b>${escapeHtml(scopeText(ids))}</b>
        <span class="export-summary-count">共 <b>${ids.length}</b> 台主机</span>
      </div>
      ${detail ? `<div class="export-chips">${detail}</div>` : ""}`;
  }

  function render(): void {
    const kw = keyword.trim().toLowerCase();
    const all = buildHostTree(hosts, book, "");
    const filtered = prune(all, kw) ?? {
      path: "",
      name: "",
      depth: 0,
      hosts: [],
      children: [],
      count: 0,
    };
    // 分组计数始终用「裁剪前」的真值，搜索只影响看得到哪些行
    const realCount = new Map<string, number>();
    const collect = (node: GroupNode) => {
      realCount.set(node.path, node.count);
      for (const child of node.children) collect(child);
    };
    collect(all);

    const searching = Boolean(kw);
    searchRow.hidden = mode === "all";
    toolbarEl.hidden = mode === "all";

    for (const button of mask.querySelectorAll<HTMLElement>("[data-mode]")) {
      const on = button.dataset.mode === mode;
      button.classList.toggle("is-on", on);
      button.setAttribute("aria-selected", String(on));
    }

    if (mode === "all") {
      treeEl.innerHTML = `
        <div class="export-all">
          <div class="export-all-num">${hosts.length}<span>台主机</span></div>
          <div class="export-all-note">包含全部分组与未分组主机</div>
        </div>`;
    } else {
      const scrollTop = treeEl.scrollTop;
      treeEl.innerHTML =
        mode === "groups"
          ? groupsHtml(filtered, realCount, all.hosts.length)
          : manualHtml(filtered);
      treeEl.scrollTop = scrollTop;
    }

    scopeLabelEl.textContent =
      mode === "groups" ? "勾选分组即导出整棵子树" : mode === "manual" ? "逐台勾选要导出的主机" : "";
    if (searching && !filtered.hosts.length && !filtered.children.length) {
      scopeLabelEl.textContent = "没有匹配项";
    }

    const ids = scopeIds();
    renderSummary(ids);
    exportBtn.disabled = ids.length === 0;
    exportBtn.textContent = ids.length
      ? `选择位置并导出 ${ids.length} 台…`
      : "选择位置并导出…";
  }

  /* -------------------------------------------------- 导出 */

  async function doExport(): Promise<void> {
    const ids = scopeIds();
    if (!ids.length) {
      toast("请先选择要导出的主机", true);
      return;
    }
    const encrypt = encryptEl.checked;
    const password = encrypt ? pwEl.value : "";
    if (encrypt) {
      if (!password) {
        toast("请输入导出密码", true);
        pwEl.focus();
        return;
      }
      if (password !== pw2El.value) {
        toast("两次输入的密码不一致", true);
        pw2El.focus();
        return;
      }
    }

    let path: string | null = null;
    try {
      path = await pickSavePath({
        defaultPath: `causeway-hosts-${nowStamp()}.json`,
        filters: [{ name: "JSON", extensions: ["json"] }],
      });
    } catch {
      toast("当前环境无法打开文件保存对话框", true);
      return;
    }
    if (!path) return;

    const includePassword = passwordEl.checked;
    const includePrivateKey = keyEl.checked;
    exportBtn.disabled = true;
    exportBtn.textContent = "正在导出…";
    try {
      const report = await api.exportHosts(
        path,
        ids,
        includePassword,
        includePrivateKey,
        encrypt ? password : null,
      );
      close();
      toast(`已导出 ${report.count} 台主机${report.encrypted ? "（已加密）" : ""}`);
      if (report.includePassword || report.includePrivateKey || report.encrypted) {
        const parts: string[] = [];
        if (report.encrypted) {
          parts.push("整份文件已用<b>密码加密</b>");
        }
        if (report.includePassword && report.withPassword) {
          parts.push(`${report.withPassword} 台带<b>明文口令</b>`);
        }
        if (report.includePrivateKey && report.withKey) {
          parts.push(`${report.withKey} 台带<b>私钥内容</b>`);
        }
        const missing: string[] = [];
        if (report.missingPassword > 0) {
          missing.push(`${report.missingPassword} 台读不到口令`);
        }
        if (report.missingKey > 0) {
          missing.push(`${report.missingKey} 台读不到私钥`);
        }
        const advice = report.encrypted
          ? "导入时需要输入本次设置的密码，请妥善保管文件与密码。"
          : "文件被拷走就等于凭据泄露，用完请及时删除。";
        void dialog({
          title: "导出完成",
          body: `
            已写入 <code class="export-path">${escapeHtml(report.path)}</code><br /><br />
            共 ${report.count} 台主机${parts.length ? `，其中 ${parts.join("、")}` : ""}。
            ${advice}${
              missing.length ? `<br /><br />另有 ${missing.join("、")}，这部分只导出了配置。` : ""
            }`,
          actions: [{ label: "知道了", primary: true }],
        });
      }
    } catch (error) {
      toast(errorText(error), true);
      // 把按钮与计数恢复成可再试的状态
      render();
    }
  }

  /* -------------------------------------------------- 事件 */

  let closed = false;
  let resolveClosed: () => void = () => undefined;
  const done = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });

  function close(): void {
    if (closed) return;
    closed = true;
    document.removeEventListener("keydown", onKey, true);
    mask.remove();
    resolveClosed();
  }

  function onKey(event: KeyboardEvent): void {
    if (event.key !== "Escape") return;
    event.stopPropagation();
    // 搜索框里有内容时，第一下 Esc 只清搜索，不把整个弹窗关掉
    if (event.target === filterEl && filterEl.value) {
      filterEl.value = "";
      keyword = "";
      render();
      return;
    }
    close();
  }
  document.addEventListener("keydown", onKey, true);

  mask.addEventListener("pointerdown", (event) => {
    if (event.target === mask) close();
  });
  mask.querySelector("[data-close]")!.addEventListener("click", close);
  mask.querySelector("[data-cancel]")!.addEventListener("click", close);

  mask.querySelectorAll<HTMLElement>("[data-mode]").forEach((button) => {
    button.addEventListener("click", () => {
      mode = button.dataset.mode as ScopeMode;
      render();
    });
  });

  filterEl.addEventListener("input", () => {
    keyword = filterEl.value;
    render();
  });

  mask.querySelector('[data-act="select-all"]')!.addEventListener("click", selectAllVisible);
  mask.querySelector('[data-act="clear"]')!.addEventListener("click", () => {
    selectedGroups.clear();
    selectedHosts.clear();
    render();
  });

  function syncWarning(): void {
    lockFieldsEl.hidden = !encryptEl.checked;
    const lines: string[] = [];
    if (encryptEl.checked) {
      lines.push("文件内容会用你设置的密码加密（AES-256-GCM），导入时必须输入同一密码");
      if (passwordEl.checked || keyEl.checked) {
        lines.push("明文口令 / 私钥会先放进加密内容里，离开密码无法读取");
      }
      warningEl.hidden = false;
      warningTextEl.innerHTML = `${lines.join("；")}。<b>忘记密码将无法恢复，请妥善保管密码。</b>`;
      return;
    }
    if (passwordEl.checked) {
      lines.push("导出文件里的密码是 <b>明文</b>，没有任何加密");
    }
    if (keyEl.checked) {
      lines.push("私钥内容也会以 <b>明文</b> 写进文件，任何拿到文件的人都能用它登录");
    }
    warningEl.hidden = lines.length === 0;
    warningTextEl.innerHTML = lines.length
      ? `${lines.join("；")}。<b>请只导出到可信位置，用完及时删除。</b>`
      : "";
  }

  passwordEl.addEventListener("change", syncWarning);
  keyEl.addEventListener("change", syncWarning);
  encryptEl.addEventListener("change", () => {
    syncWarning();
    if (encryptEl.checked) pwEl.focus();
  });

  treeEl.addEventListener("click", (event) => {
    const target = event.target as HTMLElement;
    if (target instanceof HTMLInputElement) return; // 交给 change 处理，别重复切换

    const toggle = target.closest<HTMLElement>("[data-gtoggle]");
    if (toggle) {
      const path = toggle.dataset.gtoggle ?? "";
      if (collapsed.has(path)) collapsed.delete(path);
      else collapsed.add(path);
      render();
      return;
    }

    const groupRow = target.closest<HTMLElement>("[data-grow]");
    if (groupRow && mode === "groups") {
      toggleGroup(groupRow.dataset.grow ?? "");
      return;
    }

    const hostRowEl = target.closest<HTMLElement>("[data-hrow]");
    if (hostRowEl && mode === "manual") {
      toggleHost(hostRowEl.dataset.hrow as string);
    }
  });

  treeEl.addEventListener("change", (event) => {
    const target = event.target as HTMLElement;
    if (!(target instanceof HTMLInputElement)) return;
    if (target.dataset.gcheck !== undefined) toggleGroup(target.dataset.gcheck);
    else if (target.dataset.hcheck !== undefined) toggleHost(target.dataset.hcheck);
  });

  exportBtn.addEventListener("click", () => void doExport());

  render();
  filterEl.focus();

  return done;
}
