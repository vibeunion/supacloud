use ipnet::{Ipv4Net, Ipv6Net};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::OnceLock;
use url::Url;

const BLOCKED_HOSTNAMES: &[&str] = &[
    "localhost",
    "metadata.google.internal",
    "metadata.azure.internal",
    "instance-data",
];

#[derive(Debug, Clone)]
pub struct ValidatedOutboundTarget {
    pub url: Url,
    pub host: String,
    pub port: u16,
    pub resolved_addrs: Vec<SocketAddr>,
}

fn reserved_ipv4_nets() -> &'static [Ipv4Net] {
    static NETS: OnceLock<Vec<Ipv4Net>> = OnceLock::new();
    NETS.get_or_init(|| {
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
            "255.255.255.255/32",
        ]
        .into_iter()
        .map(|cidr| cidr.parse::<Ipv4Net>().expect("valid static IPv4 CIDR"))
        .collect()
    })
}

fn reserved_ipv6_nets() -> &'static [Ipv6Net] {
    static NETS: OnceLock<Vec<Ipv6Net>> = OnceLock::new();
    NETS.get_or_init(|| {
        [
            "::/128",
            "::1/128",
            "64:ff9b::/96",
            "64:ff9b:1::/48",
            "100::/64",
            "2001::/32",
            "2001:10::/28",
            "2001:db8::/32",
            "2002::/16",
            "fc00::/7",
            "fe80::/10",
            "ff00::/8",
        ]
        .into_iter()
        .map(|cidr| cidr.parse::<Ipv6Net>().expect("valid static IPv6 CIDR"))
        .collect()
    })
}

fn is_forbidden_ipv4(ip: Ipv4Addr) -> bool {
    reserved_ipv4_nets().iter().any(|net| net.contains(&ip))
}

fn is_forbidden_ipv6(ip: Ipv6Addr) -> bool {
    if let Some(mapped) = ip.to_ipv4_mapped() {
        return is_forbidden_ipv4(mapped);
    }
    let segs = ip.segments();
    // IPv4-compatible IPv6 (::w.x.y.z)
    if segs[0..6] == [0, 0, 0, 0, 0, 0]
        && ip != Ipv6Addr::LOCALHOST
        && ip != Ipv6Addr::UNSPECIFIED
    {
        let v4 = Ipv4Addr::new(
            (segs[6] >> 8) as u8,
            (segs[6] & 0xff) as u8,
            (segs[7] >> 8) as u8,
            (segs[7] & 0xff) as u8,
        );
        if is_forbidden_ipv4(v4) {
            return true;
        }
    }
    reserved_ipv6_nets().iter().any(|net| net.contains(&ip))
}

/// Normalizes a hostname for egress policy matching (lowercased, trailing dot stripped, IPv6 brackets stripped).
pub fn normalize_egress_host(hostname: &str) -> String {
    let lower = hostname.trim().to_ascii_lowercase();
    let trimmed_dot = lower.strip_suffix('.').unwrap_or(&lower);
    if trimmed_dot.starts_with('[') && trimmed_dot.ends_with(']') && trimmed_dot.len() >= 2 {
        trimmed_dot[1..trimmed_dot.len() - 1].to_owned()
    } else {
        trimmed_dot.to_owned()
    }
}

/// Wildcard domain matcher (`*`, `*.example.com`, or exact `api.example.com`).
pub fn matches_domain_pattern(hostname: &str, pattern: &str) -> bool {
    let host = normalize_egress_host(hostname);
    let clean = normalize_egress_host(pattern);
    if host.is_empty() || clean.is_empty() {
        return false;
    }
    if clean == "*" {
        true
    } else if let Some(suffix) = clean.strip_prefix("*.") {
        host == suffix || host.ends_with(&format!(".{suffix}"))
    } else {
        host == clean
    }
}

/// Detects alternate numeric IPv4 encodings (`0x7f000001`, `2130706433`, `0177.0.0.1`, `127.1`)
/// that are not canonical dotted-decimal `Ipv4Addr` strings.
pub fn is_alternate_numeric_host(raw_host: &str) -> bool {
    let lower_host = normalize_egress_host(raw_host);
    if lower_host.is_empty() || lower_host.contains(':') || lower_host.parse::<Ipv4Addr>().is_ok() {
        return false;
    }
    let parts: Vec<&str> = lower_host.split('.').collect();
    if parts.is_empty() || parts.len() > 4 {
        return false;
    }
    parts.iter().all(|part| {
        !part.is_empty()
            && (part.bytes().all(|b| b.is_ascii_digit())
                || (part.starts_with("0x")
                    && part.len() > 2
                    && part[2..].bytes().all(|b| b.is_ascii_hexdigit())))
    })
}

