import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

export type AuthKind = "password" | "key";

/** MCP 写操作审批等级 */
export type PermissionLevel = "askAll" | "askBlacklist" | "allowAll";
/** 某一级是继承上级，还是单独配置 */
export type PermissionMode = "inherit" | "custom";

export interface PermissionRule {
  mode: PermissionMode;
  level: PermissionLevel;
}

export interface Permissions {
  /** 全局级：没有上级，必须是具体等级 */
  global: PermissionLevel;
  /** 分组级：只记录单独配置过的分组 */
  groups: Record<string, PermissionRule>;
  /** 「仅黑名单命令需审批」档使用的黑名单 */
  blacklist: string[];
}

/**
 * 分组树。分组用路径标识（`生产/华东/Web`），这里只存「父路径 → 子分组名」的顺序。
 * 出现在键或值里的分组即存在（允许空分组）；只出现在主机 group 字段里的路径也会渲染。
 */
export interface GroupBook {
  order: Record<string, string[]>;
}

export interface Host {  id: string;
  name: string;
  host: string;
  port: number;
  username: string;
  auth: AuthKind;
  privateKeyPath: string;
  group: string;
  tags: string[];
  note: string;
  connectTimeoutMs: number;
  /** 主机级 MCP 权限：默认继承所属分组 */
  permission: PermissionRule;
  /** 是否记住用户名和口令。false：口令不落密钥环，每次连接都要重新输入 */
  rememberCredentials: boolean;
  hasPassword: boolean;
  /** 生产环境标记：终端显示警示角标，MCP 连接时提醒 AI 默认只读 */
  production: boolean;
}

export interface Settings {
  permissions: Permissions;
  execTimeoutMs: number;
  connectTimeoutMs: number;
  mcp: {
    /** 本次运行是否在监听 */
    enabled: boolean;
    /** 随软件启动自动监听（持久化） */
    autoStart: boolean;
    port: number;
    token: string;
  };
  lock: LockSettings;
}

/** 软件锁配置（口令本身只在系统密钥环里，不在这份配置中） */
export interface LockSettings {
  enabled: boolean;
  /** 空闲多少分钟后自动加锁；0 = 不启用 */
  idleMinutes: number;
  /** 立即加锁的快捷键，空串表示不设 */
  shortcut: string;
}

/** 软件锁的运行时视图：配置 + 此刻锁没锁 + 试错冷却 */
export interface LockState extends LockSettings {
  locked: boolean;
  /** 是否已设置解锁密码 */
  hasPassword: boolean;
  /** 本次运行连续输错次数 */
  failures: number;
  /** 还要等多少秒才能再试 */
  cooldownSecs: number;
}

/** 开机自启的系统登记状态：读的是系统侧真实值，不来自 config.json */
export interface StartupState {
  /** 已登记且指向当前这个可执行文件 */
  enabled: boolean;
  /** 当前平台是否有可用的自启入口 */
  supported: boolean;
  /** 系统里已登记的可执行文件路径；空串表示没有登记 */
  target: string;
}

export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  elapsedMs: number;
  timedOut: boolean;
  truncated: boolean;
}

export interface SftpEntry {
  name: string;
  path: string;
  isDir: boolean;
  /** 符号链接：`isDir` 按 lstat 结果判断，指向目录的链接本身不算目录 */
  isLink: boolean;
  size: number;
  modified: number;
  /** POSIX st_mode：高 16 位含文件类型，低 12 位是权限 */
  permissions: number;
  /** SFTP 通道给数字 uid/gid，提权通道给用户名/组名 */
  owner: string;
  group: string;
}

/** 文件窗格与 SFTP 工具页共用同一份条目结构 */
export type FileEntry = SftpEntry;

/** 提权通道的身份信息 */
export interface ElevationInfo {
  user: string;
  uid: number;
  /** nopasswd（免密 sudo）| password（本次输入口令认证） */
  method: string;
  home: string;
}

export interface TunnelInfo {
  id: string;
  hostId: string;
  bindAddr: string;
  targetHost: string;
  targetPort: number;
}

export interface McpStatus {
  /** 当前是否在监听 */
  enabled: boolean;
  /** 是否随软件启动自动监听 */
  autoStart: boolean;
  port: number;
  token: string;
  url: string;
}

