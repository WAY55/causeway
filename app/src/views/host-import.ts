/**
 * 主机导入弹窗。
 *
 * 流程刻意分成两步：先 `import_preview` 读文件、算出「哪些能导入 / 哪些已存在 / 哪些坏了」，
 * 用户勾选并决定冲突怎么处理，再 `import_hosts` 真正落盘。这样选错文件不会直接改主机库。
 *
 * 口令拿不回来：导出件里只有单向哈希，导入一律按「未保存口令」处理，界面上必须说清楚，
 * 否则用户会以为导入完就能直接连。
 */

import { open as pickOpen } from "@tauri-apps/plugin-dialog";
import {
  api,
  type ImportConflictMode,
  type ImportPreview,
  type ImportPreviewHost,
} from "../api";
import { displayPath } from "../stores/groups";
import { escapeHtml, errorText, icon, toast } from "../ui";

export interface HostImportOptions {
  /** 导入成功后由外壳刷新主机与分组树 */
  onImported?: () => void;
}

const INDENT = 14;

function fileName(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

function stampText(iso: string): string {
  if (!iso) return "";
  const text = iso.replace("T", " ");
  return text.slice(0, 16);
}

function hostMatches(host: ImportPreviewHost, kw: string): boolean {
  if (!kw) return true;
  return [host.name, host.host, host.username, host.group, ...host.tags]
    .join(" ")
    .toLowerCase()
    .includes(kw);
}

export async function openHostImport(options: HostImportOptions = {}): Promise<void> {
  let picked: string | string[] | null = null;
  try {
    picked = await pickOpen({
      multiple: false,
      directory: false,
      title: "选择主机导出文件",
      filters: [{ name: "主机导出 JSON", extensions: ["json"] }],
    });
  } catch {
    toast("当前环境无法打开文件选择对话框", true);
    return;
  }
  const path = Array.isArray(picked) ? picked[0] : picked;
  if (!path) return;

  let preview: ImportPreview;
  try {
    preview = await api.importPreview(path);
  } catch (error) {
    toast(errorText(error), true);
    return;
  }

  if (!preview.hosts.length) {
    const detail = preview.rejected.length
      ? `文件中 ${preview.rejected.length} 条记录都无法解析，第一条：${preview.rejected[0].reason}`
      : "文件里没有主机记录。";
    toast(detail, true);
    return;
  }

  /** 勾选的文件下标（与 PreviewHost.index 对应） */
  const selected = new Set<number>(preview.hosts.map((host) => host.index));
  let keyword = "";
  let mode: ImportConflictMode = "skip";
  const duplicates = preview.hosts.filter((host) => host.duplicate).length;

  const mask = document.createElement("div");
  mask.className = "modal-mask";
  mask.innerHTML = `
    <div class="modal import-modal" role="dialog" aria-modal="true" aria-label="导入主机">
      <div class="modal-head">
        <h3>导入主机</h3>
        <button type="button" class="icon-btn" data-close title="关闭">${icon("close", 14)}</button>
      </div>

      <div class="import-meta">
        <div class="import-file">${icon("layers", 13)}<code>${escapeHtml(fileName(path))}</code></div>
        <div class="import-sub" data-meta></div>
      </div>

      ${
        preview.includePassword
          ? `<div class="import-note">${icon("alert", 13)}<span>导出件里的密码是单向哈希，<b>无法还原明文</b>；导入只带回主机配置，这些主机连接时需要重新输入口令。</span></div>`
          : ""
      }

      ${
        preview.rejected.length
          ? `<details class="import-rejected">
              <summary>有 ${preview.rejected.length} 条记录无法解析，已跳过（展开查看）</summary>
              <ul>${preview.rejected
                .map((item) => `<li>第 ${item.index + 1} 条：${escapeHtml(item.reason)}</li>`)
                .join("")}</ul>
            </details>`
          : ""
      }

      <div class="import-toolbar">
        <span class="import-scope">勾选要导入的主机</span>
        <span class="grow"></span>
        <button type="button" class="mini" data-act="select-all">全选可见</button>
        <button type="button" class="mini" data-act="clear">清空</button>
      </div>

      <div class="filter import-search">
        <span class="filter-icon">${icon("search", 13)}</span>
        <input data-filter placeholder="搜索主机 / 分组" spellcheck="false" />
      </div>

      <div class="pick-tree import-list" data-list></div>

      <div class="import-conflict" data-conflict ${duplicates ? "" : "hidden"}>
        <span>${duplicates} 台与现有主机重复</span>
        <div class="import-modes">
          <button type="button" data-mode="skip" class="is-on">跳过</button>
          <button type="button" data-mode="replace">覆盖现有</button>
          <button type="button" data-mode="copy">另存副本</button>
        </div>
      </div>

      <div class="modal-actions">
        <span class="import-summary" data-summary></span>
        <span class="grow"></span>
        <button type="button" data-cancel>取消</button>
        <button type="button" class="primary" data-import>导入</button>
      </div>
    </div>`;
  document.body.appendChild(mask);

  const listEl = mask.querySelector<HTMLElement>("[data-list]")!;
  const filterEl = mask.querySelector<HTMLInputElement>("[data-filter]")!;
  const metaEl = mask.querySelector<HTMLElement>("[data-meta]")!;
  const summaryEl = mask.querySelector<HTMLElement>("[data-summary]")!;
  const importBtn = mask.querySelector<HTMLButtonElement>("[data-import]")!;

  const metaParts = [`共 ${preview.hostCount} 台`];
  if (preview.generator) metaParts.push(preview.generator);
  if (preview.exportedAt) metaParts.push(`导出于 ${stampText(preview.exportedAt)}`);
  if (!preview.includePassword) metaParts.push("未包含密码");
  metaEl.textContent = metaParts.join(" · ");

  /* -------------------------------------------------- 选择与计数 */

  const chosen = (): ImportPreviewHost[] =>
    preview.hosts.filter((host) => selected.has(host.index));

  const effectiveCount = (): number => {
    const list = chosen();
    if (mode !== "skip") return list.length;
    return list.filter((host) => !host.duplicate).length;
  };

  function toggle(index: number): void {
    if (selected.has(index)) selected.delete(index);
    else selected.add(index);
    render();
  }

  /* -------------------------------------------------- 渲染 */

  function groupHeadHtml(group: string, count: number): string {
    return `
      <div class="pick-row is-group is-info">
        <span class="pick-spacer"></span>
        <span class="gname">${escapeHtml(group ? displayPath(group) : "未分组")}</span>
        <span class="gcount">${count}</span>
      </div>`;
  }

  function hostRowHtml(host: ImportPreviewHost): string {
    const tags: string[] = [];
    if (host.duplicate) tags.push(`<span class="pick-tag is-warn" title="同名称、同地址、同用户、同端口">已存在</span>`);
    else if (host.nameTaken) tags.push(`<span class="pick-tag" title="库里有同名主机，导入时会自动改名">同名</span>`);
    if (host.hasPasswordHash) tags.push(`<span class="pick-tag is-muted" title="文件里只有不可还原的口令哈希">含口令哈希</span>`);
    if (host.production) tags.push(`<span class="pick-tag is-warn">生产</span>`);
    return `
      <div class="pick-row is-host" data-row="${host.index}" style="padding-left:${6 + INDENT}px">
        <input type="checkbox" data-check="${host.index}"${selected.has(host.index) ? " checked" : ""} />
        <span class="avatar pick-avatar">${escapeHtml((host.name.trim()[0] ?? "?").toUpperCase())}</span>
        <span class="pick-host-main">
          <span class="pick-host-name">${escapeHtml(host.name)}</span>
          <span class="pick-host-addr">${escapeHtml(host.username)}@${escapeHtml(host.host)}:${host.port}</span>
        </span>
        ${tags.join("")}
      </div>`;
  }

  function renderList(): void {
    const kw = keyword.trim().toLowerCase();
    const visible = preview.hosts.filter((host) => hostMatches(host, kw));
    const groups = new Map<string, ImportPreviewHost[]>();
    for (const host of visible) {
      const list = groups.get(host.group) ?? [];
      list.push(host);
      groups.set(host.group, list);
    }
    const keys = [...groups.keys()].sort((a, b) => (a === "" ? -1 : b === "" ? 1 : a.localeCompare(b, "zh-CN")));
    const html = keys
      .map((group) => {
        const hosts = groups.get(group)!.sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
        return groupHeadHtml(group, hosts.length) + hosts.map(hostRowHtml).join("");
      })
      .join("");
    const scrollTop = listEl.scrollTop;
    listEl.innerHTML = html || `<div class="pane-empty">没有匹配的主机</div>`;
    listEl.scrollTop = scrollTop;
  }

  function renderSummary(): void {
    const list = chosen();
    const dup = list.filter((host) => host.duplicate).length;
    let text = `已选 ${list.length} 台`;
    if (dup) {
      if (mode === "skip") text += ` · ${dup} 台已存在，将跳过`;
      else if (mode === "replace") text += ` · ${dup} 台将覆盖现有配置`;
      else text += ` · ${dup} 台将另存为副本`;
    }
    summaryEl.textContent = text;

    const effective = effectiveCount();
    importBtn.disabled = effective === 0;
    importBtn.textContent = effective ? `导入 ${effective} 台` : "导入";

    for (const button of mask.querySelectorAll<HTMLElement>("[data-mode]")) {
      button.classList.toggle("is-on", button.dataset.mode === mode);
    }
  }

  function render(): void {
    renderList();
    renderSummary();
  }

  /* -------------------------------------------------- 导入 */

  let busy = false;
  async function runImport(): Promise<void> {
    if (busy) return;
    const indexes = chosen().map((host) => host.index);
    if (!indexes.length) {
      toast("请先勾选要导入的主机", true);
      return;
    }
    busy = true;
    importBtn.disabled = true;
    importBtn.textContent = "正在导入…";
    try {
      const report = await api.importHosts(path, indexes, mode);
      close();
      const extra: string[] = [];
      if (report.replaced) extra.push(`覆盖 ${report.replaced} 台`);
      if (report.skipped) extra.push(`跳过 ${report.skipped} 台`);
      if (report.renamed) extra.push(`${report.renamed} 台因重名自动改名`);
      toast(`已导入 ${report.added} 台主机${extra.length ? `，${extra.join("，")}` : ""}`);
      options.onImported?.();
    } catch (error) {
      busy = false;
      toast(errorText(error), true);
      renderSummary();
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

  filterEl.addEventListener("input", () => {
    keyword = filterEl.value;
    render();
  });

  listEl.addEventListener("click", (event) => {
    const target = event.target as HTMLElement;
    if (target instanceof HTMLInputElement) return;
    const row = target.closest<HTMLElement>("[data-row]");
    if (row) toggle(Number(row.dataset.row));
  });

  listEl.addEventListener("change", (event) => {
    const target = event.target as HTMLElement;
    if (target instanceof HTMLInputElement && target.dataset.check !== undefined) {
      toggle(Number(target.dataset.check));
    }
  });

  mask.querySelectorAll<HTMLElement>("[data-mode]").forEach((button) => {
    button.addEventListener("click", () => {
      mode = button.dataset.mode as ImportConflictMode;
      renderSummary();
    });
  });

  mask.querySelector('[data-act="select-all"]')!.addEventListener("click", () => {
    const kw = keyword.trim().toLowerCase();
    for (const host of preview.hosts) {
      if (hostMatches(host, kw)) selected.add(host.index);
    }
    render();
  });

  mask.querySelector('[data-act="clear"]')!.addEventListener("click", () => {
    selected.clear();
    render();
  });

  importBtn.addEventListener("click", () => void runImport());

  render();
  filterEl.focus();

  return done;
}
