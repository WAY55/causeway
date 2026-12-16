//! 常用命令的参数占位符解析。
//!
//! 语法与前端 `src/snippet-params.ts` 完全一致：
//!   `{{名称}}`        必填参数
//!   `{{名称:默认值}}` 带默认值
//! 名称与默认值里都不能出现 `{` `}`；名称不能含 `:`，默认值可以含冒号（如 URL）。

use std::collections::{HashMap, HashSet};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SnippetParam {
    pub name: String,
    pub default_value: String,
}

/// 在 `start` 处尝试匹配一个占位符。
/// 成功返回（结束后的字节下标，原始名称，原始默认值），失败返回 None。
fn match_at(command: &str, start: usize) -> Option<(usize, &str, &str)> {
    let rest = command.get(start..)?.strip_prefix("{{")?;
    let bytes = rest.as_bytes();

    // 名称阶段：禁止 `{`，遇到 `:` 进入默认值，遇到 `}}` 结束
    let mut i = 0;
    let mut sep = None;
    while i < bytes.len() {
        let c = rest[i..].chars().next()?;
        match c {
            '{' => return None,
            ':' => {
                sep = Some(i);
                break;
            }
            '}' => {
                if bytes.get(i + 1) != Some(&b'}') {
                    return None;
                }
                let name = &rest[..i];
                if name.is_empty() {
                    return None;
                }
                return Some((start + 2 + i + 2, name, ""));
            }
            _ => i += c.len_utf8(),
        }
    }

    // 默认值阶段：禁止 `{`，遇到 `}}` 结束
    let sep = sep?;
    let name = &rest[..sep];
    if name.is_empty() {
        return None;
    }
    let mut j = sep + 1;
    while j < bytes.len() {
        let c = rest[j..].chars().next()?;
        match c {
            '{' => return None,
            '}' => {
                if bytes.get(j + 1) != Some(&b'}') {
                    return None;
                }
                return Some((start + 2 + j + 2, name, &rest[sep + 1..j]));
            }
            _ => j += c.len_utf8(),
        }
    }
    None
}

/// 提取命令里的参数（按首次出现顺序去重，默认值取首次出现的那个）。
pub fn parse_params(command: &str) -> Vec<SnippetParam> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    let mut pos = 0;
    while pos < command.len() {
        let Some(rel) = command[pos..].find("{{") else {
            break;
        };
        let start = pos + rel;
        match match_at(command, start) {
            Some((end, raw_name, raw_default)) => {
                let name = raw_name.trim();
                if !name.is_empty() && seen.insert(name.to_string()) {
                    out.push(SnippetParam {
                        name: name.to_string(),
                        default_value: raw_default.trim().to_string(),
                    });
                }
                pos = end;
            }
            None => pos = start + 1,
        }
    }
    out
}

/// 把参数值代回命令。缺失且没有默认值的参数会以 `Err(缺失名称列表)` 返回，
/// 调用方据此提示 AI 补参数；显式传入空串视为已提供。
pub fn apply_params(command: &str, values: &HashMap<String, String>) -> Result<String, Vec<String>> {
    let missing: Vec<String> = parse_params(command)
        .into_iter()
        .filter(|p| !values.contains_key(&p.name) && p.default_value.is_empty())
        .map(|p| p.name)
        .collect();
    if !missing.is_empty() {
        return Err(missing);
    }

    let mut out = String::with_capacity(command.len());
    let mut pos = 0;
    loop {
        let Some(rel) = command[pos..].find("{{") else {
            out.push_str(&command[pos..]);
            break;
        };
        let start = pos + rel;
        match match_at(command, start) {
            Some((end, raw_name, raw_default)) => {
                out.push_str(&command[pos..start]);
                let name = raw_name.trim();
                match values.get(name) {
                    Some(value) => out.push_str(value),
                    None => out.push_str(raw_default.trim()),
                }
                pos = end;
            }
            None => {
                out.push_str(&command[pos..start + 1]);
                pos = start + 1;
            }
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn values(pairs: &[(&str, &str)]) -> HashMap<String, String> {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    #[test]
    fn parses_required_and_default() {
        let params = parse_params("systemctl restart {{service:nginx}} && echo {{note}} {{service}}");
        assert_eq!(
            params,
            vec![
                SnippetParam { name: "service".into(), default_value: "nginx".into() },
                SnippetParam { name: "note".into(), default_value: "".into() },
            ]
        );
    }

    #[test]
    fn default_may_contain_colon_and_unicode() {
        let params = parse_params("curl {{url:http://127.0.0.1:8080/健康}}");
        assert_eq!(params.len(), 1);
        assert_eq!(params[0].name, "url");
        assert_eq!(params[0].default_value, "http://127.0.0.1:8080/健康");
    }

    #[test]
    fn leaves_shell_vars_and_broken_templates_alone() {
        assert!(parse_params("echo ${HOME} {{未闭合").is_empty());
        let out = apply_params("echo ${HOME} {{未闭合", &values(&[])).unwrap();
        assert_eq!(out, "echo ${HOME} {{未闭合");
    }

    #[test]
    fn applies_values_and_defaults() {
        let cmd = "systemctl restart {{service:nginx}} && echo {{note}}";
        let out = apply_params(cmd, &values(&[("service", "redis"), ("note", "ok")])).unwrap();
        assert_eq!(out, "systemctl restart redis && echo ok");
        let out = apply_params(cmd, &values(&[("note", "ok")])).unwrap();
        assert_eq!(out, "systemctl restart nginx && echo ok");
        assert_eq!(
            apply_params(cmd, &values(&[("note", "ok"), ("service", "")])).unwrap(),
            "systemctl restart  && echo ok"
        );
    }

    #[test]
    fn reports_missing_params() {
        let cmd = "echo {{a}} {{b:2}} {{c}}";
        let missing = apply_params(cmd, &values(&[("a", "1")])).unwrap_err();
        assert_eq!(missing, vec!["c".to_string()]);
    }
}