export type SessionStatus = "connecting" | "open" | "closed";

/** rz 上传用：后端打开的一个本地文件句柄 */
export interface ZmodemFileInfo {
  handle: number;
  name: string;
  size: number;
  /** epoch 秒，取不到为 0 */
  mtime: number;
  mode: number;
}

/** sz 下载用：后端已经建好的目标文件 */
export interface ZmodemTarget {
  handle: number;
  path: string;
  /** 实际落盘的名字（同名时会自动加序号） */
  name: string;
}

/** 一个终端会话。id 与主机解耦，同一主机可以并存多个会话。 */
export interface SessionInfo {
  id: string;
  hostId: string;
  hostName: string;
  address: string;
  title: string;
  kind: "shell" | "session" | string;
  status: SessionStatus;
  since: string;
  /** 后端申请 pty 时使用的 TERM，决定终端配色档位；老后端可能没有 */
  term?: string;
  message: string;
}

/**
 * 一个标签的搬运快照。
 *
 * 跨窗口搬会话时不能只搬 id 数组：那样目标窗口只会「一会话一标签」，
 * 分屏结构与分组名全丢。所以按标签为单位搬运，`sessions` 的顺序就是
 * 主屏 / 第二屏的顺序。
 */
export interface TabSpec {
  sessions: string[];
  /** row = 左右并排，column = 上下堆叠 */
  split?: "row" | "column" | string;
  /** 分组名（分组 id 只在各自窗口里有效，跨窗口只认名字） */
  group?: string | null;
  /** 该分组是否开着命令同步 */
  sync?: boolean;
}

/** 一个独立窗口，以及它当前显示的标签 */
export interface DetachedView {
  label: string;
  tabs: TabSpec[];
}

export type HistorySource = "terminal" | "exec" | "snippet" | "mcp";

export interface HistoryEntry {
  id: string;
  command: string;
  hostId: string;
  hostName: string;
  source: HistorySource | string;
  exitCode: number | null;
  /** Unix 毫秒 */
  at: number;
}

export interface Snippet {
  id: string;
  name: string;
  command: string;
  group: string;
  uses: number;
  createdAt: number;
  lastUsedAt: number;
}

export interface AppInfo {
  version: string;
  dataDir: string;
  logPath: string;
  /** 全局级权限等级 */
  permission: PermissionLevel;
}

/** 主机导出结果：报告里带「几台真的写入了口令哈希」 */
export interface HostExportReport {
  path: string;
  count: number;
  /** 实际写入了明文口令的台数（勾了「导出明文密码」且密钥环里读得到） */
  withPassword: number;
  /** 勾了「导出明文密码」但密钥环里读不到口令的台数（这些只写了配置） */
  missingPassword: number;
  /** 真正把私钥内容写进文件的台数 */
  withKey: number;
  /** 主机配了私钥但读不到（文件被删 / 权限不足 / 不是文本）的台数 */
  missingKey: number;
  /** 文件里是否含明文口令 */
  includePassword: boolean;
  /** 文件里是否含私钥内容 */
  includePrivateKey: boolean;
  /** 文件是否用导出密码加密（v3 信封） */
  encrypted: boolean;
}

/** 文件里这台主机的口令形态 */
export type ImportPasswordMode = "none" | "plaintext" | "hash";

/** 导入预览里的一台主机 */
export interface ImportPreviewHost {
  /** 在文件 hosts[] 里的下标，勾选时回传 */
  index: number;
  name: string;
  host: string;
  port: number;
  username: string;
  group: string;
  tags: string[];
  production: boolean;
  /**
   * none 没有口令；plaintext 明文口令（导入后会写进系统密钥环）；
   * hash 旧格式的单向哈希（不可还原，导入后要重新输入）
   */
  passwordMode: ImportPasswordMode;
  /** 文件里带了私钥内容，导入后会落成 keys/<id>.pem */
  hasPrivateKey: boolean;
  /** 库里已有同名称 + 同地址 + 同用户 + 同端口的主机 */
  duplicate: boolean;
  /** 库里有同名主机但地址不同，导入会自动改名 */
  nameTaken: boolean;
}

/** 无法解析的单条记录 */
export interface ImportRejected {
  index: number;
  reason: string;
}

