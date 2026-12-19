//! Canonical project egress-policy enforcement for worker-supervisor outbound traffic.
//!
//! Reads the active policy from control-plane `public.project_egress_policies.policy`
//! (the same row managed by the Management API) and mirrors the channel-aware
//! allowlist / denylist / port checks for webhook and log-drain destinations.

use serde_json::Value;
use url::Url;

fn normalized_host(raw: &str) -> String {
    let trimmed = raw.trim().to_ascii_lowercase();
    trimmed.trim_end_matches('.').to_owned()
}

fn domain_matches_pattern(host: &str, pattern: &str) -> bool {
    let host = normalized_host(host);
    let pattern = normalized_host(pattern);
    if host.is_empty() || pattern.is_empty() {
        return false;
    }
    if let Some(suffix) = pattern.strip_prefix("*.") {
        return host == suffix || host.ends_with(&format!(".{suffix}"));
    }
    host == pattern
}

fn parse_policy(raw: Value) -> Value {
    if let Value::String(text) = &raw {
        let trimmed = text.trim();
        if trimmed.starts_with('{') && trimmed.ends_with('}') {
            if let Ok(parsed) = serde_json::from_str::<Value>(trimmed) {
                if parsed.is_object() {
                    return parsed;
                }
            }
        }
        return Value::Object(Default::default());
    }
    if raw.is_object() {
        raw
    } else {
        Value::Object(Default::default())
    }
}

pub(crate) async fn evaluate_project_egress_policy(
    client: &tokio_postgres::Client,
    project_ref: &str,
    raw_url: &str,
    channel: &str,
) -> Result<(), String> {
    let parsed =
        Url::parse(raw_url.trim()).map_err(|_| "Egress target URL is malformed".to_owned())?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("Egress target must use HTTP or HTTPS".to_owned());
    }
    let host = parsed
        .host_str()
        .map(normalized_host)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "Egress target host is missing".to_owned())?;
    let port = parsed
        .port_or_known_default()
        .unwrap_or(if parsed.scheme() == "https" { 443 } else { 80 });

    let row = client
        .query_opt(
            "SELECT policy FROM public.project_egress_policies WHERE project_ref = $1 LIMIT 1",
            &[&project_ref],
        )
        .await
        .map_err(|error| format!("Failed to load project egress policy: {error}"))?;
    let Some(row) = row else {
        return Ok(());
    };
    let raw_policy: Value = row
        .try_get(0)
        .map_err(|error| format!("Failed to read project egress policy: {error}"))?;
    let policy = parse_policy(raw_policy);
    let enabled = policy
        .get("enabled")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    if !enabled {
        return Ok(());
    }

    let allowed_ports: Vec<u16> = policy
        .get("allowed_ports")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_u64)
                .filter_map(|value| u16::try_from(value).ok())
                .collect::<Vec<_>>()
        })
        .filter(|ports| !ports.is_empty())
        .unwrap_or_else(|| vec![80, 443]);
    if !allowed_ports.contains(&port) {
        return Err(format!(
            "Egress policy does not permit port {port} for host '{host}'"
        ));
    }

    let denied = policy
        .get("denied_domains")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .any(|pattern| domain_matches_pattern(&host, pattern))
        })
        .unwrap_or(false);
    if denied {
        return Err(format!("Egress policy denies {channel} host '{host}'"));
    }

    let mode = policy
        .get("mode")
        .and_then(Value::as_str)
        .unwrap_or("denylist_private_only");
    if mode == "allowlist" {
        let override_allowed = policy
            .get("channel_overrides")
            .and_then(|overrides| overrides.get(channel))
            .and_then(|entry| entry.get("allowed_domains"))
            .and_then(Value::as_array);
        let allowed =
            override_allowed.or_else(|| policy.get("allowed_domains").and_then(Value::as_array));
        let permitted = allowed
            .map(|items| {
                items
                    .iter()
                    .filter_map(Value::as_str)
                    .any(|pattern| domain_matches_pattern(&host, pattern))
            })
            .unwrap_or(false);
        if !permitted {
            return Err(format!(
                "Egress policy does not allow {channel} host '{host}'"
            ));
        }
    }
    Ok(())
}
