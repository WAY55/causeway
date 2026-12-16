/**
 * 常用命令的参数占位符与文件夹路径工具。
 *
 * 占位符语法（避免和 shell 的 `${VAR}` 撞车）：
 *   {{名称}}            必填参数，执行前弹窗让用户填写
 *   {{名称:默认值}}     带默认值，弹窗里预填该值
 * 名称与默认值里都不允许出现 `{` `}`；默认值可以包含冒号（如 URL）。
 */

import type { Snippet } from "./api";
import { dialog, escapeHtml } from "./ui";

export interface SnippetParam {
  name: string;
  defaultValue: string;
}

/** 匹配 {{name}} 或 {{name:default}}；name 不能含冒号，default 可含冒号 */
const PARAM_RE = /\{\{([^{}:]+?)(?::([^{}]*))?\}\}/g;

/** 提取命令里的参数（按首次出现顺序去重，默认值取首次出现的那个） */
export function parseSnippetParams(command: string): SnippetParam[] {
  const out: SnippetParam[] = [];
  const seen = new Set<string>();
  PARAM_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PARAM_RE.exec(command)) !== null) {
    const name = match[1].trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push({ name, defaultValue: (match[2] ?? "").trim() });
  }
  return out;
}

export function hasSnippetParams(command: string): boolean {
  return parseSnippetParams(command).length > 0;
}

/** 把用户填的值代回命令；`values` 里没有的参数用默认值，显式清空则用空串 */
export function applySnippetParams(command: string, values: Record<string, string>): string {
  return command.replace(PARAM_RE, (_whole, rawName: string, rawDefault?: string) => {
    const name = rawName.trim();
    const value = values[name];
    if (value !== undefined) return value;
    return (rawDefault ?? "").trim();
  });
}

/** 文件夹路径规范化：`/` 分段、去空白、去掉空段（`/运维/ /日志/` → `运维/日志`） */
export function normalizeSnippetGroup(group: string): string {
  return group
    .replace(/／/g, "/")
    .split("/")
    .map((part) => part.trim())
    .filter(Boolean)
    .join("/");
}

/**
 * 解析出最终要发送的命令。带参数时先弹窗让用户确认参数（预填默认值），
 * 取消返回 null，调用方据此不发任何内容。
 */
export async function resolveSnippetCommand(snippet: Snippet): Promise<string | null> {
  const params = parseSnippetParams(snippet.command);
  if (!params.length) return snippet.command;
  const result = await dialog({
    title: `填写参数 · ${snippet.name || "常用命令"}`,
    body: `<code class="snippet-param-cmd">${escapeHtml(snippet.command)}</code>`,
    fields: params.map((param, index) => ({
      id: `p${index}`,
      label: param.name,
      value: param.defaultValue,
      placeholder: param.defaultValue || `请输入 ${param.name}`,
      hint: param.defaultValue ? "默认值已预填，可直接确认或修改" : undefined,
    })),
    actions: [{ label: "取消" }, { label: "确定", primary: true }],
  });
  if (!result || result.action === "取消") return null;
  const values: Record<string, string> = {};
  params.forEach((param, index) => {
    values[param.name] = result.values[`p${index}`] ?? param.defaultValue;
  });
  return applySnippetParams(snippet.command, values);
}
