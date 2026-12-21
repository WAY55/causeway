/** 通用 UI 工具：提示、转义、图标、弹层、对话框。 */

export function toast(message: string, isError = false): void {
  // 提示条固定在右下角，同时存在多条会互相压住，只保留最新一条
  document.querySelectorAll(".toast").forEach((node) => node.remove());
  const node = document.createElement("div");
  node.className = `toast${isError ? " err" : ""}`;
  node.textContent = message;
  document.body.appendChild(node);
  window.setTimeout(() => node.remove(), isError ? 6000 : 3000);
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function errorText(error: unknown): string {
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  return String(error);
}

export interface View {
  dispose(): void;
}

export function simpleView(root: HTMLElement, html: string): View {
  root.innerHTML = html;
  return { dispose: () => undefined };
}

export function relativeTime(epochMs: number): string {
  if (!epochMs) return "-";
  const diff = Date.now() - epochMs;
  if (diff < 45_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.round(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.round(diff / 3_600_000)} 小时前`;
  const date = new Date(epochMs);
  const pad = (n: number) => String(n).padStart(2, "0");
  if (date.getFullYear() === new Date().getFullYear()) {
    return `${date.getMonth() + 1}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function durationSince(startedAt: string): string {
  const started = Date.parse(startedAt);
  if (Number.isNaN(started)) return "-";
  const seconds = Math.max(0, Math.round((Date.now() - started) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m`;
}

/* ------------------------------------------------------------------ 图标 */

const ICONS: Record<string, string> = {
  terminal: '<path d="M4 5.5h12v9H4z"/><path d="M6.5 9.5l1.8 1.8-1.8 1.8M10.5 13.2h3"/>',
  sessions: '<rect x="3" y="4" width="14" height="4.2" rx="1.2"/><rect x="3" y="11.8" width="14" height="4.2" rx="1.2"/>',
  history: '<circle cx="10" cy="10" r="6.4"/><path d="M10 6.4V10l2.4 1.6"/>',
  snippets: '<path d="M5 3.4h10v13.2l-5-3.2-5 3.2z"/>',
  host: '<rect x="3.5" y="4" width="13" height="6" rx="1.4"/><rect x="3.5" y="12" width="13" height="4.4" rx="1.4"/><path d="M6.4 7h.01M6.4 14.2h.01"/>',
  folder: '<path d="M3.4 6.4a1.6 1.6 0 0 1 1.6-1.6h3.1l1.5 1.9h5.4a1.6 1.6 0 0 1 1.6 1.6v6.1a1.6 1.6 0 0 1-1.6 1.6H5a1.6 1.6 0 0 1-1.6-1.6z"/>',
  more: '<circle cx="5" cy="10" r="1"/><circle cx="10" cy="10" r="1"/><circle cx="15" cy="10" r="1"/>',
  plus: '<path d="M10 4.6v10.8M4.6 10h10.8"/>',
  minus: '<path d="M4.6 10h10.8"/>',
  close: '<path d="M5.6 5.6l8.8 8.8M14.4 5.6l-8.8 8.8"/>',
  pencil: '<path d="M12.4 4.2l3.4 3.4-8 8H4.4v-3.4z"/>',
  trash: '<path d="M4.6 6.2h10.8M8 6.2V4.6h4v1.6M6.2 6.2l.7 9h6.2l.7-9"/>',
  play: '<path d="M7.2 5.4l7 4.6-7 4.6z"/>',
  copy: '<rect x="7" y="7" width="8.4" height="8.4" rx="1.4"/><path d="M12.6 4.6H6a1.4 1.4 0 0 0-1.4 1.4v6.6"/>',
  paste:
    '<rect x="6.2" y="4.4" width="7.6" height="11.4" rx="1.4"/><path d="M8.4 4.4V3.2h3.2v1.2"/><path d="M8.4 9h3.2M8.4 12h3.2"/>',
  marker:
    '<path d="M4.4 15.6h4.2l7-7a1.8 1.8 0 0 0 0-2.6l-1.6-1.6a1.8 1.8 0 0 0-2.6 0l-7 7z"/><path d="M12 13.6l-1.6-1.6"/>',
  selectAll:
    '<rect x="3.4" y="3.4" width="13.2" height="13.2" rx="1.8"/><path d="M6.6 7h6.8M6.6 10h6.8M6.6 13h4.2"/>',
  eraser:
    '<path d="M4.4 11.8l6.2-6.2a1.6 1.6 0 0 1 2.3 0l2.2 2.2a1.6 1.6 0 0 1 0 2.3l-4.3 4.3H6.6z"/><path d="M3.6 16.2h12.8"/>',
  export: '<path d="M10 12.6V3.8M6.6 7.2L10 3.8l3.4 3.4"/><path d="M4.4 12.8v2.4h11.2v-2.4"/>',
  import: '<path d="M10 3.8v8.4M6.6 8.8L10 12.2l3.4-3.4"/><path d="M4.4 12.8v2.4h11.2v-2.4"/>',
  gear:
    '<circle cx="10" cy="10" r="2.4"/><path d="M10 3.4v2M10 14.6v2M4.2 10h2M13.8 10h2M5.9 5.9l1.4 1.4M12.7 12.7l1.4 1.4M14.1 5.9l-1.4 1.4M7.3 12.7l-1.4 1.4"/>',
  palette:
    '<path d="M10 3.4a6.6 6.6 0 1 0 0 13.2c1 0 1.4-.7 1.4-1.4 0-.9-.7-1.2-.7-2 0-.7.6-1.2 1.3-1.2h1c1.6 0 2.6-1 2.6-2.6A6 6 0 0 0 10 3.4z"/><circle cx="7" cy="8.2" r=".9"/><circle cx="10" cy="6.8" r=".9"/><circle cx="12.8" cy="8.6" r=".9"/>',
  search: '<circle cx="9" cy="9" r="4.6"/><path d="M12.6 12.6L16 16"/>',
  right: '<path d="M7.6 5.4L12.2 10l-4.6 4.6"/>',
  down: '<path d="M5.4 7.6L10 12.2l4.6-4.6"/>',
  up: '<path d="M5.4 12.4L10 7.8l4.6 4.6"/>',
  dockLeft: '<rect x="3.2" y="4.4" width="13.6" height="11.2" rx="1.6"/><path d="M8.4 4.4v11.2"/>',
  dockRight: '<rect x="3.2" y="4.4" width="13.6" height="11.2" rx="1.6"/><path d="M11.6 4.4v11.2"/>',
  dockBottom: '<rect x="3.2" y="4.4" width="13.6" height="11.2" rx="1.6"/><path d="M3.2 11.6h13.6"/>',
  float: '<rect x="3.2" y="5.6" width="13.6" height="10" rx="1.6"/><path d="M6.4 3.2h9.2a1.2 1.2 0 0 1 1.2 1.2v1.2"/><path d="M8.6 11h4.8M11 8.6v4.8"/>',
  layout: '<rect x="3.2" y="4.4" width="13.6" height="11.2" rx="1.6"/><path d="M3.2 8.2h13.6M8.4 8.2v7.4"/>',
  layers: '<path d="M10 3.6l6.4 3.2-6.4 3.2L3.6 6.8z"/><path d="M3.6 10.4L10 13.6l6.4-3.2"/>',
  refresh: '<path d="M15.4 10a5.4 5.4 0 1 1-1.7-3.9"/><path d="M15.6 4.2v2.8h-2.8"/>',
  clear: '<path d="M4.6 6.2h10.8M8 6.2V4.6h4v1.6M6.2 6.2l.7 9h6.2l.7-9"/>',
  check: '<path d="M4.8 10.6l3.2 3.2 7.2-7.6"/>',
  eye: '<path d="M2.6 10S5.3 5.6 10 5.6 17.4 10 17.4 10 14.7 14.4 10 14.4 2.6 10 2.6 10z"/><circle cx="10" cy="10" r="2.2"/>',
  lock: '<rect x="4.4" y="8.8" width="11.2" height="7.6" rx="1.6"/><path d="M6.9 8.8V6.9a3.1 3.1 0 0 1 6.2 0v1.9"/>',
  eyeOff:
    '<path d="M4.4 4.4l11.2 11.2"/><path d="M8.3 6.2A8.2 8.2 0 0 1 10 6c4.7 0 7.4 4 7.4 4a14 14 0 0 1-3.1 3.2M6.6 7.3A14.3 14.3 0 0 0 2.6 10s2.7 4 7.4 4c.9 0 1.7-.2 2.4-.4"/>',
  dot: '<circle cx="10" cy="10" r="3.2"/>',
  alert: '<path d="M10 3.4l7.2 12.8H2.8z"/><path d="M10 8.2v3.8M10 14.2h.01"/>',
};

export function icon(name: keyof typeof ICONS | string, size = 14): string {
  const path = ICONS[name] ?? ICONS.dot;
  return `<svg class="icon" width="${size}" height="${size}" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`;
}

/* ------------------------------------------------------------------ 口令输入 */

/**
 * 口令输入框 + 明文/密文切换按钮。
 *
 * 用 button 而不是纯图标 span：键盘可聚焦、可读屏，也不会把点击转给 label
 * 触发「聚焦输入框」的副作用。切换后光标会留在原位置（见 bindSecretToggles）。
 */
export function secretInputHtml(options: {
  id: string;
  label: string;
  value?: string;
  placeholder?: string;
  hint?: string;
  autocomplete?: string;
}): string {
  return `
    <div class="field">
      <label class="field-label" for="${options.id}">${escapeHtml(options.label)}</label>
      <div class="secret-input">
        <input
          id="${options.id}"
          type="password"
          value="${escapeHtml(options.value ?? "")}"
          placeholder="${escapeHtml(options.placeholder ?? "")}"
          autocomplete="${options.autocomplete ?? "new-password"}"
        />
        <button type="button" class="icon-btn" data-secret-toggle
          title="显示口令" aria-label="显示口令" aria-pressed="false">${icon("eye", 14)}</button>
      </div>
      ${options.hint ? `<div class="field-hint" data-hint>${escapeHtml(options.hint)}</div>` : `<div class="field-hint" data-hint hidden></div>`}
    </div>`;
}

/**
 * 给 `[data-secret-toggle]` 绑定「切换明文 / 密文」。
 *
 * 只认按钮所在 `.secret-input` 里的 input，多个口令框互不干扰；
 * 切换后把光标放回末尾，避免用户接着打字时又从头开始。
 */
export function bindSecretToggles(root: ParentNode): void {
  root.querySelectorAll<HTMLButtonElement>("[data-secret-toggle]").forEach((button) => {
    button.addEventListener("click", () => {
      const input = button.parentElement?.querySelector("input");
      if (!input) return;
      const show = input.type === "password";
      input.type = show ? "text" : "password";
      const label = show ? "隐藏口令" : "显示口令";
      button.innerHTML = icon(show ? "eyeOff" : "eye", 14);
      button.title = label;
      button.setAttribute("aria-label", label);
      button.setAttribute("aria-pressed", String(show));
      input.focus();
      const end = input.value.length;
      try {
        input.setSelectionRange(end, end);
      } catch {
        /* 非文本类型没有 selection */
      }
    });
  });
}

/* ------------------------------------------------------------------ 弹层 */

let activePopover: { node: HTMLElement; anchor: HTMLElement; close: () => void } | null = null;

export function closePopover(): void {
  activePopover?.close();
  activePopover = null;
}

/** 当前是否有弹层打开；传 anchor 时只判断是不是这个锚点开的。 */
export function isPopoverOpen(anchor?: HTMLElement): boolean {
  if (!activePopover) return false;
  return anchor ? activePopover.anchor === anchor : true;
}

/**
 * 以按钮为锚点弹出面板。
 *
 * 定位：优先向下；下方放不下（典型是状态栏上的按钮）就翻到锚点上方，
 * 再不行就夹在视口内并限制高度，避免菜单被窗口边缘裁掉。
 * 关闭：点击弹层外部、按 Esc、窗口尺寸变化。
 */
export function popover(
  anchor: HTMLElement,
  content: HTMLElement,
  options: { align?: "left" | "right"; width?: number; onClose?: () => void } = {},
): void {
  closePopover();
  const layer = document.createElement("div");
  layer.className = "popover-layer";
  layer.appendChild(content);
  document.body.appendChild(layer);

  const margin = 8;
  const gap = 6;
  const rect = anchor.getBoundingClientRect();
  const width = Math.min(options.width ?? content.offsetWidth, window.innerWidth - margin * 2);
  content.style.position = "fixed";
  content.style.width = `${width}px`;

  // 先量高度再定位，这样菜单才知道该往上还是往下开
  const height = content.offsetHeight;
  const spaceBelow = window.innerHeight - rect.bottom - gap - margin;
  const spaceAbove = rect.top - gap - margin;
  const openUp = height > spaceBelow && spaceAbove > spaceBelow;

  const anchorLeft = options.align === "left" ? rect.left : rect.right - width;
  const left = Math.min(Math.max(margin, anchorLeft), window.innerWidth - width - margin);

  let top = openUp ? rect.top - height - gap : rect.bottom + gap;
  top = Math.min(Math.max(margin, top), Math.max(margin, window.innerHeight - height - margin));

  content.style.top = `${Math.round(top)}px`;
  content.style.left = `${Math.round(left)}px`;
  content.style.maxHeight = `${Math.max(160, window.innerHeight - margin * 2)}px`;
  content.style.overflowY = "auto";
  content.dataset.side = openUp ? "top" : "bottom";

  const close = () => {
    layer.remove();
    document.removeEventListener("pointerdown", onDown, true);
    document.removeEventListener("keydown", onKey, true);
    window.removeEventListener("resize", close);
    if (activePopover?.node === content) activePopover = null;
    options.onClose?.();
  };
  const onDown = (event: PointerEvent) => {
    const target = event.target as Node;
    // 点锚点交给按钮自己的 click 处理，实现「再点一次收起」
    if (content.contains(target) || anchor.contains(target)) return;
    close();
  };
  const onKey = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      event.stopPropagation();
      close();
    }
  };
  document.addEventListener("pointerdown", onDown, true);
  document.addEventListener("keydown", onKey, true);
  window.addEventListener("resize", close);
  activePopover = { node: content, anchor, close };
}

/**
 * 在鼠标落点弹一个菜单（终端右键菜单用）。
 *
 * 复用 popover 的定位与关闭逻辑：造一个 1px 的隐形锚点放在落点上，
 * 菜单就按「锚点下方、左边缘对齐」展开，贴近窗口底部时自动翻到上方，
 * 任何一侧贴边都会被夹回视口内。
 */
export function contextMenu(x: number, y: number, content: HTMLElement): void {
  const anchor = document.createElement("div");
  anchor.className = "menu-anchor";
  anchor.style.left = `${Math.round(x)}px`;
  anchor.style.top = `${Math.round(Math.max(0, y - 6))}px`;
  document.body.appendChild(anchor);
  popover(anchor, content, { align: "left", onClose: () => anchor.remove() });
}

/* ------------------------------------------------------------------ 对话框 */

interface DialogAction {
  label: string;
  primary?: boolean;
  danger?: boolean;
  value?: string;
}

/// 打开中的对话框（后进先出）。多层叠加时只有栈顶那个响应键盘——
/// 否则按一次 Esc / Enter 会把底下的对话框一起关掉。
const dialogStack: HTMLElement[] = [];

export function dialog(options: {
  title: string;
  body?: string;
  /** 纯文本预览（如待粘贴内容）：等宽、可滚动，自动转义 */
  preview?: string;
  fields?: Array<{
    id: string;
    label?: string;
    value?: string;
    placeholder?: string;
    multiline?: boolean;
    hint?: string;
    /** 口令类字段：渲染成密码框，不要明文显示在屏幕上 */
    secret?: boolean;
  }>;
  actions: DialogAction[];
}): Promise<{ action: string; values: Record<string, string> } | null> {
  return new Promise((resolve) => {
    const mask = document.createElement("div");
    mask.className = "modal-mask";
    const fieldsHtml = (options.fields ?? [])
      .map((f) => {
        const input = f.multiline
          ? `<textarea data-field="${f.id}" rows="4" placeholder="${escapeHtml(f.placeholder ?? "")}">${escapeHtml(f.value ?? "")}</textarea>`
          : `<input data-field="${f.id}"${f.secret ? ' type="password" autocomplete="new-password"' : ""} value="${escapeHtml(
              f.value ?? "",
            )}" placeholder="${escapeHtml(f.placeholder ?? "")}" />`;
        return `<label class="field">${f.label ? `<span>${escapeHtml(f.label)}</span>` : ""}${input}${
          f.hint ? `<span class="field-hint">${escapeHtml(f.hint)}</span>` : ""
        }</label>`;
      })
      .join("");

    mask.innerHTML = `
      <div class="modal" tabindex="-1">
        <h3>${escapeHtml(options.title)}</h3>
        ${options.body ? `<p class="modal-body">${options.body}</p>` : ""}
        ${options.preview !== undefined ? `<pre class="modal-preview">${escapeHtml(options.preview)}</pre>` : ""}
        ${fieldsHtml}
        <div class="modal-actions">
          ${options.actions
            .map(
              (a, i) =>
                `<button data-action-index="${i}" class="${a.primary ? "primary" : ""}${a.danger ? " danger" : ""}">${escapeHtml(a.label)}</button>`,
            )
            .join("")}
        </div>
      </div>`;
    document.body.appendChild(mask);
    dialogStack.push(mask);
    const first = mask.querySelector<HTMLInputElement>("input,textarea");
    if (first) {
      first.focus();
      first.select?.();
    } else {
      // 没有输入框时把焦点收进弹窗：否则按键（尤其回车 / Esc）还会落到背后的终端上，
      // 回车也没法当作「确认」来用
      mask.querySelector<HTMLElement>(".modal")?.focus({ preventScroll: true });
    }

    const finish = (result: { action: string; values: Record<string, string> } | null) => {
      const at = dialogStack.lastIndexOf(mask);
      if (at >= 0) dialogStack.splice(at, 1);
      mask.remove();
      document.removeEventListener("keydown", onKey, true);
      resolve(result);
    };
    const collect = () => {
      const values: Record<string, string> = {};
      mask.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("[data-field]").forEach((node) => {
        values[node.dataset.field as string] = node.value;
      });
      return values;
    };
    const onKey = (event: KeyboardEvent) => {
      // 叠加时只让栈顶处理，不然一次按键会把下面几层一起收掉
      if (dialogStack[dialogStack.length - 1] !== mask) return;
      if (event.key === "Escape") {
        event.stopPropagation();
        finish(null);
        return;
      }
      if (event.key !== "Enter" || event.isComposing) return;
      const target = event.target as HTMLElement | null;
      // 多行输入框里的回车是换行；焦点在动作按钮上时交给按钮自己的 click，
      // 其余情况（焦点在弹窗、单行输入框等）回车就是确认主操作
      if (target?.tagName === "TEXTAREA") return;
      if (target?.closest("button") && mask.contains(target)) return;
      event.preventDefault();
      const primary = options.actions.findIndex((a) => a.primary);
      finish({ action: options.actions[primary >= 0 ? primary : 0].label, values: collect() });
    };
    document.addEventListener("keydown", onKey, true);

    mask.querySelectorAll<HTMLButtonElement>("[data-action-index]").forEach((button) => {
      button.addEventListener("click", () => {
        const action = options.actions[Number(button.dataset.actionIndex)];
        finish({ action: action.label, values: collect() });
      });
    });
    mask.addEventListener("pointerdown", (event) => {
      if (event.target === mask) finish(null);
    });
  });
}

export async function promptText(title: string, value = "", label = ""): Promise<string | null> {
  const result = await dialog({
    title,
    fields: [{ id: "text", label, value }],
    actions: [
      { label: "取消" },
      { label: "确定", primary: true },
    ],
  });
  if (!result || result.action === "取消") return null;
  return result.values.text ?? null;
}

export function confirmDialog(title: string, body: string, confirmLabel = "确定"): Promise<boolean> {
  return dialog({
    title,
    body: escapeHtml(body),
    actions: [{ label: "取消" }, { label: confirmLabel, primary: true, danger: true }],
  }).then((result) => Boolean(result && result.action === confirmLabel));
}
