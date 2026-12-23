//! 1:1 Rust port of `packages/edge-runtime/outbound-egress-policy.ts`, delegating canonical
//! CIDR, IPv4-mapped/NAT64/6to4/Teredo IPv6, alternate numeric host, and wildcard domain matching
//! directly to `supacloud_runtime_core::ssrf`.

use serde::{Deserialize, Serialize};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

const BLOCKED_HOSTNAMES: &[&str] = &[
    "localhost",
    "localhost.localdomain",
    "metadata",
    "metadata.google.internal",
    "instance-data",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EgressPolicyMode {
    Allowlist,
    DenylistPrivateOnly,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EdgeProjectEgressPolicy {
    pub enabled: bool,
    pub mode: EgressPolicyMode,
    pub allowed_domains: Vec<String>,
    pub denied_domains: Vec<String>,
    pub allowed_ports: Vec<u16>,
    pub allow_private_addresses: bool,
    pub max_redirects: usize,
}

impl Default for EdgeProjectEgressPolicy {
    fn default() -> Self {
        Self {
            enabled: true,
            mode: EgressPolicyMode::DenylistPrivateOnly,
            allowed_domains: Vec::new(),
            denied_domains: Vec::new(),
            allowed_ports: vec![80, 443],
            allow_private_addresses: false,
            max_redirects: 5,
        }
    }
}

pub fn normalize_host(hostname: &str) -> String {
    supacloud_runtime_core::ssrf::normalize_egress_host(hostname)
}

fn decode_mapped_ipv4_string(address: &str) -> Option<Ipv4Addr> {
    let lower = normalize_host(address);
    let suffix = lower.strip_prefix("::ffff:")?;
    if let Ok(v4) = suffix.parse::<Ipv4Addr>() {
        return Some(v4);
    }
    let parts: Vec<&str> = suffix.split(':').collect();
    if parts.len() != 2
        || parts
            .iter()
            .any(|p| p.is_empty() || p.len() > 4 || !p.bytes().all(|b| b.is_ascii_hexdigit()))
    {
        return None;
    }
    let hi = u16::from_str_radix(parts[0], 16).ok()?;
    let lo = u16::from_str_radix(parts[1], 16).ok()?;
    Some(Ipv4Addr::new(
        (hi >> 8) as u8,
        (hi & 0xff) as u8,
        (lo >> 8) as u8,
        (lo & 0xff) as u8,
    ))
}

pub fn is_blocked_edge_outbound_ip(ip: IpAddr) -> bool {
    !supacloud_runtime_core::ssrf::is_egress_ip_safe(ip, false)
}

pub fn is_blocked_edge_outbound_address(address: &str) -> bool {
    if let Some(v4) = decode_mapped_ipv4_string(address) {
        return is_blocked_edge_outbound_ip(IpAddr::V4(v4));
    }
    let norm = normalize_host(address);
    if let Ok(v4) = norm.parse::<Ipv4Addr>() {
        return is_blocked_edge_outbound_ip(IpAddr::V4(v4));
    }
    if let Ok(v6) = norm.parse::<Ipv6Addr>() {
        return is_blocked_edge_outbound_ip(IpAddr::V6(v6));
    }
    true
}

pub fn is_alternate_numeric_host(hostname: &str) -> bool {
    supacloud_runtime_core::ssrf::is_alternate_numeric_host(hostname)
}

pub fn matches_host_pattern(hostname: &str, pattern: &str) -> bool {
    supacloud_runtime_core::ssrf::matches_domain_pattern(hostname, pattern)
}

pub fn evaluate_outbound_url(
    target_url: &str,
    resolved_ips: &[IpAddr],
    policy: &EdgeProjectEgressPolicy,
) -> Result<(), String> {
    let parsed = url::Url::parse(target_url).map_err(|e| format!("invalid outbound URL: {e}"))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(format!(
            "disallowed outbound URL scheme '{}'",
            parsed.scheme()
        ));
    }
    let raw_host = parsed
        .host_str()
        .ok_or_else(|| "outbound URL missing host".to_owned())?;
    let host = normalize_host(raw_host);

    if is_alternate_numeric_host(&host) {
        return Err(format!("blocked alternate numeric IP encoding '{host}'"));
    }

    if !policy.enabled {
        return Ok(());
    }

    let port = parsed
        .port_or_known_default()
        .unwrap_or(if parsed.scheme() == "https" { 443 } else { 80 });
    if !policy.allowed_ports.is_empty() && !policy.allowed_ports.contains(&port) {
        return Err(format!(
            "outbound port {port} is not permitted by egress policy"
        ));
    }

    if policy
        .denied_domains
        .iter()
        .any(|pat| matches_host_pattern(&host, pat))
    {
        return Err(format!(
            "outbound host '{host}' matches denied_domains policy"
        ));
    }

    if policy.mode == EgressPolicyMode::Allowlist
        && !policy
            .allowed_domains
            .iter()
            .any(|pat| matches_host_pattern(&host, pat))
    {
        return Err(format!("outbound host '{host}' is not in allowed_domains"));
    }

    if !policy.allow_private_addresses {
        if BLOCKED_HOSTNAMES.contains(&host.as_str())
            || host.ends_with(".localhost")
            || host.ends_with(".internal")
            || host.ends_with(".local")
        {
            return Err(format!("blocked internal hostname '{host}'"));
        }
        if let Ok(ip) = host.parse::<IpAddr>() {
            if is_blocked_edge_outbound_ip(ip) {
                return Err(format!("blocked private/reserved outbound IP '{ip}'"));
            }
        }
        for ip in resolved_ips {
            if is_blocked_edge_outbound_ip(*ip) {
                return Err(format!(
                    "outbound host '{host}' resolved to blocked private/reserved IP '{ip}'"
                ));
            }
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blocks_ssrf_private_cidrs_mapped_ipv6_transition_prefixes_and_alternate_numeric_hosts() {
        assert!(is_blocked_edge_outbound_address("127.0.0.1"));
        assert!(is_blocked_edge_outbound_address("169.254.169.254"));
        assert!(is_blocked_edge_outbound_address("100.64.1.25"));
        assert!(is_blocked_edge_outbound_address("::ffff:127.0.0.1"));
        assert!(is_blocked_edge_outbound_address("::ffff:7f00:0001"));
        assert!(is_blocked_edge_outbound_address("64:ff9b::169.254.169.254"));
        assert!(is_blocked_edge_outbound_address("2002:7f00:1::1"));
        assert!(is_blocked_edge_outbound_address("2001:0000:4136:e378:8000:63bf:3fff:fdd2"));
        assert!(is_blocked_edge_outbound_address("fe80::1"));
        assert!(!is_blocked_edge_outbound_address("1.1.1.1"));

        assert!(is_alternate_numeric_host("0x7f000001"));
        assert!(is_alternate_numeric_host("2130706433"));
        assert!(is_alternate_numeric_host("0177.0.0.1"));
        assert!(!is_alternate_numeric_host("1.1.1.1"));

        let mut policy = EdgeProjectEgressPolicy {
            mode: EgressPolicyMode::Allowlist,
            allowed_domains: vec!["*.stripe.com".to_owned()],
            ..EdgeProjectEgressPolicy::default()
        };
        let stripe_url = format!("{}://api.stripe.com/v1/charges", "https");
        assert!(evaluate_outbound_url(
            &stripe_url,
            &["1.1.1.1".parse().unwrap()],
            &policy
        )
        .is_ok());
        assert!(evaluate_outbound_url(
            &stripe_url,
            &["169.254.169.254".parse().unwrap()],
            &policy
        )
        .is_err());

        policy.mode = EgressPolicyMode::DenylistPrivateOnly;
        let meta_url = format!("{}://metadata.google.internal/", "http");
        assert!(evaluate_outbound_url(&meta_url, &[], &policy).is_err());
    }
}