export interface ImportPreview {
  path: string;
  version: number;
  generator: string;
  exportedAt: string;
  includePassword: boolean;
  /** 文件里是否含私钥内容 */
  includePrivateKey: boolean;
  /** 文件是加密导出件（v3） */
  encrypted: boolean;
  hostCount: number;
  hosts: ImportPreviewHost[];
  rejected: ImportRejected[];
}

/** 冲突处理：跳过 / 覆盖现有（保留本机口令）/ 另存副本 */
export type ImportConflictMode = "skip" | "replace" | "copy";

export interface ImportReport {
  added: number;
  skipped: number;
  replaced: number;
  /** 因重名自动改名的台数 */
  renamed: number;
  /** 跟着文件带进来、并且安置成功的口令条数（密钥环 + 本次内存） */
  withPassword: number;
  /** 文件里带了明文口令但没能安置（密钥环写入失败）的条数 */
  passwordFailed: number;
  /** 跟着文件带进来、并且成功落盘的私钥份数 */
  withKey: number;
  /** 文件里带了私钥但没能写盘（权限 / 磁盘）的份数 */
  keyFailed: number;
}

export interface ConfirmRequest {
  id: string;
  tool: string;
  summary: string;
  /** 触发审批的等级，用于在弹窗里说明依据 */
  level?: PermissionLevel;
}

