/** 历史命令：后端持久化（history.json）的前端镜像。 */

import { api, type HistoryEntry, type HistorySource } from "../api";

let entries: HistoryEntry[] = [];
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

export function getHistory(): HistoryEntry[] {
  return entries;
}

export function onHistoryChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export async function loadHistory(): Promise<void> {
  try {
    entries = await api.historyList();
  } catch {
    entries = [];
  }
  emit();
}

/** 直接用后端推来的快照覆盖本地镜像（MCP 执行命令时界面靠这条更新） */
export function applyHistory(next: HistoryEntry[]): void {
  entries = next;
  emit();
}

export interface HistoryDraft {
  command: string;
  hostId?: string;
  hostName?: string;
  source?: HistorySource;
  exitCode?: number | null;
}

export async function pushHistory(draft: HistoryDraft): Promise<void> {
  const command = draft.command.trim();
  if (!command) return;
  // 先本地插入，界面不必等磁盘往返；随后用后端结果对齐（含去重与截断）
  entries = [
    {
      // 同一毫秒内连续两条会撞 id，用随机串
      id: `local-${crypto.randomUUID()}`,
      command,
      hostId: draft.hostId ?? "",
      hostName: draft.hostName ?? "",
      source: draft.source ?? "exec",
      exitCode: draft.exitCode ?? null,
      at: Date.now(),
    },
    ...entries,
  ].slice(0, 500);
  emit();
  try {
    entries = await api.historyPush(draft);
    emit();
  } catch {
    /* 写盘失败不回滚，下次刷新会以磁盘为准 */
  }
}

export async function removeHistory(id: string): Promise<void> {
  entries = entries.filter((entry) => entry.id !== id);
  emit();
  try {
    entries = await api.historyRemove(id);
    emit();
  } catch {
    await loadHistory();
  }
}

export async function clearHistory(): Promise<void> {
  entries = [];
  emit();
  try {
    await api.historyClear();
  } catch {
    await loadHistory();
  }
}
