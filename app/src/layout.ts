/**
 * 窗格布局引擎。
 *
 * 结构：
 *   [图标栏 rail] [左停靠区] [中间：标签页+终端 / 下停靠区] [右停靠区]
 *
 * 三类窗格（会话 / 历史 / 常用）都可以：
 *   - 显示 / 隐藏（rail 按钮、窗格头、快捷键、布局预设）
 *   - 换停靠位（left / right / bottom，窗格头的停靠按钮循环切换）
 *   - 调整尺寸（拖拽分隔条，双击复位）
 * 窗格实例常驻内存，换停靠位只是移动 DOM 节点，不会丢滚动位置或重建列表。
 */

import {
  DOCK_LIMITS,
  getPrefs,
  onPrefsChange,
  setDock,
  setDockSize,
  togglePane,
  type Dock,
  type PaneKey,
} from "./prefs";
import { icon } from "./ui";

const DOCK_ORDER: Dock[] = ["left", "right", "bottom"];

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
  body: HTMLElement;
  badge: HTMLElement;
  actions: HTMLElement;
  instance: PaneInstance;
  dock: Dock | null;
}

export class Layout {
  readonly stage: HTMLElement;
  readonly railFooter: HTMLElement;

  private host: HTMLElement;
  private center: HTMLElement;
  private docks: Record<Dock, HTMLElement>;
  private splitters: Record<Dock, HTMLElement>;
  private railButtons = new Map<PaneKey, HTMLButtonElement>();
  private mounted = new Map<PaneKey, Mounted>();
  private defs: PaneDef[];
  private unsubscribe: () => void;

  constructor(host: HTMLElement, defs: PaneDef[]) {
    this.host = host;
    this.defs = defs;

    const rail = document.createElement("nav");
    rail.className = "rail";
    rail.innerHTML = `<div class="rail-group"></div><div class="rail-grow"></div><div class="rail-foot"></div>`;

    this.docks = {
      left: document.createElement("div"),
      right: document.createElement("div"),
      bottom: document.createElement("div"),
    };
    this.docks.left.className = "dock dock-left";
    this.docks.right.className = "dock dock-right";
    this.docks.bottom.className = "dock dock-bottom";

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

    host.append(rail, this.docks.left, this.splitters.left, this.center, this.splitters.right, this.docks.right);

    const railGroup = rail.querySelector<HTMLElement>(".rail-group")!;
    this.railFooter = rail.querySelector<HTMLElement>(".rail-foot")!;

    for (const def of defs) {
      const button = document.createElement("button");
      button.className = "rail-btn";
      button.type = "button";
      button.dataset.pane = def.key;
      button.title = `${def.title}窗格`;
      button.innerHTML = icon(def.icon, 17);
      button.addEventListener("click", () => {
        togglePane(def.key);
      });
      railGroup.appendChild(button);
      this.railButtons.set(def.key, button);
    }

    for (const dock of DOCK_ORDER) this.bindSplitter(dock);

    this.unsubscribe = onPrefsChange(() => this.render());
  }

  /** 首次挂载窗格实例（不插入 DOM，render 时决定位置）。 */
  private ensure(def: PaneDef): Mounted {
    const existing = this.mounted.get(def.key);
    if (existing) return existing;

    const wrap = document.createElement("section");
    wrap.className = "pane";
    wrap.dataset.pane = def.key;
    wrap.innerHTML = `
      <header class="pane-head">
        <span class="pane-icon">${icon(def.icon, 13)}</span>
        <span class="pane-title">${def.title}</span>
        <span class="pane-badge"></span>
        <span class="pane-grow"></span>
        <span class="pane-actions"></span>
        <button class="icon-btn" data-act="dock" title="切换停靠位置（左 / 右 / 底）">${icon("layout", 13)}</button>
        <button class="icon-btn" data-act="hide" title="隐藏窗格">${icon("close", 12)}</button>
      </header>
      <div class="pane-body"></div>`;

    const body = wrap.querySelector<HTMLElement>(".pane-body")!;
    const instance = def.create();
    body.appendChild(instance.el);

    wrap.querySelector<HTMLElement>('[data-act="hide"]')!.addEventListener("click", () => {
      togglePane(def.key);
    });
    wrap.querySelector<HTMLElement>('[data-act="dock"]')!.addEventListener("click", () => {
      const current = getPrefs().panes[def.key].dock;
      const next = DOCK_ORDER[(DOCK_ORDER.indexOf(current) + 1) % DOCK_ORDER.length];
      setDock(def.key, next);
    });

    const mounted: Mounted = {
      def,
      wrap,
      body,
      badge: wrap.querySelector<HTMLElement>(".pane-badge")!,
      actions: wrap.querySelector<HTMLElement>(".pane-actions")!,
      instance,
      dock: null,
    };
    this.mounted.set(def.key, mounted);
    return mounted;
  }

  private bindSplitter(dock: Dock): void {
    const node = this.splitters[dock];
    const defaultSize = DOCK_LIMITS[dock].def;

    node.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      const rect = dock === "bottom" ? this.center.getBoundingClientRect() : this.host.getBoundingClientRect();
      const railWidth = this.host.querySelector<HTMLElement>(".rail")?.offsetWidth ?? 0;
      node.setPointerCapture(event.pointerId);
      document.body.classList.add(dock === "bottom" ? "resizing-row" : "resizing-col");

      let latest = getPrefs().docks[dock];
      const apply = (size: number) => {
        latest = size;
        if (dock === "bottom") this.docks.bottom.style.height = `${size}px`;
        else this.docks[dock].style.width = `${size}px`;
      };

      const onMove = (move: PointerEvent) => {
        let size: number;
        if (dock === "left") size = move.clientX - rect.left - railWidth;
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

  render(): void {
    const prefs = getPrefs();

    for (const def of this.defs) {
      const mounted = this.ensure(def);
      const pref = prefs.panes[def.key];

      if (!pref.visible) {
        if (!mounted.wrap.hidden) {
          mounted.wrap.hidden = true;
          mounted.instance.onHide?.();
        }
        continue;
      }

      if (mounted.dock !== pref.dock) {
        this.docks[pref.dock].appendChild(mounted.wrap);
        mounted.dock = pref.dock;
      }
      if (mounted.wrap.hidden) mounted.wrap.hidden = false;
      this.refreshPaneHead(mounted);
      mounted.instance.onShow?.();
    }

    for (const def of this.defs) {
      const button = this.railButtons.get(def.key);
      if (!button) continue;
      button.classList.toggle("active", prefs.panes[def.key].visible);
      button.setAttribute("aria-pressed", String(prefs.panes[def.key].visible));
    }

    for (const dock of DOCK_ORDER) {
      const open = this.defs.some((def) => prefs.panes[def.key].visible && prefs.panes[def.key].dock === dock);
      const dockEl = this.docks[dock];
      dockEl.classList.toggle("is-empty", !open);
      this.splitters[dock].hidden = !open;
      if (open) {
        if (dock === "bottom") dockEl.style.height = `${prefs.docks.bottom}px`;
        else dockEl.style.width = `${prefs.docks[dock]}px`;
      } else {
        dockEl.style.height = "";
        dockEl.style.width = "";
      }
    }
  }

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
  }

  /** 显示某个窗格并聚焦其中第一个可聚焦元素。 */
  revealPane(key: PaneKey): void {
    if (!getPrefs().panes[key].visible) togglePane(key);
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
