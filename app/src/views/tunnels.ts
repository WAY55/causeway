import { api, type Host, type TunnelInfo } from "../api";
import { errorText, escapeHtml, toast, type View } from "../ui";

export function mountTunnels(root: HTMLElement, host: Host): View {
  root.innerHTML = `
    <div class="panel">
      <div class="grid-2">
        <label class="field">
          <span>本地端口（0 = 自动分配）</span>
          <input id="tn-local" type="number" min="0" max="65535" value="0" />
        </label>
        <label class="field">
          <span>目标主机</span>
          <input id="tn-rhost" value="127.0.0.1" />
        </label>
      </div>
      <div class="grid-2">
        <label class="field">
          <span>目标端口</span>
          <input id="tn-rport" type="number" min="1" max="65535" placeholder="例如 3306" />
        </label>
        <div class="row" style="align-items:flex-end;padding-bottom:10px">
          <button class="primary" id="tn-add">启动转发</button>
          <button class="ghost" id="tn-refresh">刷新</button>
        </div>
      </div>
      <div class="hint">转发仅监听 127.0.0.1，流量经本主机 SSH 会话到达目标。</div>
    </div>
    <div class="panel">
      <table class="list">
        <thead><tr><th>本地地址</th><th>目标</th><th>所属主机</th><th></th></tr></thead>
        <tbody id="tn-body"><tr><td colspan="4" class="hint">加载中…</td></tr></tbody>
      </table>
    </div>
  `;

  const body = root.querySelector<HTMLTableSectionElement>("#tn-body")!;
  const localInput = root.querySelector<HTMLInputElement>("#tn-local")!;
  const rhostInput = root.querySelector<HTMLInputElement>("#tn-rhost")!;
  const rportInput = root.querySelector<HTMLInputElement>("#tn-rport")!;
  let disposed = false;

  const render = async () => {
    try {
      const list: TunnelInfo[] = await api.tunnelList();
      if (disposed) return;
      if (!list.length) {
        body.innerHTML = `<tr><td colspan="4" class="hint">暂无转发规则</td></tr>`;
        return;
      }
      body.innerHTML = list
        .map(
          (t) => `
          <tr>
            <td><code>${escapeHtml(t.bindAddr)}</code></td>
            <td><code>${escapeHtml(t.targetHost)}:${t.targetPort}</code></td>
            <td><span class="pill${t.hostId === host.id ? " ok" : ""}">${escapeHtml(
              t.hostId === host.id ? host.name : t.hostId.slice(0, 8),
            )}</span></td>
            <td style="text-align:right"><button class="ghost danger" data-stop="${escapeHtml(
              t.id,
            )}">停止</button></td>
          </tr>`,
        )
        .join("");
      body.querySelectorAll<HTMLButtonElement>("[data-stop]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          try {
            await api.tunnelStop(btn.dataset.stop!);
            toast("已停止转发");
            void render();
          } catch (error) {
            toast(errorText(error), true);
          }
        });
      });
    } catch (error) {
      if (!disposed)
        body.innerHTML = `<tr><td colspan="4" class="hint">${escapeHtml(
          errorText(error),
        )}</td></tr>`;
    }
  };

  root.querySelector("#tn-add")!.addEventListener("click", async () => {
    const remotePort = Number(rportInput.value);
    if (!remotePort) {
      toast("请填写目标端口", true);
      return;
    }
    try {
      const info = await api.tunnelStart(
        host.id,
        Number(localInput.value) || 0,
        rhostInput.value.trim() || "127.0.0.1",
        remotePort,
      );
      toast(`已启动：${info.bindAddr} → ${info.targetHost}:${info.targetPort}`);
      void render();
    } catch (error) {
      toast(errorText(error), true);
    }
  });

  root.querySelector("#tn-refresh")!.addEventListener("click", () => void render());
  void render();

  return { dispose: () => { disposed = true; } };
}
