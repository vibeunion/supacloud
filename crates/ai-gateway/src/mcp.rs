//! Unified Model + MCP proxy primitives.
//!
//! Provides MCP server routing metadata and a fail-closed JSON-RPC tool policy
//! guard that can be applied on the hot proxy path before forwarding requests
//! to an MCP server. Deny rules always take precedence over allow rules, and
//! malformed or ambiguous payloads are denied rather than passed through.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::fmt;

/// Declarative route binding an MCP mount path to an upstream server and its
/// tool guard policy.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct McpServerRoute {
    pub id: String,
    /// Path prefix mounted by the gateway (for example `/mcp/github`).
    pub path_prefix: String,
    /// Upstream MCP server base URL.
    pub upstream_url: String,
    #[serde(default = "default_enabled")]
    pub enabled: bool,
    #[serde(default)]
    pub policy: McpToolPolicy,
    #[serde(default)]
    pub default_headers: BTreeMap<String, String>,
}

const fn default_enabled() -> bool {
    true
}

impl McpServerRoute {
    pub fn new(
        id: impl Into<String>,
        path_prefix: impl Into<String>,
        upstream_url: impl Into<String>,
        policy: McpToolPolicy,
    ) -> Self {
        Self {
            id: id.into(),
            path_prefix: path_prefix.into(),
            upstream_url: upstream_url.into(),
            enabled: true,
            policy,
            default_headers: BTreeMap::new(),
        }
    }

    /// Returns whether this enabled route matches an incoming request path.
    pub fn matches_path(&self, request_path: &str) -> bool {
        if !self.enabled {
            return false;
        }
        let prefix = self.path_prefix.trim().trim_end_matches('/');
        let path = request_path.trim();
        if prefix.is_empty() {
            return true;
        }
        path == prefix
            || path
                .strip_prefix(prefix)
                .is_some_and(|rest| rest.starts_with('/'))
    }
}

/// Tool allow/deny policy for an MCP server.
///
/// Patterns support exact matches, prefix wildcards (`fs_*`), and general `*`
/// globs (`mcp__github__*`). Rules in `denied_tools` always win over rules in
/// `allowed_tools`. An empty `allowed_tools` list permits every tool not
/// explicitly denied.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct McpToolPolicy {
    #[serde(default)]
    pub allowed_tools: Vec<String>,
    #[serde(default)]
    pub denied_tools: Vec<String>,
}

impl McpToolPolicy {
    pub fn allow_all() -> Self {
        Self::default()
    }

    pub fn with_allowed(allowed: impl IntoIterator<Item = impl Into<String>>) -> Self {
        Self {
            allowed_tools: allowed.into_iter().map(Into::into).collect(),
            denied_tools: Vec::new(),
        }
    }

    pub fn allow(mut self, pattern: impl Into<String>) -> Self {
        self.allowed_tools.push(pattern.into());
        self
    }

    pub fn deny(mut self, pattern: impl Into<String>) -> Self {
        self.denied_tools.push(pattern.into());
        self
    }

    pub fn is_tool_denied(&self, tool: &str) -> bool {
        self.denied_tools
            .iter()
            .any(|pattern| matches_tool_pattern(pattern, tool))
    }

    pub fn is_tool_allowed(&self, tool: &str) -> bool {
        if self.is_tool_denied(tool) {
            return false;
        }
        if self.allowed_tools.is_empty() {
            return true;
        }
        self.allowed_tools
            .iter()
            .any(|pattern| matches_tool_pattern(pattern, tool))
    }

    /// Evaluates a tool invocation, returning a structured deny reason when the
    /// tool is forbidden.
    pub fn evaluate_tool(&self, tool: &str) -> Result<(), McpDenyReason> {
        let trimmed = tool.trim();
        if trimmed.is_empty() {
            return Err(McpDenyReason::ToolNotSpecified);
        }
        if self.is_tool_denied(trimmed) {
            return Err(McpDenyReason::ToolDenied(trimmed.to_owned()));
        }
        if !self.allowed_tools.is_empty() && !self.is_tool_allowed(trimmed) {
            return Err(McpDenyReason::ToolNotAllowed(trimmed.to_owned()));
        }
        Ok(())
    }
}

