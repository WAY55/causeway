/**
 * 桌面外壳行为矫正：把 WebView 里「浏览器味」的东西关掉。
 *
 * 两件事：
 *   1. 输入框不再弹出浏览器的历史输入 / 自动填充下拉
 *   2. 没有自带右键功能的地方不再弹浏览器的原生右键菜单
 *
 * 统一在这里做，是因为视图全是运行期拼 HTML 的，逐个 input 加属性容易漏。
 */

/**
 * 有文本可选、可复制粘贴的地方，保留原生右键菜单。
 *
 * 终端（`.xterm`）**不**在这里：它有一套自己的菜单（复制 / 粘贴 / 查找 /
 * 高亮 / 清屏 / 跳命令），由 `sessions.ts` 在自己的容器上拦下 `contextmenu`。
 */
const NATIVE_MENU_SELECTOR = [
  "input:not([type=checkbox]):not([type=radio]):not([type=button]):not([type=submit]):not([type=reset]):not([type=range])",
  "textarea",
  // 用「有 contenteditable 且不为 false」覆盖，plaintext-only 这类取值也要放行
  "[contenteditable]:not([contenteditable='false'])",
  "[data-native-menu]",
].join(",");

/** 需要打标记的输入框，与上面选择器的输入部分一致。 */
const TEXT_INPUT_SELECTOR =
  "input:not([type=checkbox]):not([type=radio]):not([type=button]):not([type=submit]):not([type=reset]):not([type=range]), textarea";

/**
 * 关掉自动填充。
 *
 * `autocomplete` 是 Chromium 判断「这个框要不要进历史」的唯一依据：关掉之后
 * 不会记住输入过的值，也就不会在二次输入时弹下拉。password 框 Chromium 不认
 * `off`，只认 `new-password`，所以单独兜一层。已有显式取值的（如 new-password）
 * 不覆盖，尊重调用方意图。
 */
function hardenField(field: HTMLInputElement | HTMLTextAreaElement): void {
  if (!field.hasAttribute("autocomplete")) {
    const isPassword = field instanceof HTMLInputElement && field.type === "password";
    field.setAttribute("autocomplete", isPassword ? "new-password" : "off");
  }
  if (!field.hasAttribute("autocapitalize")) field.setAttribute("autocapitalize", "off");
  if (!field.hasAttribute("autocorrect")) field.setAttribute("autocorrect", "off");
  // 终端工作台里没有需要浏览器纠错的自然语言输入，默认关掉；显式写了的不动
  if (!field.hasAttribute("spellcheck")) field.setAttribute("spellcheck", "false");
}

/**
 * 补全页面里所有（含后续动态插入的）输入框。
 * 用 MutationObserver 而不是在每个视图里手写属性，新增视图不用再记这件事。
 */
function hardenInputs(root: ParentNode): void {
  root
    .querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(TEXT_INPUT_SELECTOR)
    .forEach(hardenField);
  if (root instanceof HTMLInputElement || root instanceof HTMLTextAreaElement) hardenField(root);
}

function watchInputs(): void {
  hardenInputs(document);
  const observer = new MutationObserver((mutations) => {
    for (const mutation of mutations) {
      mutation.addedNodes.forEach((node) => {
        if (node.nodeType === Node.ELEMENT_NODE) hardenInputs(node as ParentNode);
      });
      // 视图里会改 type（口令 / 私钥切换等），改完要重新判定
      if (mutation.type === "attributes") {
        const target = mutation.target;
        if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
          hardenField(target);
        }
      }
    }
  });
  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["type"],
  });
}

/**
 * 原生右键菜单只在「有文本可选、可复制粘贴」的地方留着，其余一律吃掉。
 *
 * 挂在 document 冒泡阶段：标签栏这类自带自定义右键菜单的组件，已经在自己的
 * 容器上 preventDefault 并弹出自己的菜单了，这里只负责收拾没人接的空白处。
 */
function guardContextMenu(): void {
  document.addEventListener("contextmenu", (event) => {
    const target = event.target;
    if (target instanceof Element && target.closest(NATIVE_MENU_SELECTOR)) return;
    event.preventDefault();
  });
}

let installed = false;

/** 在渲染任何界面之前调用一次。 */
export function installDesktopBehaviors(): void {
  if (installed) return;
  installed = true;
  watchInputs();
  guardContextMenu();
}