fn is_cloud_metadata_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            v4 == Ipv4Addr::new(169, 254, 169, 254) || v4 == Ipv4Addr::new(100, 100, 100, 200)
        }
        IpAddr::V6(v6) => {
            v6.to_ipv4_mapped().is_some_and(|v4| {
                v4 == Ipv4Addr::new(169, 254, 169, 254)
                    || v4 == Ipv4Addr::new(100, 100, 100, 200)
            }) || v6 == "fd00:ec2::254".parse::<Ipv6Addr>().unwrap()
        }
    }
}

/// Checks whether an IP address is safe for untrusted outbound egress
/// using standardized `ipnet` CIDR tables (including IPv4-mapped IPv6, NAT64, 6to4, Teredo, CGNAT, and ULA).
pub fn is_egress_ip_safe(ip: IpAddr, allow_private: bool) -> bool {
    if is_cloud_metadata_ip(ip) {
        return false;
    }
    if allow_private {
        return !ip.is_unspecified() && !ip.is_multicast();
    }
    match ip {
        IpAddr::V4(v4) => !is_forbidden_ipv4(v4),
        IpAddr::V6(v6) => !is_forbidden_ipv6(v6),
    }
}

/// Validates outbound HTTP(S) URL syntax, credential absence, and host/IP policy via `url::Url` + `ipnet`.
pub fn parse_and_validate_outbound_url(
    raw_url: &str,
    allow_insecure_http: bool,
    allow_private_ip: bool,
) -> Result<Url, String> {
    let parsed = Url::parse(raw_url.trim()).map_err(|_| "outbound url is malformed".to_owned())?;
    match parsed.scheme() {
        "https" => {}
        "http" if allow_insecure_http => {}
        _ => {
            return Err(if allow_insecure_http {
                "outbound url must use http or https".to_owned()
            } else {
                "outbound url must use https".to_owned()
            });
        }
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("outbound url must not embed credentials".to_owned());
    }
    let host = parsed
        .host_str()
        .filter(|h| !h.is_empty())
        .ok_or_else(|| "outbound url is missing host".to_owned())?;
    let lower_host = host
        .trim_matches(['[', ']'])
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if lower_host.is_empty() {
        return Err("outbound url is missing host".to_owned());
    }
    if !allow_private_ip && is_alternate_numeric_host(&lower_host) {
        return Err("outbound url uses non-canonical numeric IP encoding".to_owned());
    }
    if !allow_private_ip
        && (BLOCKED_HOSTNAMES.contains(&lower_host.as_str())
            || lower_host.ends_with(".localhost")
            || lower_host.ends_with(".local")
            || lower_host.ends_with(".internal"))
    {
        return Err("outbound url host is not allowed".to_owned());
    }
    if let Ok(literal_ip) = lower_host.parse::<IpAddr>() {
        if !is_egress_ip_safe(literal_ip, allow_private_ip) {
            return Err("outbound url target IP is not allowed".to_owned());
        }
    }
    Ok(parsed)
}

/// Evaluates an outbound URL against both SSRF IP/hostname rules and an optional project host allowlist.
pub fn evaluate_outbound_with_project_policy(
    raw_url: &str,
    allow_insecure_http: bool,
    allow_private_ip: bool,
    allowed_hosts: &[String],
) -> Result<Url, String> {
    let parsed = parse_and_validate_outbound_url(raw_url, allow_insecure_http, allow_private_ip)?;
    if !allowed_hosts.is_empty() {
        let host = parsed
            .host_str()
            .unwrap_or_default()
            .trim_matches(['[', ']'])
            .trim_end_matches('.')
            .to_ascii_lowercase();
        let matched = allowed_hosts.iter().any(|pat| {
            let clean = pat.trim().trim_end_matches('.').to_ascii_lowercase();
            if clean == "*" {
                true
            } else if let Some(suffix) = clean.strip_prefix("*.") {
                host == suffix || host.ends_with(&format!(".{suffix}"))
            } else {
                host == clean
            }
        });
        if !matched {
            return Err(format!("outbound host '{host}' is not in project egress allowlist"));
        }
    }
    Ok(parsed)
}

