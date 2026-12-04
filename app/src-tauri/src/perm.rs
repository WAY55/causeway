//! MCP 写操作权限。
//!
//! 两个维度：
//!   * 粒度：全局 → 分组 → 主机，每一级都可以「继承上级」或「单独配置」，
//!     解析顺序是 主机 > 分组 > 全局（近者优先）。
//!   * 等级：三档，`askAll` / `askBlacklist` / `allowAll`。
//!
//! 本模块只做纯计算，不碰 `AppState`，便于单测。

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

/// 审批等级
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PermissionLevel {
    /// 所有命令均需审批：任何写操作都弹窗确认
    AskAll,
    /// 仅黑名单命令需审批：命中黑名单的命令与删除类操作弹窗，其余直接执行
    AskBlacklist,
    /// 无需审批：全部直接执行
    AllowAll,
}

impl Default for PermissionLevel {
    fn default() -> Self {
        PermissionLevel::AskAll
    }
}

impl PermissionLevel {
    pub fn as_str(self) -> &'static str {
        match self {
            PermissionLevel::AskAll => "askAll",
            PermissionLevel::AskBlacklist => "askBlacklist",
            PermissionLevel::AllowAll => "allowAll",
        }
    }

    /// 取更严格的一档。用于「AI 传进来一个参数会影响判定」的场合：
    /// 与全局等级合并后，参数只能让审批变严，不能让审批变松。
    pub fn stricter(self, other: PermissionLevel) -> PermissionLevel {
        fn rank(level: PermissionLevel) -> u8 {
            match level {
                PermissionLevel::AskAll => 0,
                PermissionLevel::AskBlacklist => 1,
                PermissionLevel::AllowAll => 2,
            }
        }
        if rank(self) <= rank(other) {
            self
        } else {
            other
        }
    }
}

/// 某一级的取值方式
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RuleMode {
    /// 继承上级（分组继承全局，主机继承所属分组）
    Inherit,
    /// 单独配置
    Custom,
}

impl Default for RuleMode {
    fn default() -> Self {
        RuleMode::Inherit
    }
}

/// 分组级 / 主机级的一行配置
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionRule {
    #[serde(default)]
    pub mode: RuleMode,
    /// 仅 `mode == Custom` 时参与解析；继承时保留旧值，改回单独配置不至于丢设置
    #[serde(default)]
    pub level: PermissionLevel,
}

impl Default for PermissionRule {
    fn default() -> Self {
        PermissionRule {
            mode: RuleMode::Inherit,
            level: PermissionLevel::AskAll,
        }
    }
}

/// 权限配置的完整快照，随 config.json 持久化
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Permissions {
    /// 全局级：没有上级，必须给出具体等级
    #[serde(default)]
    pub global: PermissionLevel,
    /// 分组级：只记录「单独配置」的分组，未出现的分组等价于继承全局
    #[serde(default)]
    pub groups: BTreeMap<String, PermissionRule>,
    /// 「仅黑名单命令需审批」档使用的黑名单
    #[serde(default = "default_blacklist")]
    pub blacklist: Vec<String>,
}

impl Default for Permissions {
    fn default() -> Self {
        Permissions {
            global: PermissionLevel::AskAll,
            groups: BTreeMap::new(),
            blacklist: default_blacklist(),
        }
    }
}

impl Permissions {
    /// 三级继承解析：主机单独配置 → 分组（由最具体一级逐级向上）→ 全局。
    ///
    /// 分组可以有多级（`生产/华东/Web`）。规则只配在 `生产` 上时，它名下的
    /// 子分组也应当受约束，否则「给生产目录定了个严格等级、子分组却是放开」
    /// 会变成一次静默的降级。所以从完整路径开始，按 `/` 逐层回溯。
    pub fn resolve(&self, group: &str, host_rule: &PermissionRule) -> PermissionLevel {
        if host_rule.mode == RuleMode::Custom {
            return host_rule.level;
        }
        let key = group.trim().trim_matches('/');
        let mut cursor = if key.is_empty() { None } else { Some(key) };
        while let Some(current) = cursor {
            if let Some(rule) = self.groups.get(current) {
                if rule.mode == RuleMode::Custom {
                    return rule.level;
                }
            }
            cursor = current.rfind('/').map(|at| &current[..at]);
        }
        self.global
    }

