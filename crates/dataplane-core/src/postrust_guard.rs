//! Shared Postrust request governance helpers used by the clustered
//! `data-gateway` SDK proxy and the standalone data plane.

use supacloud_contracts::ApiPrincipalRole;

/// Decodes one pass of percent-encoding without panicking on malformed input.
pub fn percent_decode_once(input: &str) -> String {
    percent_encoding::percent_decode_str(input)
        .decode_utf8_lossy()
        .into_owned()
}

/// Returns `true` when a Postrust/schema/system path must never be reachable
/// through a public SDK data-plane gateway.
///
/// Both the raw and two successive percent-decoded forms are inspected so
/// double-encoded bypasses such as `rpc%252fpg_sleep` or `%252e%252e/admin`
/// are rejected.
pub fn is_blocked_postrust_path(rest_suffix: &str) -> bool {
    let pass1 = percent_decode_once(rest_suffix);
    let pass2 = percent_decode_once(&pass1);
    for candidate in [rest_suffix, pass1.as_str(), pass2.as_str()] {
        let normalized = candidate
            .replace('\\', "/")
            .trim_start_matches('/')
            .to_ascii_lowercase();
        let lower = normalized.strip_prefix("rest/v1/").unwrap_or(&normalized);
        let trimmed = lower.trim_end_matches('/');
        if lower.contains("..")
            || lower.starts_with("rpc/pg_")
            || lower.starts_with("rpc/_supacloud_")
            || lower.starts_with("pg_catalog")
            || lower.starts_with("information_schema")
            || matches!(
                trimmed,
                "admin"
                    | "metrics"
                    | "health"
                    | "ready"
                    | "live"
                    | "internal"
                    | "_"
                    | "api/graphql"
                    | "v1/graphql"
                    | "v1alpha1/graphql"
                    | "rpc/graphql"
            )
            || lower.starts_with("admin/")
            || lower.starts_with("internal/")
            || lower.starts_with("_/")
            || lower.starts_with("api/graphql/")
            || lower.starts_with("v1/graphql/")
            || lower.starts_with("v1alpha1/graphql/")
            || lower.starts_with("rpc/graphql/")
        {
            return true;
        }
    }
    false
}

/// Returns `true` when the REST suffix addresses the Postrust OpenAPI root.
pub fn is_openapi_root_path(rest_suffix: &str) -> bool {
    rest_suffix.trim_start_matches('/').is_empty()
}

/// OpenAPI schema root is restricted to `service_role`. Anonymous or
/// unregistered principals are rejected with `403`, matching the clustered
/// gateway's public contract.
pub fn should_reject_anon_openapi_root(
    kind: &str,
    rest_suffix: &str,
    resolved_role: Option<ApiPrincipalRole>,
) -> bool {
    kind == "rest"
        && is_openapi_root_path(rest_suffix)
        && resolved_role != Some(ApiPrincipalRole::ServiceRole)
}

/// Normalizes the PostgREST/Postrust `columns` query parameter by removing
/// surrounding double quotes from column identifiers.
pub fn normalize_postrust_columns_query(raw_query: &str) -> String {
    if !raw_query.contains("columns=") {
        return raw_query.to_owned();
    }
    let mut changed = false;
    let mut out_parts = Vec::new();
    for pair in raw_query.split('&') {
        if let Some(val) = pair.strip_prefix("columns=") {
            let decoded = percent_decode_once(val);
            let unquoted = decoded
                .split(',')
                .map(|c| c.trim().trim_matches('"'))
                .collect::<Vec<_>>()
                .join(",");
            if unquoted != decoded {
                changed = true;
                out_parts.push(format!("columns={unquoted}"));
                continue;
            }
        }
        out_parts.push(pair.to_owned());
    }
    if changed {
        out_parts.join("&")
    } else {
        raw_query.to_owned()
    }
}

/// Rewrites upstream Postrust `Link` pagination headers (`<scheme://127.0.0.1:3001/...>; rel="next"`)
/// to the public `/rest/v1` origin (`link_origin`).
pub fn rewrite_postrust_link_header(raw_link: &str, link_origin: &str) -> String {
    let origin = link_origin.trim_end_matches('/');
    if origin.is_empty() {
        return raw_link.to_owned();
    }
    let mut out = String::with_capacity(raw_link.len() + 32);
    let mut rest = raw_link;
    while let Some(open_idx) = rest.find('<') {
        out.push_str(&rest[..open_idx]);
        let after_open = &rest[open_idx + 1..];
        let Some(close_idx) = after_open.find('>') else {
            out.push('<');
            out.push_str(after_open);
            return out;
        };
        let url_str = &after_open[..close_idx];
        let rewritten = if let Some((scheme, after_scheme)) = url_str.split_once("://") {
            if matches!(scheme, "http" | "https") {
                let path_part = match after_scheme.find('/') {
                    Some(slash) => &after_scheme[slash..],
                    None => "",
                };
                if let Some(stripped) = path_part.strip_prefix("/rest/v1") {
                    format!("{origin}{stripped}")
                } else {
                    format!("{origin}{path_part}")
                }
            } else {
                url_str.to_owned()
            }
        } else {
            url_str.to_owned()
        };
        out.push('<');
        out.push_str(&rewritten);
        out.push('>');
        rest = &after_open[close_idx + 1..];
    }
    out.push_str(rest);
    out
}

