/**
 * 终端里的 rz / sz（ZMODEM）：把远端发起的文件传输接到本机文件系统。
 *
 * 数据流完全走现有的这条 pty，不另开通道：
 *
 *   ssh:data → sentry.consume(bytes) ─┬─ 普通输出 → xterm.write
 *                                     └─ ZMODEM 帧 → 交给会话，不再上屏
 *   sentry.sender → api.shellWrite → 远端 pty
 *
 * 所以「远端敲 rz / sz」不需要用户预先切什么模式，探测由 Sentry 完成。
 * 传输期间键盘输入必须停掉：一个回车就会把二进制流冲坏，远端直接报坏包。
 * 唯一的例外是 Ctrl+C —— 它是用户唯一能中止传输的手段。
 *
 * 两个方向的含义（别搞反）：
 *   远端 rz  → 探测到 ZRINIT → 我方 session.type = "send"    → 选本地文件上传
 *   远端 sz  → 探测到 ZRQINIT → 我方 session.type = "receive" → 选本地目录下载
 */

import { open as pickOpen } from "@tauri-apps/plugin-dialog";
import * as ZmodemNS from "zmodem.js";

import { api, base64ToBytes, bytesToBase64, formatSize } from "./api";
import { getPrefs, updatePrefs } from "./prefs";
import { errorText, toast } from "./ui";
import type { ZmodemDetection, ZmodemOffer, ZmodemSession, ZmodemTransfer } from "zmodem.js";

type ZmodemModule = typeof import("zmodem.js");

// CommonJS 包经 Vite 预打包后，命名导出可能只剩在 default 上，
// 两种形态都兜一下，别让运行时突然拿不到 Sentry。
const Zmodem = (ZmodemNS as unknown as { default?: ZmodemModule }).default ??
  (ZmodemNS as unknown as ZmodemModule);

/** 每次从本地文件读多少字节交给协议层 */
const CHUNK = 32 * 1024;
/** 收到的数据攒到这么多再落一次盘，减少 IPC 次数 */
const FLUSH_BYTES = 512 * 1024;
/** pty 写队列的高/低水位：超过高水位就等它降到低水位再继续灌 */
const QUEUE_HIGH = 512 * 1024;
const QUEUE_LOW = 128 * 1024;

export interface ZmodemDeps {
  /** 普通输出交回终端 */
  writeTerminal: (data: Uint8Array) => void;
  /** 发往远端 pty（不等待真正写出） */
  writePty: (data: Uint8Array) => void;
  /** 后端还没写进 pty 的字节数，用于背压 */
  pendingBytes: () => Promise<number>;
  /** 传输开始 / 结束，界面据此暂停键盘并归还焦点 */
  onBusyChange?: (busy: boolean) => void;
}

/* ------------------------------------------------------------------ 进度卡片 */

interface CardOptions {
  direction: "up" | "down";
  name: string;
  /** 远端没报大小时为 0，进度条改为不确定态 */
  size: number;
  onCancel: () => void;
}

let stackNode: HTMLElement | null = null;

function cardStack(): HTMLElement {
  if (stackNode?.isConnected) return stackNode;
  const node = document.createElement("div");
  node.className = "xfer-stack";
  document.body.appendChild(node);
  stackNode = node;
  return node;
}

class TransferCard {
  private el: HTMLElement;
  private fill: HTMLElement;
  private meta: HTMLElement;
  private lastAt = Date.now();
  private lastBytes = 0;
  private speed = 0;
  private done = 0;
  private size: number;
  private timer: number;
  private finished = false;