/// Matches a tool name against a policy pattern.
///
/// Supports `*` as a wildcard matching any character sequence. Without `*`,
/// the pattern must match the tool name exactly. Empty patterns never match.
pub fn matches_tool_pattern(pattern: &str, tool: &str) -> bool {
    let p = pattern.trim();
    let t = tool.trim();
    if p.is_empty() || t.is_empty() {
        return false;
    }
    if p == "*" {
        return true;
    }
    // Iterative glob matching with backtracking on the most recent `*`.
    let p_chars: Vec<char> = p.chars().collect();
    let t_chars: Vec<char> = t.chars().collect();
    let (mut pi, mut ti) = (0usize, 0usize);
    let mut star: Option<usize> = None;
    let mut star_ti = 0usize;
    while ti < t_chars.len() {
        if pi < p_chars.len() && p_chars[pi] == '*' {
            star = Some(pi);
            star_ti = ti;
            pi += 1;
        } else if pi < p_chars.len() && p_chars[pi] == t_chars[ti] {
            pi += 1;
            ti += 1;
        } else if let Some(star_pi) = star {
            pi = star_pi + 1;
            star_ti += 1;
            ti = star_ti;
        } else {
            return false;
        }
    }
    while pi < p_chars.len() && p_chars[pi] == '*' {
        pi += 1;
    }
    pi == p_chars.len()
}

/// Structured reason for denying an MCP request.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum McpDenyReason {
    InvalidJson(String),
    InvalidJsonRpc(String),
    MissingMethod,
    EmptyBatch,
    ToolNotSpecified,
    ToolDenied(String),
    ToolNotAllowed(String),
}

impl fmt::Display for McpDenyReason {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidJson(msg) => write!(f, "invalid JSON payload: {msg}"),
            Self::InvalidJsonRpc(msg) => write!(f, "invalid JSON-RPC envelope: {msg}"),
            Self::MissingMethod => write!(f, "JSON-RPC method is missing or empty"),
            Self::EmptyBatch => write!(f, "empty JSON-RPC batch is not allowed"),
            Self::ToolNotSpecified => write!(f, "tools/call params.name is missing"),
            Self::ToolDenied(tool) => write!(f, "tool '{tool}' is explicitly denied by policy"),
            Self::ToolNotAllowed(tool) => write!(f, "tool '{tool}' is not in the allowed tool set"),
        }
    }
}

/// Result of evaluating an MCP JSON-RPC payload against a tool policy.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "decision", rename_all = "snake_case")]
pub enum McpGuardDecision {
    Allow {
        method: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        tool: Option<String>,
    },
    Deny {
        method: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        tool: Option<String>,
        reason: McpDenyReason,
    },
}

impl McpGuardDecision {
    pub fn is_allowed(&self) -> bool {
        matches!(self, Self::Allow { .. })
    }

    pub fn method(&self) -> &str {
        match self {
            Self::Allow { method, .. } | Self::Deny { method, .. } => method,
        }
    }

    pub fn tool(&self) -> Option<&str> {
        match self {
            Self::Allow { tool, .. } | Self::Deny { tool, .. } => tool.as_deref(),
        }
    }

    pub fn deny_reason(&self) -> Option<&McpDenyReason> {
        match self {
            Self::Allow { .. } => None,
            Self::Deny { reason, .. } => Some(reason),
        }
    }
}