/// Strips GraphQL `#` line comments and string/block-string literals (`"..."`, `"""..."""`)
/// so brace-depth and introspection token checks cannot be bypassed or false-positived.
fn strip_graphql_comments_and_strings(src: &str) -> String {
    let bytes = src.as_bytes();
    let mut out = String::with_capacity(bytes.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'#' {
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        if i + 2 < bytes.len() && &bytes[i..i + 3] == b"\"\"\"" {
            i += 3;
            while i + 2 < bytes.len() {
                if bytes[i] == b'\\' {
                    i += 2;
                    continue;
                }
                if &bytes[i..i + 3] == b"\"\"\"" {
                    i += 3;
                    break;
                }
                i += 1;
            }
            out.push_str(" \"\" ");
            continue;
        }
        if bytes[i] == b'"' {
            i += 1;
            while i < bytes.len() {
                if bytes[i] == b'\\' {
                    i += 2;
                    continue;
                }
                if bytes[i] == b'"' {
                    i += 1;
                    break;
                }
                i += 1;
            }
            out.push_str(" \"\" ");
            continue;
        }
        out.push(bytes[i] as char);
        i += 1;
    }
    out
}

fn contains_introspection_field(sanitized: &str) -> bool {
    for needle in ["__schema", "__type"] {
        let mut search_from = 0usize;
        while let Some(rel) = sanitized[search_from..].find(needle) {
            let pos = search_from + rel;
            let prev_ok = pos == 0
                || !sanitized.as_bytes()[pos - 1].is_ascii_alphanumeric()
                    && sanitized.as_bytes()[pos - 1] != b'_';
            let end = pos + needle.len();
            let next_ok = end >= sanitized.len()
                || (!sanitized.as_bytes()[end].is_ascii_alphanumeric()
                    && sanitized.as_bytes()[end] != b'_');
            if prev_ok && next_ok {
                return true;
            }
            search_from = end;
        }
    }
    false
}

fn inspect_single_graphql_document(
    doc: &str,
    disable_introspection: bool,
    max_depth: usize,
) -> Result<(), String> {
    let sanitized = strip_graphql_comments_and_strings(doc);
    if disable_introspection && contains_introspection_field(&sanitized) {
        return Err("GraphQL introspection is disabled".to_owned());
    }
    if max_depth > 0 {
        let mut depth = 0usize;
        let mut peak = 0usize;
        for ch in sanitized.chars() {
            if ch == '{' {
                depth += 1;
                peak = peak.max(depth);
            } else if ch == '}' {
                depth = depth.saturating_sub(1);
            }
        }
        if peak > max_depth {
            return Err(format!(
                "GraphQL query depth {peak} exceeds limit {max_depth}"
            ));
        }
    }
    Ok(())
}

/// Returns `true` when an HTTP `Upgrade` header requests a WebSocket handshake.
pub fn is_websocket_upgrade_header(upgrade_value: Option<&str>) -> bool {
    upgrade_value.is_some_and(|raw| {
        raw.split(',')
            .any(|token| token.trim().eq_ignore_ascii_case("websocket"))
    })
}

/// Governs GraphQL requests across `GET ?query=...`, `POST` JSON (`{"query": ...}` or batched
/// `[{"query": ...}]`), and `POST` `Content-Type: application/graphql`.
pub fn govern_graphql_request(
    _method: &str,
    content_type: Option<&str>,
    raw_query: Option<&str>,
    raw_body: &[u8],
    disable_introspection: bool,
    max_depth: usize,
) -> Result<(), String> {
    if let Some(qs) = raw_query.filter(|s| !s.is_empty()) {
        for (k, v) in url::form_urlencoded::parse(qs.as_bytes()) {
            if k == "query" && !v.trim().is_empty() {
                inspect_single_graphql_document(&v, disable_introspection, max_depth)?;
            }
        }
    }
    if raw_body.is_empty() {
        return Ok(());
    }
    let base_ct = content_type
        .unwrap_or("")
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if base_ct == "application/graphql" {
        let raw_doc = std::str::from_utf8(raw_body)
            .map_err(|_| "Invalid UTF-8 in application/graphql payload".to_owned())?;
        return inspect_single_graphql_document(raw_doc, disable_introspection, max_depth);
    }
    if let Ok(val) = serde_json::from_slice::<serde_json::Value>(raw_body) {
        match val {
            serde_json::Value::Object(ref map) => {
                if let Some(q) = map.get("query").and_then(serde_json::Value::as_str) {
                    inspect_single_graphql_document(q, disable_introspection, max_depth)?;
                }
            }
            serde_json::Value::Array(ref arr) => {
                if arr.len() > 50 {
                    return Err("GraphQL batch size exceeds maximum allowed operations".to_owned());
                }
                for item in arr {
                    if let Some(q) = item.get("query").and_then(serde_json::Value::as_str) {
                        inspect_single_graphql_document(q, disable_introspection, max_depth)?;
                    }
                }
            }
            _ => {}
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn govern_graphql_blocks_get_batched_and_raw_graphql_introspection_and_depth() {
        assert!(govern_graphql_request(
            "GET",
            None,
            Some("query=%7B__schema%7Btypes%7Bname%7D%7D%7D"),
            b"",
            true,
            15
        )
        .is_err());
        assert!(govern_graphql_request(
            "POST",
            Some("application/json"),
            None,
            br#"[{"query":"{ ok }"},{"query":"{ # comment\n __type(name:\"User\"){name} }"}]"#,
            true,
            15
        )
        .is_err());
        assert!(govern_graphql_request(
            "POST",
            Some("application/graphql"),
            None,
            b"query { a { b { c { d } } } }",
            false,
            3
        )
        .is_err());
        // "__schema" inside a string literal must NOT false-positive
        assert!(govern_graphql_request(
            "POST",
            Some("application/json"),
            None,
            br#"{"query":"{ notes(filter: \"__schema\") { id } }"}"#,
            true,
            5
        )
        .is_ok());
    }

    #[test]
    fn detects_websocket_upgrade_header_case_insensitively() {
        assert!(is_websocket_upgrade_header(Some("websocket")));
        assert!(is_websocket_upgrade_header(Some("WebSocket")));
        assert!(is_websocket_upgrade_header(Some("h2c, WebSocket")));
        assert!(!is_websocket_upgrade_header(Some("h2c")));
        assert!(!is_websocket_upgrade_header(Some("")));
        assert!(!is_websocket_upgrade_header(None));
    }

    #[test]
    fn blocks_encoded_and_system_postrust_paths() {
        assert!(is_blocked_postrust_path("rpc/pg_sleep"));
        assert!(is_blocked_postrust_path("rpc%2fpg_sleep"));
        assert!(is_blocked_postrust_path("rpc%252fpg_sleep"));
        assert!(is_blocked_postrust_path("%2e%2e/admin"));
        assert!(is_blocked_postrust_path("%252e%252e/admin"));
        assert!(is_blocked_postrust_path("information_schema/tables"));
        assert!(is_blocked_postrust_path("admin/config"));
        assert!(is_blocked_postrust_path("/internal/health"));
        assert!(is_blocked_postrust_path("_/diagnostics"));
        assert!(is_blocked_postrust_path("rpc/_supacloud_internal"));
        assert!(!is_blocked_postrust_path("profiles"));
        assert!(!is_blocked_postrust_path("rpc/get_orders"));
    }

    #[test]
    fn openapi_root_is_detected_and_requires_service_role() {
        assert!(is_openapi_root_path(""));
        assert!(is_openapi_root_path("/"));
        assert!(!is_openapi_root_path("profiles"));

        assert!(should_reject_anon_openapi_root("rest", "", None));
        assert!(should_reject_anon_openapi_root(
            "rest",
            "/",
            Some(ApiPrincipalRole::Anon)
        ));
        assert!(should_reject_anon_openapi_root(
            "rest",
            "",
            Some(ApiPrincipalRole::Authenticated)
        ));
        assert!(!should_reject_anon_openapi_root(
            "rest",
            "",
            Some(ApiPrincipalRole::ServiceRole)
        ));
        assert!(!should_reject_anon_openapi_root(
            "rest",
            "profiles",
            Some(ApiPrincipalRole::Anon)
        ));
        assert!(!should_reject_anon_openapi_root(
            "graphql",
            "",
            Some(ApiPrincipalRole::Anon)
        ));
    }

    #[test]
    fn normalizes_postrust_columns_query_param() {
        assert_eq!(
            normalize_postrust_columns_query("select=*&columns=%22id%22,%22name%22"),
            "select=*&columns=id,name"
        );
        assert_eq!(
            normalize_postrust_columns_query("select=*&columns=id,name"),
            "select=*&columns=id,name"
        );
        assert_eq!(
            normalize_postrust_columns_query("select=id&limit=2"),
            "select=id&limit=2"
        );
    }
}
