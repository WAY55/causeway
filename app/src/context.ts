import type { Host } from "./api";
import type { Layout } from "./layout";
import type { Sessions } from "./sessions";
import type { ToolKey, Workspace } from "./workspace";

/** 窗格与外壳之间的依赖注入，避免窗格直接反向 import main。 */
export interface AppContext {
  sessions: Sessions;
  workspace: Workspace;
  layout: Layout;
  getHosts(): Host[];
  reloadHosts(): Promise<void>;
  openSession(host: Host): Promise<void>;
  openTool(hostId: string, tool: ToolKey): void;
  openSettings(): void;
  editHost(host: Host | null): Promise<void>;
  duplicateHost(host: Host): Promise<void>;
  deleteHost(host: Host): Promise<void>;
}
