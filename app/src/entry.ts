/**
 * 入口分流。
 *
 * 主窗口与独立窗口跑的是同一份前端，只有外壳不同：
 *   · 主窗口 → 完整应用（顶栏、窗格、标签栏、状态栏）；
 *   · 独立窗口（window label = `detached-N`）→ 独立会话窗口，只有标签栏与终端舞台。
 *
 * 判定优先用 window label，而不是 URL query：自定义协议下 query 有可能被吃掉，
 * label 一定拿得到，也不会因为后端改 URL 写法而失配。浏览器里跑 dev-mock 时
 * 没有 Tauri 环境，才退回看 `?detached=`。
 *
 * 用动态 import 而不是在 main.ts 里判断，是为了让独立窗口不加载
 * 主机窗格、设置页这些它根本用不到的模块（也避免它们在独立窗口里
 * 触发一遍初始化）。
 */

import { getCurrentWindow } from "@tauri-apps/api/window";

function detachedLabel(): string | null {
  try {
    const label = getCurrentWindow().label;
    if (label && label.startsWith("detached-")) return label;
    // 有 Tauri 环境但不是独立窗口：主窗口，不要再看 query，避免误判
    return null;
  } catch {
    // 没有 Tauri 环境（浏览器 dev-mock）：退化成 URL 参数
    return new URLSearchParams(location.search).get("detached");
  }
}

const label = detachedLabel();

if (label) {
  document.documentElement.dataset.mode = "detached";
  void import("./detached").then((module) => module.bootDetached(label));
} else {
  void import("./main");
}