    /// 只有分组与全局两级时用（新增主机、未知主机）
    pub fn resolve_group(&self, group: &str) -> PermissionLevel {
        self.resolve(group, &PermissionRule::default())
    }
}

/// 一次写操作的风险归类，决定 `askBlacklist` 档下是否需要审批
#[derive(Debug, Clone, Copy)]
pub enum Risk<'a> {
    /// 一次性命令，按黑名单匹配
    Command(&'a str),
    /// 删除类操作（删主机、删远端文件）
    Destructive,
    /// 本机与远端之间的整文件传输。读方向能把本机任意文件（如私钥）带出去，
    /// 写方向能覆盖本机任意路径，所以 `askBlacklist` 档也要求审批。
    Transfer,
    /// 其余写操作（改主机、写远端文件、建目录、隧道、连接/断开）
    Write,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Decision {
    Allow,
    Ask,
}

/// 等级 + 风险 → 是否放行。这是唯一的判定入口，所有工具调用都经过它。
pub fn decide(level: PermissionLevel, risk: Risk<'_>, blacklist: &[String]) -> Decision {
    match level {
        PermissionLevel::AllowAll => Decision::Allow,
        PermissionLevel::AskAll => Decision::Ask,
        PermissionLevel::AskBlacklist => match risk {
            Risk::Command(command) => {
                if hits_blacklist(command, blacklist) {
                    Decision::Ask
                } else {
                    Decision::Allow
                }
            }
            Risk::Destructive | Risk::Transfer => Decision::Ask,
            Risk::Write => Decision::Allow,
        },
    }
}

/// 命令是否命中黑名单。
///
/// 匹配故意保守（宁可多弹一次窗，也不要漏掉破坏性命令）：
///   * 单条规则不含空格 → 按「词」在整个命令行里找，能穿透
///     `sudo rm -rf /`、`bash -c 'rm -rf /'`、`$(rm -rf /)`、`/bin/rm` 等写法；
///   * 单条规则含空格（如 `rm -rf`）→ 直接做子串匹配。
pub fn hits_blacklist(command: &str, blacklist: &[String]) -> bool {
    let haystack = command.to_lowercase();
    if haystack.trim().is_empty() {
        return false;
    }
    blacklist.iter().any(|raw| {
        let entry = raw.trim().to_lowercase();
        if entry.is_empty() {
            return false;
        }
        if entry.split_whitespace().count() > 1 {
            haystack.contains(&entry)
        } else {
            contains_word(&haystack, &entry)
        }
    })
}

/// 词边界匹配：前后都不能是标识符字符，避免 `format` 命中 `rm`
fn contains_word(haystack: &str, needle: &str) -> bool {
    let hay = haystack.as_bytes();
    let ndl = needle.as_bytes();
    if ndl.is_empty() || ndl.len() > hay.len() {
        return false;
    }
    let mut i = 0;
    while i + ndl.len() <= hay.len() {
        if &hay[i..i + ndl.len()] == ndl {
            let before_ok = i == 0 || !is_word_byte(hay[i - 1]);
            let after_ok = i + ndl.len() == hay.len() || !is_word_byte(hay[i + ndl.len()]);
            if before_ok && after_ok {
                return true;
            }
        }
        i += 1;
    }
    false
}

fn is_word_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-'
}

pub fn default_blacklist() -> Vec<String> {
    DEFAULT_BLACKLIST.iter().map(|s| s.to_string()).collect()
}

