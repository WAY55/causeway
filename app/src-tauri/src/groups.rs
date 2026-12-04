//! 主机分组的树结构。
//!
//! 分组用**路径**标识：`生产/华东/Web`。层级关系由路径本身表达（`a/b` 的父级是 `a`），
//! 因此不需要 parent 指针，也不怕改名/移动时出现悬空引用。
//!
//! 持久化（`groups.json`）里只有一份 `order`：父路径 → 子分组名的顺序。
//! 出现在 `order` 的键或值里的分组即「存在」，所以能保存空分组；
//! 只出现在某台主机 `group` 字段里的路径同样会被界面渲染出来（隐式分组）。
//!
//! 主机与权限配置里的分组都是同一套路径字符串：改名/移动分组时由 commands
//! 调用这里的 `rewrite_hosts` / `rewrite_permission_groups` 一并改写，
//! 挪到「上一级」时用 flatten（把整棵子树里的人主机都放到同一个父级）。

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::error::{err, AppResult};
use crate::model::Host;
use crate::perm::PermissionRule;

/// 单个分组名的长度上限：侧栏很窄，太长的名字只会被截断
const MAX_NAME: usize = 40;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupBook {
    /// 父路径 → 子分组名（顺序即界面顺序）。空串代表根层级。
    #[serde(default)]
    pub order: BTreeMap<String, Vec<String>>,
}

/* ------------------------------------------------------------------ 路径工具 */

/// 拆成非空片段：`a//b/` → ["a", "b"]
pub fn split(path: &str) -> Vec<&str> {
    path.split('/').map(str::trim).filter(|part| !part.is_empty()).collect()
}

/// 规范化：去掉空白与多余斜杠
pub fn normalize(path: &str) -> String {
    split(path).join("/")
}

pub fn join(parent: &str, name: &str) -> String {
    if parent.is_empty() {
        name.to_string()
    } else {
        format!("{parent}/{name}")
    }
}

pub fn parent_of(path: &str) -> String {
    let parts = split(path);
    if parts.len() <= 1 {
        String::new()
    } else {
        parts[..parts.len() - 1].join("/")
    }
}

pub fn leaf_of(path: &str) -> String {
    split(path).last().map(|name| name.to_string()).unwrap_or_default()
}

/// `path` 是 `ancestor` 本身或它的后代。空 ancestor 代表根，恒为 true。
pub fn is_within(path: &str, ancestor: &str) -> bool {
    if ancestor.is_empty() {
        return true;
    }
    path == ancestor || path.starts_with(&format!("{ancestor}/"))
}

/// 把 `path` 里 `old` 前缀换成 `new`（调用方保证 is_within）
pub fn rekey(path: &str, old: &str, new: &str) -> String {
    if path == old {
        return new.to_string();
    }
    match path.strip_prefix(old) {
        Some(rest) if rest.starts_with('/') => format!("{new}{rest}"),
        _ => path.to_string(),
    }
}

/// 分组名合法性：非空、不含斜杠、不超长
pub fn validate_name(name: &str) -> AppResult<String> {
    let name = name.trim();
    if name.is_empty() {
        return err("分组名不能为空");
    }
    if name.contains('/') {
        return err("分组名不能包含 /");
    }
    if name.chars().count() > MAX_NAME {
        return err(format!("分组名不能超过 {MAX_NAME} 个字符"));
    }
    Ok(name.to_string())
}

/// 校验整条路径的每一段（新建分组时直接给完整路径）
pub fn validate_path(path: &str) -> AppResult<String> {
    let parts = split(path);
    if parts.is_empty() {
        return err("分组名不能为空");
    }
    for part in &parts {
        validate_name(part)?;
    }
    Ok(parts.join("/"))
}

/* ------------------------------------------------------------------ 树操作 */

impl GroupBook {
    /// 分组是否存在。根分组（空串）永远存在。
    pub fn contains(&self, path: &str) -> bool {
        if path.is_empty() {
            return true;
        }
        if self.order.contains_key(path) {
            return true;
        }
        let (parent, name) = (parent_of(path), leaf_of(path));
        self.order
            .get(&parent)
            .map(|list| list.iter().any(|item| item == &name))
            .unwrap_or(false)
    }

    /// 补齐路径上的每一级（已存在的保持原有位置）。返回是否有改动。
    pub fn ensure(&mut self, path: &str) -> bool {
        let mut changed = false;
        let mut cursor = String::new();
        for name in split(path) {
            let list = self.order.entry(cursor.clone()).or_default();
            if !list.iter().any(|item| item == name) {
                list.push(name.to_string());
                changed = true;
            }
            cursor = join(&cursor, name);
        }
        changed
    }

    /// 新建分组（父级不存在时一并建出来）。返回规范化后的路径。
    pub fn create(&mut self, path: &str) -> AppResult<String> {
        let path = validate_path(path)?;
        self.ensure(&path);
        Ok(path)
    }

