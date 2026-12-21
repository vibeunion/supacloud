//! 1:1 Rust port of `packages/edge-runtime/outbound-egress-policy.ts`.
//!
//! Enforces SSRF protection across IPv4/IPv6 bogon, RFC1918, CGNAT, loopback, link-local,
//! cloud metadata, IPv4-mapped IPv6 (`::ffff:a.b.c.d` and `::ffff:xxxx:yyyy`), alternate
//! hex/octal/integer IPv4 encodings (`0x7f000001`, `2130706433`, `0177.0.0.1`), wildcard
//! domain allowlists/denylists, and port restrictions.

use ipnet::{Ipv4Net, Ipv6Net};
use serde::{Deserialize, Serialize};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::sync::LazyLock;

const BLOCKED_HOSTNAMES: &[&str] = &[
    "localhost",
    "localhost.localdomain",
    "metadata",
    "metadata.google.internal",
];

static BLOCKED_IPV4_NETS: LazyLock<Vec<Ipv4Net>> = LazyLock::new(|| {
    [
        "0.0.0.0/8",
        "10.0.0.0/8",
        "100.64.0.0/10",
        "127.0.0.0/8",
        "169.254.0.0/16",
        "172.16.0.0/12",
        "192.0.0.0/24",
        "192.0.2.0/24",
        "192.168.0.0/16",
        "198.18.0.0/15",
        "198.51.100.0/24",
        "203.0.113.0/24",
        "224.0.0.0/4",
        "240.0.0.0/4",
    ]
    .into_iter()
    .map(|s| s.parse::<Ipv4Net>().expect("valid IPv4 CIDR"))
    .collect()
});

static BLOCKED_IPV6_NETS: LazyLock<Vec<Ipv6Net>> = LazyLock::new(|| {
    [
        "::/128",
        "::1/128",
        "fc00::/7",
        "fe80::/10",
        "ff00::/8",
        "2001:db8::/32",
    ]
    .into_iter()
    .map(|s| s.parse::<Ipv6Net>().expect("valid IPv6 CIDR"))
    .collect()
});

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
    let lower = hostname.trim().to_ascii_lowercase();
    let trimmed_dot = lower.strip_suffix('.').unwrap_or(&lower);
    if trimmed_dot.starts_with('[') && trimmed_dot.ends_with(']') && trimmed_dot.len() >= 2 {
        trimmed_dot[1..trimmed_dot.len() - 1].to_owned()
    } else {
        trimmed_dot.to_owned()
    }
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
    match ip {
        IpAddr::V4(v4) => BLOCKED_IPV4_NETS.iter().any(|net| net.contains(&v4)),
        IpAddr::V6(v6) => {
            if let Some(mapped_v4) = v6.to_ipv4_mapped() {
                return BLOCKED_IPV4_NETS.iter().any(|net| net.contains(&mapped_v4));
            }
            BLOCKED_IPV6_NETS.iter().any(|net| net.contains(&v6))
        }
    }
}

pub fn is_blocked_edge_outbound_address(address: &str) -> bool {
    if let Some(v4) = decode_mapped_ipv4_string(address) {
        return BLOCKED_IPV4_NETS.iter().any(|net| net.contains(&v4));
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

/// Detects non-canonical numeric IPv4 representations (`0x7f000001`, `2130706433`, `0177.0.0.1`)
/// that standard DNS/URL stacks might coerce into loopback/private IPv4 targets.
pub fn is_alternate_numeric_host(hostname: &str) -> bool {
    let host = normalize_host(hostname);
    if host.is_empty() || host.contains(':') {
        return false;
    }
    // Check octal octets like 0177.0.0.1 before standard decimal IPv4 check
    let dot_parts: Vec<&str> = host.split('.').collect();
    if dot_parts.len() == 4
        && dot_parts
            .iter()
            .all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
    {
        if dot_parts.iter().any(|p| p.len() > 1 && p.starts_with('0')) {
            return true;
        }
        return false;
    }
    if let Some(hex_part) = host.strip_prefix("0x") {
        if !hex_part.is_empty() && hex_part.bytes().all(|b| b.is_ascii_hexdigit()) {
            return true;
        }
    }
    if host.bytes().all(|b| b.is_ascii_digit()) {
        return true;
    }
    if (2..=4).contains(&dot_parts.len())
        && dot_parts
            .iter()
            .all(|p| !p.is_empty() && p.bytes().all(|b| (b'0'..=b'7').contains(&b)))
    {
        return true;
    }
    false
}

pub fn matches_host_pattern(hostname: &str, pattern: &str) -> bool {
    let host = normalize_host(hostname);
    let pat = normalize_host(pattern);
    if host.is_empty() || pat.is_empty() {
        return false;
    }
    if let Some(suffix) = pat.strip_prefix("*.") {
        host == suffix || host.ends_with(&format!(".{suffix}"))
    } else {
        host == pat
    }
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

    let port = parsed.port_or_known_default().unwrap_or(80);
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
        if BLOCKED_HOSTNAMES.contains(&host.as_str()) {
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
    fn blocks_ssrf_private_cidrs_mapped_ipv6_and_alternate_numeric_hosts() {
        assert!(is_blocked_edge_outbound_address("127.0.0.1"));
        assert!(is_blocked_edge_outbound_address("169.254.169.254"));
        assert!(is_blocked_edge_outbound_address("100.64.1.25"));
        assert!(is_blocked_edge_outbound_address("::ffff:127.0.0.1"));
        assert!(is_blocked_edge_outbound_address("::ffff:7f00:0001"));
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
        assert!(evaluate_outbound_url(
            "https://api.stripe.com/v1/charges",
            &["1.1.1.1".parse().unwrap()],
            &policy
        )
        .is_ok());
        // DNS rebinding to 169.254.169.254 must fail closed!
        assert!(evaluate_outbound_url(
            "https://api.stripe.com/v1/charges",
            &["169.254.169.254".parse().unwrap()],
            &policy
        )
        .is_err());

        policy.mode = EgressPolicyMode::DenylistPrivateOnly;
        assert!(evaluate_outbound_url("http://metadata.google.internal/", &[], &policy).is_err());
    }
}
