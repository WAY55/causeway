import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";

import { api, bytesToBase64, onSshClosed, onSshData, type Host } from "../api";
import { errorText, toast, type View } from "../ui";

export async function mountTerminal(root: HTMLElement, host: Host): Promise<View> {
  root.innerHTML = `<div class="term-wrap"><div id="term-host" style="height:100%"></div></div>`;
  const container = root.querySelector<HTMLDivElement>("#term-host")!;

  const term = new Terminal({
    fontFamily: 'ui-monospace, "Cascadia Code", Consolas, "Courier New", monospace',
    fontSize: 13,
    lineHeight: 1.25,
    cursorBlink: true,
    scrollback: 8000,
    theme: {
      background: "#0b0e13",
      foreground: "#dbe2ec",
      cursor: "#4f8cff",
      selectionBackground: "#2f4a72",
    },
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.open(container);
  try {
    fit.fit();
  } catch {
    /* 容器尚未完成布局时忽略 */
  }

  let disposers: Array<() => void> = [];
  let sessionId: string | null = null;

  try {
    sessionId = await api.shellOpen(host.id, term.cols, term.rows);
  } catch (error) {
    term.write(`\x1b[31m连接失败：${errorText(error)}\x1b[0m\r\n`);
    return { dispose: () => term.dispose() };
  }

  const current = sessionId;
  const unData = await onSshData((sid, bytes) => {
    if (sid === current) term.write(bytes);
  });
  const unClosed = await onSshClosed((sid, reason) => {
    if (sid !== current) return;
    term.write(`\r\n\x1b[33m[会话已结束${reason ? `：${reason}` : ""}]\x1b[0m\r\n`);
  });
  disposers.push(unData, unClosed);

  term.onData((data) => {
    api
      .shellWrite(current, bytesToBase64(new TextEncoder().encode(data)))
      .catch((error) => toast(errorText(error), true));
  });

  term.onResize(({ cols, rows }) => {
    api.shellResize(current, cols, rows).catch(() => undefined);
  });

  const observer = new ResizeObserver(() => {
    try {
      fit.fit();
    } catch {
      /* 忽略布局抖动 */
    }
  });
  observer.observe(container);
  container.addEventListener("focus", () => term.focus());
  setTimeout(() => term.focus(), 30);

  return {
    dispose: () => {
      observer.disconnect();
      disposers.forEach((fn) => fn());
      disposers = [];
      api.shellClose(current).catch(() => undefined);
      term.dispose();
    },
  };
}