export const api = {
  getHosts: () => invoke<Host[]>("get_hosts"),
  saveHost: (host: Host, password?: string) =>
    invoke<Host>("save_host", { host, password: password ?? null }),
  /** 复制主机：后端生成新 id、副本名称和口令副本 */
  duplicateHost: (hostId: string) => invoke<Host>("duplicate_host", { hostId }),
  deleteHost: (hostId: string) => invoke<void>("delete_host", { hostId }),
  /**
   * 导出选中的主机到指定路径。
   * 默认不带任何敏感项；includePassword 为 true 时写入的是**明文口令**，
   * includePrivateKey 为 true 时把私钥**内容**写进文件（导入侧落成 keys/<id>.pem）。
   * password 非空时整份文件用密码加密（AES-256-GCM）。
   */
  exportHosts: (
    path: string,
    hostIds: string[],
    includePassword: boolean,
    includePrivateKey: boolean,
    password: string | null = null,
  ) =>
    invoke<HostExportReport>("export_hosts", {
      path,
      hostIds,
      includePassword,
      includePrivateKey,
      password,
    }),
  /** 只读探测：文件是否加密（是的话先向用户要密码） */
  importEncrypted: (path: string) => invoke<boolean>("import_encrypted", { path }),
  /** 只读文件：算出能导入哪些、哪些与现有主机重复；加密文件需提供密码 */
  importPreview: (path: string, password: string | null = null) =>
    invoke<ImportPreview>("import_preview", { path, password }),
  /** 把预览里勾选的条目真正写入主机库 */
  importHosts: (
    path: string,
    indexes: number[],
    mode: ImportConflictMode,
    password: string | null = null,
  ) => invoke<ImportReport>("import_hosts", { path, indexes, mode, password }),

  /** 分组树：只读快照，增删改名都由后端同时改写主机与分组级权限 */
  groupsGet: () => invoke<GroupBook>("groups_get"),
  /** path 可以是多级路径（`生产/华东`），缺的层级会一并建出来 */
  groupCreate: (path: string) => invoke<GroupBook>("group_create", { path }),
  groupRename: (path: string, name: string) =>
    invoke<GroupBook>("group_rename", { path, name }),
  groupDelete: (path: string) => invoke<GroupBook>("group_delete", { path }),
  /** 把分组移到 parent 层第 index 位；同父级时就是排序 */
  groupMove: (path: string, parent: string, index: number) =>
    invoke<GroupBook>("group_move", { path, parent, index }),
  /** 临时记下口令（只在本进程内存里，不写密钥环） */
  unlockHost: (hostId: string, password: string) =>
    invoke<void>("unlock_host", { hostId, password }),
  testConnection: (hostId: string) => invoke<number>("test_connection", { hostId }),
  /** 用草稿配置试连，不落盘（编辑器里的「测试连接」） */
  testHost: (host: Host, password?: string) =>
    invoke<number>("test_host", { host, password: password ?? null }),

  getSettings: () => invoke<Settings>("get_settings"),
  saveSettings: (settings: Settings) => invoke<Settings>("save_settings", { settings }),

  lockState: () => invoke<LockState>("lock_state"),
  /** 首次设置传 current = null；改密码要先过当前密码 */
  lockSetPassword: (current: string | null, next: string) =>
    invoke<LockState>("lock_set_password", { current, next }),
  /** 启用不需要密码（启用前必须已设置）；关闭要把当前密码带上 */
  lockSetEnabled: (enabled: boolean, password?: string) =>
    invoke<LockState>("lock_set_enabled", { enabled, password: password ?? null }),
  lockSetIdle: (minutes: number) => invoke<LockState>("lock_set_idle", { minutes }),
  lockSetShortcut: (shortcut: string) => invoke<LockState>("lock_set_shortcut", { shortcut }),
  lockNow: () => invoke<LockState>("lock_now"),
  lockUnlock: (password: string) => invoke<LockState>("lock_unlock", { password }),

  /** 开机自启：读系统里真实的登记项 */
  startupState: () => invoke<StartupState>("startup_state"),
  /** 打开 / 关闭开机自启，返回操作后的真实状态 */
  startupSet: (enabled: boolean) => invoke<StartupState>("startup_set", { enabled }),

  shellOpen: (hostId: string, cols: number, rows: number, sessionId: string, title?: string) =>
    invoke<SessionInfo>("shell_open", { hostId, cols, rows, sessionId, title: title ?? null }),
  shellWrite: (sessionId: string, data: string) =>
    invoke<void>("shell_write", { sessionId, data }),
  shellResize: (sessionId: string, cols: number, rows: number) =>
    invoke<void>("shell_resize", { sessionId, cols, rows }),
  shellClose: (sessionId: string) => invoke<void>("shell_close", { sessionId }),
  /** 后端还没写进 pty 的字节数（ZMODEM 上传做背压用） */
  shellPending: (sessionId: string) => invoke<number>("shell_pending", { sessionId }),
  /** 会话最近一段终端输出（base64）：独立窗口重建终端时回放用 */
  sessionReplay: (sessionId: string) => invoke<string>("session_replay", { sessionId }),

  /* ---------------------------------------------------------------- 独立窗口
   * 标签拖出成真窗口：后端建窗并记住该窗口持有哪些会话；
   * 拖回主窗口时用 fold 把归属交回来，窗口随之关闭（会话不断）。
   */
  detachedOpen: (tabs: TabSpec[]) => invoke<string>("detached_open", { tabs }),
  detachedSetSessions: (label: string, tabs: TabSpec[]) =>
    invoke<void>("detached_set_sessions", { label, tabs }),
  detachedList: () => invoke<DetachedView[]>("detached_list"),
  detachedFold: (label: string) => invoke<TabSpec[]>("detached_fold", { label }),
  /** 光标是否正落在主窗口标签栏上（拖动独立窗口时的落点提示） */
  detachedHoverMain: (label?: string) => invoke<boolean>("detached_hover_main", { label: label ?? null }),
  /** 主窗口上报标签栏矩形（CSS 像素，相对 webview 视口） */
  setTabbarHit: (x: number, y: number, width: number, height: number) =>
    invoke<void>("set_tabbar_hit", { x, y, width, height }),

  /* ---------------------------------------------------------------- 跨窗口拖标签
   * OLE 拖放被关掉后，标签拖到别的窗口上时目标窗口收不到任何 drop 事件，
   * 所以由源窗口在松手时问系统光标落在谁头上，再让后端交出归属。
   */
  /** 标签拖拽开始：后端记下源窗口并广播，其它窗口开始盯光标 */
  dragBegin: (sessionIds: string[]) => invoke<void>("drag_begin", { sessionIds }),
  dragEnd: () => invoke<void>("drag_end"),
  /** 目标窗口轮询：这次拖拽的落点是不是我 */
  dragOver: () => invoke<boolean>("drag_over"),
  /** 松手瞬间光标下的另一个窗口（null = 没有别的窗口） */
  cursorWindow: () => invoke<string | null>("cursor_window"),
  /** 把标签移交给另一个窗口（main 或 detached-N） */
  sessionsMove: (tabs: TabSpec[], target: string) =>
    invoke<void>("sessions_move", { tabs, target }),

  /** ZMODEM：打开本地文件准备上传 */
  zmodemOpenRead: (path: string) => invoke<ZmodemFileInfo>("zmodem_open_read", { path }),
  /** 读下一块；返回 null 表示文件读完 */
  zmodemReadChunk: (handle: number, length: number) =>
    invoke<string | null>("zmodem_read_chunk", { handle, length }),
  /** ZMODEM：在 dir 下建一个新文件准备接收，同名自动加序号 */
  zmodemOpenWrite: (dir: string, name: string) =>
    invoke<ZmodemTarget>("zmodem_open_write", { dir, name }),
  zmodemWriteChunk: (handle: number, data: string) =>
    invoke<number>("zmodem_write_chunk", { handle, data }),
  zmodemCloseHandle: (handle: number) => invoke<void>("zmodem_close_handle", { handle }),
  sessionList: () => invoke<SessionInfo[]>("session_list"),
  sessionRename: (sessionId: string, title: string) =>
    invoke<SessionInfo>("session_rename", { sessionId, title }),

  historyList: () => invoke<HistoryEntry[]>("history_list"),
  historyPush: (entry: {
    command: string;
    hostId?: string;
    hostName?: string;
    source?: HistorySource;
    exitCode?: number | null;
  }) =>
    invoke<HistoryEntry[]>("history_push", {
      command: entry.command,
      hostId: entry.hostId ?? null,
      hostName: entry.hostName ?? null,
      source: entry.source ?? null,
      exitCode: entry.exitCode ?? null,
    }),
  historyRemove: (id: string) => invoke<HistoryEntry[]>("history_remove", { id }),
  historyClear: () => invoke<void>("history_clear"),

  snippetList: () => invoke<Snippet[]>("snippet_list"),
  snippetSave: (snippet: Snippet) => invoke<Snippet>("snippet_save", { snippet }),
  snippetDelete: (id: string) => invoke<Snippet[]>("snippet_delete", { id }),
  snippetTouch: (id: string) => invoke<Snippet[]>("snippet_touch", { id }),

  uiGet: () => invoke<unknown>("ui_get"),
  uiSave: (ui: unknown) => invoke<void>("ui_save", { ui }),

  execCommand: (hostId: string, command: string, timeoutMs?: number) =>
    invoke<ExecResult>("exec_command", { hostId, command, timeoutMs: timeoutMs ?? null }),

  sftpList: (hostId: string, path: string) =>
    invoke<SftpEntry[]>("sftp_list", { hostId, path }),
  sftpRead: (hostId: string, path: string) =>
    invoke<{ path: string; content: string; size: number }>("sftp_read", { hostId, path }),
  sftpWrite: (hostId: string, path: string, content: string, overwrite = false) =>
    invoke<unknown>("sftp_write", { hostId, path, content, overwrite }),
  sftpMkdir: (hostId: string, path: string) => invoke<unknown>("sftp_mkdir", { hostId, path }),
  sftpRemove: (hostId: string, path: string, recursive: boolean) =>
    invoke<unknown>("sftp_remove", { hostId, path, recursive }),
  /** `overwrite=false` 时若远端已存在同名文件，会抛 `CW_EXISTS|…`，用 `parseExists` 接住 */
  sftpUpload: (hostId: string, localPath: string, remotePath: string, overwrite = false) =>
    invoke<unknown>("sftp_upload", { hostId, localPath, remotePath, overwrite }),
  sftpDownload: (hostId: string, remotePath: string, localPath: string, overwrite = false) =>
    invoke<unknown>("sftp_download", { hostId, remotePath, localPath, overwrite }),
  sftpClose: (hostId: string) => invoke<void>("sftp_close", { hostId }),

  /* ---------------------------------------------------------------- 文件窗格
   * 统一入口：`elevated` 决定后端走 SFTP（登录用户）还是常驻 root shell（sudo）。
   * 两条通道返回同一份 FileEntry，界面不关心来源。
   */
  filesHome: (hostId: string, elevated: boolean) =>
    invoke<{ path: string }>("files_home", { hostId, elevated }),
  filesList: (hostId: string, path: string, elevated: boolean) =>
    invoke<FileEntry[]>("files_list", { hostId, path, elevated }),
  filesRead: (hostId: string, path: string, elevated: boolean) =>
    invoke<{ path: string; content: string; size: number }>("files_read", { hostId, path, elevated }),
  filesWrite: (hostId: string, path: string, content: string, elevated: boolean, overwrite = false) =>
    invoke<unknown>("files_write", { hostId, path, content, elevated, overwrite }),
  filesMkdir: (hostId: string, path: string, elevated: boolean) =>
    invoke<unknown>("files_mkdir", { hostId, path, elevated }),
  filesRemove: (hostId: string, path: string, recursive: boolean, elevated: boolean) =>
    invoke<unknown>("files_remove", { hostId, path, recursive, elevated }),
  filesRename: (hostId: string, from: string, to: string, elevated: boolean) =>
    invoke<unknown>("files_rename", { hostId, from, to, elevated }),
  filesChmod: (hostId: string, path: string, mode: number, elevated: boolean) =>
    invoke<unknown>("files_chmod", { hostId, path, mode, elevated }),
  filesUpload: (hostId: string, localPath: string, remotePath: string, elevated: boolean, overwrite = false) =>
    invoke<unknown>("files_upload", { hostId, localPath, remotePath, elevated, overwrite }),
  filesDownload: (hostId: string, remotePath: string, localPath: string, elevated: boolean, overwrite = false) =>
    invoke<unknown>("files_download", { hostId, remotePath, localPath, elevated, overwrite }),
  /** 当前主机的提权通道状态；null = 普通模式 */
  filesSudoState: (hostId: string) => invoke<ElevationInfo | null>("files_sudo_state", { hostId }),
  /** password 为空 = 先试 NOPASSWD，失败会返回「需要 sudo 密码」 */
  filesSudoStart: (hostId: string, password?: string) =>
    invoke<ElevationInfo>("files_sudo_start", { hostId, password: password ?? null }),
  filesSudoStop: (hostId: string) => invoke<void>("files_sudo_stop", { hostId }),

  tunnelStart: (hostId: string, localPort: number, remoteHost: string, remotePort: number) =>
    invoke<TunnelInfo>("tunnel_start", { hostId, localPort, remoteHost, remotePort }),
  tunnelStop: (tunnelId: string) => invoke<void>("tunnel_stop", { tunnelId }),
  tunnelList: () => invoke<TunnelInfo[]>("tunnel_list"),

  mcpStatus: () => invoke<McpStatus>("mcp_status"),
  mcpStart: () => invoke<McpStatus>("mcp_start"),
  mcpStop: () => invoke<void>("mcp_stop"),
  mcpSetAutostart: (enabled: boolean) => invoke<McpStatus>("mcp_set_autostart", { enabled }),
  mcpConfig: () => invoke<string>("mcp_config"),
  mcpConfirm: (id: string, allow: boolean) =>
    invoke<void>("mcp_confirm", { id, allow }),

  /** 黑名单出厂值（设置页「恢复默认」） */
  permissionDefaults: () => invoke<string[]>("permission_defaults"),

  appInfo: () => invoke<AppInfo>("app_info"),
  /** 首屏渲染完成后报一次，后端据此判断白屏兜底要不要弹提示 */
  pageReady: () => invoke<void>("page_ready"),
};

