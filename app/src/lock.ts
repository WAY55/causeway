/**
 * 软件锁：锁屏遮罩、空闲自动加锁、立即加锁快捷键。
 *
 * 职责划分：
 *   后端（`lock.rs` / `commands::lock_*`）—— 口令哈希的存取与校验、失败冷却、
 *                                          「此刻锁没锁」这一位运行时状态；
 *   本模块 —— 遮罩怎么画、闲置怎么判定、快捷键怎么匹配。
 *
 * 闲置只能在界面侧判定（要有真实的键鼠事件），所以定时器在这里；但**锁没锁**
 * 以后端为准，前端不自己臆造，避免出现「界面锁着、MCP 还能用」这种半锁状态。
 */

import { api, type LockState } from "./api";
import { emitBus } from "./bus";
import { bindSecretToggles, closePopover, errorText, escapeHtml, icon, toast } from "./ui";

/** 能算「人还在」的输入事件；mousemove 也计入，拖动窗口时不至于被锁 */
const ACTIVITY_EVENTS = ["pointerdown", "pointermove", "keydown", "wheel", "touchstart"] as const;
/** 闲置检查的节拍：1s 够准，开销可以忽略 */
const IDLE_TICK_MS = 1000;
/** 只是修饰键的 keydown 不构成一个完整快捷键 */
const MODIFIER_KEYS = ["Control", "Alt", "Shift", "Meta", "AltGraph"];

let state: LockState | null = null;
let overlay: HTMLElement | null = null;
let cooldownTimer: number | undefined;
let cooldownLeft = 0;
let submitting = false;
let lastActivity = Date.now();
let initialized = false;
let capturing = false;

const unlockHandlers = new Set<() => void>();
const changeHandlers = new Set<(next: LockState) => void>();

/* ------------------------------------------------------------------ 对外接口 */

export function lockState(): LockState | null {
  return state;
}

export function isLocked(): boolean {
  return state?.locked === true;
}

export function lockEnabled(): boolean {
  return state?.enabled === true;
}

/** 快捷键展示文本；未启用或未设置时返回 null（菜单里显示成「未设置」） */
export function lockAccel(): string | null {
  const text = state?.shortcut?.trim();
  return state?.enabled && text ? text : null;
}

/** 正处在「按下组合键」的录制态：全局快捷键必须让路，否则会顺手触发别的动作 */
export function isCapturingShortcut(): boolean {
  return capturing;
}

export function onLockChange(handler: (next: LockState) => void): () => void {
  changeHandlers.add(handler);
  return () => changeHandlers.delete(handler);
}

/** 解锁成功后的回调：外壳用它把焦点还给终端、重排一次尺寸 */
export function onUnlocked(handler: () => void): () => void {
  unlockHandlers.add(handler);
  return () => unlockHandlers.delete(handler);
}

/** 用后端返回的最新状态覆盖本地镜像，并通知关心它的界面（状态栏、设置页） */
export function applyLockState(next: LockState): void {
  state = next;
  for (const handler of changeHandlers) handler(next);
  emitBus("lock");
}

export async function refreshLockState(): Promise<LockState | null> {
  try {
    applyLockState(await api.lockState());
  } catch {
    /* 拿不到状态就保持原样，不打断用户正在做的事 */
  }
  return state;
}

export async function initLock(): Promise<void> {
  if (initialized) return;
  initialized = true;
  installActivityTracking();
  await refreshLockState();
  if (state?.locked) showLockScreen();
  window.setInterval(checkIdle, IDLE_TICK_MS);
}

/**
 * 立即加锁。失败（未启用 / 没设密码）时只弹提示不给用户抛错——
 * 调用方是菜单、快捷键、闲置定时器，都不该各自写一遍 catch。
 */
export async function lockNow(): Promise<void> {
  if (!state || state.locked) return;
  try {
    applyLockState(await api.lockNow());
    showLockScreen();
  } catch (error) {
    toast(errorText(error), true);
  }
}

/* ------------------------------------------------------------------ 闲置判定 */

function installActivityTracking(): void {
  const touch = () => {
    lastActivity = Date.now();
  };
  for (const type of ACTIVITY_EVENTS) {
    window.addEventListener(type, touch, { capture: true, passive: true });
  }
}

/**
 * 用「上次活动时间戳」而不是倒计时累加：窗口最小化后定时器会被浏览器降频，
 * 累加式计时会漏掉时间；时间戳比较在回到前台的那一拍就能立刻判出该锁了。
 */
function checkIdle(): void {
  const idleMinutes = state?.idleMinutes ?? 0;
  if (!state || !state.enabled || state.locked || idleMinutes <= 0) return;
  if (Date.now() - lastActivity < idleMinutes * 60_000) return;
  void lockNow().catch(() => undefined);
}

