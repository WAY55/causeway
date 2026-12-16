/**
 * 开发期浏览器垫片（仅 `npm run dev` 且不在 Tauri 里时加载）。
 *
 * 目的：让界面设计可以在普通浏览器里预览与截图——窗格布局、主题切换、
 * 多会话状态机全都能跑，只有真正的 SSH 连接是假的。
 * 打包进 Tauri 时 `__TAURI_INTERNALS__` 一定存在，这段代码不会加载。
 */

import type { HistoryEntry, SessionInfo, Snippet } from "./api";

interface TauriInternals {
  transformCallback(callback: (event: unknown) => void, once?: boolean): number;
  invoke(cmd: string, args?: Record<string, unknown>): Promise<unknown>;
  convertFileSrc(path: string): string;
}

type Handler = (event: unknown) => void;

const callbacks = new Map<number, Handler>();
const listeners = new Map<string, Set<number>>();

let callbackSeq = 1;
let eventSeq = 1;

/** UTF-8 安全的 base64：btoa 只吃 Latin-1，中文/符号输出会直接抛错 */
function toBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** toBase64 的逆运算：先还原字节再按 UTF-8 解码，否则中文输入会双重编码 */
function fromBase64(data: string): string {
  const binary = atob(data);
  const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

function emit(event: string, payload: unknown): void {
  const ids = listeners.get(event);
  if (!ids) return;
  for (const id of ids) {
    const handler = callbacks.get(id);
    if (handler) handler({ event, id, payload });
  }
}

const STORAGE = "causeway.dev-mock";

interface MockHost {
  id: string;
  name: string;
  host: string;
  port: number;
  username: string;
  auth: "password" | "key";
  privateKeyPath: string;
  group: string;
  tags: string[];
  note: string;
  connectTimeoutMs: number;
  permission: { mode: "inherit" | "custom"; level: "askAll" | "askBlacklist" | "allowAll" };
  rememberCredentials: boolean;
  hasPassword: boolean;
  production: boolean;
}

interface MockState {
  hosts: MockHost[];
  /** 分组树：父路径 → 子分组顺序（与后端 groups.json 同形） */
  groups: { order: Record<string, string[]> };
  sessions: SessionInfo[];
  history: HistoryEntry[];
  snippets: Snippet[];
  ui: unknown;
  settings: {
    permissions: {
      global: "askAll" | "askBlacklist" | "allowAll";
      groups: Record<string, { mode: "inherit" | "custom"; level: "askAll" | "askBlacklist" | "allowAll" }>;
      blacklist: string[];
    };
    execTimeoutMs: number;
    connectTimeoutMs: number;
    mcp: { enabled: boolean; autoStart: boolean; port: number; token: string };
    lock: {
      enabled: boolean;
      idleMinutes: number;
      shortcut: string;
    };
  };
}

/** 浏览器预览里的「出厂黑名单」，只用于演示「恢复默认」 */
const DEFAULT_BLACKLIST = [
  "rm",
  "dd",
  "mkfs",
  "shutdown",
  "reboot",
  "systemctl",
  "chmod",
  "chown",
  "mv",
  "iptables",
  "userdel",
  "crontab",
  "docker",
  "kubectl",
  "mysql",
  "psql",
];

function seed(): MockState {
  const hosts: MockHost[] = [
    {
      id: "h-web",
      name: "生产 Web",
      host: "10.20.0.11",
      port: 22,
      username: "deploy",
      auth: "password",
      privateKeyPath: "",
      group: "生产/华东/Web",
      tags: ["nginx"],
      note: "",
      connectTimeoutMs: 15000,
      permission: { mode: "inherit", level: "askAll" },
      rememberCredentials: true,
      hasPassword: true,
      production: true,
    },
    {
      id: "h-db",
      name: "主库 MySQL",
      host: "10.20.0.24",
      port: 22,
      username: "root",
      auth: "key",
      privateKeyPath: "~/.ssh/id_ed25519",
      group: "生产/华东/数据库",
      tags: ["db"],
      note: "",
      connectTimeoutMs: 15000,
      permission: { mode: "custom", level: "askAll" },
      rememberCredentials: true,
      hasPassword: false,
      production: true,
    },
    {
      id: "h-stage",
      name: "预发环境",
      host: "10.30.1.7",
      port: 2222,
      username: "ops",
      auth: "password",
      privateKeyPath: "",
      group: "测试",
      tags: [],
      note: "",
      connectTimeoutMs: 15000,
      permission: { mode: "inherit", level: "askAll" },
      // 演示「不记住口令」：每次连接都会弹窗要口令
      rememberCredentials: false,
      hasPassword: false,
      production: false,
    },
    {
      id: "h-edge",
      name: "跳板机",
      host: "bastion.example.com",
      port: 22,
      username: "zeng",
      auth: "key",
      privateKeyPath: "~/.ssh/id_rsa",
      group: "网络",
      tags: ["bastion"],
      note: "",
      connectTimeoutMs: 15000,
      permission: { mode: "custom", level: "askBlacklist" },
      rememberCredentials: true,
      hasPassword: false,
      production: false,
    },
  ];

  const now = Date.now();
  const history: HistoryEntry[] = [
    { command: "systemctl status nginx --no-pager", hostName: "生产 Web", hostId: "h-web", source: "mcp", exitCode: 0, at: now - 42_000 },
    { command: "df -h", hostName: "生产 Web", hostId: "h-web", source: "terminal", exitCode: 0, at: now - 5 * 60_000 },
    { command: "tail -n 100 /var/log/nginx/error.log", hostName: "生产 Web", hostId: "h-web", source: "exec", exitCode: 0, at: now - 22 * 60_000 },
    { command: "docker ps --format '{{.Names}}\\t{{.Status}}'", hostName: "预发环境", hostId: "h-stage", source: "exec", exitCode: 0, at: now - 66 * 60_000 },
    { command: "mysql -e 'show processlist'", hostName: "主库 MySQL", hostId: "h-db", source: "terminal", exitCode: 1, at: now - 3 * 3600_000 },
  ].map((entry, index) => ({ id: `hist-${index}`, ...entry })) as HistoryEntry[];

  const snippets: Snippet[] = [
    {
      id: "sn-1",
      name: "磁盘占用",
      command: "df -h",
      group: "巡检",
      uses: 12,
      createdAt: now - 86400_000,
      lastUsedAt: now - 3600_000,
    },
    {
      id: "sn-2",
      name: "占用最高的进程",
      command: "ps aux --sort=-%cpu | head -n 10",
      group: "巡检",
      uses: 7,
      createdAt: now - 86400_000,
      lastUsedAt: now - 7200_000,
    },
    {
      id: "sn-3",
      name: "查看 nginx 错误日志",
      command: "tail -n 200 /var/log/nginx/error.log",
      group: "日志/Web",
      uses: 4,
      createdAt: now - 86400_000,
      lastUsedAt: now - 5400_000,
    },
    {
      id: "sn-4",
      name: "重启服务",
      command: "sudo systemctl restart {{service:nginx}} && systemctl status {{service}} --no-pager",
      group: "运维/服务",
      uses: 2,
      createdAt: now - 86400_000,
      lastUsedAt: now - 10800_000,
    },
  ];

  return {
    hosts,
    groups: {
      order: {
        "": ["生产", "测试", "网络"],
        生产: ["华东", "华北"],
        "生产/华东": ["Web", "数据库"],
      },
    },
    sessions: [],
    history,
    snippets,
    ui: null,
    settings: {
      permissions: {
        global: "askAll",
        groups: {
          测试: { mode: "custom", level: "allowAll" },
        },
        blacklist: [...DEFAULT_BLACKLIST],
      },
      execTimeoutMs: 60000,
      connectTimeoutMs: 15000,
      mcp: { enabled: false, autoStart: true, port: 39217, token: "dev-token" },
      // 软件锁出厂关闭，与真实后端一致
      lock: { enabled: false, idleMinutes: 15, shortcut: "Ctrl+Alt+L" },
    },
  };
}

function load(): MockState {
  const base = seed();
  try {
    const raw = localStorage.getItem(STORAGE);
    if (!raw) return base;
    const saved = JSON.parse(raw) as Partial<MockState>;
    // 旧版 localStorage 里没有 permission / rememberCredentials / production 字段，补默认值
    const hosts = (saved.hosts ?? base.hosts).map((host) => ({
      ...host,
      permission: host.permission ?? { mode: "inherit" as const, level: "askAll" as const },
      rememberCredentials: host.rememberCredentials ?? true,
      production: host.production ?? false,
    }));
    return { ...base, ...saved, hosts, groups: saved.groups ?? base.groups, sessions: [] };
  } catch {
    return base;
  }
}

/* ------------------------------------------------------------ 分组树的浏览器版实现
 * 只求「操作后界面正确」，不做严格的同名校验之外的边界检查；
 * 真正的语义在 src-tauri/src/groups.rs。 */

function normalizePath(path: string): string {
  return path
    .split("/")
    .map((part) => part.trim())
    .filter(Boolean)
    .join("/");
}

function joinPath(parent: string, name: string): string {
  const clean = normalizePath(name);
  return parent ? `${parent}/${clean}` : clean;
}

function parentOf(path: string): string {
  const at = path.lastIndexOf("/");
  return at < 0 ? "" : path.slice(0, at);
}

function leafOf(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

function isWithin(path: string, ancestor: string): boolean {
  if (!ancestor) return true;
  return path === ancestor || path.startsWith(`${ancestor}/`);
}

function ensureGroupPath(order: Record<string, string[]>, path: string): void {
  let cursor = "";
  for (const part of path.split("/").filter(Boolean)) {
    const list = (order[cursor] ??= []);
    if (!list.includes(part)) list.push(part);
    cursor = cursor ? `${cursor}/${part}` : part;
  }
}

/** 键前缀改写（分组改名 / 移动子树） */
function rekeyOrder(order: Record<string, string[]>, old: string, next: string): void {
  for (const [key, value] of Object.entries(order)) {
    if (!isWithin(key, old)) continue;
    delete order[key];
    order[key === old ? next : `${next}${key.slice(old.length)}`] = value;
  }
}

export function installMockBackend(): void {
  const state = load();
  const save = () => {
    try {
      localStorage.setItem(
        STORAGE,
        JSON.stringify({
          hosts: state.hosts,
          groups: state.groups,
          history: state.history,
          snippets: state.snippets,
          ui: state.ui,
        }),
      );
    } catch {
      /* 忽略配额错误 */
    }
  };

  const shellTimers = new Map<string, number[]>();
  /** 每个会话的当前输入行：mock 也要像真 shell 那样等回车才执行 */
  const lineBuffers = new Map<string, string>();

  /**
   * 软件锁的假实现：口令只留在内存（刷新即失效），
   * 够用来核对锁屏、错误提示与状态栏；真实校验在 Rust 侧。
   */
  let lockPassword = "";
  let lockLocked = false;
  let lockFailures = 0;
  const lockPayload = () => ({
    enabled: state.settings.lock.enabled,
    locked: lockLocked,
    hasPassword: lockPassword.length > 0,
    idleMinutes: state.settings.lock.idleMinutes,
    shortcut: state.settings.lock.shortcut,
    failures: lockFailures,
    cooldownSecs: 0,
  });

  /** 开机自启在浏览器里没有系统登录项可写，只留一份内存态好核对开关样式 */
  let startupEnabled = false;
  const startupPayload = () => ({
    enabled: startupEnabled,
    supported: true,
    target: startupEnabled ? "（浏览器预览：不会真的登记）" : "",
  });

  const internals: TauriInternals = {
    transformCallback(callback, once) {
      const id = callbackSeq++;
      callbacks.set(
        id,
        once
          ? (event) => {
              callbacks.delete(id);
              callback(event);
            }
          : callback,
      );
      return id;
    },
    convertFileSrc: (path) => path,
    async invoke(cmd, args = {}) {
      const a = args as Record<string, never>;
      switch (cmd) {
        case "plugin:event|listen": {
          const event = a.event as unknown as string;
          const handlerId = a.handler as unknown as number;
          let set = listeners.get(event);
          if (!set) {
            set = new Set();
            listeners.set(event, set);
          }
          set.add(handlerId);
          return eventSeq++;
        }
        case "plugin:event|unlisten": {
          const event = a.event as unknown as string;
          listeners.get(event)?.delete(a.eventId as unknown as number);
          return null;
        }
        case "plugin:dialog|save":
          // 预览模式没有原生保存对话框，给一个假路径让导出流程能走完
          return "C:\\Users\\预览\\causeway-hosts.json";
        case "plugin:dialog|open":
          return "C:\\Users\\预览\\causeway-hosts.json";
        case "ui_get":
          return state.ui;
        case "ui_save":
          state.ui = a.ui;
          save();
          return null;
        case "get_hosts":
          return state.hosts;
        case "groups_get":
          return state.groups;
        case "group_create": {
          const path = normalizePath(a.path as unknown as string);
          if (!path) throw "分组名不能为空";
          ensureGroupPath(state.groups.order, path);
          save();
          return state.groups;
        }
        case "group_rename": {
          const path = normalizePath(a.path as unknown as string);
          const name = String(a.name ?? "").trim();
          if (!name) throw "分组名不能为空";
          if (name.includes("/")) throw "分组名不能包含 /";
          const parent = parentOf(path);
          const oldName = leafOf(path);
          const next = joinPath(parent, name);
          if (next === path) return state.groups;
          const siblings = state.groups.order[parent] ?? [];
          if (siblings.includes(name)) throw `同一层级下已有分组「${name}」`;
          const at = siblings.indexOf(oldName);
          if (at >= 0) siblings[at] = name;
          rekeyOrder(state.groups.order, path, next);
          ensureGroupPath(state.groups.order, next);
          for (const host of state.hosts) {
            const current = normalizePath(host.group);
            if (isWithin(current, path)) {
              host.group = current === path ? next : `${next}${current.slice(path.length)}`;
            }
          }
          const rules = state.settings.permissions.groups;
          for (const key of Object.keys(rules)) {
            if (!isWithin(normalizePath(key), path)) continue;
            const rule = rules[key];
            delete rules[key];
            rules[key === path ? next : `${next}${key.slice(path.length)}`] = rule;
          }
          save();
          return state.groups;
        }
        case "group_delete": {
          const path = normalizePath(a.path as unknown as string);
          const parent = parentOf(path);
          const name = leafOf(path);
          for (const key of Object.keys(state.groups.order)) {
            if (key === path || key.startsWith(`${path}/`)) delete state.groups.order[key];
          }
          state.groups.order[parent] = (state.groups.order[parent] ?? []).filter(
            (item) => item !== name,
          );
          for (const host of state.hosts) {
            if (isWithin(normalizePath(host.group), path)) host.group = parent;
          }
          const rules = state.settings.permissions.groups;
          for (const key of Object.keys(rules)) {
            if (isWithin(normalizePath(key), path)) delete rules[key];
          }
          save();
          return state.groups;
        }
        case "group_move": {
          const path = normalizePath(a.path as unknown as string);
          const parent = normalizePath(a.parent as unknown as string);
          const index = Math.max(0, Number(a.index ?? 0) || 0);
          if (isWithin(parent, path)) throw "不能把分组移动到它自己或它的子分组里";
          const name = leafOf(path);
          const oldParent = parentOf(path);
          const next = joinPath(parent, name);
          if (next !== path) {
            if ((state.groups.order[parent] ?? []).includes(name)) {
              throw `目标层级下已有分组「${name}」`;
            }
            rekeyOrder(state.groups.order, path, next);
            for (const host of state.hosts) {
              const current = normalizePath(host.group);
              if (isWithin(current, path)) {
                host.group = current === path ? next : `${next}${current.slice(path.length)}`;
              }
            }
            const rules = state.settings.permissions.groups;
            for (const key of Object.keys(rules)) {
              if (!isWithin(normalizePath(key), path)) continue;
              const rule = rules[key];
              delete rules[key];
              rules[key === path ? next : `${next}${key.slice(path.length)}`] = rule;
            }
          }
          state.groups.order[oldParent] = (state.groups.order[oldParent] ?? []).filter(
            (item) => item !== name,
          );
          const target = (state.groups.order[parent] ??= []);
          if (!target.includes(name)) target.splice(Math.min(index, target.length), 0, name);
          save();
          return state.groups;
        }
        case "save_host": {
          const host = a.host as unknown as MockHost;
          const password = (a.password as unknown as string) ?? "";
          const index = state.hosts.findIndex((item) => item.id === host.id);
          if (!host.id) host.id = `h-${Date.now()}`;
          // 与后端一致：只有勾了「记住」才留下 hasPassword 标记
          if (password) host.hasPassword = Boolean(host.rememberCredentials);
          else if (!host.rememberCredentials) host.hasPassword = false;
          if (index >= 0) state.hosts[index] = host;
          else state.hosts.push(host);
          save();
          emit("hosts:changed", { action: index >= 0 ? "update" : "add", id: host.id });
          return host;
        }
        case "duplicate_host": {
          const source = state.hosts.find((item) => item.id === (a.hostId as unknown as string));
          if (!source) throw "主机不存在";
          const base = `${source.name.trim()} 副本`;
          let name = base;
          let seq = 2;
          while (state.hosts.some((item) => item.name === name)) {
            name = `${base} ${seq++}`;
          }
          // 浏览器里没有真实密钥环，沿用原主机的 hasPassword 标记做演示即可
          const copy: MockHost = {
            ...source,
            id: `h-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            name,
          };
          state.hosts.push(copy);
          save();
          emit("hosts:changed", { action: "add", id: copy.id });
          return copy;
        }
        case "unlock_host":
          return null;
        case "delete_host": {
          const id = a.hostId as unknown as string;
          state.hosts = state.hosts.filter((item) => item.id !== id);
          save();
          emit("hosts:changed", { action: "delete", id });
          return null;
        }
        case "export_hosts": {
          // 浏览器预览没有真的文件系统：按真实规则算出报告，但不落盘。
          // 明文口令要从密钥环读，这里只报「几台会带口令」，用于核对提示文案。
          const ids = (a.hostIds as unknown as string[]) ?? [];
          const includePassword = Boolean(a.includePassword);
          const includePrivateKey = Boolean(a.includePrivateKey);
          const picked = state.hosts.filter((host) => ids.includes(host.id));
          const withPassword = includePassword
            ? picked.filter((host) => host.hasPassword).length
            : 0;
          const withKey = includePrivateKey
            ? picked.filter((host) => Boolean(host.privateKeyPath)).length
            : 0;
          return {
            path: (a.path as unknown as string) ?? "（浏览器预览：未写入文件）",
            count: picked.length,
            withPassword,
            missingPassword: 0,
            withKey,
            missingKey: 0,
            includePassword,
            includePrivateKey,
            encrypted: Boolean(a.password),
          };
        }
        case "test_connection":
          return 42;
        case "test_host":
          // 草稿试连：不落盘，直接给个耗时
          return 42;
        case "import_encrypted":
          return false;
        case "import_preview": {
          // 浏览器预览没有文件系统：给一份固定的预览数据，覆盖「重复 / 同名 / 带口令 / 坏条目」
          const first = state.hosts[0];
          const previewHosts = [
            {
              index: 0,
              name: first ? first.name : "生产 Web",
              host: first ? first.host : "10.20.0.11",
              port: first ? first.port : 22,
              username: first ? first.username : "deploy",
              group: first ? first.group : "生产/华东/Web",
              tags: first ? first.tags : ["nginx"],
              production: true,
              passwordMode: "plaintext",
              hasPrivateKey: true,
              duplicate: Boolean(first),
              nameTaken: true,
            },
            {
              index: 1,
              name: "备份跳板",
              host: "10.9.9.9",
              port: 2222,
              username: "ops",
              group: "导入/备份",
              tags: ["backup"],
              production: false,
              passwordMode: "none",
              hasPrivateKey: false,
              duplicate: false,
              nameTaken: false,
            },
            {
              index: 2,
              name: "监控机",
              host: "10.8.8.8",
              port: 22,
              username: "monitor",
              group: "",
              tags: [],
              production: false,
              passwordMode: "hash",
              hasPrivateKey: false,
              duplicate: false,
              nameTaken: false,
            },
          ];
          return {
            path: (a.path as unknown as string) ?? "",
            version: 1,
            generator: "Causeway 1.1.0",
            exportedAt: new Date().toISOString(),
            includePassword: true,
            includePrivateKey: true,
            encrypted: false,
            hostCount: previewHosts.length,
            hosts: previewHosts,
            rejected: [{ index: 3, reason: "第 4 条：缺少地址" }],
          };
        }
        case "import_hosts": {
          const indexes = (a.indexes as unknown as number[]) ?? [];
          const mode = (a.mode as unknown as string) ?? "skip";
          const source = state.hosts[0];
          let added = 0;
          let skipped = 0;
          let replaced = 0;
          let renamed = 0;
          for (const index of indexes) {
            if (index === 0) {
              if (mode === "skip") {
                skipped += 1;
                continue;
              }
              if (mode === "replace") {
                replaced += 1;
                continue;
              }
              // copy：另加一台，名字按真实规则加后缀
              if (source) {
                const name = `${source.name}（导入）`;
                state.hosts.push({
                  ...source,
                  id: `h-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
                  name,
                  hasPassword: false,
                });
                added += 1;
                renamed += 1;
              }
              continue;
            }
            const name = index === 1 ? "备份跳板" : "监控机";
            const host = index === 1 ? "10.9.9.9" : "10.8.8.8";
            state.hosts.push({
              id: `h-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
              name,
              host,
              port: index === 1 ? 2222 : 22,
              username: index === 1 ? "ops" : "monitor",
              auth: "password",
              privateKeyPath: "",
              group: index === 1 ? "导入/备份" : "",
              tags: [],
              note: "",
              connectTimeoutMs: 15000,
              permission: { mode: "inherit", level: "askAll" },
              rememberCredentials: true,
              hasPassword: false,
              production: false,
            });
            added += 1;
          }
          save();
          emit("hosts:changed", { action: "add", id: "" });
          return {
            added,
            skipped,
            replaced,
            renamed,
            withPassword: 0,
            passwordFailed: 0,
            withKey: 0,
            keyFailed: 0,
          };
        }
        case "get_settings":
          return state.settings;
        case "save_settings":
          state.settings = a.settings as unknown as MockState["settings"];
          return state.settings;
        case "lock_state":
          return lockPayload();
        case "lock_set_password": {
          const current = (a.current as unknown as string) ?? null;
          const next = a.next as unknown as string;
          if (lockPassword && current !== lockPassword) throw "当前密码不正确";
          if (!next || next.trim().length < 4) throw "解锁密码至少 4 位";
          lockPassword = next;
          lockFailures = 0;
          return lockPayload();
        }
        case "lock_set_enabled": {
          const enabled = Boolean(a.enabled);
          const password = (a.password as unknown as string) ?? "";
          if (enabled && !lockPassword) throw "请先设置解锁密码";
          if (!enabled && lockPassword && password !== lockPassword) {
            throw "密码错误，还可尝试 4 次";
          }
          state.settings.lock.enabled = enabled;
          if (!enabled) {
            lockLocked = false;
            lockFailures = 0;
          }
          return lockPayload();
        }
        case "lock_set_idle":
          state.settings.lock.idleMinutes = Math.max(0, Number(a.minutes) || 0);
          return lockPayload();
        case "lock_set_shortcut":
          state.settings.lock.shortcut = String(a.shortcut ?? "");
          return lockPayload();
        case "lock_now":
          if (!state.settings.lock.enabled) throw "软件锁未启用";
          lockLocked = true;
          return lockPayload();
        case "lock_unlock": {
          const password = a.password as unknown as string;
          if (!lockPassword || password !== lockPassword) {
            lockFailures += 1;
            throw `密码错误，还可尝试 ${Math.max(0, 5 - lockFailures)} 次`;
          }
          lockLocked = false;
          lockFailures = 0;
          return lockPayload();
        }
        case "startup_state":
          return startupPayload();
        case "startup_set":
          startupEnabled = Boolean(a.enabled);
          return startupPayload();
        case "app_info":
          return {
            version: "dev",
            dataDir: "（浏览器预览：内存态）",
            logPath: "（浏览器预览：内存态）",
            permission: state.settings.permissions.global,
          };
        case "session_list":
          return state.sessions;
        case "shell_open": {
          const sessionId = a.sessionId as unknown as string;
          const host = state.hosts.find((item) => item.id === (a.hostId as unknown as string));
          const info: SessionInfo = {
            id: sessionId,
            hostId: host?.id ?? "",
            hostName: host?.name ?? "未知",
            address: `${host?.username ?? "user"}@${host?.host ?? "127.0.0.1"}:${host?.port ?? 22}`,
            title: (a.title as unknown as string) || host?.name || "会话",
            kind: "shell",
            status: "connecting",
            since: new Date().toISOString(),
            term: "xterm-256color",
            message: "",
          };
          // 断线重连会带着同一个会话 id 再来一次，先清掉旧记录免得列表里出两条
          state.sessions = state.sessions.filter((item) => item.id !== sessionId);
          state.sessions.push(info);
          const timers: number[] = [];
          timers.push(
            window.setTimeout(() => {
              const target = state.sessions.find((item) => item.id === sessionId);
              if (!target) return;
              target.status = "open";
              emit("session:status", { sessionId, status: "open", message: "", session: target });
              emit("ssh:data", {
                sessionId,
                data: toBase64(`Welcome to mock Ubuntu 24.04 LTS (GNU/Linux 6.8.0 x86_64)\r\n\r\n`),
                });
              emit("ssh:data", { sessionId, data: toBase64(prompt(host)) });
            }, 320),
          );
          shellTimers.set(sessionId, timers);
          return info;
        }
        case "shell_write": {
          const sessionId = a.sessionId as unknown as string;
          const text = fromBase64(a.data as unknown as string);
          const session = state.sessions.find((item) => item.id === sessionId);
          if (!session) return null;
          const host = state.hosts.find((h) => h.id === session.hostId);
          let buffer = lineBuffers.get(sessionId) ?? "";
          let echo = "";
          for (const ch of text) {
            if (ch === "\r") {
              const command = buffer.trim();
              buffer = "";
              // exit / logout 在真实主机上会关掉 shell：预览里也照此断开，
              // 这样才能验证「断线后按 Enter 重连」这条路径
              if (command === "exit" || command === "logout") {
                emit("ssh:data", {
                  sessionId,
                  data: toBase64(`${echo}\r\nConnection to ${host?.host ?? "mock"} closed.\r\n`),
                });
                session.status = "closed";
                session.message = "远端主动断开";
                emit("session:status", {
                  sessionId,
                  status: "closed",
                  message: session.message,
                  session,
                });
                emit("ssh:closed", { sessionId, reason: session.message });
                lineBuffers.delete(sessionId);
                return null;
              }
              emit("ssh:data", {
                sessionId,
                data: toBase64(`${echo}\r\n${fakeOutput(command)}\r\n${prompt(host)}`),
              });
              echo = "";
            } else if (ch === "\n") {
              // 换行由 \r 统一处理，避免空行多一次提示符
            } else if (ch === "\x7f" || ch === "\b") {
              if (buffer.length) {
                buffer = buffer.slice(0, -1);
                echo += "\b \b";
              }
            } else if (ch === "\x03") {
              buffer = "";
              echo += "^C";
            } else {
              buffer += ch;
              echo += ch;
            }
          }
          lineBuffers.set(sessionId, buffer);
          // 键入过程即时回显（真实终端由远端回显，这里必须自己补）
          if (echo) emit("ssh:data", { sessionId, data: toBase64(echo) });
          return null;
        }
        case "shell_resize":
          return null;
        case "shell_pending":
          // 浏览器预览里没有真正的 pty，队列永远是空的
          return 0;
        case "zmodem_open_read":
          throw "浏览器预览不支持 rz / sz";
        case "zmodem_read_chunk":
          return null;
        case "zmodem_open_write": {
          const dir = String(a.dir ?? "");
          const name = String(a.name ?? "download");
          return { handle: 1, path: `${dir}/${name}`, name };
        }
        case "zmodem_write_chunk":
          return 0;
        case "zmodem_close_handle":
          return null;
        case "shell_close": {
          const sessionId = a.sessionId as unknown as string;
          shellTimers.get(sessionId)?.forEach((timer) => window.clearTimeout(timer));
          shellTimers.delete(sessionId);
          lineBuffers.delete(sessionId);
          state.sessions = state.sessions.filter((item) => item.id !== sessionId);
          return null;
        }
        case "session_rename": {
          const session = state.sessions.find((item) => item.id === (a.sessionId as unknown as string));
          if (session) session.title = a.title as unknown as string;
          return session;
        }
        case "exec_command": {
          const command = a.command as unknown as string;
          return {
            stdout: fakeOutput(command),
            stderr: "",
            exitCode: 0,
            elapsedMs: 128,
            timedOut: false,
            truncated: false,
          };
        }
        case "sftp_list":
          return [
            { name: "var", path: "/var", isDir: true, size: 4096, modified: 0, permissions: 493 },
            { name: "etc", path: "/etc", isDir: true, size: 4096, modified: 0, permissions: 493 },
            { name: "app", path: "/app", isDir: true, size: 4096, modified: 0, permissions: 493 },
            { name: "README.md", path: "/README.md", isDir: false, size: 2048, modified: 0, permissions: 420 },
          ];
        /* 文件管理窗格：只做「够用来预览界面」的假数据，不模拟权限语义 */
        case "files_home":
          return { path: a.elevated ? "/root" : "/home/demo" };
        case "files_list": {
          const dir = String(a.path ?? "/");
          const at = (name: string, isDir: boolean, size: number, mode: number) => ({
            name,
            path: dir === "/" ? `/${name}` : `${dir}/${name}`,
            isDir,
            isLink: false,
            size,
            modified: Math.floor(Date.now() / 1000) - 3600,
            permissions: (isDir ? 0o040000 : 0o100000) | mode,
            owner: a.elevated ? "root" : "demo",
            group: a.elevated ? "root" : "demo",
          });
          if (dir === "/" || dir === "/home") {
            return [at("home", true, 4096, 0o755), at("etc", true, 4096, 0o755), at("var", true, 4096, 0o755)];
          }
          if (dir === "/root") {
            return [
              at(".bashrc", false, 3771, 0o644),
              at(".ssh", true, 4096, 0o700),
              at("deploy.sh", false, 812, 0o755),
            ];
          }
          return [
            at("logs", true, 4096, 0o755),
            at("app.conf", false, 2048, 0o644),
            at("README.md", false, 4096, 0o644),
            at("backup.tar.gz", false, 8_388_608, 0o600),
            at(".env", false, 96, 0o600),
          ];
        }
        case "files_read":
          return { path: a.path, content: "aGVsbG8gZnJvbSBkZXYtbW9jaw==", size: 20 };
        case "files_sudo_state":
          return null;
        case "files_sudo_start":
          // 空口令 = 后端会返回「需要 sudo 密码」，界面据此弹密码框
          if (!a.password) {
            throw "需要 sudo 密码";
          }
          return { user: "root", uid: 0, method: "password", home: "/root" };
        case "files_sudo_stop":
        case "files_write":
        case "files_mkdir":
        case "files_remove":
        case "files_rename":
        case "files_chmod":
        case "files_upload":
        case "files_download":
          return null;
        case "tunnel_list":
          return [];
        case "history_list":
          return state.history;
        case "history_push": {
          const command = (a.command as unknown as string).trim();
          if (command && state.history[0]?.command !== command) {
            state.history.unshift({
              id: `hist-${Date.now()}`,
              command,
              hostId: (a.hostId as unknown as string) ?? "",
              hostName: (a.hostName as unknown as string) ?? "",
              source: (a.source as unknown as string) ?? "exec",
              exitCode: (a.exitCode as unknown as number) ?? null,
              at: Date.now(),
            });
          }
          save();
          return state.history;
        }
        case "history_remove":
          state.history = state.history.filter((item) => item.id !== (a.id as unknown as string));
          save();
          return state.history;
        case "history_clear":
          state.history = [];
          save();
          return null;
        case "snippet_list":
          return state.snippets;
        case "snippet_save": {
          const snippet = a.snippet as unknown as Snippet;
          if (!snippet.id) {
            snippet.id = `sn-${Date.now()}`;
            snippet.createdAt = Date.now();
            state.snippets.push(snippet);
          } else {
            state.snippets = state.snippets.map((item) => (item.id === snippet.id ? { ...item, ...snippet } : item));
          }
          save();
          return snippet;
        }
        case "snippet_delete":
          state.snippets = state.snippets.filter((item) => item.id !== (a.id as unknown as string));
          save();
          return state.snippets;
        case "snippet_touch": {
          state.snippets = state.snippets.map((item) =>
            item.id === (a.id as unknown as string)
              ? { ...item, uses: item.uses + 1, lastUsedAt: Date.now() }
              : item,
          );
          save();
          return state.snippets;
        }
        case "permission_defaults":
          return [...DEFAULT_BLACKLIST];
        case "mcp_status":
          return {
            enabled: false,
            autoStart: state.settings.mcp.autoStart,
            port: state.settings.mcp.port,
            token: state.settings.mcp.token,
            url: `http://127.0.0.1:${state.settings.mcp.port}/mcp`,
          };
        case "mcp_set_autostart":
          state.settings.mcp.autoStart = Boolean(a.enabled);
          return {
            enabled: false,
            autoStart: state.settings.mcp.autoStart,
            port: state.settings.mcp.port,
            token: state.settings.mcp.token,
            url: `http://127.0.0.1:${state.settings.mcp.port}/mcp`,
          };
        case "mcp_config":
          return "（浏览器预览不提供 MCP 配置）";
        case "mcp_start":
          return {
            enabled: true,
            autoStart: state.settings.mcp.autoStart,
            port: state.settings.mcp.port,
            token: state.settings.mcp.token,
            url: `http://127.0.0.1:${state.settings.mcp.port}/mcp`,
          };
        case "mcp_stop":
        case "mcp_confirm":
        case "tunnel_start":
        case "tunnel_stop":
        case "sftp_close":
        case "sftp_write":
        case "sftp_mkdir":
        case "sftp_remove":
          return null;
        default:
          return null;
      }
    },
  };

  (window as unknown as { __TAURI_INTERNALS__: TauriInternals }).__TAURI_INTERNALS__ = internals;
  // @tauri-apps/api 在 unlisten 时会先调这个事件层内部对象，缺了它每次重启
  // 都会抛 "reading 'unregisterListener'"（真实 Tauri 里由事件插件注入）
  (
    window as unknown as {
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: (event: string, eventId: number) => void };
    }
  ).__TAURI_EVENT_PLUGIN_INTERNALS__ = {
    unregisterListener(event, eventId) {
      listeners.get(event)?.delete(eventId);
      callbacks.delete(eventId);
    },
  };
}

