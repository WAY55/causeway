import type { Snippet } from "../api";
import { emptySnippet, saveSnippet } from "../stores/snippets";
import { dialog, errorText, toast } from "../ui";

/** 新增 / 编辑常用命令。历史窗格的「收藏」也复用这个对话框。 */
export async function openSnippetEditor(options: { snippet?: Snippet; command?: string } = {}): Promise<void> {
  const source: Snippet = options.snippet
    ? { ...options.snippet }
    : { ...emptySnippet(), command: options.command ?? "" };

  const result = await dialog({
    title: options.snippet ? "编辑常用命令" : "新增常用命令",
    fields: [
      { id: "name", label: "名称", value: source.name, placeholder: "例如 查看磁盘占用" },
      { id: "group", label: "分组（可选）", value: source.group, placeholder: "运维 / 部署 / 日志" },
      {
        id: "command",
        label: "命令",
        value: source.command,
        placeholder: "df -h",
        multiline: true,
        hint: "多行命令会按行依次键入终端",
      },
    ],
    actions: [{ label: "取消" }, { label: "保存", primary: true }],
  });
  if (!result || result.action === "取消") return;

  source.name = result.values.name ?? "";
  source.group = result.values.group ?? "";
  source.command = result.values.command ?? "";
  if (!source.command.trim()) {
    toast("命令内容不能为空", true);
    return;
  }
  try {
    await saveSnippet(source);
    toast(options.snippet ? "已更新常用命令" : "已加入常用命令");
  } catch (error) {
    toast(errorText(error), true);
  }
}