/* ------------------------------------------------------------------ 锁屏 */

function showLockScreen(): void {
  if (overlay) return;
  closePopover();
  (document.activeElement as HTMLElement | null)?.blur?.();

  const node = document.createElement("div");
  node.className = "lock-screen";
  node.setAttribute("role", "dialog");
  node.setAttribute("aria-modal", "true");
  node.setAttribute("aria-label", "Causeway 已锁定");
  node.innerHTML = `
    <div class="lock-card">
      <div class="lock-brand">
        <span class="brand-dot"></span>
        <span class="brand-name">Causeway</span>
      </div>
      <p class="lock-title">已锁定</p>
      <p class="lock-sub">输入解锁密码继续。会话、隧道与端口转发都还在后台运行。</p>
      <div class="secret-input lock-field">
        <input
          id="lock-password"
          type="password"
          placeholder="解锁密码"
          autocomplete="current-password"
          aria-label="解锁密码"
        />
        <button type="button" class="icon-btn" data-secret-toggle
          title="显示口令" aria-label="显示口令" aria-pressed="false">${icon("eye", 14)}</button>
      </div>
      <p class="lock-error" role="alert" aria-live="assertive"></p>
      <button type="button" class="primary lock-submit" data-unlock>解锁</button>
      <p class="lock-foot">忘记密码需删除系统密钥环中 <code>${escapeHtml("cn.causeway.desktop / app-lock")}</code> 条目才能重置</p>
    </div>`;

  document.body.appendChild(node);
  overlay = node;
  document.body.classList.add("is-locked");
  setBackgroundInert(true);
  bindSecretToggles(node);

  const input = node.querySelector<HTMLInputElement>("#lock-password")!;
  const submit = node.querySelector<HTMLButtonElement>("[data-unlock]")!;

  input.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    void attemptUnlock();
  });
  submit.addEventListener("click", () => void attemptUnlock());

  setCooldown(state?.cooldownSecs ?? 0);
  window.setTimeout(() => input.focus(), 30);

  async function attemptUnlock(): Promise<void> {
    if (!overlay || submitting || cooldownLeft > 0) return;
    const value = input.value;
    if (!value) {
      showError("请输入解锁密码");
      return;
    }
    submitting = true;
    submit.disabled = true;
    node.querySelector(".lock-error")!.textContent = "";
    try {
      applyLockState(await api.lockUnlock(value));
      hideLockScreen();
    } catch (error) {
      showError(errorText(error));
      input.value = "";
      shake();
      // 冷却由后端判定，前端只负责按它倒计时
      await refreshLockState();
      setCooldown(state?.cooldownSecs ?? 0);
      if (cooldownLeft <= 0) input.focus();
    } finally {
      submitting = false;
      submit.disabled = cooldownLeft > 0;
    }
  }
}

function hideLockScreen(): void {
  if (!overlay) return;
  window.clearInterval(cooldownTimer);
  cooldownTimer = undefined;
  cooldownLeft = 0;
  overlay.remove();
  overlay = null;
  document.body.classList.remove("is-locked");
  setBackgroundInert(false);
  lastActivity = Date.now();
  for (const handler of unlockHandlers) handler();
}

/**
 * 锁屏期间把其余节点设为 inert：光靠遮罩盖住只能挡鼠标，
 * Tab 键仍会把焦点送进底下的输入框（然后就能用键盘绕过锁定）。
 */
function setBackgroundInert(on: boolean): void {
  for (const child of Array.from(document.body.children)) {
    if (child === overlay) continue;
    const node = child as HTMLElement & { inert?: boolean };
    if (on) {
      node.inert = true;
      node.setAttribute("inert", "");
    } else {
      node.inert = false;
      node.removeAttribute("inert");
    }
  }
}

function showError(message: string): void {
  const line = overlay?.querySelector<HTMLElement>(".lock-error");
  if (line) line.textContent = message;
}

function shake(): void {
  const card = overlay?.querySelector<HTMLElement>(".lock-card");
  if (!card) return;
  card.classList.remove("is-shaking");
  // 强制回流，连续输错时动画能重新播一遍
  void card.offsetWidth;
  card.classList.add("is-shaking");
  card.addEventListener("animationend", () => card.classList.remove("is-shaking"), { once: true });
}

