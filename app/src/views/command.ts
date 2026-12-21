import { api, type Host } from "../api";
import { shortcutBinding } from "../prefs";
import { matchesBinding } from "../shortcuts";
import { pushHistory } from "../stores/history";
import { errorText, type View } from "../ui";

export function mountCommand(root: HTMLElement, host: Host): View {
  root.innerHTML = `
    <div class="tool-grid">
      <div class="panel">
        <label class="field">
          <span>一次性命令（非交互执行，独立 SSH 连接）</span>
          <textarea id="cmd-input" rows="3" placeholder="例如：uname -a && df -h"></textarea>
        </label>
        <div class="row end">
          <span class="hint" id="cmd-status"></span>
          <button class="primary" id="cmd-run">执行</button>
        </div>
        <div class="hint">执行的命令会自动进入「历史命令」窗格。</div>
      </div>
      <pre class="output" id="cmd-out">等待执行…</pre>
    </div>
  `;

  const input = root.querySelector<HTMLTextAreaElement>("#cmd-input")!;
  const run = root.querySelector<HTMLButtonElement>("#cmd-run")!;
  const out = root.querySelector<HTMLPreElement>("#cmd-out")!;
  const status = root.querySelector<HTMLSpanElement>("#cmd-status")!;
  let disposed = false;

  const execute = async () => {
    const command = input.value.trim();
    if (!command) return;
    run.disabled = true;
    status.textContent = "执行中…";
    out.textContent = "";
    try {
      const result = await api.execCommand(host.id, command);
      void pushHistory({
        command,
        hostId: host.id,
        hostName: host.name,
        source: "exec",
        exitCode: result.exitCode,
      });
      if (disposed) return;
      const parts: string[] = [];
      if (result.stdout) parts.push(result.stdout.replace(/\s+$/, ""));
      if (result.stderr) parts.push(`[stderr]\n${result.stderr.replace(/\s+$/, "")}`);
      if (!parts.length) parts.push("（无输出）");
      out.textContent = parts.join("\n\n");
      const flags = [
        `退出码 ${result.exitCode}`,
        `${result.elapsedMs} ms`,
        result.timedOut ? "已超时" : "",
        result.truncated ? "输出已截断" : "",
      ].filter(Boolean);
      status.textContent = flags.join(" · ");
    } catch (error) {
      if (disposed) return;
      out.textContent = errorText(error);
      status.textContent = "执行失败";
    } finally {
      run.disabled = false;
    }
  };

  run.addEventListener("click", execute);
  input.addEventListener("keydown", (event) => {
    if (matchesBinding(event, shortcutBinding("command.run"))) {
      event.preventDefault();
      event.stopPropagation();
      void execute();
    }
  });
  input.focus();

  return { dispose: () => { disposed = true; } };
}
