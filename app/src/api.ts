import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

export type AuthKind = "password" | "key";
export type WritePolicy = "confirm" | "allow" | "deny";

export interface Host {
  id: string;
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
  hasPassword: boolean;
}

export interface Settings {
  writePolicy: WritePolicy;
  execTimeoutMs: number;
  connectTimeoutMs: number;
  mcp: { enabled: boolean; port: number; token: string };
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
  size: number;
  modified: number;
  permissions: number;
}

export interface TunnelInfo {
  id: string;
  hostId: string;
  bindAddr: string;
  targetHost: string;
  targetPort: number;
}

export interface McpStatus {
  enabled: boolean;
  port: number;
  token: string;
  url: string;
}

export type SessionStatus = "connecting" | "open" | "closed";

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
  message: string;
}

export type HistorySource = "terminal" | "exec" | "snippet";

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
  writePolicy: WritePolicy;
}

export interface ConfirmRequest {
  id: string;
  tool: string;
  summary: string;
}

export const api = {
  getHosts: () => invoke<Host[]>("get_hosts"),
  saveHost: (host: Host, password?: string) =>
    invoke<Host>("save_host", { host, password: password ?? null }),
  deleteHost: (hostId: string) => invoke<void>("delete_host", { hostId }),
  testConnection: (hostId: string) => invoke<number>("test_connection", { hostId }),

  getSettings: () => invoke<Settings>("get_settings"),
  saveSettings: (settings: Settings) => invoke<Settings>("save_settings", { settings }),

  shellOpen: (hostId: string, cols: number, rows: number, sessionId: string, title?: string) =>
    invoke<SessionInfo>("shell_open", { hostId, cols, rows, sessionId, title: title ?? null }),
  shellWrite: (sessionId: string, data: string) =>
    invoke<void>("shell_write", { sessionId, data }),
  shellResize: (sessionId: string, cols: number, rows: number) =>
    invoke<void>("shell_resize", { sessionId, cols, rows }),
  shellClose: (sessionId: string) => invoke<void>("shell_close", { sessionId }),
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
  sftpWrite: (hostId: string, path: string, content: string) =>
    invoke<unknown>("sftp_write", { hostId, path, content }),
  sftpMkdir: (hostId: string, path: string) => invoke<unknown>("sftp_mkdir", { hostId, path }),
  sftpRemove: (hostId: string, path: string, recursive: boolean) =>
    invoke<unknown>("sftp_remove", { hostId, path, recursive }),
  sftpUpload: (hostId: string, localPath: string, remotePath: string) =>
    invoke<unknown>("sftp_upload", { hostId, localPath, remotePath }),
  sftpDownload: (hostId: string, remotePath: string, localPath: string) =>
    invoke<unknown>("sftp_download", { hostId, remotePath, localPath }),
  sftpClose: (hostId: string) => invoke<void>("sftp_close", { hostId }),

  tunnelStart: (hostId: string, localPort: number, remoteHost: string, remotePort: number) =>
    invoke<TunnelInfo>("tunnel_start", { hostId, localPort, remoteHost, remotePort }),
  tunnelStop: (tunnelId: string) => invoke<void>("tunnel_stop", { tunnelId }),
  tunnelList: () => invoke<TunnelInfo[]>("tunnel_list"),

  mcpStatus: () => invoke<McpStatus>("mcp_status"),
  mcpStart: () => invoke<McpStatus>("mcp_start"),
  mcpStop: () => invoke<void>("mcp_stop"),
  mcpConfig: () => invoke<string>("mcp_config"),
  mcpConfirm: (id: string, allow: boolean) =>
    invoke<void>("mcp_confirm", { id, allow }),

  appInfo: () => invoke<AppInfo>("app_info"),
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

export function onMcpConfirm(handler: (req: ConfirmRequest) => void): Promise<UnlistenFn> {
  return listen<ConfirmRequest>("mcp:confirm", (event) => handler(event.payload));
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
