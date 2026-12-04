import { api, type Host, type PermissionLevel, type Settings } from "../api";
import { LEVELS, effectiveHint } from "../permissions";
import {
  bindSecretToggles,
  confirmDialog,
  errorText,
  escapeHtml,
  icon,
  secretInputHtml,
  toast,
} from "../ui";
import { bindGroupPicker, groupPickerHtml } from "./group-picker";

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
  permission: { mode: "inherit", level: "askAll" },
  rememberCredentials: true,
  hasPassword: false,
  production: false,
});

/**
 * 主机编辑器。
 *
 * 关闭方式只有两个显式入口（右上角关闭、底部取消）：遮罩点击一律不关，
 * 表单里填了半截也能失手点空白处就丢掉。
 */
export async function openHostEditor(
  source: Host | null,
  preset?: { group?: string },
): Promise<"saved" | "deleted" | null> {
  const host = source ? { ...source } : { ...empty(), group: preset?.group ?? "" };
  // 分组选择器要画整棵树：主机里的隐式分组 + groups.json 里的空分组都要出现
  const hosts = await api.getHosts().catch(() => [] as Host[]);
  return new Promise((resolve) => {
    const mask = document.createElement("div");
    mask.className = "modal-mask";
    mask.innerHTML = `
      <div class="modal">
        <div class="modal-head">
          <h3>${source ? "编辑主机" : "新建主机"}</h3>
          <button type="button" class="icon-btn" id="he-close" title="关闭" aria-label="关闭">${icon("close", 14)}</button>
        </div>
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
        <div id="he-pw-wrap">
          ${secretInputHtml({
            id: "he-pw",
            label: "口令",
            placeholder: host.hasPassword ? "••••••••" : "登录口令",
          })}
          <label class="check-row" id="he-remember-wrap">
            <input type="checkbox" id="he-remember" />
            <span>记住用户名和密码</span>
          </label>
        </div>
        <label class="field" id="he-key-wrap" style="display:none">
          <span>私钥路径</span>
          <input id="he-key" value="${escapeHtml(host.privateKeyPath)}" placeholder="~/.ssh/id_ed25519" />
        </label>
        <div class="grid-2">
          ${groupPickerHtml(host.group)}
          <label class="field"><span>标签（逗号分隔）</span><input id="he-tags" value="${escapeHtml(host.tags.join(", "))}" /></label>
        </div>
        <label class="field"><span>备注</span><textarea id="he-note" rows="2">${escapeHtml(host.note)}</textarea></label>
        <label class="check-row prod-row" id="he-prod-wrap">
          <input type="checkbox" id="he-prod" />
          <span>标记为生产环境<span class="prod-hint">终端右上角显示警示角标；MCP 连接时会提醒 AI 默认只读</span></span>
        </label>
        <div class="grid-2">
          <label class="field">
            <span>MCP 权限</span>
            <select id="he-perm-mode">
              <option value="inherit">继承上级</option>
              <option value="custom">单独配置</option>
            </select>
          </label>
          <label class="field">
            <span>等级（仅单独配置时生效）</span>
            <select id="he-perm-level">
              ${LEVELS.map(
                (level) => `<option value="${level.id}">${escapeHtml(level.name)}</option>`,
              ).join("")}
            </select>
          </label>
        </div>
        <div class="hint" id="he-perm-hint">权限：读取中…</div>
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
    bindSecretToggles(mask);

    const auth = q<HTMLSelectElement>("he-auth");
    auth.value = host.auth;

    /* -------------------------------------------------- 口令与凭据记忆 */
    const remember = q<HTMLInputElement>("he-remember");
    const rememberWrap = q("he-remember-wrap");
    const pwHint = mask.querySelector<HTMLElement>("#he-pw-wrap [data-hint]")!;
    remember.checked = host.rememberCredentials;

    /* -------------------------------------------------- 生产环境标注 */
    const prodBox = q<HTMLInputElement>("he-prod");
    const prodWrap = q("he-prod-wrap");
    prodBox.checked = host.production;
    const syncProd = () => prodWrap.classList.toggle("is-on", prodBox.checked);
    prodBox.addEventListener("change", syncProd);
    syncProd();

    /**
     * 说明文字跟着勾选走，用户不用猜「不记住」到底意味着什么：
     * 勾了是「不修改就沿用旧口令」，没勾是「每次连接都要重新输入」。
     */
    const syncRememberHint = () => {
      const text = remember.checked
        ? host.hasPassword
          ? "口令保存在系统密钥环里，留空则沿用已保存的口令"
          : "口令会存进系统密钥环，下次连接不再询问"
        : "不保存口令，每次连接这台主机都要重新输入";
      pwHint.textContent = text;
      pwHint.hidden = false;
    };
    remember.addEventListener("change", syncRememberHint);
    syncRememberHint();

    const syncAuth = () => {
      const isKey = auth.value === "key";
      q("he-key-wrap").style.display = isKey ? "block" : "none";
      q("he-pw-wrap").style.display = isKey ? "none" : "block";
      rememberWrap.style.display = isKey ? "none" : "flex";
    };
    auth.addEventListener("change", syncAuth);
    syncAuth();

    /* -------------------------------------------------- MCP 权限 */
    const permMode = q<HTMLSelectElement>("he-perm-mode");
    const permLevel = q<HTMLSelectElement>("he-perm-level");
    const permHint = q<HTMLElement>("he-perm-hint");
    permMode.value = host.permission.mode;
    permLevel.value = host.permission.level;

    let settings: Settings | null = null;
    /** 分组选择器在下面创建；权限提示要读它当前选中的路径 */
    let groupPicker: { getValue: () => string } | null = null;
    /** 生效值由全局 / 分组 / 主机三级推算，和列表里看到的一致 */
    const syncPermHint = () => {
      const custom = permMode.value === "custom";
      permLevel.disabled = !custom;
      if (!settings) {
        permHint.textContent = custom
          ? "权限：单独配置（无法读取全局设置，生效值以保存后为准）"
          : "权限：继承所属分组（无法读取全局设置）";
        return;
      }
      permHint.textContent = effectiveHint(
        settings.permissions,
        groupPicker?.getValue() ?? host.group,
        {
          mode: custom ? "custom" : "inherit",
          level: permLevel.value as PermissionLevel,
        },
      );
    };
    void api
      .getSettings()
      .then((value) => {
        settings = value;
        syncPermHint();
      })
      .catch(() => syncPermHint());
    permMode.addEventListener("change", syncPermHint);
    permLevel.addEventListener("change", syncPermHint);

    /* -------------------------------------------------- 分组选择
       多级树 + 搜索 + 行内新建：见 views/group-picker.ts。 */
    groupPicker = bindGroupPicker({
      root: mask,
      hosts,
      value: host.group,
      onChange: () => syncPermHint(),
    });

    syncPermHint();

    const close = (result: "saved" | "deleted" | null) => {
      mask.remove();
      resolve(result);
    };

    // 只认显式的取消 / 关闭：遮罩点击不再关闭，
    // 免得填了一半的表单被一次误点清空。
    mask.querySelector("#he-cancel")!.addEventListener("click", () => close(null));
    mask.querySelector("#he-close")!.addEventListener("click", () => close(null));

    q("he-test").addEventListener("click", async () => {
      const status = q("he-status");
      status.textContent = "测试中…";
      try {
        // 只试连，不保存：用户可能测完就取消，不该因此把主机写进 hosts.json
        const elapsed = await api.testHost(collect(), q<HTMLInputElement>("he-pw").value);
        status.innerHTML = `<span class="pill ok">连接成功 ${elapsed} ms</span>`;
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
        group: groupPicker?.getValue() ?? host.group,
        tags,
        note: q<HTMLTextAreaElement>("he-note").value,
        permission: {
          mode: permMode.value === "custom" ? "custom" : "inherit",
          level: permLevel.value as PermissionLevel,
        },
        rememberCredentials: remember.checked,
        production: q<HTMLInputElement>("he-prod").checked,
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
        const ok = await confirmDialog("删除主机", `确认删除主机「${source.name}」？`, "删除");
        if (!ok) return;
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
