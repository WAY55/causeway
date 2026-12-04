/**
 * 主机分组树：状态、路径工具与增删改名。
 *
 * 分组的唯一标识是路径字符串（`生产/华东/Web`），主机只记这条路径，
 * 顺序与「空分组」由后端的 `groups.json` 提供（见 `src-tauri/src/groups.rs`）。
 * 前端不自己维护树结构：每次操作以后端返回的 `GroupBook` 为准，
 * 再触发一次主机重载——改名与移动会同时改掉主机上的 group 字段。
 */

import { api, type GroupBook, type Host } from "../api";

/* ------------------------------------------------------------------ 路径工具 */

export function normalizePath(path: string): string {
  return path
    .split("/")
    .map((part) => part.trim())
    .filter(Boolean)
    .join("/");
}

export function joinPath(parent: string, name: string): string {
  const clean = normalizePath(name);
  return parent ? `${parent}/${clean}` : clean;
}

export function parentPath(path: string): string {
  const at = path.lastIndexOf("/");
  return at < 0 ? "" : path.slice(0, at);
}

export function leafName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/** `path` 是否等于 `ancestor` 或位于它下面（空 ancestor = 根） */
export function isWithinPath(path: string, ancestor: string): boolean {
  if (!ancestor) return true;
  return path === ancestor || path.startsWith(`${ancestor}/`);
}

/** 面包屑文案：`生产/华东` → `生产 / 华东` */
export function displayPath(path: string): string {
  return path ? path.split("/").join(" / ") : "未分组";
}

/* ------------------------------------------------------------------ 状态 */

let book: GroupBook = { order: {} };
const listeners = new Set<(next: GroupBook) => void>();

export function getGroupBook(): GroupBook {
  return book;
}

export function onGroupsChange(listener: (next: GroupBook) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function setGroupBook(next: GroupBook): void {
  book = { order: { ...next.order } };
  for (const listener of listeners) listener(book);
}

export async function reloadGroups(): Promise<GroupBook> {
  try {
    setGroupBook(await api.groupsGet());
  } catch {
    // 读不到就保留上一次的快照：主机里的 group 字段仍然能画出树，
    // 清空反而会让整棵分组树瞬间消失。
  }
  return book;
}

/** 显式登记的分组路径（含空分组）。隐式分组由主机字段推出，不在其中。 */
export function declaredPaths(source: GroupBook = book): string[] {
  const paths = new Set<string>();
  for (const [parent, names] of Object.entries(source.order)) {
    for (const name of names) {
      paths.add(joinPath(normalizePath(parent), name));
    }
  }
  return Array.from(paths);
}

/* ------------------------------------------------------------------ 树 */

export interface GroupNode {
  /** 分组路径；根节点是空串 */
  path: string;
  name: string;
  /** 相对根节点的层数，根是 0，顶层分组是 1 */
  depth: number;
  hosts: Host[];
  children: GroupNode[];
  /** 子树里的主机总数（含子分组） */
  count: number;
}

/**
 * 把「主机 + 显式分组」合成一棵树。
 *
 * 顺序：同一层先按 `order` 里登记的顺序，未登记的（隐式分组）按名称排在后面。
 * `keyword` 非空时做两件事：主机按关键词过滤；分组路径本身命中则保留整棵子树。
 * 返回根节点（`path` 为空），未分组主机挂在根节点的 `hosts` 上。
 */
export function buildHostTree(hosts: Host[], source: GroupBook, keyword = ""): GroupNode {
  const kw = keyword.trim().toLowerCase();
  const nodes = new Map<string, GroupNode>();
  const root: GroupNode = { path: "", name: "", depth: 0, hosts: [], children: [], count: 0 };
  nodes.set("", root);

  const ensure = (path: string): GroupNode => {
    const found = nodes.get(path);
    if (found) return found;
    const node: GroupNode = {
      path,
      name: leafName(path),
      depth: 0,
      hosts: [],
      children: [],
      count: 0,
    };
    nodes.set(path, node);
    ensure(parentPath(path)).children.push(node);
    return node;
  };

  for (const [parent, names] of Object.entries(source.order)) {
    for (const name of names) {
      ensure(joinPath(normalizePath(parent), name));
    }
  }
  for (const host of hosts) {
    const path = normalizePath(host.group);
    if (path) ensure(path);
  }
  for (const host of hosts) {
    // 路径里有空白/多余斜杠时也要落到规范化后的节点上
    (nodes.get(normalizePath(host.group)) ?? root).hosts.push(host);
  }

  const sortNode = (node: GroupNode) => {
    const rank = new Map(
      (source.order[node.path] ?? []).map((name, index) => [name, index] as const),
    );
    node.children.sort((a, b) => {
      const ra = rank.get(a.name);
      const rb = rank.get(b.name);
      if (ra !== undefined && rb !== undefined) return ra - rb;
      if (ra !== undefined) return -1;
      if (rb !== undefined) return 1;
      return a.name.localeCompare(b.name, "zh-CN");
    });
    for (const child of node.children) sortNode(child);
  };
  sortNode(root);

  const matchesHost = (host: Host) =>
    [host.name, host.host, host.username, host.group, ...host.tags]
      .join(" ")
      .toLowerCase()
      .includes(kw);

  const applyFilter = (node: GroupNode, keepAll: boolean): boolean => {
    const self = Boolean(kw) && node.path.toLowerCase().includes(kw);
    const inherit = keepAll || self;
    const hosts = inherit ? node.hosts : node.hosts.filter(matchesHost);
    const children = node.children.filter((child) => applyFilter(child, inherit));
    node.hosts = hosts;
    node.children = children;
    node.count = hosts.length + children.reduce((sum, child) => sum + child.count, 0);
    return !kw || self || hosts.length > 0 || children.length > 0;
  };
  applyFilter(root, !kw);

  const assign = (node: GroupNode, depth: number) => {
    node.depth = depth;
    node.hosts.sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
    for (const child of node.children) assign(child, depth + 1);
  };
  assign(root, 0);

  return root;
}

/** 把树摊平成 path → 节点，拖拽时需要按父级算插入位置 */
export function indexTree(root: GroupNode): Map<string, GroupNode> {
  const index = new Map<string, GroupNode>();
  const walk = (node: GroupNode) => {
    index.set(node.path, node);
    for (const child of node.children) walk(child);
  };
  walk(root);
  return index;
}

/* ------------------------------------------------------------------ 操作 */

/**
 * 改名/移动/删除会连带改写主机上的 group 字段，需要宿主刷新一次主机列表。
 * 由 main 在启动时注入（避免 store 反向依赖外壳）。
 */
let refreshHosts: () => Promise<void> = async () => undefined;

export function bindHostsRefresher(fn: () => Promise<void>): void {
  refreshHosts = fn;
}

async function apply(promise: Promise<GroupBook>): Promise<GroupBook> {
  const next = await promise;
  setGroupBook(next);
  try {
    await refreshHosts();
  } catch {
    // 分组本身已经改成功了；主机列表刷新失败不该让调用方误以为操作失败
  }
  return next;
}

export const groupActions = {
  create: (path: string) => apply(api.groupCreate(path)),
  rename: (path: string, name: string) => apply(api.groupRename(path, name)),
  remove: (path: string) => apply(api.groupDelete(path)),
  move: (path: string, parent: string, index: number) =>
    apply(api.groupMove(path, parent, index)),
};