export function onSshData(handler: (sessionId: string, bytes: Uint8Array) => void): Promise<UnlistenFn> {
  return listen<{ sessionId: string; data: string }>("ssh:data", (event) => {
    handler(event.payload.sessionId, base64ToBytes(event.payload.data));
  });
}

export function onSshClosed(handler: (sessionId: string, reason: string) => void): Promise<UnlistenFn> {
  return listen<{ sessionId: string; reason: string }>("ssh:closed", (event) => {
    handler(event.payload.sessionId, event.payload.reason);
  });
}

/** 后端会话状态机广播：connecting / open / closed */
export function onSessionStatus(
  handler: (patch: { sessionId: string; status: SessionStatus; message: string; session?: SessionInfo }) => void,
): Promise<UnlistenFn> {
  return listen<{ sessionId: string; status: SessionStatus; message: string; session?: SessionInfo }>(
    "session:status",
    (event) => handler(event.payload),
  );
}

/** 会话被关闭（可能是另一个窗口关的）：所有窗口都该把标签收掉 */
export function onSessionGone(handler: (sessionId: string) => void): Promise<UnlistenFn> {
  return listen<{ sessionId: string }>("session:gone", (event) => handler(event.payload.sessionId));
}

/** 关掉当前窗口。
 *
 * 独立窗口把最后一个会话移走后窗口已无意义，自己收掉；后端在 Destroyed 里
 * 只会关掉「仍登记在该窗口名下」的会话，移走的那些不受影响。
 */