/** 冷却倒计时：期间输入框与按钮都禁用，错误行显示剩余秒数 */
function setCooldown(seconds: number): void {
  window.clearInterval(cooldownTimer);
  cooldownTimer = undefined;
  cooldownLeft = Math.max(0, Math.floor(seconds));
  const input = overlay?.querySelector<HTMLInputElement>("#lock-password");
  const submit = overlay?.querySelector<HTMLButtonElement>("[data-unlock]");
  if (!overlay) return;

  const render = () => {
    if (!overlay) return;
    if (cooldownLeft > 0) {
      showError(`尝试过于频繁，请 ${cooldownLeft} 秒后再试`);
      if (input) input.disabled = true;
      if (submit) submit.disabled = true;
    } else {
      if (input) input.disabled = false;
      if (submit) submit.disabled = false;
      const line = overlay.querySelector<HTMLElement>(".lock-error");
      if (line && line.textContent?.startsWith("尝试过于频繁")) line.textContent = "";
    }
  };

  render();
  if (cooldownLeft <= 0) return;
  cooldownTimer = window.setInterval(() => {
    cooldownLeft -= 1;
    render();
    if (cooldownLeft > 0) return;
    window.clearInterval(cooldownTimer);
    cooldownTimer = undefined;
    overlay?.querySelector<HTMLInputElement>("#lock-password")?.focus();
  }, 1000);
}

/* ------------------------------------------------------------------ 快捷键 */

export interface Shortcut {
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
  meta: boolean;
  key: string;
}

/**
 * 解析 `Ctrl+Alt+L` 这类写法。只认字母、数字与 F1–F12：
 * 允许标点当主键会让 `Ctrl+,` 之类的组合在中文输入法下变得不可靠。
 */
export function parseShortcut(text: string): Shortcut | null {
  const parts = text
    .split("+")
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length < 2) return null;

  const result: Shortcut = { ctrl: false, alt: false, shift: false, meta: false, key: "" };
  for (const part of parts.slice(0, -1)) {
    switch (part.toLowerCase()) {
      case "ctrl":
      case "control":
        result.ctrl = true;
        break;
      case "alt":
      case "option":
        result.alt = true;
        break;
      case "shift":
        result.shift = true;
        break;
      case "meta":
      case "cmd":
      case "win":
      case "super":
        result.meta = true;
        break;
      default:
        return null;
    }
  }
  const key = parts[parts.length - 1].toLowerCase();
  if (!isShortcutKey(key)) return null;
  result.key = key;
  return result;
}

function isShortcutKey(key: string): boolean {
  return /^[a-z0-9]$/.test(key) || /^f([1-9]|1[0-2])$/.test(key);
}

/** 键盘事件 → 用于比较的键名（字母统一小写，F 键统一小写） */
function keyOf(event: KeyboardEvent): string {
  return event.key.toLowerCase();
}

/** 按当前配置判断这次按键是不是「立即加锁」 */
export function matchesLockShortcut(event: KeyboardEvent): boolean {
  if (!state?.enabled || state.locked) return false;
  const text = state.shortcut.trim();
  if (!text) return false;
  const parsed = parseShortcut(text);
  if (!parsed) return false;
  return (
    keyOf(event) === parsed.key &&
    event.ctrlKey === parsed.ctrl &&
    event.altKey === parsed.alt &&
    event.shiftKey === parsed.shift &&
    event.metaKey === parsed.meta
  );
}

/** 键盘事件 → 配置字符串；不构成合法组合时返回 null（只按 Shift+字母 等于正常打字） */
export function formatShortcut(event: KeyboardEvent): string | null {
  const key = keyOf(event);
  if (!isShortcutKey(key)) return null;
  const mods: string[] = [];
  if (event.ctrlKey) mods.push("Ctrl");
  if (event.altKey) mods.push("Alt");
  if (event.shiftKey) mods.push("Shift");
  if (event.metaKey) mods.push("Meta");
  // 必须有一个非 Shift 的修饰键，否则会和正常输入抢键
  if (!mods.some((mod) => mod !== "Shift")) return null;
  return [...mods, key.toUpperCase()].join("+");
}

/**
 * 录制快捷键：返回 Promise，`Esc` 或点别处取消（resolve null）。
 *
 * 录制期间把 `capturing` 置位，外壳的全局快捷键处理器据此整段让路——
 * 否则用户按 `Ctrl+Shift+T` 想绑成加锁键，会先把新标签打开。
 */
export function captureShortcut(): Promise<string | null> {
  if (capturing) return Promise.resolve(null);
  capturing = true;

  return new Promise((resolve) => {
    const done = (value: string | null) => {
      capturing = false;
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("pointerdown", onDown, true);
      resolve(value);
    };
    const onKey = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "Escape") {
        done(null);
        return;
      }
      if (MODIFIER_KEYS.includes(event.key)) return; // 还在等主键
      const combo = formatShortcut(event);
      if (!combo) return; // 不合法的组合：不结束录制，让用户换一个
      done(combo);
    };
    const onDown = (event: PointerEvent) => {
      // 点录制按钮本身不算「点别处」，否则按下鼠标就取消了
      if (event.target instanceof Element && event.target.closest("[data-shortcut-capture]")) return;
      done(null);
    };
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("pointerdown", onDown, true);
  });
}