  constructor(private options: CardOptions) {
    this.size = options.size;
    this.el = document.createElement("div");
    this.el.className = "xfer";
    this.el.innerHTML = `
      <div class="xfer-head">
        <span class="xfer-tag ${options.direction}">${options.direction === "up" ? "上传" : "下载"}</span>
        <span class="xfer-name" title="${escapeAttr(options.name)}">${escapeAttr(options.name)}</span>
        <button class="xfer-cancel" type="button" title="取消传输">取消</button>
      </div>
      <div class="xfer-bar${this.size > 0 ? "" : " unknown"}"><i></i></div>
      <div class="xfer-meta">准备中…</div>`;
    this.fill = this.el.querySelector<HTMLElement>(".xfer-bar i")!;
    this.meta = this.el.querySelector<HTMLElement>(".xfer-meta")!;
    this.el.querySelector<HTMLButtonElement>(".xfer-cancel")!.addEventListener("click", () => {
      this.options.onCancel();
    });
    cardStack().appendChild(this.el);
    // 速度按 500ms 取样，取样间隔太短会让数字乱跳
    this.timer = window.setInterval(() => this.tick(), 500);
  }

  progress(done: number): void {
    if (this.finished) return;
    this.done = done;
    if (this.size > 0) {
      const ratio = Math.min(1, done / this.size);
      this.fill.style.width = `${(ratio * 100).toFixed(1)}%`;
    }
    this.meta.textContent = this.describe();
  }

  private tick(): void {
    const now = Date.now();
    const delta = now - this.lastAt;
    if (delta >= 400) {
      this.speed = ((this.done - this.lastBytes) * 1000) / delta;
      this.lastAt = now;
      this.lastBytes = this.done;
      if (!this.finished) this.meta.textContent = this.describe();
    }
  }

  private describe(): string {
    const speed = this.speed > 1 ? ` · ${formatSize(this.speed)}/s` : "";
    if (this.size <= 0) return `${formatSize(this.done)}${speed}`;
    return `${formatSize(this.done)} / ${formatSize(this.size)}${speed}`;
  }

  finish(): void {
    if (this.finished) return;
    this.finished = true;
    window.clearInterval(this.timer);
    this.el.remove();
  }
}

function escapeAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/* ------------------------------------------------------------------ 落盘缓冲 */

/**
 * 收到的数据块先攒在内存里，够量了再一次性写给后端。
 *
 * 必须保证顺序：所有写操作挂在同一条 Promise 链上，绝不并发。
 */
class FileSink {
  private queue: Uint8Array[] = [];
  private queued = 0;
  private received = 0;
  private chain: Promise<void> = Promise.resolve();
  private failure: unknown = null;
  private closed = false;

  constructor(
    private handle: number,
    private card: TransferCard,
  ) {}

  push(payload: Uint8Array): void {
    if (this.closed) return;
    this.queue.push(payload);
    this.queued += payload.length;
    this.received += payload.length;
    this.card.progress(this.received);
    if (this.queued >= FLUSH_BYTES) this.flush();
  }

  private flush(): void {
    if (!this.queue.length || this.closed) return;
    const batch = new Uint8Array(this.queued);
    let at = 0;
    for (const part of this.queue) {
      batch.set(part, at);
      at += part.length;
    }
    this.queue = [];
    this.queued = 0;
    const handle = this.handle;
    this.chain = this.chain
      .then(() => api.zmodemWriteChunk(handle, bytesToBase64(batch)))
      .then(() => undefined)
      .catch((error: unknown) => {
        this.failure ??= error;
      });
  }

  /** 正常收尾：把余量写完并关句柄 */
  async finish(): Promise<void> {
    if (this.closed) return;
    this.flush();
    await this.chain;
    this.closed = true;
    await api.zmodemCloseHandle(this.handle).catch(() => undefined);
    if (this.failure) throw this.failure;
  }

  /** 中断：丢掉没落盘的块，已写入的字节保留 */
  abort(): void {
    if (this.closed) return;
    this.closed = true;
    this.queue = [];
    this.queued = 0;
    const handle = this.handle;
    void this.chain.finally(() => api.zmodemCloseHandle(handle).catch(() => undefined));
  }
}

