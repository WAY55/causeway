/**
 * 入口分流。
 *
 * 主窗口与独立窗口跑的是同一份前端，只有外壳不同：
 *   · 无参数 → 完整应用（顶栏、窗格、标签栏、状态栏）；
 *   · `?detached=<label>` → 独立会话窗口，只有标签栏与终端舞台。
 *
 * 用动态 import 而不是在 main.ts 里判断，是为了让独立窗口不加载
 * 主机窗格、设置页这些它根本用不到的模块（也避免它们在独立窗口里
 * 触发一遍初始化）。
 */
const params = new URLSearchParams(location.search);

if (params.has("detached")) {
  document.documentElement.dataset.mode = "detached";
  void import("./detached").then((module) => module.bootDetached(params.get("detached") ?? ""));
} else {
  void import("./main");
}