fn evaluate_single_object(
    obj: &serde_json::Map<String, Value>,
    policy: &McpToolPolicy,
) -> McpGuardDecision {
    if let Some(version) = obj.get("jsonrpc") {
        let ok = version.as_str().is_some_and(|v| v.trim() == "2.0");
        if !ok {
            return McpGuardDecision::Deny {
                method: String::new(),
                tool: None,
                reason: McpDenyReason::InvalidJsonRpc(
                    "jsonrpc must be the string \"2.0\"".to_owned(),
                ),
            };
        }
    } else {
        return McpGuardDecision::Deny {
            method: String::new(),
            tool: None,
            reason: McpDenyReason::InvalidJsonRpc("missing jsonrpc field".to_owned()),
        };
    }

    let method = obj
        .get("method")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    if method.is_empty() {
        return McpGuardDecision::Deny {
            method: String::new(),
            tool: None,
            reason: McpDenyReason::MissingMethod,
        };
    }

    if method == "tools/call" {
        let tool = obj
            .get("params")
            .and_then(|p| p.get("name"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let Some(tool) = tool else {
            return McpGuardDecision::Deny {
                method: method.to_owned(),
                tool: None,
                reason: McpDenyReason::ToolNotSpecified,
            };
        };
        match policy.evaluate_tool(tool) {
            Ok(()) => McpGuardDecision::Allow {
                method: method.to_owned(),
                tool: Some(tool.to_owned()),
            },
            Err(reason) => McpGuardDecision::Deny {
                method: method.to_owned(),
                tool: Some(tool.to_owned()),
                reason,
            },
        }
    } else {
        // Non-tool-call methods (initialize, tools/list, resources/list, ping,
        // notifications, ...) pass through once their envelope is valid.
        McpGuardDecision::Allow {
            method: method.to_owned(),
            tool: None,
        }
    }
}

/// Parses a JSON-RPC request or batch and applies the MCP tool policy with
/// fail-closed semantics: unparseable payloads, invalid envelopes, missing
/// `tools/call` names, and any denied call in a batch are denied.
pub fn evaluate_mcp_jsonrpc(body: &[u8], policy: &McpToolPolicy) -> McpGuardDecision {
    if body.is_empty() {
        return McpGuardDecision::Deny {
            method: String::new(),
            tool: None,
            reason: McpDenyReason::InvalidJson("empty request body".to_owned()),
        };
    }
    let value: Value = match serde_json::from_slice(body) {
        Ok(v) => v,
        Err(err) => {
            return McpGuardDecision::Deny {
                method: String::new(),
                tool: None,
                reason: McpDenyReason::InvalidJson(err.to_string()),
            }
        }
    };
    match value {
        Value::Object(obj) => evaluate_single_object(&obj, policy),
        Value::Array(items) => {
            if items.is_empty() {
                return McpGuardDecision::Deny {
                    method: String::new(),
                    tool: None,
                    reason: McpDenyReason::EmptyBatch,
                };
            }
            for item in &items {
                let Value::Object(obj) = item else {
                    return McpGuardDecision::Deny {
                        method: String::new(),
                        tool: None,
                        reason: McpDenyReason::InvalidJsonRpc(
                            "batch entries must be JSON objects".to_owned(),
                        ),
                    };
                };
                let decision = evaluate_single_object(obj, policy);
                if !decision.is_allowed() {
                    return decision;
                }
            }
            McpGuardDecision::Allow {
                method: "batch".to_owned(),
                tool: None,
            }
        }
        _ => McpGuardDecision::Deny {
            method: String::new(),
            tool: None,
            reason: McpDenyReason::InvalidJsonRpc(
                "request must be a JSON object or batch array".to_owned(),
            ),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn call_body(tool: &str) -> Vec<u8> {
        serde_json::to_vec(&json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": { "name": tool, "arguments": {} }
        }))
        .unwrap()
    }

    #[test]
    fn wildcard_and_prefix_matching_supports_glob_and_deny_precedence() {
        let policy = McpToolPolicy::with_allowed(["fs_*", "mcp__github__read_*"])
            .deny("fs_delete*")
            .deny("mcp__github__read_secrets*");

        assert!(policy.is_tool_allowed("fs_read"));
        assert!(policy.is_tool_allowed("fs_list_dir"));
        assert!(!policy.is_tool_allowed("fs_delete_file"));
        assert!(policy.is_tool_allowed("mcp__github__read_file"));
        assert!(!policy.is_tool_allowed("mcp__github__read_secrets"));
        assert!(!policy.is_tool_allowed("mcp__github__create_issue"));

        let d = evaluate_mcp_jsonrpc(&call_body("fs_delete_file"), &policy);
        assert!(!d.is_allowed());
        assert_eq!(d.method(), "tools/call");
        assert_eq!(d.tool(), Some("fs_delete_file"));
        assert_eq!(
            d.deny_reason(),
            Some(&McpDenyReason::ToolDenied("fs_delete_file".to_owned()))
        );

        let d = evaluate_mcp_jsonrpc(&call_body("mcp__github__create_issue"), &policy);
        assert_eq!(
            d.deny_reason(),
            Some(&McpDenyReason::ToolNotAllowed(
                "mcp__github__create_issue".to_owned()
            ))
        );

        let ok = evaluate_mcp_jsonrpc(&call_body("fs_read"), &policy);
        assert!(ok.is_allowed());
        assert_eq!(ok.tool(), Some("fs_read"));
    }

    #[test]
    fn non_tool_methods_pass_through_when_envelope_valid() {
        let policy = McpToolPolicy::with_allowed(["only_this"]);
        let body = serde_json::to_vec(&json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/list"
        }))
        .unwrap();
        let decision = evaluate_mcp_jsonrpc(&body, &policy);
        assert!(decision.is_allowed());
        assert_eq!(decision.method(), "tools/list");
        assert_eq!(decision.tool(), None);

        let init = serde_json::to_vec(&json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "initialize",
            "params": {}
        }))
        .unwrap();
        assert!(evaluate_mcp_jsonrpc(&init, &policy).is_allowed());
    }

    #[test]
    fn fail_closed_on_malformed_missing_method_and_missing_tool_name() {
        let policy = McpToolPolicy::allow_all();
        assert!(matches!(
            evaluate_mcp_jsonrpc(b"not json", &policy).deny_reason(),
            Some(McpDenyReason::InvalidJson(_))
        ));
        assert!(matches!(
            evaluate_mcp_jsonrpc(b"[]", &policy).deny_reason(),
            Some(McpDenyReason::EmptyBatch)
        ));
        assert!(matches!(
            evaluate_mcp_jsonrpc(br#"{"id":1}"#, &policy).deny_reason(),
            Some(McpDenyReason::InvalidJsonRpc(_))
        ));
        assert!(matches!(
            evaluate_mcp_jsonrpc(br#"{"jsonrpc":"1.0","method":"ping"}"#, &policy).deny_reason(),
            Some(McpDenyReason::InvalidJsonRpc(_))
        ));
        assert_eq!(
            evaluate_mcp_jsonrpc(br#"{"jsonrpc":"2.0","id":1}"#, &policy).deny_reason(),
            Some(&McpDenyReason::MissingMethod)
        );
        assert_eq!(
            evaluate_mcp_jsonrpc(
                br#"{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{}}"#,
                &policy
            )
            .deny_reason(),
            Some(&McpDenyReason::ToolNotSpecified)
        );
    }

    #[test]
    fn batch_denies_when_any_call_is_denied() {
        let policy = McpToolPolicy::allow_all().deny("danger_*");
        let allowed_batch = serde_json::to_vec(&json!([
            {"jsonrpc": "2.0", "id": 1, "method": "tools/list"},
            {"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "safe_op"}}
        ]))
        .unwrap();
        let decision = evaluate_mcp_jsonrpc(&allowed_batch, &policy);
        assert!(decision.is_allowed());
        assert_eq!(decision.method(), "batch");

        let denied_batch = serde_json::to_vec(&json!([
            {"jsonrpc": "2.0", "id": 1, "method": "tools/list"},
            {"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "danger_rm"}}
        ]))
        .unwrap();
        let decision = evaluate_mcp_jsonrpc(&denied_batch, &policy);
        assert!(!decision.is_allowed());
        assert_eq!(decision.tool(), Some("danger_rm"));
    }

    #[test]
    fn server_route_matches_prefix_boundaries() {
        let route = McpServerRoute::new(
            "github",
            "/mcp/github/",
            "https://mcp.internal/github",
            McpToolPolicy::allow_all(),
        );
        assert!(route.matches_path("/mcp/github"));
        assert!(route.matches_path("/mcp/github/tools"));
        assert!(!route.matches_path("/mcp/github-enterprise"));
    }
}
