/**
 * 更新公告界面：
 *   · 启动时按「当前安装版本」找对应 release，首次安装或刚升级时只展示这一版；
 *   · 帮助菜单打开「更新公告」查看历史版本（数据来自 GitHub Releases）。
 */

import { api } from "../api";
import {
  cachedAnnouncements,
  fetchAnnouncements,
  normalizeVersion,
  type Announcement,
  type AnnouncementSections,
} from "../announcements";
import { flushPrefs, getPrefs, updatePrefs } from "../prefs";
import { escapeHtml, errorText, icon, toast } from "../ui";

const SECTION_META: Array<{ key: keyof AnnouncementSections; label: string; cls: string }> = [
  { key: "added", label: "新功能", cls: "is-added" },
  { key: "fixed", label: "修复", cls: "is-fixed" },
  { key: "improved", label: "优化", cls: "is-improved" },
];

let closeActive: (() => void) | null = null;

function formatDate(iso: string): string {
  const time = Date.parse(iso);
  if (!Number.isFinite(time)) return "";
  const date = new Date(time);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function renderSections(sections: AnnouncementSections): string {
  return SECTION_META.map(({ key, label, cls }) => {
    const items = sections[key];
    if (!items.length) return "";
    return `
      <section class="ann-sec">
        <div class="ann-sec-title ${cls}"><span class="ann-sec-dot"></span>${label}<span class="ann-sec-count">${items.length}</span></div>
        <ul class="ann-items">
          ${items.map((text) => `<li>${escapeHtml(text)}</li>`).join("")}
        </ul>
      </section>`;
  }).join("");
}

function renderRelease(ann: Announcement, showHead: boolean): string {
  const date = formatDate(ann.publishedAt);
  const head = showHead
    ? `<div class="ann-release-head">
        <span class="ann-version">v${escapeHtml(ann.version)}</span>
        ${date ? `<span class="ann-date">${escapeHtml(date)}</span>` : ""}
      </div>`
    : "";
  const sections = renderSections(ann.sections);
  return `<article class="ann-release">${head}${
    sections || `<div class="ann-loading">这个版本没有公告条目</div>`
  }</article>`;
}

interface ShellOptions {
  chip?: string;
  footerNote: string;
  primaryLabel: string;
  refresh?: boolean;
}

interface ModalHandle {
  mask: HTMLElement;
  body: HTMLElement;
  refresh: HTMLButtonElement | null;
  close(): void;
}

function mountShell(options: ShellOptions): ModalHandle {
  // 同一时间只保留一个公告窗口：自动弹窗和帮助菜单都复用这一扇
  closeActive?.();

  const mask = document.createElement("div");
  mask.className = "modal-mask ann-mask";
  mask.innerHTML = `
    <div class="modal ann-modal" role="dialog" aria-modal="true" aria-label="更新公告">
      <div class="modal-head ann-head">
        <h3>更新公告</h3>
        ${options.chip ? `<span class="ann-chip">${escapeHtml(options.chip)}</span>` : ""}
        <button type="button" class="icon-btn" data-close title="关闭（Esc）">${icon("close", 13)}</button>
      </div>
      <div class="ann-scroll" data-body></div>
      <div class="ann-foot">
        ${options.refresh ? `<button type="button" class="mini" data-refresh>${icon("refresh", 12)} 刷新</button>` : ""}
        <span class="ann-foot-note">${escapeHtml(options.footerNote)}</span>
        <span class="grow"></span>
        <button type="button" class="primary" data-close>${escapeHtml(options.primaryLabel)}</button>
      </div>
    </div>`;
  document.body.appendChild(mask);

  const body = mask.querySelector<HTMLElement>("[data-body]")!;
  const refresh = mask.querySelector<HTMLButtonElement>("[data-refresh]");
  let closed = false;

  const close = () => {
    if (closed) return;
    closed = true;
    document.removeEventListener("keydown", onKey, true);
    mask.remove();
    if (closeActive === close) closeActive = null;
  };

  const onKey = (event: KeyboardEvent) => {
    if (event.key !== "Escape") return;
    const masks = document.querySelectorAll(".modal-mask");
    if (masks[masks.length - 1] !== mask) return; // 上层还有别的弹窗时让给它
    event.preventDefault();
    event.stopPropagation();
    close();
  };
  document.addEventListener("keydown", onKey, true);
  mask.querySelectorAll("[data-close]").forEach((button) => button.addEventListener("click", close));
  closeActive = close;
  return { mask, body, refresh, close };
}

/** 只展示单个版本（首次安装 / 升级后自动弹出） */
function openLatestAnnouncement(ann: Announcement): void {
  const handle = mountShell({
    chip: `v${ann.version}`,
    footerNote: "可在 帮助 → 更新公告 查看历史版本",
    primaryLabel: "知道了",
  });
  handle.body.innerHTML = renderRelease(ann, false);
}

/** 帮助 → 更新公告：列出 GitHub Releases 里的历史版本 */
export function openAnnouncementHistory(): void {
  const handle = mountShell({
    footerNote: "公告来自 GitHub Releases",
    primaryLabel: "关闭",
    refresh: true,
  });
  let lastRendered: Announcement[] | null = null;

  const render = (releases: Announcement[]) => {
    lastRendered = releases;
    handle.body.innerHTML = releases.length
      ? releases.map((ann) => renderRelease(ann, true)).join("")
      : `<div class="ann-loading">暂无更新公告</div>`;
  };

  const cached = cachedAnnouncements();
  if (cached && cached.length) render(cached);
  else handle.body.innerHTML = `<div class="ann-loading">正在从 GitHub 获取更新公告…</div>`;

  const load = async (force: boolean) => {
    if (handle.refresh) {
      handle.refresh.disabled = true;
      handle.refresh.classList.add("is-busy");
    }
    try {
      const releases = await fetchAnnouncements({ force });
      render(releases);
      if (force) toast("更新公告已刷新");
    } catch (error) {
      if (!lastRendered) {
        handle.body.innerHTML = `
          <div class="ann-error">
            获取更新公告失败：${escapeHtml(errorText(error))}
            <div class="ann-error-action">
              <button type="button" class="mini" data-retry>${icon("refresh", 12)} 重试</button>
            </div>
          </div>`;
        handle.body.querySelector("[data-retry]")?.addEventListener("click", () => {
          handle.body.innerHTML = `<div class="ann-loading">正在从 GitHub 获取更新公告…</div>`;
          void load(true);
        });
      } else {
        toast(`刷新失败：${errorText(error)}`, true);
      }
    } finally {
      if (handle.refresh) {
        handle.refresh.disabled = false;
        handle.refresh.classList.remove("is-busy");
      }
    }
  };

  handle.refresh?.addEventListener("click", () => void load(true));
  void load(false);
}

/**
 * 启动检查：只有当 GitHub 上存在「当前安装版本」的 release 且本机还没看过时，
 * 才弹出这一版的公告。离线/接口失败静默跳过，下次启动再试。
 */
export async function maybeShowAnnouncement(versionInput: string): Promise<void> {
  const version = normalizeVersion(versionInput);
  if (!version || version === "dev") return;
  if (normalizeVersion(getPrefs().announcementSeen) === version) return;

  let releases: Announcement[];
  try {
    releases = await fetchAnnouncements();
  } catch {
    return;
  }
  const target = releases.find((item) => item.version === version);
  if (!target) return;

  updatePrefs({ announcementSeen: version });
  flushPrefs();
  openLatestAnnouncement(target);
}

export async function announceOnLaunch(): Promise<void> {
  const info = await api.appInfo().catch(() => null);
  const version = info?.version?.trim() ?? "";
  if (version) await maybeShowAnnouncement(version);
}
