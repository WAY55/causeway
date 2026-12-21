/**
 * 追踪终端里的输入行，用于把「在终端里手敲的命令」也记进历史。
 *
 * 除了普通字符，还必须吞掉整段转义序列：方向键、Ctrl+方向键（`ESC [ 1;5 A`）、
 * 功能键（`ESC O P` / `ESC [ 3 ~`）、粘贴包裹标记（`ESC [ 200 ~ ... ESC [ 201 ~`）
 * 以及 OSC 序列。只跳过 `ESC` 本身、把后面的 `[1;5A` 当成普通字符记进缓冲，
 * 历史里就会出现 `[1;5A...` 这样的脏数据。
 *
 * 只处理最常见的编辑键；遇到光标移动类按键（方向键等）时按「整段丢弃」处理，
 * 缓冲里已输入的内容保持原样，宁可偶尔记错，也不要漏掉命令或记进控制序列。
 *
 * Tab 是唯一的例外：它在输入流里只是 `\t`，但 shell 补全改写的字符只会从
 * pty 回显到屏幕上，不会经过 onData。所以按过 Tab 后把这一行标成
 * 「需以屏幕为准」（`needsSync`），由终端在回显落屏后校准、回车时兜底。
 */

type EscapeState = "normal" | "esc" | "csi" | "ss3" | "osc" | "oscEsc";

export class LineTracker {
  private buffer = "";
  /** 跨多次 feed 保持：转义序列可能被拆在两个 data 块里 */
  private esc: EscapeState = "normal";
  /** 本行用过 Tab 补全：回显到屏幕上的内容才是真实命令 */
  private screenOwned = false;

  /** 当前还没提交的半行（「复制命令」读的就是它，回车后会被清空） */
  pending(): string {
    return this.buffer;
  }

  /** 本行是否被 Tab 补全改写过，需要拿终端屏幕上的输入行校准缓冲 */
  needsSync(): boolean {
    return this.screenOwned;
  }

  /** 用屏幕读到的真实输入覆盖缓冲（Tab 补全 / 菜单循环补全后的内容） */
  sync(line: string): void {
    this.buffer = line.slice(0, 4096);
  }

  /** 返回本次写入里所有执行过的行：一次 data 里可能含多条命令（粘贴/宏） */
  feed(data: string): string[] {
    const committed: string[] = [];
    for (const ch of Array.from(data)) {
      const code = ch.codePointAt(0) ?? 0;
      if (this.esc !== "normal") {
        this.consumeEscape(ch, code);
        continue;
      }
      if (code === 0x1b) {
        this.esc = "esc";
        continue;
      }
      if (ch === "\r") {
        const line = this.buffer.trim();
        if (line.length) committed.push(line);
        this.buffer = "";
        this.screenOwned = false;
      } else if (ch === "\n") {
        // 单独的换行（LF）不提交：回车键发的是 CR，LF 多半来自粘贴或宏
      } else if (code === 127 || code === 8) {
        // 按码点退格：CJK / emoji 不能被切掉半个代理对
        const chars = Array.from(this.buffer);
        chars.pop();
        this.buffer = chars.join("");
      } else if (code === 3 || code === 21) {
        this.buffer = "";
        this.screenOwned = false;
      } else if (code === 9) {
        // Tab 补全：补出来的字符只走屏幕回显，缓冲暂时保持原样，
        // 等终端按屏幕内容校准（见 needsSync / sync）
        this.screenOwned = true;
      } else if (code >= 32) {
        if (this.buffer.length < 4096) this.buffer += ch;
      }
    }
    return committed;
  }

  /** 吞掉转义序列的后续字符，结束时回到 normal */
  private consumeEscape(ch: string, code: number): void {
    switch (this.esc) {
      case "esc":
        if (ch === "[") this.esc = "csi";
        else if (ch === "O") this.esc = "ss3";
        else if (ch === "]") this.esc = "osc";
        else if (ch === "\x1b") this.esc = "esc";
        else this.esc = "normal"; // Alt+字符等双字节序列整体丢弃
        break;
      case "csi":
        if (code === 0x1b) this.esc = "esc";
        // 参数/中间字节 0x20-0x3f 继续吞，遇到终止字节 0x40-0x7e 才算结束
        else if (code >= 0x40 && code <= 0x7e) this.esc = "normal";
        break;
      case "ss3":
        this.esc = code === 0x1b ? "esc" : "normal";
        break;
      case "osc":
        if (code === 0x07) this.esc = "normal";
        else if (code === 0x1b) this.esc = "oscEsc";
        break;
      case "oscEsc":
        if (ch === "\\") this.esc = "normal";
        else if (code === 0x1b) this.esc = "oscEsc";
        else this.esc = "osc";
        break;
      default:
        this.esc = "normal";
    }
  }
}