export async function closeSelfWindow(): Promise<void> {
  try {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    await getCurrentWindow().close();
  } catch {
    /* 浏览器 dev 环境没有窗口可关 */
  }
}

/** 独立窗口被拖动后停稳（近似「松手」）：主窗口据此判断要不要收回会话 */
export function onDetachedSettle(handler: (label: string) => void): Promise<UnlistenFn> {
  return listen<{ label: string }>("detached:settle", (event) => handler(event.payload.label));
}

/** 独立窗口正在被拖动（节流后的心跳）：主窗口据此提前亮起落点提示 */
export function onDetachedMoving(handler: (label: string) => void): Promise<UnlistenFn> {
  return listen<{ label: string }>("detached:moving", (event) => handler(event.payload.label));
}

/** 独立窗口的会话已交回主窗口（窗口正在关闭），主窗口负责按快照重建标签 */
export function onDetachedFolded(
  handler: (payload: { label: string; tabs: TabSpec[] }) => void,
): Promise<UnlistenFn> {
  return listen<{ label: string; tabs: TabSpec[] }>("detached:folded", (event) =>
    handler(event.payload),
  );
}

/** 有标签开始 / 结束拖拽（跨窗口）：目标窗口据此开关落点提示的轮询 */
export function onSessionsDrag(
  handler: (payload: { active: boolean; source: string }) => void,
): Promise<UnlistenFn> {
  return listen<{ active: boolean; source: string }>("sessions:drag", (event) =>
    handler(event.payload),
  );
}

