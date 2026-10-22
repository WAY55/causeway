/**
 * 窗格布局引擎。
 *
 * 结构：
 *   [左停靠区] [中间：标签页+终端 / 底部停靠区] [右停靠区] [浮动层]
 *   窗格的显隐不再由图标栏控制，统一走顶栏「查看」菜单（见 main.ts）
 *
 * 窗格有四种存在方式（v3）：
 *   left / right  侧栏手风琴列：窗格堆叠，点标题条折叠；多于一个时自动收起其余，
 *                 始终至少展开一个，不会出现「几个窗格把高度挤成一条线」。
 *   bottom        标签页面板：多个窗格共用一条标签栏（像浏览器下载面板），
 *                 只显示当前标签的内容；单个窗格时退回经典「标题+内容」。
 *   float         浮动窗格：应用内自由定位的小窗口，标题条拖动、右下角缩放、
 *                 点击置顶，位置持久化。
 *
 * 所有位置变化（菜单切换 / 拖拽）都只改 prefs，再由 render() 统一落 DOM：
 *   - 窗格实例常驻内存，移动只挪 DOM 节点，不丢滚动位置或重建列表；
 *   - 拖拽全程有视觉反馈：跟随光标的幽灵卡片、侧栏插入线、停靠区高亮、
 *     「松开 → 浮动窗格」提示。
 */

import {
  AREAS,
  DOCK_LIMITS,
  FLOAT_DEFAULT,
  FLOAT_MIN,
  PANE_MIN_H,
  getPrefs,
  movePane,
  onPrefsChange,
  setBottomTab,
  setDock,
  setDockSize,
  setFloatRect,
  setPaneHeight,
  toggleCollapsed,
  togglePane,
  visiblePanesIn,
  type Area,
  type Dock,
  type FloatRect,
  type PaneKey,
} from "./prefs";
import { closePopover, icon, popover } from "./ui";

const SIDE_AREAS: Area[] = ["left", "right"];

/** 拖拽超过这个像素才算拖拽，否则视为点击（折叠 / 切标签） */
const DRAG_THRESHOLD = 5;
/** 空停靠位也能通过屏幕边缘热区命中 */
const EDGE_HOT = 64;
/** 右边缘放宽：右侧栏是常用命令/历史最常去的地方，拖到窗口右边就该命中 */
const EDGE_HOT_RIGHT = 128;
/** 窗格标题条高度，与 styles.css 的 --pane-head-h 保持一致 */
const PANE_HEAD_H = 34;

export interface PaneAction {
  icon: string;
  title: string;
  onClick: () => void;
}

export interface PaneInstance {
  el: HTMLElement;
  /** 窗格头右侧的数字角标 */
  badge?: () => string;
  actions?: () => PaneAction[];
  onShow?: () => void;
  onHide?: () => void;
  dispose?: () => void;
}

export interface PaneDef {
  key: PaneKey;
  title: string;
  icon: string;
  create: () => PaneInstance;
}

interface Mounted {
  def: PaneDef;
  wrap: HTMLElement;
  head: HTMLElement;
  body: HTMLElement;
  badge: HTMLElement;
  actions: HTMLElement;
  chevron: HTMLElement;
  instance: PaneInstance;
  dock: Dock | null;
  /** 上次 render 时是否处于「展示中」，用于触发 onShow / onHide */
  shown: boolean;
}

interface DropTarget {
  dock: Dock;
  /** 目标停靠区「可见窗格」里的插入序号；null = 追加到末尾（浮动时无意义） */
  index: number | null;
  /** 浮动落位时的窗口矩形 */
  rect?: FloatRect;
}

interface DragState {
  key: PaneKey;
  source: HTMLElement;
  pointerId: number;
  startX: number;
  startY: number;
  moved: boolean;
  ghost: HTMLElement;
  /** 幽灵卡片实测尺寸（首次显示时缓存，避免每帧回流） */
  ghostW: number;
  ghostH: number;
  drop: DropTarget | null;
}

export class Layout {
  readonly stage: HTMLElement;

  private host: HTMLElement;
  private center: HTMLElement;
  private docks: Record<Area, HTMLElement>;
  private splitters: Record<Area, HTMLElement>;
  private bottomStrip: HTMLElement;
  private bottomTabsEl: HTMLElement;
  private bottomActionsEl: HTMLElement;
  private bottomBodyEl: HTMLElement;
  private floatLayer: HTMLElement;
  private mounted = new Map<PaneKey, Mounted>();
  private defs: PaneDef[];
  private unsubscribe: () => void;

  private drag: DragState | null = null;
  private dropLine: HTMLElement | null = null;
  /** 拖高度分隔条时的浮动提示（贴在下方窗格标题条下沿） */
  private heightHint: HTMLElement | null = null;
  private heightHintTarget: { dockEl: HTMLElement; lowerEl: HTMLElement } | null = null;
  /** 拖拽时铺在 .body 上的「可放置区域」虚线层 */
  private dropOverlay: HTMLElement | null = null;
  private dropZones: Partial<Record<Area | "float", HTMLElement>> = {};
  /** 浮动落点的固定占位框（不再用跟随光标的提示气泡） */
  private floatPlaceholder: HTMLElement | null = null;
  /** 刚结束拖拽时吞掉紧随其后的 click，避免误触发折叠 / 切标签 */
  private suppressClick = false;
  /** 浮动窗格置顶序号 */
  private zTop = 20;

  constructor(host: HTMLElement, defs: PaneDef[]) {
    this.host = host;
    this.defs = defs;

    this.docks = {
      left: document.createElement("div"),
      right: document.createElement("div"),
      bottom: document.createElement("div"),
    };
    this.docks.left.className = "dock dock-left";
    this.docks.right.className = "dock dock-right";
    this.docks.bottom.className = "dock dock-bottom";
    this.docks.bottom.innerHTML = `
      <div class="bottom-strip" hidden>
        <div class="bottom-tabs" role="tablist"></div>
        <div class="bottom-actions"></div>
        <button type="button" class="icon-btn" data-strip-act="move" title="切换停靠位置">${icon("layout", 13)}</button>
        <button type="button" class="icon-btn" data-strip-act="hide" title="隐藏当前标签">${icon("close", 12)}</button>
      </div>
      <div class="bottom-body"></div>`;

    this.bottomStrip = this.docks.bottom.querySelector<HTMLElement>(".bottom-strip")!;
    this.bottomTabsEl = this.docks.bottom.querySelector<HTMLElement>(".bottom-tabs")!;
    this.bottomActionsEl = this.docks.bottom.querySelector<HTMLElement>(".bottom-actions")!;
    this.bottomBodyEl = this.docks.bottom.querySelector<HTMLElement>(".bottom-body")!;

    this.center = document.createElement("div");
    this.center.className = "center";

    this.splitters = {
      left: document.createElement("div"),
      right: document.createElement("div"),
      bottom: document.createElement("div"),
    };
    this.splitters.left.className = "splitter splitter-col";
    this.splitters.right.className = "splitter splitter-col";
    this.splitters.bottom.className = "splitter splitter-row";

    const stage = document.createElement("div");
    stage.className = "stage";
    this.stage = stage;
    this.center.append(stage, this.splitters.bottom, this.docks.bottom);

    this.floatLayer = document.createElement("div");
    this.floatLayer.className = "float-layer";

    host.append(
      this.docks.left,
      this.splitters.left,
      this.center,
      this.splitters.right,
      this.docks.right,
      this.floatLayer,
    );

    this.bindDragGuards();

    for (const area of AREAS) this.bindSplitter(area);
    this.bindBottomStrip();

    this.unsubscribe = onPrefsChange(() => this.render());
  }