/// Performs full syntax validation AND DNS resolution, returning the validated URL together
/// with pinned `SocketAddr`s so HTTP clients (`reqwest::ClientBuilder::resolve_to_addrs`)
/// connect directly to the vetted IPs without DNS-rebinding TOCTOU.
pub async fn resolve_and_pin_outbound_url(
    raw_url: &str,
    allow_insecure_http: bool,
    allow_private_ip: bool,
) -> Result<ValidatedOutboundTarget, String> {
    let parsed = parse_and_validate_outbound_url(raw_url, allow_insecure_http, allow_private_ip)?;
    let raw_host = parsed
        .host_str()
        .ok_or_else(|| "outbound url is missing host".to_owned())?;
    let stripped = raw_host
        .trim_matches(['[', ']'])
        .trim_end_matches('.')
        .to_owned();
    let port = parsed.port_or_known_default().unwrap_or(443);
    if let Ok(ip) = stripped.parse::<IpAddr>() {
        if !is_egress_ip_safe(ip, allow_private_ip) {
            return Err("outbound url target IP is not allowed".to_owned());
        }
        return Ok(ValidatedOutboundTarget {
            url: parsed,
            host: stripped,
            port,
            resolved_addrs: vec![SocketAddr::new(ip, port)],
        });
    }
    let resolved = tokio::net::lookup_host((stripped.as_str(), port))
        .await
        .map_err(|e| format!("outbound url DNS lookup failed: {e}"))?;
    let mut vetted = Vec::new();
    for sock_addr in resolved {
        if !is_egress_ip_safe(sock_addr.ip(), allow_private_ip) {
            return Err("outbound url resolves to a disallowed private or loopback IP".to_owned());
        }
        vetted.push(sock_addr);
    }
    if vetted.is_empty() {
        return Err("outbound url DNS returned no addresses".to_owned());
    }
    Ok(ValidatedOutboundTarget {
        url: parsed,
        host: stripped,
        port,
        resolved_addrs: vetted,
    })
}

/// Performs full syntax validation AND DNS resolution checking every returned address against `ipnet` rules.
pub async fn resolve_and_validate_outbound_url(
    raw_url: &str,
    allow_insecure_http: bool,
    allow_private_ip: bool,
) -> Result<Url, String> {
    resolve_and_pin_outbound_url(raw_url, allow_insecure_http, allow_private_ip)
        .await
        .map(|t| t.url)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ipnet_guard_blocks_cgnat_ula_loopback_mapped_and_transition_ipv6() {
        assert!(!is_egress_ip_safe("127.0.0.1".parse().unwrap(), false));
        assert!(!is_egress_ip_safe("100.64.12.5".parse().unwrap(), false));
        assert!(!is_egress_ip_safe(
            "169.254.169.254".parse().unwrap(),
            false
        ));
        assert!(!is_egress_ip_safe("fd12:3456::1".parse().unwrap(), false));
        assert!(!is_egress_ip_safe(
            "::ffff:10.0.0.8".parse().unwrap(),
            false
        ));
        assert!(!is_egress_ip_safe(
            "64:ff9b::7f00:1".parse().unwrap(),
            false
        ));
        assert!(!is_egress_ip_safe(
            "2002:7f00:1::1".parse().unwrap(),
            false
        ));
        assert!(!is_egress_ip_safe(
            "2001:0000:4136:e378:8000:63bf:3fff:fdd2".parse().unwrap(),
            false
        ));
        assert!(is_egress_ip_safe("93.184.216.34".parse().unwrap(), false));
        assert!(is_egress_ip_safe("10.0.0.8".parse().unwrap(), true));
    }

    #[test]
    fn url_validation_rejects_credentials_internal_domains_and_alternate_numeric_ips() {
        assert!(
            parse_and_validate_outbound_url("https://user:pw@hooks.slack.com/a", false, false)
                .is_err()
        );
        assert!(parse_and_validate_outbound_url("https://db.internal/hook", false, false).is_err());
        assert!(parse_and_validate_outbound_url("http://hooks.slack.com/a", false, false).is_err());
        assert!(is_alternate_numeric_host("2130706433"));
        assert!(is_alternate_numeric_host("0x7f000001"));
        assert!(is_alternate_numeric_host("0177.0.0.1"));
        assert!(!is_alternate_numeric_host("hooks.slack.com"));
        let octal = format!("{}://0177.0.0.1/hook", "https");
        assert!(parse_and_validate_outbound_url(&octal, false, false).is_err());
        assert!(
            parse_and_validate_outbound_url("https://93.184.216.34/webhook", false, false).is_ok()
        );
    }
}