/* ------------------------------------------------------------------ 主逻辑 */

export class ZmodemChannel {
  private sentry: import("zmodem.js").Sentry;
  private session: ZmodemSession | null = null;
  private busy = false;
  private disposed = false;
  /** 本次下载会话选定的目录；一次会话只问一次，多个文件放同一处 */
  private dir: string | null = null;
  private sentSinceProbe = 0;
  private cleanups = new Set<() => void>();
  /** 最近一次收到远端字节的时刻，用来判断会话是不是已经死了 */
  private lastActivity = Date.now();
  private watchdog: number | undefined;
  /** 用户主动取消 / 会话已废：让还在 await 的传输流程安静退出 */
  private stopped = false;

  constructor(private deps: ZmodemDeps) {
    this.sentry = new Zmodem.Sentry({
      to_terminal: (octets) => deps.writeTerminal(Uint8Array.from(octets)),
      sender: (octets) => deps.writePty(Uint8Array.from(octets)),
      on_detect: (detection) => this.detect(detection),
      // 识别到的其实是一段普通输出（对端没真的开 ZMODEM），什么都不用做
      on_retract: () => undefined,
    });
  }

  /** 传输中的键盘输入必须拦下来 */
  isBusy(): boolean {
    return this.busy;
  }

  consume(bytes: Uint8Array): void {
    if (this.disposed) return;
    this.lastActivity = Date.now();
    try {
      this.sentry.consume(bytes);
    } catch (error) {
      this.recover(error);
    }
  }