  /* -------------------------------------------------- 窗格实例 */

  /** 首次挂载窗格实例（不插入 DOM，render 时决定位置）。 */
  private ensure(def: PaneDef): Mounted {
    const existing = this.mounted.get(def.key);
    if (existing) return existing;

    const wrap = document.createElement("section");
    wrap.className = "pane";
    wrap.dataset.pane = def.key;
    wrap.innerHTML = `
      <header class="pane-head">
        <button type="button" class="icon-btn pane-collapse" data-act="collapse" title="折叠 / 展开">${icon("down", 12)}</button>
        <span class="pane-icon">${icon(def.icon, 13)}</span>
        <span class="pane-title">${def.title}</span>
        <span class="pane-badge"></span>
        <span class="pane-grow"></span>
        <span class="pane-actions"></span>
        <button type="button" class="icon-btn" data-act="dock" title="切换停靠位置（也可拖动标题条）">${icon("layout", 13)}</button>
        <button type="button" class="icon-btn" data-act="hide" title="隐藏窗格">${icon("close", 12)}</button>
      </header>
      <div class="pane-body"></div>
      <div class="float-resize" title="调整大小"></div>`;

    const body = wrap.querySelector<HTMLElement>(".pane-body")!;
    const instance = def.create();
    body.appendChild(instance.el);

    const head = wrap.querySelector<HTMLElement>(".pane-head")!;
    const mounted: Mounted = {
      def,
      wrap,
      head,
      body,
      badge: wrap.querySelector<HTMLElement>(".pane-badge")!,
      actions: wrap.querySelector<HTMLElement>(".pane-actions")!,
      chevron: wrap.querySelector<HTMLElement>("[data-act='collapse']")!,
      instance,
      dock: null,
      shown: false,
    };
    this.mounted.set(def.key, mounted);

    head.querySelector<HTMLElement>('[data-act="hide"]')!.addEventListener("click", () => {
      togglePane(def.key);
    });

    head.querySelector<HTMLElement>('[data-act="collapse"]')!.addEventListener("click", () => {
      toggleCollapsed(def.key);
    });

    head.querySelector<HTMLElement>('[data-act="dock"]')!.addEventListener("click", (event) => {
      this.openDockMenu(def.key, event.currentTarget as HTMLElement);
    });

    // 点击标题条空白处折叠 / 展开（仅侧栏、且同区有多个窗格时）
    head.addEventListener("click", (event) => {
      if (this.suppressClick) return;
      const target = event.target as HTMLElement;
      if (target.closest("button, input")) return;
      const pref = getPrefs().panes[def.key];
      if (pref.dock !== "left" && pref.dock !== "right") return;
      if (visiblePanesIn(pref.dock).length < 2) return;
      toggleCollapsed(def.key);
    });

    // 标题条按下 → 可能是拖拽（换停靠位 / 调顺序 / 拖成浮动窗格）
    head.addEventListener("pointerdown", (event) => {
      if ((event.target as HTMLElement).closest("button, input")) return;
      this.beginDrag(def.key, head, event);
    });

    // 浮动窗格：点击置顶
    wrap.addEventListener("pointerdown", () => {
      if (getPrefs().panes[def.key].dock === "float") {
        wrap.style.zIndex = String(++this.zTop);
      }
    });

    // 浮动窗格右下角缩放
    wrap.querySelector<HTMLElement>(".float-resize")!.addEventListener("pointerdown", (event) => {
      const pref = getPrefs().panes[def.key];
      if (pref.dock !== "float" || !pref.rect) return;
      event.preventDefault();
      event.stopPropagation();
      this.beginResize(def.key, event);
    });

    return mounted;
  }

  /* -------------------------------------------------- 停靠位菜单（悬浮直接点选） */

  private openDockMenu(key: PaneKey, anchor: HTMLElement): void {
    const current = getPrefs().panes[key].dock;
    const def = this.mounted.get(key)?.def;
    const options: Array<{ dock: Dock; label: string; hint: string; icon: string }> = [
      { dock: "left", label: "停靠左侧", hint: "侧栏手风琴列", icon: "dockLeft" },
      { dock: "right", label: "停靠右侧", hint: "侧栏手风琴列", icon: "dockRight" },
      { dock: "bottom", label: "底部标签", hint: "与其他窗格共用一行", icon: "dockBottom" },
      { dock: "float", label: "浮动窗格", hint: "自由拖放定位", icon: "float" },
    ];

    const menu = document.createElement("div");
    menu.className = "menu";
    menu.innerHTML = `
      <div class="menu-head">停靠位置 · ${def?.title ?? ""}</div>
      ${options
        .map(
          (option) => `
        <button type="button" class="menu-option dock-option${option.dock === current ? " active" : ""}" data-dock="${option.dock}">
          <span class="dock-option-icon">${icon(option.icon, 15)}</span>
          <span class="menu-option-text"><b>${option.label}</b><small>${option.hint}</small></span>
          <span class="theme-check">${option.dock === current ? icon("check", 13) : ""}</span>
        </button>`,
        )
        .join("")}`;

    popover(anchor, menu, { align: "left", width: 236 });
    menu.querySelectorAll<HTMLElement>("[data-dock]").forEach((button) => {
      button.addEventListener("click", () => {
        const dock = button.dataset.dock as Dock;
        closePopover();
        if (dock === current) return;
        setDock(key, dock, dock === "float" ? this.floatRectNear(anchor) : undefined);
      });
    });
  }

  /* -------------------------------------------------- 渲染 */

  /**
   * 侧栏里多个窗格同时展开时的高度分配。
   *
   * - 用户拖动分隔条调过高度的窗格沿用记忆值；
   * - 没记忆值的窗格均分「剩余空间」，所以首次同时展开是对半；
   * - 空间不够时整体按比例压缩，但不低于 PANE_MIN_H。
   *
   * 返回的是 flex-grow 权重（px 量级），比例即实际高度比例。
   */
  private layoutHeights(list: PaneKey[], dockHeight: number): Map<PaneKey, number> {
    const prefs = getPrefs();
    const result = new Map<PaneKey, number>();
    const expanded = list.filter((key) => !prefs.panes[key].collapsed);
    if (!expanded.length) return result;

    const capacity = Math.max(expanded.length * PANE_MIN_H, dockHeight - list.length * PANE_HEAD_H);
    const stored = expanded.filter((key) => typeof prefs.panes[key].height === "number");
    const fresh = expanded.filter((key) => typeof prefs.panes[key].height !== "number");
    const storedSum = stored.reduce((sum, key) => sum + (prefs.panes[key].height as number), 0);

    const share = fresh.length
      ? Math.max(PANE_MIN_H, (capacity - Math.min(storedSum, capacity - fresh.length * PANE_MIN_H)) / fresh.length)
      : 0;

    let values = expanded.map((key) => prefs.panes[key].height ?? share);
    const total = values.reduce((sum, value) => sum + value, 0);
    if (total > capacity) {
      const scale = capacity / total;
      values = values.map((value) => Math.max(PANE_MIN_H, value * scale));
    }
    expanded.forEach((key, index) => result.set(key, Math.round(values[index])));
    return result;
  }