/// 默认黑名单：按「命令名」配置，覆盖删文件、改磁盘、停系统、改权限、动账号这几类
pub const DEFAULT_BLACKLIST: &[&str] = &[
    "rm",
    "rmdir",
    "unlink",
    "shred",
    "dd",
    "mkfs",
    "mkswap",
    "fdisk",
    "parted",
    "wipefs",
    "shutdown",
    "reboot",
    "halt",
    "poweroff",
    "init",
    "kill",
    "killall",
    "pkill",
    "systemctl",
    "service",
    "chmod",
    "chown",
    "chgrp",
    "mv",
    "truncate",
    "tee",
    "iptables",
    "nft",
    "ufw",
    "passwd",
    "useradd",
    "userdel",
    "usermod",
    "visudo",
    "crontab",
    "mount",
    "umount",
    "swapoff",
    "swapon",
    "docker",
    "podman",
    "kubectl",
    "terraform",
    "mysql",
    "psql",
    "redis-cli",
];

#[cfg(test)]
mod tests {
    use super::*;

    fn rules() -> Permissions {
        let mut permissions = Permissions::default();
        permissions.groups.insert(
            "生产".to_string(),
            PermissionRule {
                mode: RuleMode::Custom,
                level: PermissionLevel::AskAll,
            },
        );
        permissions.groups.insert(
            "测试".to_string(),
            PermissionRule {
                mode: RuleMode::Custom,
                level: PermissionLevel::AllowAll,
            },
        );
        permissions
    }

    #[test]
    fn host_custom_wins_over_group_and_global() {
        let p = rules();
        let host = PermissionRule {
            mode: RuleMode::Custom,
            level: PermissionLevel::AllowAll,
        };
        assert_eq!(p.resolve("生产", &host), PermissionLevel::AllowAll);
    }

    #[test]
    fn host_inherit_falls_back_to_group() {
        let p = rules();
        assert_eq!(
            p.resolve("生产", &PermissionRule::default()),
            PermissionLevel::AskAll
        );
        assert_eq!(
            p.resolve("测试", &PermissionRule::default()),
            PermissionLevel::AllowAll
        );
    }

    #[test]
    fn unknown_or_blank_group_falls_back_to_global() {
        let mut p = rules();
        p.global = PermissionLevel::AskBlacklist;
        assert_eq!(
            p.resolve("未配置的分组", &PermissionRule::default()),
            PermissionLevel::AskBlacklist
        );
        assert_eq!(
            p.resolve("", &PermissionRule::default()),
            PermissionLevel::AskBlacklist
        );
    }

    #[test]
    fn inherit_group_rule_does_not_override_global() {
        let mut p = Permissions::default();
        p.global = PermissionLevel::AllowAll;
        p.groups.insert("生产".to_string(), PermissionRule::default());
        assert_eq!(
            p.resolve("生产", &PermissionRule::default()),
            PermissionLevel::AllowAll
        );
    }

    #[test]
    fn empty_group_name_is_not_a_group() {
        let mut p = Permissions::default();
        p.global = PermissionLevel::AllowAll;
        p.groups.insert(
            "".to_string(),
            PermissionRule {
                mode: RuleMode::Custom,
                level: PermissionLevel::AskAll,
            },
        );
        assert_eq!(
            p.resolve("  ", &PermissionRule::default()),
            PermissionLevel::AllowAll
        );
    }

    #[test]
    fn nested_group_inherits_nearest_ancestor_rule() {
        let mut p = Permissions::default();
        p.global = PermissionLevel::AllowAll;
        p.groups.insert(
            "生产".to_string(),
            PermissionRule {
                mode: RuleMode::Custom,
                level: PermissionLevel::AskAll,
            },
        );
        // 父级有单独配置：子分组跟着走，不能掉回全局的「无需审批」
        assert_eq!(
            p.resolve("生产/华东/Web", &PermissionRule::default()),
            PermissionLevel::AskAll
        );

        // 更具体的一级优先
        p.groups.insert(
            "生产/华东".to_string(),
            PermissionRule {
                mode: RuleMode::Custom,
                level: PermissionLevel::AskBlacklist,
            },
        );
        assert_eq!(
            p.resolve("生产/华东/Web", &PermissionRule::default()),
            PermissionLevel::AskBlacklist
        );
        assert_eq!(
            p.resolve("生产/华北", &PermissionRule::default()),
            PermissionLevel::AskAll
        );

        // 中间一级是 inherit 时继续往上找，而不是就地停住
        p.groups.insert("生产/华东".to_string(), PermissionRule::default());
        assert_eq!(
            p.resolve("生产/华东/Web", &PermissionRule::default()),
            PermissionLevel::AskAll
        );
    }

