import { api, type Host } from "../api";
import { errorText, escapeHtml, toast } from "../ui";

const empty = (): Host => ({
  id: "",
  name: "",
  host: "",
  port: 22,
  username: "",
  auth: "password",
  privateKeyPath: "",
  group: "",
  tags: [],
  note: "",
  connectTimeoutMs: 15000,
  hasPassword: false,
});

export function openHostEditor(source: Host | null): Promise<"saved" | "deleted" | null> {
  const host = source ? { ...source } : empty();
  return new Promise((resolve) => {
    const mask = document.createElement("div");
    mask.className = "modal-mask";
    mask.innerHTML = `
      <div class="modal">
        <h3>${source ? "编辑主机" : "新建主机"}</h3>
        <label class="field"><span>名称</span><input id="he-name" value="${escapeHtml(host.name)}" placeholder="例如 生产 Web" /></label>
        <div class="grid-2">
          <label class="field"><span>地址</span><input id="he-host" value="${escapeHtml(host.host)}" placeholder="10.0.0.5" /></label>
          <label class="field"><span>端口</span><input id="he-port" type="number" min="1" max="65535" value="${host.port}" /></label>
        </div>
        <div class="grid-2">
          <label class="field"><span>用户名</span><input id="he-user" value="${escapeHtml(host.username)}" placeholder="root" /></label>
          <label class="field">
            <span>认证方式</span>
            <select id="he-auth">
              <option value="password">口令</option>
              <option value="key">私钥</option>
            </select>
          </label>
        </div>
        <label class="field" id="he-pw-wrap">
          <span>口令${host.hasPassword ? "（已保存，留空则不修改）" : ""}</span>
          <input id="he-pw" type="password" autocomplete="new-password" placeholder="${
            host.hasPassword ? "••••••••" : "登录口令"
          }" />
        </label>
        <label class="field" id="he-key-wrap" style="display:none">
          <span>私钥路径</span>
          <input id="he-key" value="${escapeHtml(host.privateKeyPath)}" placeholder="~/.ssh/id_ed25519" />
        </label>
        <div class="grid-2">
          <label class="field"><span>分组</span><input id="he-group" value="${escapeHtml(host.group)}" placeholder="默认" /></label>
          <label class="field"><span>标签（逗号分隔）</span><input id="he-tags" value="${escapeHtml(host.tags.join(", "))}" /></label>
        </div>
        <label class="field"><span>备注</span><textarea id="he-note" rows="2">${escapeHtml(host.note)}</textarea></label>
        <div class="row">
          <button class="ghost" id="he-test">测试连接</button>
          <span class="hint" id="he-status"></span>
          <span style="flex:1"></span>
          ${
            source
              ? `<button class="ghost danger" id="he-del">删除</button>`
              : ""
          }
          <button class="ghost" id="he-cancel">取消</button>
          <button class="primary" id="he-save">保存</button>
        </div>
      </div>`;
    document.body.appendChild(mask);

    const q = <T extends HTMLElement>(id: string) => mask.querySelector<T>(`#${id}`)!;
    const auth = q<HTMLSelectElement>("he-auth");
    auth.value = host.auth;
    const syncAuth = () => {
      const isKey = auth.value === "key";
      q("he-key-wrap").style.display = isKey ? "block" : "none";
      q("he-pw-wrap").style.display = isKey ? "none" : "block";
    };
    auth.addEventListener("change", syncAuth);
    syncAuth();

    const close = (result: "saved" | "deleted" | null) => {
      mask.remove();
      resolve(result);
    };

    mask.querySelector("#he-cancel")!.addEventListener("click", () => close(null));
    mask.addEventListener("click", (event) => {
      if (event.target === mask) close(null);
    });

    q("he-test").addEventListener("click", async () => {
      const status = q("he-status");
      status.textContent = "测试中…";
      try {
        const draft = collect();
        const saved = await api.saveHost(draft, q<HTMLInputElement>("he-pw").value);
        const elapsed = await api.testConnection(saved.id);
        status.innerHTML = `<span class="pill ok">连接成功 ${elapsed} ms</span>`;
        host.id = saved.id;
        host.hasPassword = saved.hasPassword;
      } catch (error) {
        status.innerHTML = `<span class="pill err">${escapeHtml(errorText(error))}</span>`;
      }
    });

    const collect = (): Host => {
      const tags = q<HTMLInputElement>("he-tags")
        .value.split(",")
        .map((t) => t.trim())
        .filter(Boolean);
      return {
        ...host,
        name: q<HTMLInputElement>("he-name").value.trim(),
        host: q<HTMLInputElement>("he-host").value.trim(),
        port: Number(q<HTMLInputElement>("he-port").value) || 22,
        username: q<HTMLInputElement>("he-user").value.trim(),
        auth: auth.value === "key" ? "key" : "password",
        privateKeyPath: q<HTMLInputElement>("he-key").value.trim(),
        group: q<HTMLInputElement>("he-group").value.trim(),
        tags,
        note: q<HTMLTextAreaElement>("he-note").value,
      };
    };

    q("he-save").addEventListener("click", async () => {
      try {
        await api.saveHost(collect(), q<HTMLInputElement>("he-pw").value);
        toast("已保存");
        close("saved");
      } catch (error) {
        toast(errorText(error), true);
      }
    });

    if (source) {
      mask.querySelector("#he-del")?.addEventListener("click", async () => {
        if (!window.confirm(`确认删除主机「${source.name}」？`)) return;
        try {
          await api.deleteHost(source.id);
          toast("已删除");
          close("deleted");
        } catch (error) {
          toast(errorText(error), true);
        }
      });
    }

    q<HTMLInputElement>("he-name").focus();
  });
}