/** 别的窗口把标签交过来了：本窗口按快照重建终端与分屏 */
export function onSessionsIncoming(
  handler: (payload: { from: string; tabs: TabSpec[] }) => void,
): Promise<UnlistenFn> {
  return listen<{ from: string; tabs: TabSpec[] }>("sessions:incoming", (event) =>
    handler(event.payload),
  );
}

/**
 * 这些会话的归属已经改到别的窗口了（本窗口是**源**）。
 *
 * 目标窗口靠 `sessions:incoming` 重建终端；源窗口必须靠这一条把本地标签摘掉。
 * 前端搬运路径里其实已经先摘过一次了，但那次是「尽力而为」—— 只要有一次没走到
 * （拖拽被系统取消、窗口失焦、dragend 没冒泡上来），归属已经变了而标签还在，
 * 两边同时收 `ssh:data` 广播，看起来就是「同一个会话出现在两个窗口里」。
 * 所以以广播为准，本地那次只当加速。
 */
export function onSessionsDeparted(
  handler: (payload: { ids: string[]; target: string }) => void,
): Promise<UnlistenFn> {
  return listen<{ ids: string[]; target: string }>("sessions:departed", (event) =>
    handler(event.payload),
  );
}

export function onMcpConfirm(handler: (req: ConfirmRequest) => void): Promise<UnlistenFn> {
  return listen<ConfirmRequest>("mcp:confirm", (event) => handler(event.payload));
}
/** 主机库被 MCP 工具改动（增/改/删）后，界面据此重新拉取列表 */
export function onHostsChanged(
  handler: (change: { action: "add" | "update" | "delete"; id: string }) => void,
): Promise<UnlistenFn> {
  return listen<{ action: "add" | "update" | "delete"; id: string }>("hosts:changed", (event) =>
    handler(event.payload),
  );
}

/** 历史命令被后端改动（MCP 工具执行命令、或多窗口同时写入）后推送的完整快照 */
export function onHistoryChanged(handler: (entries: HistoryEntry[]) => void): Promise<UnlistenFn> {
  return listen<HistoryEntry[]>("history:changed", (event) => handler(event.payload));
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

export function base64ToBytes(text: string): Uint8Array {
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

export function formatTime(epoch: number): string {
  if (!epoch) return "-";
  const d = new Date(epoch * 1000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
