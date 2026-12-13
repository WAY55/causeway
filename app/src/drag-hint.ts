/**
 * 跨窗口拖标签的落点提示。
 *
 * OLE 拖放处理器被关掉之后（Windows 上不关就连 `dragstart` 都不发），HTML5 拖拽
 * 只活在源窗口的 webview 里：拖到另一个 Causeway 窗口上方时，那个窗口收不到
 * `dragenter` / `dragover` / `drop` 中的任何一个，无从知道自己是落点。
 *
 * 所以只能反过来：后台记着「有一次拖拽在路上」，各窗口在拖拽期间按几百毫秒一次
 * 问后端「光标是不是压在我身上」，是就把提示亮起来。拖拽结束后立刻停表。
 */

import { api, onSessionsDrag } from "./api";

const POLL_MS = 120;
/** 源窗口异常退出（崩溃 / 被强杀）时收不到 drag:end，兜底自动收尾 */
const STALE_MS = 30_000;

export function bindDropHint(el: HTMLElement): void {
  let timer: number | null = null;
  let deadline = 0;

  const stop = () => {
    el.hidden = true;
    if (timer !== null) {
      window.clearInterval(timer);
      timer = null;
    }
    deadline = 0;
  };

  const tick = () => {
    if (deadline && performance.now() > deadline) {
      stop();
      return;
    }
    void api
      .dragOver()
      .then((over) => {
        el.hidden = !over;
      })
      .catch(() => {
        el.hidden = true;
      });
  };

  const start = () => {
    deadline = performance.now() + STALE_MS;
    if (timer !== null) return;
    timer = window.setInterval(tick, POLL_MS);
    tick();
  };

  void onSessionsDrag(({ active }) => {
    if (active) start();
    else stop();
  })
    .then((unlisten) => {
      // 页面关掉时停表；窗口销毁不影响后端（drag 标记自己会过期）
      window.addEventListener("beforeunload", () => {
        stop();
        unlisten();
      });
    })
    .catch(() => undefined);
}