    #[test]
    fn trailing_slash_in_group_is_tolerated() {
        let p = rules();
        assert_eq!(
            p.resolve("/生产/", &PermissionRule::default()),
            PermissionLevel::AskAll
        );
    }

    #[test]
    fn blacklist_hits_are_conservative() {
        let list = default_blacklist();
        assert!(hits_blacklist("rm -rf /var/log", &list));
        assert!(hits_blacklist("sudo rm -rf /", &list));
        assert!(hits_blacklist("bash -c 'rm -rf /tmp/x'", &list));
        assert!(hits_blacklist("/bin/rm /tmp/x", &list));
        assert!(hits_blacklist("df -h && chmod 777 /etc/passwd", &list));
        assert!(hits_blacklist("systemctl restart nginx", &list));
    }

    #[test]
    fn blacklist_ignores_unrelated_commands() {
        let list = default_blacklist();
        assert!(!hits_blacklist("df -h", &list));
        assert!(!hits_blacklist("tail -n 100 /var/log/nginx/error.log", &list));
        // 词边界：format / warm 里都有 "rm"，不能被误判
        assert!(!hits_blacklist("perl -e 'print sprintf(\"%s\", \"format\")'", &list));
        assert!(!hits_blacklist("", &list));
        // docker 本身在黑名单里：容器操作同样可能删卷、删网络
        assert!(hits_blacklist("docker ps", &list));
    }

    #[test]
    fn phrase_rule_matches_substring() {
        let list = vec!["rm -rf /".to_string()];
        assert!(hits_blacklist("sudo rm -rf / --no-preserve-root", &list));
        // 含空格的规则走子串匹配，路径更长也照样命中（保守方向，宁可多问一次）
        assert!(hits_blacklist("rm -rf /tmp/x", &list));
        assert!(!hits_blacklist("ls -l /tmp", &list));
    }

    #[test]
    fn ask_blacklist_lets_plain_writes_through() {
        let list = default_blacklist();
        assert_eq!(
            decide(PermissionLevel::AskBlacklist, Risk::Command("ls -l"), &list),
            Decision::Allow
        );
        assert_eq!(
            decide(PermissionLevel::AskBlacklist, Risk::Command("rm -rf /"), &list),
            Decision::Ask
        );
        assert_eq!(
            decide(PermissionLevel::AskBlacklist, Risk::Destructive, &list),
            Decision::Ask
        );
        assert_eq!(
            decide(PermissionLevel::AskBlacklist, Risk::Write, &list),
            Decision::Allow
        );
        // 文件传输能读本机私钥 / 覆盖本机文件，不许直接放行
        assert_eq!(
            decide(PermissionLevel::AskBlacklist, Risk::Transfer, &list),
            Decision::Ask
        );
    }

    #[test]
    fn stricter_never_relaxes() {
        use PermissionLevel::*;
        // AI 传入的分组只能把判定变严
        assert_eq!(AskAll.stricter(AllowAll), AskAll);
        assert_eq!(AllowAll.stricter(AskAll), AskAll);
        assert_eq!(AskBlacklist.stricter(AllowAll), AskBlacklist);
        assert_eq!(AllowAll.stricter(AllowAll), AllowAll);
    }

    #[test]
    fn ask_all_and_allow_all_ignore_risk() {
        let list = default_blacklist();
        assert_eq!(
            decide(PermissionLevel::AskAll, Risk::Write, &list),
            Decision::Ask
        );
        assert_eq!(
            decide(PermissionLevel::AllowAll, Risk::Command("rm -rf /"), &list),
            Decision::Allow
        );
    }
}