    /// 重命名一层分组，返回新路径。子树路径、父列表一起改。
    pub fn rename(&mut self, path: &str, name: &str) -> AppResult<String> {
        let path = normalize(path);
        if path.is_empty() {
            return err("根分组不能重命名");
        }
        if !self.contains(&path) {
            return err(format!("分组「{path}」不存在"));
        }
        let name = validate_name(name)?;
        let (parent, old_name) = (parent_of(&path), leaf_of(&path));
        let new_path = join(&parent, &name);
        if new_path == path {
            return Ok(path);
        }
        if self.contains(&new_path) {
            return err(format!("同一层级下已有分组「{name}」"));
        }

        if let Some(list) = self.order.get_mut(&parent) {
            for item in list.iter_mut() {
                if item == &old_name {
                    *item = name.clone();
                }
            }
        }
        self.reprefix(&path, &new_path);
        // 隐式分组（只存在于主机字段里）改名后要落到 order 上，否则顺序不固定
        self.ensure(&new_path);
        Ok(new_path)
    }

    /// 删除一层分组及其全部子分组，返回主机与子分组的落点（上一级）。
    pub fn delete(&mut self, path: &str) -> AppResult<String> {
        let path = normalize(path);
        if path.is_empty() {
            return err("根分组不能删除");
        }
        if !self.contains(&path) {
            return err(format!("分组「{path}」不存在"));
        }
        let (parent, name) = (parent_of(&path), leaf_of(&path));
        let prefix = format!("{path}/");
        self.order
            .retain(|key, _| key != &path && !key.starts_with(&prefix));
        if let Some(list) = self.order.get_mut(&parent) {
            list.retain(|item| item != &name);
        }
        Ok(parent)
    }

    /// 移动分组到 `new_parent` 的第 `index` 个位置（index 已按「移走自己之后」的列表算）。
    /// 同父级时就是纯排序。返回新路径。
    pub fn move_to(&mut self, path: &str, new_parent: &str, index: usize) -> AppResult<String> {
        let path = normalize(path);
        let new_parent = normalize(new_parent);
        if path.is_empty() {
            return err("根分组不能移动");
        }
        if !self.contains(&path) {
            return err(format!("分组「{path}」不存在"));
        }
        if is_within(&new_parent, &path) {
            return err("不能把分组移动到它自己或它的子分组里");
        }
        if !self.contains(&new_parent) {
            return err("目标分组不存在");
        }
        let name = leaf_of(&path);
        let old_parent = parent_of(&path);
        let new_path = join(&new_parent, &name);
        if new_path != path && self.contains(&new_path) {
            return err(format!("目标层级下已有分组「{name}」"));
        }

        if new_path != path {
            self.reprefix(&path, &new_path);
        }
        if let Some(list) = self.order.get_mut(&old_parent) {
            list.retain(|item| item != &name);
        }
        let list = self.order.entry(new_parent).or_default();
        let at = index.min(list.len());
        if !list.iter().any(|item| item == &name) {
            list.insert(at, name);
        }
        Ok(new_path)
    }

    /// 所有显式登记的分组路径（含空分组），按层级先序排好，供设置页等使用。
    pub fn paths(&self) -> Vec<String> {
        let mut out = Vec::new();
        self.walk_paths("", &mut out);
        out
    }

    fn walk_paths(&self, parent: &str, out: &mut Vec<String>) {
        for name in self.order.get(parent).cloned().unwrap_or_default() {
            let path = join(parent, &name);
            out.push(path.clone());
            self.walk_paths(&path, out);
        }
    }

    /// 键前缀改写（重命名 / 移动子树时用）。值只有叶子名，不受影响。
    fn reprefix(&mut self, old: &str, new: &str) {
        let keys: Vec<String> = self
            .order
            .keys()
            .filter(|key| is_within(key, old) && key.as_str() != old)
            .cloned()
            .collect();
        if self.order.contains_key(old) {
            if let Some(value) = self.order.remove(old) {
                self.order.insert(new.to_string(), value);
            }
        }
        for key in keys {
            if let Some(value) = self.order.remove(&key) {
                self.order.insert(rekey(&key, old, new), value);
            }
        }
    }
}

/* ------------------------------------------------------------------ 主机与权限改写 */

/// 把主机里 `old` 子树下的分组路径改写成 `new`。
///
/// flatten = true 时整棵子树的人主机都落到 `new`（删除分组用：主机移到上一级，
/// 而不是跟着子分组名一起消失）；否则保留相对路径（改名 / 移动用）。
/// 返回改动的主机数。
pub fn rewrite_hosts(hosts: &mut [Host], old: &str, new: &str, flatten: bool) -> usize {
    let mut changed = 0;
    for host in hosts.iter_mut() {
        let path = normalize(&host.group);
        if !is_within(&path, old) {
            continue;
        }
        let next = if flatten {
            new.to_string()
        } else {
            rekey(&path, old, new)
        };
        if next != host.group {
            host.group = next;
            changed += 1;
        }
    }
    changed
}