  render(): void {
    const prefs = getPrefs();

    for (const def of this.defs) {
      this.ensure(def);
    }

    // 侧栏：按 order 依次挂载；折叠的只留标题条，展开的按「记忆高度 + 均分剩余」分配
    for (const area of SIDE_AREAS) {
      const dockEl = this.docks[area];
      const list = visiblePanesIn(area);
      const grows = this.layoutHeights(list, dockEl.clientHeight || prefs.docks[area]);

      for (const key of list) {
        const mounted = this.mounted.get(key)!;
        const pref = prefs.panes[key];
        if (mounted.dock !== area) {
          dockEl.appendChild(mounted.wrap);
          mounted.dock = area;
        }
        this.setPlacement(mounted, "side");
        const collapsed = pref.collapsed;
        mounted.wrap.classList.toggle("collapsed", collapsed);
        mounted.wrap.hidden = false;
        // 折叠时清掉内联 grow，让 .pane.collapsed 的 flex:0 0 34px 生效
        mounted.wrap.style.flexGrow = collapsed ? "" : String(grows.get(key) ?? 1);
        this.syncChevron(mounted, collapsed);
        this.notifyVisibility(mounted, true);
      }
      this.docks[area].classList.toggle("multi", list.length > 1);
      // 顺序可能变了（拖拽排序）：只在 DOM 与实际顺序不一致时重排，避免无谓搬动
      this.orderChildren(dockEl, list);
      this.renderPaneResizers(dockEl, list);
    }

    // 底部：两个以上 → 标签条；单个 → 经典「标题 + 内容」
    const bottomList = visiblePanesIn("bottom");
    const hasTabs = bottomList.length >= 2;
    let active: PaneKey | null = null;
    if (bottomList.length) {
      active = bottomList.includes(prefs.bottomTab as PaneKey)
        ? (prefs.bottomTab as PaneKey)
        : bottomList[0];
    }

    this.docks.bottom.classList.toggle("has-tabs", hasTabs);
    this.bottomStrip.hidden = !hasTabs;

    for (const key of bottomList) {
      const mounted = this.mounted.get(key)!;
      if (mounted.dock !== "bottom") {
        this.bottomBodyEl.appendChild(mounted.wrap);
        mounted.dock = "bottom";
      }
      this.setPlacement(mounted, "bottom");
      mounted.wrap.classList.remove("collapsed");
      mounted.wrap.hidden = hasTabs && key !== active;
      this.syncChevron(mounted, false);
      // 标签模式下非活动标签只是被盖住，数据订阅还在跑，不再反复 onShow/onHide
      this.notifyVisibility(mounted, true);
    }
    this.renderBottomTabs(bottomList, active, hasTabs);

    // 浮动窗格
    for (const key of visiblePanesIn("float")) {
      const mounted = this.mounted.get(key)!;
      if (mounted.dock !== "float") {
        this.floatLayer.appendChild(mounted.wrap);
        mounted.dock = "float";
      }
      this.setPlacement(mounted, "float");
      mounted.wrap.classList.remove("collapsed");
      mounted.wrap.hidden = false;
      this.syncChevron(mounted, false);

      // render 只读状态：越界/缺失的矩形由 clampFloats() 在状态层修正。
      // 这里若顺手 setFloatRect 会 emit 回来，形成 render → emit → render 的自递归
      const rect = this.clampFloatRect(prefs.panes[key].rect ?? this.defaultFloatRect());
      mounted.wrap.style.left = `${rect.x}px`;
      mounted.wrap.style.top = `${rect.y}px`;
      mounted.wrap.style.width = `${rect.w}px`;
      mounted.wrap.style.height = `${rect.h}px`;
      this.notifyVisibility(mounted, true);
    }

    // 完全隐藏的窗格：留在原位但盖住（保留 DOM 与订阅）
    for (const def of this.defs) {
      const mounted = this.mounted.get(def.key)!;
      if (!prefs.panes[def.key].visible) {
        mounted.wrap.hidden = true;
        this.notifyVisibility(mounted, false);
      }
    }

    // 停靠区尺寸与空状态
    for (const area of AREAS) {
      const open = visiblePanesIn(area).length > 0;
      const dockEl = this.docks[area];
      dockEl.classList.toggle("is-empty", !open);
      this.splitters[area].hidden = !open;
      if (open) {
        if (area === "bottom") dockEl.style.height = `${prefs.docks.bottom}px`;
        else dockEl.style.width = `${prefs.docks[area]}px`;
      } else {
        dockEl.style.height = "";
        dockEl.style.width = "";
      }
    }

    this.refreshHeads();
  }

  /** 让停靠区里 .pane 的 DOM 顺序与状态里的 order 一致 */
  private orderChildren(dockEl: HTMLElement, keys: PaneKey[]): void {
    const current = Array.from(dockEl.children)
      .filter((node): node is HTMLElement => node instanceof HTMLElement && node.classList.contains("pane"))
      .map((node) => node.dataset.pane);
    if (current.length === keys.length && current.every((key, index) => key === keys[index])) return;
    for (const key of keys) dockEl.appendChild(this.mounted.get(key)!.wrap);
  }

  /**
   * 在相邻的两个展开窗格之间放一条可拖动的高度分隔条。
   * 多个窗格可以同时展开；拖动分隔条只改这两个窗格的高度权重，结束时写回状态。
   */
  private renderPaneResizers(dockEl: HTMLElement, list: PaneKey[]): void {
    for (const node of Array.from(dockEl.querySelectorAll(".pane-resizer"))) node.remove();
    const collapsed = new Set(list.filter((key) => getPrefs().panes[key].collapsed));
    let upper: PaneKey | null = null;
    for (const key of list) {
      if (collapsed.has(key)) continue;
      if (upper) {
        const handle = document.createElement("div");
        handle.className = "pane-resizer";
        handle.title = "拖动调整上下窗格高度";
        this.bindPaneResize(handle, upper, key);
        dockEl.insertBefore(handle, this.mounted.get(key)!.wrap);
      }
      upper = key;
    }
  }

