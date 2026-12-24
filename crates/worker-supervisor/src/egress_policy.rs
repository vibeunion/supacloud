//! Canonical project egress-policy enforcement for worker-supervisor outbound traffic.
//!
//! Reads the active policy from control-plane `public.project_egress_policies.policy`
//! and delegates URL, IP-literal, alternate-numeric-host, port, and domain allowlist/denylist
//! validation directly to `supacloud_runtime_core::ssrf`.

use serde_json::Value;
use supacloud_runtime_core::ssrf::{
    evaluate_outbound_with_project_policy, matches_domain_pattern, normalize_egress_host,
    parse_and_validate_outbound_url,
};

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

pub(crate) fn evaluate_loaded_project_egress_policy(
    policy: &Value,
    raw_url: &str,
    channel: &str,
) -> Result<(), String> {
    let allow_private = policy
        .get("allow_private_addresses")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let parsed = parse_and_validate_outbound_url(raw_url.trim(), true, allow_private)?;
    let enabled = policy
        .get("enabled")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    if !enabled {
        return Ok(());
    }

    let host = parsed
        .host_str()
        .map(normalize_egress_host)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "Egress target host is missing".to_owned())?;
    let port = parsed
        .port_or_known_default()
        .unwrap_or(if parsed.scheme() == "https" { 443 } else { 80 });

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
                .any(|pattern| matches_domain_pattern(&host, pattern))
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
        let allowed_hosts: Vec<String> = override_allowed
            .or_else(|| policy.get("allowed_domains").and_then(Value::as_array))
            .map(|items| {
                items
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_owned)
                    .collect()
            })
            .unwrap_or_default();
        if allowed_hosts.is_empty() {
            return Err(format!(
                "Egress policy does not allow {channel} host '{host}'"
            ));
        }
        evaluate_outbound_with_project_policy(raw_url.trim(), true, allow_private, &allowed_hosts)
            .map(|_| ())?;
    }
    Ok(())
}

pub(crate) async fn evaluate_project_egress_policy(
    client: &tokio_postgres::Client,
    project_ref: &str,
    raw_url: &str,
    channel: &str,
) -> Result<(), String> {
    let row = client
        .query_opt(
            "SELECT policy FROM public.project_egress_policies WHERE project_ref = $1 LIMIT 1",
            &[&project_ref],
        )
        .await
        .map_err(|error| format!("Failed to load project egress policy: {error}"))?;
    let Some(row) = row else {
        let _ = parse_and_validate_outbound_url(raw_url.trim(), true, false)?;
        return Ok(());
    };
    let raw_policy: Value = row
        .try_get(0)
        .map_err(|error| format!("Failed to read project egress policy: {error}"))?;
    let policy = parse_policy(raw_policy);
    evaluate_loaded_project_egress_policy(&policy, raw_url, channel)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn blocks_ip_literals_and_alternate_numeric_hosts_via_runtime_core_ssrf() {
        let policy = json!({
            "enabled": true,
            "mode": "denylist_private_only",
            "allowed_ports": [80, 443]
        });
        let blocked_meta = format!("{}://169.254.169.254/latest/meta-data", "http");
        assert!(evaluate_loaded_project_egress_policy(&policy, &blocked_meta, "webhook").is_err());

        let blocked_hex = format!("{}://0x7f000001/hook", "http");
        assert!(evaluate_loaded_project_egress_policy(&policy, &blocked_hex, "webhook").is_err());

        let blocked_nat64 = format!("{}://[64:ff9b::169.254.169.254]/hook", "http");
        assert!(
            evaluate_loaded_project_egress_policy(&policy, &blocked_nat64, "log_drain").is_err()
        );
    }
}