/// 分组级权限规则跟着分组改名 / 移动；`new = None` 表示分组被删除，规则一并丢弃。
/// 返回是否有改动。
pub fn rewrite_permission_groups(
    groups: &mut BTreeMap<String, PermissionRule>,
    old: &str,
    new: Option<&str>,
) -> bool {
    let keys: Vec<String> = groups
        .keys()
        .filter(|key| is_within(&normalize(key), old))
        .cloned()
        .collect();
    if keys.is_empty() {
        return false;
    }
    for key in keys {
        let Some(rule) = groups.remove(&key) else {
            continue;
        };
        if let Some(new) = new {
            groups.insert(rekey(&normalize(&key), old, new), rule);
        }
    }
    true
}

/* ------------------------------------------------------------------ 测试 */

#[cfg(test)]
mod tests {
    use super::*;

    fn book() -> GroupBook {
        let mut book = GroupBook::default();
        book.ensure("生产/华东/Web");
        book.ensure("生产/华北");
        book.ensure("测试");
        book
    }

    #[test]
    fn ensure_creates_every_level() {
        let book = book();
        assert!(book.contains("生产"));
        assert!(book.contains("生产/华东"));
        assert!(book.contains("生产/华东/Web"));
        assert_eq!(book.order.get("").unwrap(), &vec!["生产".to_string(), "测试".to_string()]);
        assert_eq!(
            book.order.get("生产").unwrap(),
            &vec!["华东".to_string(), "华北".to_string()]
        );
    }

    #[test]
    fn ensure_keeps_existing_order() {
        let mut book = book();
        // 「生产」已存在，不应该被挪到末尾
        book.ensure("生产/华南");
        assert_eq!(book.order.get("").unwrap()[0], "生产");
        assert_eq!(
            book.order.get("生产").unwrap(),
            &vec!["华东".to_string(), "华北".to_string(), "华南".to_string()]
        );
    }

    #[test]
    fn rename_rewrites_subtree_and_parent_list() {
        let mut book = book();
        let new = book.rename("生产/华东", "东区").unwrap();
        assert_eq!(new, "生产/东区");
        assert!(!book.contains("生产/华东"));
        assert!(book.contains("生产/东区/Web"));
        assert_eq!(book.order.get("生产").unwrap()[0], "东区");
        // 子分组「Web」本身是叶子，没有自己的 order 键，但父列表已经挂到新名字下
        assert_eq!(book.order.get("生产/东区").unwrap(), &vec!["Web".to_string()]);
    }

    #[test]
    fn rename_rejects_duplicate_sibling() {
        let mut book = book();
        assert!(book.rename("生产/华东", "华北").is_err());
    }

    #[test]
    fn delete_removes_subtree_only() {
        let mut book = book();
        let fallback = book.delete("生产/华东").unwrap();
        assert_eq!(fallback, "生产");
        assert!(!book.contains("生产/华东"));
        assert!(!book.contains("生产/华东/Web"));
        assert!(book.contains("生产/华北"));
        assert!(book.contains("测试"));
    }

    #[test]
    fn move_reparents_and_reorders() {
        let mut book = book();
        // 把「测试」插到根层第 0 位
        let new = book.move_to("测试", "", 0).unwrap();
        assert_eq!(new, "测试");
        assert_eq!(book.order.get("").unwrap()[0], "测试");

        // 把「生产/华东/Web」挪到「测试」下
        let new = book.move_to("生产/华东/Web", "测试", 0).unwrap();
        assert_eq!(new, "测试/Web");
        assert!(book.contains("测试/Web"));
        assert!(!book.contains("生产/华东/Web"));
        assert!(book.order.get("测试").unwrap().contains(&"Web".to_string()));
    }

    #[test]
    fn move_rejects_cycle() {
        let mut book = book();
        assert!(book.move_to("生产", "生产/华东", 0).is_err());
    }

    #[test]
    fn move_rejects_duplicate_name_in_target() {
        let mut book = book();
        book.ensure("测试/华东");
        assert!(book.move_to("生产/华东", "测试", 0).is_err());
    }

    #[test]
    fn paths_lists_tree_in_order() {
        let book = book();
        assert_eq!(
            book.paths(),
            vec![
                "生产".to_string(),
                "生产/华东".to_string(),
                "生产/华东/Web".to_string(),
                "生产/华北".to_string(),
                "测试".to_string()
            ]
        );
    }

    #[test]
    fn normalize_cleans_separators() {
        assert_eq!(normalize(" /生产// 华东 / "), "生产/华东");
        assert_eq!(parent_of("a/b/c"), "a/b");
        assert_eq!(leaf_of("a/b/c"), "c");
        assert!(is_within("a/b", "a"));
        assert!(!is_within("ab", "a"));
        assert_eq!(rekey("a/b/c", "a/b", "x"), "x/c");
    }
}
