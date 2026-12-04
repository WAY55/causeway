/**
 * 权限等级的展示元数据与「生效值」推算。
 *
 * 注意：这里的解析只用于**界面展示**，真正的拦截在 Rust 侧
 * （`src-tauri/src/perm.rs` 的 `Permissions::resolve` + `decide`）。
 * 两边必须保持同一套语义：主机单独配置 → 分组单独配置 → 全局。
 */

import type { PermissionLevel, PermissionMode, PermissionRule, Permissions } from "./api";

export interface LevelMeta {
  id: PermissionLevel;
  name: string;
  /** 一句话概括 */
  summary: string;
  /** 具体覆盖范围，用于设置页说明 */
  scope: string;
}

export const LEVELS: LevelMeta[] = [
  {
    id: "askAll",
    name: "所有命令均需审批",
    summary: "每次写操作都弹窗确认",
    scope:
      "增删改主机、执行命令、传文件、建目录、隧道、连接与断开，一律在窗口内确认后才执行。最稳妥，适合生产环境或还在观察模型行为时。",
  },
  {
    id: "askBlacklist",
    name: "仅黑名单命令需审批",
    summary: "只有黑名单命令与删除动作弹窗",
    scope:
      "命令按黑名单匹配（能穿透 sudo、bash -c、$( ) 等写法），删除远端文件/目录、删除主机同样要确认；新增/修改主机、传文件、建目录、隧道、连接与断开直接执行。",
  },
  {
    id: "allowAll",
    name: "无需审批",
    summary: "全部写操作直接执行",
    scope: "只在完全可信的隔离环境使用。模型的一次误判会立刻落到真实主机上，没有缓冲。",
  },
];

export const LEVEL_NAME: Record<PermissionLevel, string> = {
  askAll: "所有命令均需审批",
  askBlacklist: "仅黑名单命令需审批",
  allowAll: "无需审批",
};

export const MODE_NAME: Record<PermissionMode, string> = {
  inherit: "继承上级",
  custom: "单独配置",
};

export type PermissionSource = "host" | "group" | "global";

export interface EffectivePermission {
  level: PermissionLevel;
  source: PermissionSource;
  /** 生效来源的中文说明，如「分组「生产」」 */
  sourceLabel: string;
}

/**
 * 主机级未设置时传 `inheritRule`（默认就是继承）。
 *
 * 分组可以有多级（`生产/华东/Web`）：从最具体的一级沿 `/` 逐级向上找，
 * 第一个「单独配置」的祖先生效。与 `perm.rs::Permissions::resolve` 同语义，
 * 只服务界面展示，真正的拦截在后端。
 */
export function resolvePermission(
  permissions: Permissions,
  group: string,
  rule: PermissionRule = { mode: "inherit", level: "askAll" },
): EffectivePermission {
  if (rule.mode === "custom") {
    return { level: rule.level, source: "host", sourceLabel: "主机单独配置" };
  }
  let cursor = group.trim().replace(/^\/+|\/+$/g, "");
  while (cursor) {
    const groupRule = permissions.groups[cursor];
    if (groupRule && groupRule.mode === "custom") {
      return { level: groupRule.level, source: "group", sourceLabel: `分组「${cursor}」` };
    }
    const at = cursor.lastIndexOf("/");
    cursor = at > 0 ? cursor.slice(0, at) : "";
  }
  return { level: permissions.global, source: "global", sourceLabel: "全局" };
}

/** 一行「生效：X（来自 Y）」文案 */
export function effectiveHint(
  permissions: Permissions,
  group: string,
  rule?: PermissionRule,
): string {
  const effective = resolvePermission(permissions, group, rule);
  return `生效：${LEVEL_NAME[effective.level]}（来自${effective.sourceLabel}）`;
}