function prompt(host?: { username?: string; host?: string; name?: string }): string {
  const user = host?.username ?? "deploy";
  const name = (host?.host ?? "localhost").split(".")[0];
  return `\x1b[32m${user}@${name}\x1b[0m:\x1b[34m~\x1b[0m$ `;
}

function fakeOutput(command: string): string {
  if (!command) return "";
  if (command.startsWith("df")) {
    return [
      "Filesystem      Size  Used Avail Use% Mounted on",
      "/dev/nvme0n1p2  196G   74G  112G  40% /",
      "tmpfs           7.8G   12M  7.8G   1% /dev/shm",
    ].join("\r\n");
  }
  if (command.startsWith("ls")) return "app  dist  docs  node_modules  package.json  src";
  if (command.includes("systemctl")) {
    // 只用 Latin-1 字符：mock 用 btoa 打包输出，非 Latin-1（如 ●）会直接抛错
    return "* nginx.service - A high performance web server\r\n     Loaded: loaded (/lib/systemd/system/nginx.service)\r\n     Active: active (running) since Tue 2026-10-21 09:02:11 CST";
  }
  if (command.startsWith("ps")) {
    return "USER  PID %CPU %MEM COMMAND\r\nroot  812 12.4  3.1 nginx: worker process\r\ndeploy 4417 4.2 0.6 node server.js";
  }
  if (command.startsWith("docker")) return "web-api\tUp 3 hours\r\nredis\tUp 3 hours";
  if (command.startsWith("tail")) return "2026/10/21 09:12:44 [error] 812#812: upstream timed out (110: Connection timed out)";
  return `mock: '${command}' 已执行（浏览器预览不连接真实主机）`;
}
