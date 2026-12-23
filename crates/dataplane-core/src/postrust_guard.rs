//! Shared Postrust request governance helpers used by the clustered
//! `data-gateway` SDK proxy and the standalone data plane.

use supacloud_contracts::ApiPrincipalRole;

/// Decodes one pass of percent-encoding without panicking on malformed input.
pub fn percent_decode_once(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (
                (bytes[i + 1] as char).to_digit(16),
                (bytes[i + 2] as char).to_digit(16),
            ) {
                out.push(((hi << 4) | lo) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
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
        let lower = candidate
            .replace('\\', "/")
            .trim_start_matches('/')
            .to_ascii_lowercase();
        if lower.contains("..")
            || lower.starts_with("rpc/pg_")
            || lower.starts_with("rpc/_supacloud_")
            || lower.starts_with("pg_catalog")
            || lower.starts_with("information_schema")
            || matches!(
                lower.trim_end_matches('/'),
                "admin" | "metrics" | "health" | "ready" | "live" | "internal" | "_"
            )
            || lower.starts_with("admin/")
            || lower.starts_with("internal/")
            || lower.starts_with("_/")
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

#[cfg(test)]
mod tests {
    use super::*;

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
