/**
 * 「目标已存在」的统一处理。
 *
 * 后端在上传 / 下载 / 写入前先探一次目标：存在就返回 `CW_EXISTS|{...}`
 * （见 `src-tauri/src/error.rs::exists_error`），而不是静默截断。
 * 这里负责把那段机器可读的错误解析出来，弹一次确认，让调用方决定
 * 「带 overwrite=true 重试」还是「跳过」。
 *
 * 这是一条**前后端契约**：前缀 `CW_EXISTS|` 与字段名改动必须两边同改，
 * 否则界面会把原始串直接当成错误文案弹给用户。
 */

import { formatSize, formatTime } from "./api";
import { dialog, escapeHtml } from "./ui";

export interface ExistsInfo {
  /** remote = 远端已有同名文件（上传/写入时）；local = 本地已有同名文件（下载时） */
  side: "remote" | "local";
  path: string;
  size: number;
  /** Unix 秒；后端拿不到时为 null */
  modified: number | null;
}

const MARK = "CW_EXISTS|";

/** 从错误里认出「目标已存在」。认不出返回 null，调用方按普通错误处理。 */
export function parseExists(error: unknown): ExistsInfo | null {
  const text =
    typeof error === "string" ? error : error instanceof Error ? error.message : String(error ?? "");
  const at = text.indexOf(MARK);
  if (at < 0) return null;
  try {
    const raw = JSON.parse(text.slice(at + MARK.length)) as Record<string, unknown>;
    if (typeof raw.path !== "string") return null;
    return {
      side: raw.side === "local" ? "local" : "remote",
      path: raw.path,
      size: typeof raw.size === "number" ? raw.size : 0,
      modified: typeof raw.modified === "number" ? raw.modified : null,
    };
  } catch {
    return null;
  }
}

export type OverwriteChoice = "overwrite" | "skip" | "all" | null;

/**
 * 覆盖确认框。
 *
 * `remaining` 是本次操作中"后面还有几个可能冲突的文件"：> 0 时多给一个「全部覆盖」，
 * 免得一次传 10 个文件被问 10 遍。默认焦点不在「覆盖」上（危险操作，
 * 见 product/prd/README.md §4.4）。
 */
export function confirmOverwrite(
  info: ExistsInfo,
  options: {
    remaining?: number;
    title?: string;
    /** 覆盖按钮的文字，比如"清空"表示这次覆盖会把文件变空 */
    confirmLabel?: string;
    /** 覆盖后果的一句话说明 */
    note?: string;
  } = {},
): Promise<OverwriteChoice> {
  const where = info.side === "local" ? "本地" : "远端";
  const meta = [info.size ? formatSize(info.size) : "", info.modified ? formatTime(info.modified) : ""]
    .filter(Boolean)
    .join(" · ");
  const remaining = options.remaining ?? 0;

  const body =
    `<p>${where}文件 <code>${escapeHtml(info.path)}</code> 已存在` +
    `${meta ? `（${escapeHtml(meta)}）` : ""}。</p>` +
    `<p class="hint">${escapeHtml(options.note ?? "继续会覆盖原文件，且无法恢复。")}</p>`;

  const skipLabel = remaining > 0 ? "跳过此文件" : "跳过";
  const overwriteLabel = options.confirmLabel ?? "覆盖";
  const actions = [
    { label: "取消" },
    { label: skipLabel },
    ...(remaining > 0 ? [{ label: "全部覆盖" }] : []),
    { label: overwriteLabel, primary: true, danger: true },
  ];

  return dialog({
    title: options.title ?? "目标文件已存在",
    body,
    actions,
  }).then((result) => {
    if (!result) return null;
    if (result.action === overwriteLabel) return "overwrite";
    if (result.action === "全部覆盖") return "all";
    if (result.action === skipLabel) return "skip";
    return null;
  });
}