  private bindPaneResize(handle: HTMLElement, upper: PaneKey, lower: PaneKey): void {
    handle.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      const upperEl = this.mounted.get(upper)!.wrap;
      const lowerEl = this.mounted.get(lower)!.wrap;
      const dockEl = handle.parentElement;
      const startY = event.clientY;
      const upperH = upperEl.getBoundingClientRect().height;
      const lowerH = lowerEl.getBoundingClientRect().height;
      try {
        handle.setPointerCapture(event.pointerId);
      } catch {
        /* 指针捕获不可用时靠元素监听也能拖 */
      }
      // 拖动期间关掉高度动画，否则会跟手迟滞
      document.body.classList.add("resizing-row", "resizing-panes");

      let nextUpper = upperH;
      let nextLower = lowerH;
      let lastDelta = 0;
      const apply = (delta: number) => {
        const clamped = Math.max(PANE_MIN_H - upperH, Math.min(lowerH - PANE_MIN_H, delta));
        // 撞到上下限后指针继续移动，提示里的数字不该跟着虚涨
        lastDelta = clamped;
        nextUpper = upperH + clamped;
        nextLower = lowerH - clamped;
        upperEl.style.flexGrow = String(Math.round(nextUpper));
        lowerEl.style.flexGrow = String(Math.round(nextLower));
        if (dockEl) this.showPaneHeightHint(dockEl, lowerEl, lastDelta, nextLower);
      };

      // 布局可能要下一帧才落定（flex 重排 + 过渡），所以拖拽期间用 rAF 让提示条一直贴着分割线，
      // 松手立刻停
      let raf = 0;
      const track = () => {
        if (!this.heightHint) raf = 0;
        if (!raf) return;
        this.positionPaneHeightHint();
        raf = window.requestAnimationFrame(track);
      };

      const onMove = (move: PointerEvent) => {
        apply(move.clientY - startY);
        if (!raf && this.heightHint) raf = window.requestAnimationFrame(track);
      };
      // 指针在窗口外抬起 / 失焦时也要收干净，不然提示条会一直挂在屏上
      const onAbort = () => onUp();
      const onUp = () => {
        handle.removeEventListener("pointermove", onMove);
        handle.removeEventListener("pointerup", onUp);
        handle.removeEventListener("pointercancel", onUp);
        window.removeEventListener("pointerup", onAbort, true);
        window.removeEventListener("pointercancel", onAbort, true);
        window.removeEventListener("blur", onAbort);
        if (raf) {
          window.cancelAnimationFrame(raf);
          raf = 0;
        }
        document.body.classList.remove("resizing-row", "resizing-panes");
        this.hidePaneHeightHint();
        setPaneHeight(upper, nextUpper);
        setPaneHeight(lower, nextLower, true);
      };

      handle.addEventListener("pointermove", onMove);
      handle.addEventListener("pointerup", onUp);
      handle.addEventListener("pointercancel", onUp);
      window.addEventListener("pointerup", onAbort, true);
      window.addEventListener("pointercancel", onAbort, true);
      window.addEventListener("blur", onAbort);
    });
  }

  /**
   * 拖高度分隔条时，在**下方窗格标题条的下沿**浮一条窄提示：
   * 说明下方窗格被推往哪个方向、当前高度是多少。
   * 只在真正开始移动（delta ≠ 0）后出现，松手/取消立即移除，不遮挡上方窗格内容。
   */
  private showPaneHeightHint(
    dockEl: HTMLElement,
    lowerEl: HTMLElement,
    delta: number,
    lowerHeight: number,
  ): void {
    // 还没拉动（只是按了一下或手抖 1px）就不打扰
    if (Math.abs(delta) < 2) {
      this.hidePaneHeightHint();
      return;
    }
    // 折叠窗格里塞不下提示条，直接不显示
    if (lowerEl.getBoundingClientRect().height < PANE_HEAD_H + 24) {
      this.hidePaneHeightHint();
      return;
    }

    let hint = this.heightHint;
    if (!hint) {
      hint = document.createElement("div");
      hint.className = "pane-height-hint";
      hint.setAttribute("role", "status");
      this.heightHint = hint;
    }
    if (hint.parentElement !== dockEl) dockEl.appendChild(hint);
    this.heightHintTarget = { dockEl, lowerEl };

    const arrow = delta > 0 ? "↓" : "↑";
    hint.dataset.dir = delta > 0 ? "down" : "up";
    hint.textContent = `${arrow} 下方窗格 ${Math.round(lowerHeight)}px`;
    hint.title = delta > 0 ? "正在向下推，下方窗格变矮" : "正在向上提，下方窗格变高";
    hint.classList.add("is-on");
    this.positionPaneHeightHint();
  }

  /** 把提示条贴到「下方窗格标题条下沿 + 4」；用 rect 差值，不受边框/外边距影响 */
  private positionPaneHeightHint(): void {
    const hint = this.heightHint;
    const target = this.heightHintTarget;
    if (!hint || !target) return;
    const dockRect = target.dockEl.getBoundingClientRect();
    const lowerRect = target.lowerEl.getBoundingClientRect();
    const top = lowerRect.top - dockRect.top + target.dockEl.scrollTop + PANE_HEAD_H + 4;
    hint.style.top = `${Math.round(top)}px`;
  }

  private hidePaneHeightHint(): void {
    const hint = this.heightHint;
    if (!hint) return;
    this.heightHint = null;
    this.heightHintTarget = null;
    hint.classList.remove("is-on");
    // 淡出后再摘掉；直接 remove 会让过渡来不及播
    window.setTimeout(() => hint.remove(), 140);
  }

  private setPlacement(mounted: Mounted, placement: "side" | "bottom" | "float"): void {
    mounted.wrap.classList.toggle("in-side", placement === "side");
    mounted.wrap.classList.toggle("in-bottom", placement === "bottom");
    mounted.wrap.classList.toggle("in-float", placement === "float");
  }

  private syncChevron(mounted: Mounted, collapsed: boolean): void {
    mounted.chevron.innerHTML = icon(collapsed ? "right" : "down", 12);
  }

  private notifyVisibility(mounted: Mounted, visible: boolean): void {
    if (visible === mounted.shown) return;
    mounted.shown = visible;
    if (visible) mounted.instance.onShow?.();
    else mounted.instance.onHide?.();
  }

  /* -------------------------------------------------- 底部标签条 */

  private bindBottomStrip(): void {
    this.bottomTabsEl.addEventListener("click", (event) => {
      if (this.suppressClick) return;
      const target = event.target as HTMLElement;
      const tab = target.closest<HTMLElement>("[data-tab-key]");
      if (!tab?.dataset.tabKey) return;
      const key = tab.dataset.tabKey as PaneKey;
      if (target.closest("[data-tab-close]")) {
        togglePane(key);
        return;
      }
      setBottomTab(key);
    });

    this.bottomTabsEl.addEventListener("auxclick", (event) => {
      if (event.button !== 1) return;
      const tab = (event.target as HTMLElement).closest<HTMLElement>("[data-tab-key]");
      if (tab?.dataset.tabKey) togglePane(tab.dataset.tabKey as PaneKey);
    });

    // 拖动底部标签：换顺序 / 拖出成侧栏或浮动窗格
    this.bottomTabsEl.addEventListener("pointerdown", (event) => {
      if ((event.target as HTMLElement).closest("button")) return;
      const tab = (event.target as HTMLElement).closest<HTMLElement>("[data-tab-key]");
      if (!tab?.dataset.tabKey) return;
      this.beginDrag(tab.dataset.tabKey as PaneKey, tab, event);
    });

    this.bottomStrip.querySelector<HTMLElement>('[data-strip-act="hide"]')!.addEventListener("click", () => {
      const active = getPrefs().bottomTab;
      if (active) togglePane(active);
    });

    this.bottomStrip.querySelector<HTMLElement>('[data-strip-act="move"]')!.addEventListener("click", (event) => {
      const active = getPrefs().bottomTab;
      if (active) this.openDockMenu(active, event.currentTarget as HTMLElement);
    });
  }

  private renderBottomTabs(list: PaneKey[], active: PaneKey | null, hasTabs: boolean): void {
    if (!hasTabs) {
      this.bottomTabsEl.innerHTML = "";
      this.restoreActions(null);
      return;
    }

    this.bottomTabsEl.innerHTML = list
      .map((key) => {
        const mounted = this.mounted.get(key)!;
        const count = mounted.instance.badge?.() ?? "";
        return `
        <div class="bottom-tab${key === active ? " active" : ""}" data-tab-key="${key}" role="tab" title="${mounted.def.title}">
          <span class="bottom-tab-icon">${icon(mounted.def.icon, 12)}</span>
          <span class="bottom-tab-title">${mounted.def.title}</span>
          ${count ? `<span class="bottom-tab-count">${count}</span>` : ""}
          <button class="tab-close" data-tab-close title="隐藏窗格">${icon("close", 11)}</button>
        </div>`;
      })
      .join("");

    // 活动标签的动作按钮（清空 / 新增等）挂到标签条右端，窗格头自身被隐藏
    if (active) {
      const activeMounted = this.mounted.get(active)!;
      if (activeMounted.actions.parentElement !== this.bottomActionsEl) {
        this.bottomActionsEl.appendChild(activeMounted.actions);
      }
      for (const key of list) {
        if (key === active) continue;
        this.restoreActions(this.mounted.get(key)!);
      }
    }
  }

  /** 把动作按钮放回窗格头（切走标签或离开标签模式时） */
  private restoreActions(mounted: Mounted | null): void {
    const targets = mounted ? [mounted] : [...this.mounted.values()];
    for (const item of targets) {
      if (item.actions.parentElement === this.bottomActionsEl) {
        item.head.insertBefore(item.actions, item.head.querySelector('[data-act="dock"]')!);
      }
    }
  }

  /* -------------------------------------------------- 拖拽（换位 / 排序 / 浮动） */

  private beginDrag(key: PaneKey, source: HTMLElement, event: PointerEvent): void {
    if (this.drag || event.button !== 0) return;
    const mounted = this.mounted.get(key);
    if (!mounted) return;
    event.preventDefault();

    const drag: DragState = {
      key,
      source,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      moved: false,
      ghost: this.createGhost(mounted),
      ghostW: 0,
      ghostH: 0,
      drop: null,
    };
    this.drag = drag;
    try {
      source.setPointerCapture(event.pointerId);
    } catch {
      /* 指针捕获不可用时也能靠元素上的监听完成拖拽 */
    }

    const onMove = (move: PointerEvent) => this.handleDragMove(move);
    const onUp = (up: PointerEvent) => {
      source.removeEventListener("pointermove", onMove);
      source.removeEventListener("pointerup", onUp);
      source.removeEventListener("pointercancel", onUp);
      this.finishDrag(up);
    };
    source.addEventListener("pointermove", onMove);
    source.addEventListener("pointerup", onUp);
    source.addEventListener("pointercancel", onUp);
  }

  /**
   * 兜底：指针捕获失败、指针在窗口外抬起、窗口失焦时也要把拖拽状态收干净。
   * 否则幽灵卡片和提示会滞留在屏幕上。
   */
  private bindDragGuards(): void {
    const abort = (event: Event) => {
      if (!this.drag) return;
      this.finishDrag(event instanceof PointerEvent ? event : undefined);
    };
    window.addEventListener("pointerup", abort, true);
    window.addEventListener("pointercancel", abort, true);
    window.addEventListener("blur", abort);
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) abort(new Event("hide"));
    });
  }

  private createGhost(mounted: Mounted): HTMLElement {
    const ghost = document.createElement("div");
    ghost.className = "drag-ghost";
    ghost.innerHTML = `<span class="pane-icon">${icon(mounted.def.icon, 13)}</span><span>${mounted.def.title}</span>`;
    ghost.style.display = "none";
    document.body.appendChild(ghost);
    return ghost;
  }

  private handleDragMove(move: PointerEvent): void {
    const drag = this.drag;
    if (!drag || move.pointerId !== drag.pointerId) return;

    if (!drag.moved) {
      const dist = Math.hypot(move.clientX - drag.startX, move.clientY - drag.startY);
      if (dist < DRAG_THRESHOLD) return;
      drag.moved = true;
      document.body.classList.add("pane-dragging");
      drag.source.classList.add("drag-source");
      // 先显示才能量到真实尺寸；宽度一次量好缓存，之后每帧只改坐标
      drag.ghost.style.display = "flex";
      drag.ghost.dataset.side = "right";
      drag.ghostW = drag.ghost.offsetWidth;
      drag.ghostH = drag.ghost.offsetHeight;
      // 一旦真的开始拖，就把所有可放置区域用虚线标出来
      this.beginDropVisuals();
    }

    this.placeGhost(drag, move.clientX, move.clientY);

    drag.drop = this.hitTest(move.clientX, move.clientY);
    this.updateDropFeedback(drag.drop);
  }

  /**
   * 漂浮标题贴指针放：默认在指针右下，右侧空间不够时翻到指针左边，
   * 下方空间不够时翻到指针上方。尺寸始终按量好的完整宽高使用，
   * 不靠 max-width / 换行去"挤"进窗口，所以靠边也不会被压窄。
   */
  private placeGhost(drag: DragState, x: number, y: number): void {
    const OFFSET_X = 14;
    const OFFSET_Y = 16;
    const EDGE = 8;
    const w = drag.ghostW || drag.ghost.offsetWidth;
    const h = drag.ghostH || drag.ghost.offsetHeight;

    let left = x + OFFSET_X;
    let side = "right";
    if (left + w > window.innerWidth - EDGE) {
      // 右边放不下：向左展开（箭头也翻到右侧指向指针）
      left = x - OFFSET_X - w;
      side = "left";
    }
    // 窗口窄到两边都放不下时贴左边，仍然保持完整宽度
    if (left < EDGE) left = EDGE;

    let top = y + OFFSET_Y;
    if (top + h > window.innerHeight - EDGE) top = y - OFFSET_Y - h;
    if (top < EDGE) top = EDGE;

    if (drag.ghost.dataset.side !== side) drag.ghost.dataset.side = side;
    drag.ghost.style.left = `${Math.round(left)}px`;
    drag.ghost.style.top = `${Math.round(top)}px`;
  }
  /** 落点检测：先看实体停靠区，再看屏幕边缘热区（空停靠位也能命中），否则是浮动 */
  private hitTest(x: number, y: number): DropTarget {
    const bodyRect = this.host.getBoundingClientRect();

    for (const area of AREAS) {
      const dockEl = this.docks[area];
      if (dockEl.classList.contains("is-empty")) continue;
      const rect = dockEl.getBoundingClientRect();
      const pad = 8;
      if (x >= rect.left - pad && x <= rect.right + pad && y >= rect.top - pad && y <= rect.bottom + pad) {
        if (area === "bottom") return { dock: "bottom", index: this.bottomInsertIndex(x) };
        return { dock: area, index: this.sideInsertIndex(area, y) };
      }
    }

    // 空停靠位只能靠边缘热区命中：右侧放宽一些，拖到窗口右边就容易落到侧栏
    if (x <= bodyRect.left + EDGE_HOT) return { dock: "left", index: null };
    if (x >= bodyRect.right - EDGE_HOT_RIGHT) return { dock: "right", index: null };
    if (y >= bodyRect.bottom - EDGE_HOT) return { dock: "bottom", index: null };

    return { dock: "float", index: null, rect: this.floatRectAt(x, y, bodyRect) };
  }

  /**
   * 侧栏内按 Y 计算插入序号（拖拽中的窗格自身不参与）。
   *
   * 判断线不是窗格中线，而是**标题条的下沿**：指针落在某个窗格的标题条上 =
   * 插到它前面，落到标题下方 = 插到它后面。这样把上面的窗格换到下面，
   * 只要拖到下窗格标题下面一点就够了，不用一路拖到侧栏底部。
   * 折叠的窗格只有 34px，整条都是标题，所以「落在条上」= 插到它前面，越过即插到后面。
   */
  private sideInsertIndex(area: Area, y: number): number {
    const dragKey = this.drag?.key;
    const list = visiblePanesIn(area).filter((key) => key !== dragKey);
    let index = 0;
    for (const key of list) {
      const rect = this.mounted.get(key)!.wrap.getBoundingClientRect();
      const titleBottom = rect.top + Math.min(rect.height, PANE_HEAD_H);
      if (y < titleBottom) break;
      index++;
    }
    return index;
  }

  /** 底部标签条按 X 计算插入序号；标签条不可见时追加 */
  private bottomInsertIndex(x: number): number | null {
    const dragKey = this.drag?.key;
    const list = visiblePanesIn("bottom").filter((key) => key !== dragKey);
    if (this.bottomStrip.hidden) return null;
    let index = 0;
    for (const key of list) {
      const tab = this.bottomTabsEl.querySelector<HTMLElement>(`[data-tab-key="${key}"]`);
      if (!tab) break;
      const rect = tab.getBoundingClientRect();
      if (x < rect.left + rect.width / 2) break;
      index++;
    }
    return index;
  }

  /* -------------------------------------------------- 拖拽落点反馈 */

  /**
   * 拖拽正式开始后铺一层虚线，把三个停靠区和「舞台（浮动）」都标出来：
   * 空停靠位先画一条窄边，悬停（成为落点）时再展开成松手后真正会占的尺寸。
   */
  private beginDropVisuals(): void {
    this.endDropVisuals();

    const overlay = document.createElement("div");
    overlay.className = "drop-overlay";
    this.host.appendChild(overlay);
    this.dropOverlay = overlay;

    const labels: Record<Area | "float", string> = {
      left: "停靠左侧",
      right: "停靠右侧",
      bottom: "停靠底部（标签页）",
      float: "松开 → 浮动窗格",
    };

    for (const area of [...AREAS, "float"] as Array<Area | "float">) {
      const zone = document.createElement("div");
      zone.className = `drop-zone drop-zone-${area}`;
      zone.dataset.zone = area;
      zone.dataset.label = labels[area];
      overlay.appendChild(zone);
      this.dropZones[area] = zone;
    }

    const placeholder = document.createElement("div");
    placeholder.className = "float-placeholder";
    placeholder.hidden = true;
    overlay.appendChild(placeholder);
    this.floatPlaceholder = placeholder;

    this.syncZoneGeometry();
  }

  /** 把各区域的虚线框贴到当前布局上 */
  private syncZoneGeometry(): void {
    const body = this.host.getBoundingClientRect();
    const local = (rect: DOMRect) => ({
      x: rect.left - body.left,
      y: rect.top - body.top,
      w: rect.width,
      h: rect.height,
    });

    for (const area of AREAS) {
      const zone = this.dropZones[area];
      if (!zone) continue;
      const empty = visiblePanesIn(area).length === 0;
      if (!empty) {
        zone.classList.remove("is-future");
        this.placeZone(zone, local(this.docks[area].getBoundingClientRect()));
        continue;
      }
      // 空停靠位：静止时只显示贴着窗口边缘的窄条，悬停时才展开成实际宽度
      zone.classList.add("is-future");
      this.placeZone(zone, this.futureSideRect(area, body, false));
    }

    const bottomZone = this.dropZones.bottom;
    if (bottomZone) {
      const empty = visiblePanesIn("bottom").length === 0;
      bottomZone.classList.toggle("is-future", empty);
      this.placeZone(
        bottomZone,
        empty ? this.futureBottomRect(false) : local(this.docks.bottom.getBoundingClientRect()),
      );
    }

    const floatZone = this.dropZones.float;
    if (floatZone) this.placeZone(floatZone, local(this.stage.getBoundingClientRect()));
  }

  /** 空侧栏的预期占位：静止时贴边 44px，悬停时给到松手后真正的宽度 */
  private futureSideRect(area: Area, body: DOMRect, expanded: boolean): { x: number; y: number; w: number; h: number } {
    const edge = 44;
    const wanted = Math.min(Math.max(200, getPrefs().docks[area]), body.width * 0.4);
    const width = expanded ? wanted : edge;
    const x = area === "left" ? 0 : body.width - width;
    return { x, y: 0, w: width, h: body.height };
  }

  /** 空底部区域的预期占位：静止时 40px 高，悬停时给到松手后的高度 */
  private futureBottomRect(expanded: boolean): { x: number; y: number; w: number; h: number } {
    const body = this.host.getBoundingClientRect();
    const center = this.center.getBoundingClientRect();
    const wanted = Math.max(120, getPrefs().docks.bottom);
    const height = expanded ? wanted : 40;
    return {
      x: center.left - body.left,
      y: body.height - height,
      w: center.width,
      h: height,
    };
  }

  private placeZone(zone: HTMLElement, rect: { x: number; y: number; w: number; h: number }): void {
    zone.style.left = `${Math.round(rect.x)}px`;
    zone.style.top = `${Math.round(rect.y)}px`;
    zone.style.width = `${Math.round(rect.w)}px`;
    zone.style.height = `${Math.round(rect.h)}px`;
  }

  /** 点亮某个区域：同一时刻只有一个 active，其余回到静止态 */
  private activateZone(zone: Area | "float"): void {
    for (const [key, node] of Object.entries(this.dropZones)) {
      node?.classList.toggle("is-active", key === zone);
    }
    const node = this.dropZones[zone];
    if (!node || !node.classList.contains("is-future")) return;
    // 空停靠位被命中：把虚线框展开到松手后真正会占的范围
    const body = this.host.getBoundingClientRect();
    if (zone === "left" || zone === "right") this.placeZone(node, this.futureSideRect(zone, body, true));
    else if (zone === "bottom") this.placeZone(node, this.futureBottomRect(true));
  }

  private updateDropFeedback(drop: DropTarget | null): void {
    const drag = this.drag;
    if (!drag) return;

    for (const node of Object.values(this.dropZones)) node?.classList.remove("is-active");
    this.hideDropLine();
    if (this.floatPlaceholder) this.floatPlaceholder.hidden = true;

    if (!drop) {
      drag.ghost.style.display = "none";
      return;
    }

    const isFloatSource = getPrefs().panes[drag.key].dock === "float";

    if (drop.dock === "left" || drop.dock === "right") {
      drag.ghost.style.display = "flex";
      this.activateZone(drop.dock);
      this.showSideDropLine(drop.dock, drop.index);
      return;
    }
    if (drop.dock === "bottom") {
      drag.ghost.style.display = "flex";
      this.activateZone("bottom");
      this.showBottomDropLine(drop.index);
      return;
    }

    // 浮动：高亮舞台，并把「松手后窗口会长在哪、多大」用固定占位框画出来
    this.activateZone("float");
    if (drop.rect) {
      this.showFloatPlaceholder(drop.rect);
      if (isFloatSource) {
        // 本来就是浮动的：窗口本体跟手，不再重复画幽灵卡片
        drag.ghost.style.display = "none";
        const mounted = this.mounted.get(drag.key)!;
        mounted.wrap.style.left = `${drop.rect.x}px`;
        mounted.wrap.style.top = `${drop.rect.y}px`;
        return;
      }
    }
    drag.ghost.style.display = "flex";
  }

  private showFloatPlaceholder(rect: FloatRect): void {
    const box = this.floatPlaceholder;
    if (!box) return;
    box.hidden = false;
    box.style.left = `${rect.x}px`;
    box.style.top = `${rect.y}px`;
    box.style.width = `${rect.w}px`;
    box.style.height = `${rect.h}px`;
  }

  private showSideDropLine(area: Area, index: number | null): void {
    const dragKey = this.drag?.key;
    const dockEl = this.docks[area];
    const list = visiblePanesIn(area).filter((key) => key !== dragKey);

    const line = this.dropLine ?? (this.dropLine = document.createElement("div"));
    line.className = "drop-line";
    dockEl.appendChild(line);

    const dockRect = dockEl.getBoundingClientRect();
    let y: number;
    if (!list.length || index === 0) {
      y = 3;
    } else if (index === null || index >= list.length) {
      const last = this.mounted.get(list[list.length - 1])!.wrap.getBoundingClientRect();
      y = last.bottom - dockRect.top - 1;
    } else {
      const next = this.mounted.get(list[index])!.wrap.getBoundingClientRect();
      y = next.top - dockRect.top - 1;
    }
    // 落在末尾时插入线正好压在侧栏底边，会被裁掉一半；夹一下保证整条可见
    line.style.top = `${Math.max(2, Math.min(y, dockRect.height - 4))}px`;
  }

  /** 底部标签条的插入位：单窗格（没有标签条）时不画 */
  private showBottomDropLine(index: number | null): void {
    if (this.bottomStrip.hidden) return;
    const dragKey = this.drag?.key;
    const list = visiblePanesIn("bottom").filter((key) => key !== dragKey);
    if (!list.length) return;

    const line = this.dropLine ?? (this.dropLine = document.createElement("div"));
    line.className = "drop-line drop-line-v";
    this.bottomTabsEl.appendChild(line);

    const stripRect = this.bottomTabsEl.getBoundingClientRect();
    let x: number;
    if (index === null || index >= list.length) {
      const last = this.bottomTabsEl.querySelector<HTMLElement>(`[data-tab-key="${list[list.length - 1]}"]`);
      x = last ? last.getBoundingClientRect().right - stripRect.left - 1 : 0;
    } else {
      const next = this.bottomTabsEl.querySelector<HTMLElement>(`[data-tab-key="${list[index]}"]`);
      x = next ? next.getBoundingClientRect().left - stripRect.left - 1 : 0;
    }
    line.style.left = `${Math.max(0, x)}px`;
  }

  private hideDropLine(): void {
    this.dropLine?.remove();
  }

  /** 收掉所有拖拽期的临时元素与类名（松手、取消、失焦都走这里） */
  private endDropVisuals(): void {
    this.dropOverlay?.remove();
    this.dropOverlay = null;
    this.dropZones = {};
    this.floatPlaceholder = null;
    this.hideDropLine();
  }

  private finishDrag(event?: PointerEvent): void {
    const drag = this.drag;
    if (!drag) return;

    // 落点必须在清空 this.drag **之前** 算：插入序号要排除被拖的窗格自己，
    // 否则指针在「下窗格标题下方」时会多算一位，换序方向正好相反。
    const drop = event ? this.hitTest(event.clientX, event.clientY) : drag.drop;
    this.drag = null;

    if (drag.moved) {
      // 拖拽后浏览器还会补发 click，吞掉它避免误折叠 / 误切标签
      this.suppressClick = true;
      window.setTimeout(() => {
        this.suppressClick = false;
      }, 0);

      if (drop) {
        const current = getPrefs().panes[drag.key];
        if (drop.dock === "float" && current.dock === "float") {
          // 浮动窗格挪位置
          if (drop.rect) setFloatRect(drag.key, drop.rect, true);
        } else if (drop.dock === "float") {
          movePane(drag.key, "float", null, drop.rect);
        } else if (drop.dock !== current.dock) {
          movePane(drag.key, drop.dock, drop.index, undefined);
        } else {
          // 同区内调整顺序。插入序号是「在去掉自己之后的列表里插到第几位」，
          // 所以只有 target === currentInsert 才是原地不动；
          // 早先多排除了一个 currentInsert + 1，导致「把上面的窗格拖到下面去」被误判成没变化。
          const full = visiblePanesIn(drop.dock);
          const position = full.indexOf(drag.key);
          if (position >= 0) {
            const others = full.filter((key) => key !== drag.key);
            const currentInsert = full.slice(0, position).filter((key) => key !== drag.key).length;
            const target = drop.index === null ? others.length : drop.index;
            if (target !== currentInsert) movePane(drag.key, drop.dock, target, undefined);
          }
        }
      }
    }

    drag.ghost.remove();
    drag.source.classList.remove("drag-source");
    document.body.classList.remove("pane-dragging");
    this.endDropVisuals();
  }

  /* -------------------------------------------------- 浮动窗格 */

  /** 浮动窗格的默认落点：窗口正中偏右下一点，避开居中弹窗的位置 */
  private defaultFloatRect(): FloatRect {
    const hostRect = this.host.getBoundingClientRect();
    return {
      x: Math.round(hostRect.width / 2 - FLOAT_DEFAULT.w / 2 + 40),
      y: Math.round(hostRect.height / 2 - FLOAT_DEFAULT.h / 2),
      w: FLOAT_DEFAULT.w,
      h: FLOAT_DEFAULT.h,
    };
  }

  /**
   * 修正浮动窗格矩形：缺失的补默认位，跑到视口外的拉回来。
   *
   * 单独成一个方法（而不是塞进 render）有两个原因：
   *   1. render 只读状态，写状态+emit 放在这里，避免自递归；
   *   2. 「窗口变小把窗格拉回来」这件事只在启动和 resize 时发生一次，
   *      不必每帧渲染都算。
   */
  clampFloats(): void {
    const state = getPrefs();
    for (const key of visiblePanesIn("float", state)) {
      const rect = state.panes[key].rect;
      if (!rect) {
        setFloatRect(key, this.clampFloatRect(this.defaultFloatRect()));
        continue;
      }
      const clamped = this.clampFloatRect(rect);
      if (
        clamped.x !== rect.x ||
        clamped.y !== rect.y ||
        clamped.w !== rect.w ||
        clamped.h !== rect.h
      ) {
        setFloatRect(key, clamped);
      }
    }
  }

  private clampFloatRect(rect: FloatRect): FloatRect {
    const hostRect = this.host.getBoundingClientRect();
    const w = Math.max(FLOAT_MIN.w, Math.min(rect.w, hostRect.width - 16));
    const h = Math.max(FLOAT_MIN.h, Math.min(rect.h, hostRect.height - 16));
    const x = Math.max(4, Math.min(rect.x, hostRect.width - w - 4));
    const y = Math.max(4, Math.min(rect.y, hostRect.height - h - 4));
    return { x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(h) };
  }

  /** 以指针附近为左上角的浮动矩形（已在浮动的窗格保留原尺寸与抓取偏移） */
  private floatRectAt(clientX: number, clientY: number, bodyRect: DOMRect): FloatRect {
    const drag = this.drag;
    const current = drag ? getPrefs().panes[drag.key] : undefined;
    if (drag && current?.dock === "float" && current.rect) {
      const grabX = drag.startX - bodyRect.left - current.rect.x;
      const grabY = drag.startY - bodyRect.top - current.rect.y;
      return this.clampFloatRect({
        x: clientX - bodyRect.left - grabX,
        y: clientY - bodyRect.top - grabY,
        w: current.rect.w,
        h: current.rect.h,
      });
    }
    return this.clampFloatRect({
      x: clientX - bodyRect.left - 12,
      y: clientY - bodyRect.top - 14,
      w: FLOAT_DEFAULT.w,
      h: FLOAT_DEFAULT.h,
    });
  }

  /** 停靠菜单里「浮起来」时给一个贴近按钮的默认位 */
  private floatRectNear(anchor: HTMLElement): FloatRect {
    const bodyRect = this.host.getBoundingClientRect();
    const rect = anchor.getBoundingClientRect();
    return this.clampFloatRect({
      x: rect.left - bodyRect.left,
      y: Math.max(4, rect.bottom - bodyRect.top + 6),
      w: FLOAT_DEFAULT.w,
      h: FLOAT_DEFAULT.h,
    });
  }

  private beginResize(key: PaneKey, event: PointerEvent): void {
    const mounted = this.mounted.get(key)!;
    const rect = getPrefs().panes[key].rect!;
    const startX = event.clientX;
    const startY = event.clientY;
    const handle = event.currentTarget as HTMLElement;
    try {
      handle.setPointerCapture(event.pointerId);
    } catch {
      /* 同上 */
    }

    const onMove = (move: PointerEvent) => {
      const next = this.clampFloatRect({
        ...rect,
        w: rect.w + (move.clientX - startX),
        h: rect.h + (move.clientY - startY),
      });
      mounted.wrap.style.width = `${next.w}px`;
      mounted.wrap.style.height = `${next.h}px`;
      setFloatRect(key, next);
    };
    const onUp = () => {
      handle.removeEventListener("pointermove", onMove);
      handle.removeEventListener("pointerup", onUp);
      handle.removeEventListener("pointercancel", onUp);
      setFloatRect(key, getPrefs().panes[key].rect!, true);
    };
    handle.addEventListener("pointermove", onMove);
    handle.addEventListener("pointerup", onUp);
    handle.addEventListener("pointercancel", onUp);
  }

  /* -------------------------------------------------- 分隔条 */

  private bindSplitter(dock: Area): void {
    const node = this.splitters[dock];
    const defaultSize = DOCK_LIMITS[dock].def;

    node.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      const rect = dock === "bottom" ? this.center.getBoundingClientRect() : this.host.getBoundingClientRect();
      try {
        node.setPointerCapture(event.pointerId);
      } catch {
        /* 同上 */
      }
      document.body.classList.add(dock === "bottom" ? "resizing-row" : "resizing-col");

      let latest = getPrefs().docks[dock];
      const apply = (size: number) => {
        latest = size;
        if (dock === "bottom") this.docks.bottom.style.height = `${size}px`;
        else this.docks[dock].style.width = `${size}px`;
      };

      const onMove = (move: PointerEvent) => {
        let size: number;
        if (dock === "left") size = move.clientX - rect.left;
        else if (dock === "right") size = rect.right - move.clientX;
        else size = rect.bottom - move.clientY;
        const maxByViewport =
          dock === "bottom" ? Math.max(DOCK_LIMITS.bottom.min, rect.height - 160) : DOCK_LIMITS[dock].max;
        size = Math.max(DOCK_LIMITS[dock].min, Math.min(maxByViewport, Math.round(size)));
        apply(size);
      };

      const onUp = () => {
        node.removeEventListener("pointermove", onMove);
        node.removeEventListener("pointerup", onUp);
        node.removeEventListener("pointercancel", onUp);
        document.body.classList.remove("resizing-row", "resizing-col");
        setDockSize(dock, latest, true);
      };

      node.addEventListener("pointermove", onMove);
      node.addEventListener("pointerup", onUp);
      node.addEventListener("pointercancel", onUp);
    });

    node.addEventListener("dblclick", () => {
      setDockSize(dock, defaultSize, true);
    });
  }

  /* -------------------------------------------------- 头部刷新 */

  private refreshPaneHead(mounted: Mounted): void {
    const badge = mounted.instance.badge?.() ?? "";
    mounted.badge.textContent = badge;
    mounted.badge.hidden = badge === "";

    const wanted = mounted.instance.actions?.() ?? [];
    const signature = wanted.map((a) => `${a.icon}:${a.title}`).join("|");
    if (mounted.actions.dataset.signature !== signature) {
      mounted.actions.dataset.signature = signature;
      mounted.actions.innerHTML = "";
      for (const action of wanted) {
        const button = document.createElement("button");
        button.className = "icon-btn";
        button.type = "button";
        button.title = action.title;
        button.innerHTML = icon(action.icon, 13);
        button.addEventListener("click", action.onClick);
        mounted.actions.appendChild(button);
      }
    }
  }

  /** 只刷新角标与动作按钮（数据变化时调用，不重排布局）。 */
  refreshHeads(): void {
    for (const mounted of this.mounted.values()) this.refreshPaneHead(mounted);
    // 底部标签上的计数角标同步
    for (const tab of this.bottomTabsEl.querySelectorAll<HTMLElement>("[data-tab-key]")) {
      const mounted = this.mounted.get(tab.dataset.tabKey as PaneKey);
      if (!mounted) continue;
      const count = mounted.instance.badge?.() ?? "";
      const slot = tab.querySelector<HTMLElement>(".bottom-tab-count");
      if (!count) {
        slot?.remove();
        continue;
      }
      if (slot) slot.textContent = count;
      else {
        const node = document.createElement("span");
        node.className = "bottom-tab-count";
        node.textContent = count;
        tab.insertBefore(node, tab.querySelector("[data-tab-close]"));
      }
    }
  }

  /** 显示某个窗格并聚焦其中第一个可聚焦元素。 */
  revealPane(key: PaneKey): void {
    const pref = getPrefs().panes[key];
    if (!pref.visible) {
      togglePane(key);
    } else if (pref.dock === "bottom") {
      setBottomTab(key);
    } else if ((pref.dock === "left" || pref.dock === "right") && pref.collapsed) {
      toggleCollapsed(key);
    }
    window.setTimeout(() => {
      const pane = this.mounted.get(key);
      pane?.wrap.querySelector<HTMLElement>("input,button")?.focus();
    }, 30);
  }

  dispose(): void {
    this.unsubscribe();
    for (const mounted of this.mounted.values()) mounted.instance.dispose?.();
    this.mounted.clear();
  }
}
