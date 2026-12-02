/**
 * 连接前的口令询问。
 *
 * 只服务「没记住密码」的主机：勾了「记住用户名和密码」的走系统密钥环，
 * 连接时不再打扰；没勾的每开一条连接都要在这里重新输入一次。
 * 口令只在内存里交出去，是否落盘由调用方（main.ts）按勾选决定。
 */

import type { Host } from "../api";
import { bindSecretToggles, escapeHtml, icon, secretInputHtml } from "../ui";

export interface CredentialInput {
  password: string;
  /** 是否把这台主机的用户名和口令记下来（决定下次连接还要不要问） */
  remember: boolean;
}

export function promptHostPassword(host: Host): Promise<CredentialInput | null> {
  return new Promise((resolve) => {
    const mask = document.createElement("div");
    mask.className = "modal-mask";
    mask.innerHTML = `
      <div class="modal narrow">
        <div class="modal-head">
          <h3>输入登录口令</h3>
          <button type="button" class="icon-btn" data-close title="关闭" aria-label="关闭">${icon("close", 14)}</button>
        </div>
        <p class="modal-body">${escapeHtml(host.name)} · ${escapeHtml(host.username)}@${escapeHtml(host.host)}:${host.port}</p>
        ${secretInputHtml({ id: "cp-pw", label: "口令", placeholder: "登录口令" })}
        <label class="check-row">
          <input type="checkbox" id="cp-remember" />
          <span>记住用户名和密码</span>
        </label>
        <p class="modal-hint" id="cp-hint">不勾选时口令不会保存，每次连接都要重新输入。</p>
        <div class="modal-actions">
          <button type="button" data-close>取消</button>
          <button type="button" class="primary" data-submit>连接</button>
        </div>
      </div>`;
    document.body.appendChild(mask);
    bindSecretToggles(mask);

    const input = mask.querySelector<HTMLInputElement>("#cp-pw")!;
    const remember = mask.querySelector<HTMLInputElement>("#cp-remember")!;
    const hint = mask.querySelector<HTMLElement>("#cp-hint")!;
    // 主机本来就配了「记住」只是缺口令（例如刚在别处被清掉）时，默认保持记住
    remember.checked = host.rememberCredentials;

    const finish = (value: CredentialInput | null) => {
      document.removeEventListener("keydown", onKey, true);
      mask.remove();
      resolve(value);
    };

    const submit = () => {
      const password = input.value;
      if (!password) {
        hint.textContent = "口令不能为空";
        hint.classList.add("err");
        input.focus();
        return;
      }
      finish({ password, remember: remember.checked });
    };

    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        finish(null);
        return;
      }
      if (event.key === "Enter") {
        event.preventDefault();
        submit();
      }
    };

    mask.querySelectorAll("[data-close]").forEach((node) => {
      node.addEventListener("click", () => finish(null));
    });
    mask.querySelector("[data-submit]")!.addEventListener("click", submit);
    input.addEventListener("input", () => hint.classList.remove("err"));
    document.addEventListener("keydown", onKey, true);

    input.focus();
    input.select();
  });
}