  /** 传输期间的按键：只有 Ctrl+C 有意义 */
  onUserKey(data: string): void {
    if (!this.busy) return;
    if (data.includes("\x03")) {
      toast("已取消传输");
      this.abortSession();
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.abortSession();
  }

  /** 连接断了：中止传输，但探测器留着（同一会话重连后还能继续用） */
  abortTransfer(): void {
    this.abortSession();
  }

  // ---------------------------------------------------------------- 会话

  private detect(detection: ZmodemDetection): void {
    if (this.disposed) {
      detection.deny();
      return;
    }
    // 一条会话只跑一个 ZMODEM 流；真有并发探测也不送 ABORT，
    // 那会把正在跑的传输一起打断
    if (this.busy) return;
    const role = detection.get_session_role();
    let session: ZmodemSession;
    try {
      session = detection.confirm();
    } catch {
      // 探测已被 Sentry 撤回（对端发的是普通文本），当没发生过
      return;
    }
    this.session = session;
    this.dir = null;
    this.stopped = false;
    this.sentSinceProbe = 0;
    this.setBusy(true);
    session.on("session_end", () => this.settled(session));
    if (role === "send") void this.upload(session);
    else void this.download(session);
  }

  private settled(session: ZmodemSession): void {
    if (this.session !== session) return;
    this.session = null;
    this.dir = null;
    this.runCleanups();
    this.setBusy(false);
  }

  private setBusy(busy: boolean): void {
    if (this.busy === busy) return;
    this.busy = busy;
    if (busy) {
      this.lastActivity = Date.now();
      this.watchdog = window.setInterval(() => this.checkAlive(), 5_000);
    } else if (this.watchdog !== undefined) {
      window.clearInterval(this.watchdog);
      this.watchdog = undefined;
    }
    this.deps.onBusyChange?.(busy);
  }

  /**
   * 会话假死兜底。
   *
   * 最怕的情况不是传得慢，而是对端 `rz` / `sz` 已经退出、会话却还挂着：
   * 那样 Sentry 会一直把终端输出当成 ZMODEM 帧吃掉，界面上表现为
   * 「终端不再刷新」。这里按 60s 无入站字节判定死亡并收尾。
   */
  private checkAlive(): void {
    if (!this.busy) return;
    if (Date.now() - this.lastActivity < 60_000) return;
    toast("ZMODEM 传输超时，已中断", true);
    this.abortSession();
  }

  private abortSession(): void {
    const session = this.session;
    this.session = null;
    this.stopped = true;
    try {
      session?.abort();
    } catch {
      /* 已经结束的会话 abort 会抛，忽略 */
    }
    this.dir = null;
    this.runCleanups();
    this.setBusy(false);
  }

  private runCleanups(): void {
    for (const fn of [...this.cleanups]) {
      this.cleanups.delete(fn);
      try {
        fn();
      } catch {
        /* 收尾失败不阻塞后续 */
      }
    }
  }

  private register(cleanup: () => void): () => void {
    this.cleanups.add(cleanup);
    return () => this.cleanups.delete(cleanup);
  }

  private recover(error: unknown): void {
    const text = errorText(error);
    // 等文件对话框的几十秒里，对端 lrz 会补发 ZRINIT/ZRQINIT；zmodem.js
    // 在没有挂对应 handler 的时刻收到它就会抛 "Unhandled header"。
    // 帧已经从输入缓冲里摘掉，会话本身还能继续，放过去即可。
    if (/Unhandled header|already_aborted|peer_aborted|Stale ZMODEM/i.test(text)) return;
    toast(`ZMODEM 中断：${text}`, true);
    this.abortSession();
  }

  private fail(error: unknown): void {
    // 用户自己点了取消（或会话已收尾），不用再报一次错
    if (this.stopped) return;
    toast(`ZMODEM 失败：${errorText(error)}`, true);
    this.abortSession();
  }

  // ---------------------------------------------------------------- 上传（远端 rz）

  private async upload(session: ZmodemSession): Promise<void> {
    let picked: string | string[] | null = null;
    try {
      picked = await pickOpen({
        title: "选择要上传的文件（rz）",
        multiple: true,
        directory: false,
      });
    } catch (error) {
      this.fail(error);
      return;
    }
    if (this.disposed || this.session !== session) {
      toast("ZMODEM 会话已结束，本次上传已取消", true);
      return;
    }
    const paths = Array.isArray(picked) ? picked : picked ? [picked] : [];
    if (!paths.length) {
      this.abortSession();
      return;
    }

    try {
      const files = [];
      for (const path of paths) files.push(await api.zmodemOpenRead(path));
      let remaining = files.reduce((sum, file) => sum + file.size, 0);

      for (let index = 0; index < files.length; index += 1) {
        if (this.stopped || this.disposed || this.session !== session) {
          for (const file of files.slice(index)) {
            await api.zmodemCloseHandle(file.handle).catch(() => undefined);
          }
          return;
        }
        const file = files[index];
        let transfer: ZmodemTransfer | undefined;
        try {
          transfer = await session.send_offer({
            name: file.name,
            size: file.size,
            mtime: file.mtime || undefined,
            mode: file.mode || undefined,
            files_remaining: files.length - index,
            bytes_remaining: remaining,
          });
        } catch (error) {
          await api.zmodemCloseHandle(file.handle).catch(() => undefined);
          throw error;
        }
        remaining -= file.size;
        if (!transfer) {
          // 对端跳过了这个文件（比如磁盘满），继续下一个
          await api.zmodemCloseHandle(file.handle).catch(() => undefined);
          continue;
        }

        const card = new TransferCard({
          direction: "up",
          name: file.name,
          size: file.size,
          onCancel: () => this.abortSession(),
        });
        const off = this.register(() => {
          card.finish();
          void api.zmodemCloseHandle(file.handle).catch(() => undefined);
        });
        try {
          await this.pump(file.handle, transfer, card);
        } finally {
          off();
          card.finish();
          await api.zmodemCloseHandle(file.handle).catch(() => undefined);
        }
        if (this.stopped) return;
      }

      if (this.stopped || this.session !== session) return;
      try {
        await session.close();
      } catch {
        /* 对端已经退出时 close 会抛，文件本身已经传完 */
      }
      toast(`已发送 ${files.length} 个文件`);
    } catch (error) {
      this.fail(error);
    }
  }

  private async pump(handle: number, transfer: ZmodemTransfer, card: TransferCard): Promise<void> {
    let offset = 0;
    for (;;) {
      if (this.stopped || this.disposed) return;
      const chunk = await api.zmodemReadChunk(handle, CHUNK);
      if (!chunk) break;
      const bytes = base64ToBytes(chunk);
      if (!bytes.length) break;
      await this.throttle(bytes.length);
      if (this.stopped || this.disposed) return;
      transfer.send(bytes);
      offset += bytes.length;
      card.progress(offset);
    }
    if (this.stopped) return;
    await transfer.end(new Uint8Array(0));
  }

  /**
   * 背压：pty 的写队列由后端缓冲，前端灌得太快会让几 GB 的文件堆在内存里。
   * 每送 512 KB 问一次队列深度，超过高水位就等它降到低水位。
   */
  private async throttle(size: number): Promise<void> {
    this.sentSinceProbe += size;
    if (this.sentSinceProbe < 512 * 1024) return;
    this.sentSinceProbe = 0;
    for (let i = 0; i < 400; i += 1) {
      let pending = 0;
      try {
        pending = await this.deps.pendingBytes();
      } catch {
        return;
      }
      if (pending <= QUEUE_LOW) return;
      if (pending < QUEUE_HIGH && i % 4 !== 0) {
        await sleep(8);
        continue;
      }
      await sleep(16);
    }
  }

  // ---------------------------------------------------------------- 下载（远端 sz）

  private async download(session: ZmodemSession): Promise<void> {
    session.on("offer", (offer: ZmodemOffer) => {
      void this.receive(session, offer);
    });

    // 先问目录再回 ZRINIT：这样第一个 ZFILE 一到就能直接 accept，
    // 不用让对端在「等 ZRPOS」上干等用户选目录（lsz 会重发 ZFILE，
    // 重发的 ZFILE 会被 zmodem.js 当成协议错误）。
    let dir = "";
    try {
      const picked = await pickOpen({
        title: "选择下载保存的目录（sz）",
        directory: true,
        multiple: false,
        defaultPath: getPrefs().downloadDir || undefined,
      });
      dir = typeof picked === "string" ? picked : "";
    } catch (error) {
      this.fail(error);
      return;
    }
    if (this.stopped || this.disposed || this.session !== session) return;
    if (!dir) {
      this.abortSession();
      return;
    }
    this.dir = dir;
    updatePrefs({ downloadDir: dir });

    try {
      // start() 的 Promise 在整条会话结束时才兑现
      await session.start();
    } catch (error) {
      this.fail(error);
    }
  }

  private async receive(session: ZmodemSession, offer: ZmodemOffer): Promise<void> {
    const dir = this.dir;
    if (this.disposed || this.session !== session || !dir) {
      try {
        offer.skip();
      } catch {
        /* 会话已结束 */
      }
      return;
    }

    const details = offer.get_details();
    try {
      const target = await api.zmodemOpenWrite(dir, details.name || "download");
      if (this.session !== session) {
        await api.zmodemCloseHandle(target.handle).catch(() => undefined);
        return;
      }
      const card = new TransferCard({
        direction: "down",
        name: target.name,
        size: details.size ?? 0,
        onCancel: () => this.abortSession(),
      });
      const sink = new FileSink(target.handle, card);
      const off = this.register(() => {
        sink.abort();
        card.finish();
      });
      try {
        await offer.accept({
          on_input: (payload: number[]) => sink.push(Uint8Array.from(payload)),
        });
        await sink.finish();
        if (!this.stopped) toast(`已保存 ${target.name}`);
      } catch (error) {
        sink.abort();
        throw error;
      } finally {
        off();
        card.finish();
      }
    } catch (error) {
      this.fail(error);
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}
