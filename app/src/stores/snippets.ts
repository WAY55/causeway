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

export async function touchSnippet(id: string): Promise<void> {
  try {
    items = await api.snippetTouch(id);
    emit();
  } catch {
    /* 计数失败不影响使用 */
  }
}
