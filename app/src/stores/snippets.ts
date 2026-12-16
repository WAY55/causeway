/** 常用命令：后端持久化（snippets.json）的前端镜像。 */

import { api, type Snippet } from "../api";

let items: Snippet[] = [];
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

export function getSnippets(): Snippet[] {
  return items;
}

export function onSnippetsChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export async function loadSnippets(): Promise<void> {
  try {
    items = await api.snippetList();
  } catch {
    items = [];
  }
  emit();
}

export function emptySnippet(): Snippet {
  return {
    id: "",
    name: "",
    command: "",
    group: "",
    uses: 0,
    createdAt: 0,
    lastUsedAt: 0,
  };
}

export async function saveSnippet(snippet: Snippet): Promise<Snippet> {
  const saved = await api.snippetSave(snippet);
  await loadSnippets();
  return saved;
}

export async function deleteSnippet(id: string): Promise<void> {
  items = items.filter((item) => item.id !== id);
  emit();
  try {
    items = await api.snippetDelete(id);
    emit();
  } catch {
    await loadSnippets();
  }
}

/**
 * 批量改写命令的分组：`rewrite` 返回 null 表示这条不动，返回字符串则覆盖 group。
 * 用于重命名分组（改写整棵子树的前缀）与删除分组（统一移到上一级）。
 * 返回实际改动的条数；中途失败也会重新拉一次列表，界面不会停在半截状态。
 */
export async function rewriteSnippetGroups(
  rewrite: (group: string) => string | null,
): Promise<number> {
  const changes = items
    .map((item) => ({ item, next: rewrite(item.group) }))
    .filter((change): change is { item: Snippet; next: string } => change.next !== null && change.next !== change.item.group);
  if (!changes.length) return 0;
  try {
    for (const { item, next } of changes) {
      await api.snippetSave({ ...item, group: next });
    }
    return changes.length;
  } finally {
    await loadSnippets();
  }
}

export async function touchSnippet(id: string): Promise<void> {
  try {
    items = await api.snippetTouch(id);
    emit();
  } catch {
    /* 计数失败不影响使用 */
  }
}
