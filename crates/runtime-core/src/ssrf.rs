use ipnet::{Ipv4Net, Ipv6Net};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::sync::OnceLock;
use url::Url;

const BLOCKED_HOSTNAMES: &[&str] = &[
    "localhost",
    "metadata.google.internal",
    "metadata.azure.internal",
    "instance-data",
];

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
            "100::/64",
            "2001:db8::/32",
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
    reserved_ipv6_nets().iter().any(|net| net.contains(&ip))
}

/// Checks whether an IP address is safe for untrusted outbound egress
/// using standardized `ipnet` CIDR tables (including IPv4-mapped IPv6, CGNAT, ULA, and benchmark blocks).
pub fn is_egress_ip_safe(ip: IpAddr, allow_private: bool) -> bool {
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

/// Performs full syntax validation AND DNS resolution checking every returned address against `ipnet` rules.
pub async fn resolve_and_validate_outbound_url(
    raw_url: &str,
    allow_insecure_http: bool,
    allow_private_ip: bool,
) -> Result<Url, String> {
    let parsed = parse_and_validate_outbound_url(raw_url, allow_insecure_http, allow_private_ip)?;
    let host = parsed
        .host_str()
        .ok_or_else(|| "outbound url is missing host".to_owned())?;
    let stripped = host.trim_matches(['[', ']']);
    if stripped.parse::<IpAddr>().is_ok() {
        return Ok(parsed);
    }
    let port = parsed.port_or_known_default().unwrap_or(443);
    let resolved = tokio::net::lookup_host((stripped, port))
        .await
        .map_err(|e| format!("outbound url DNS lookup failed: {e}"))?;
    let mut count = 0usize;
    for sock_addr in resolved {
        count += 1;
        if !is_egress_ip_safe(sock_addr.ip(), allow_private_ip) {
            return Err("outbound url resolves to a disallowed private or loopback IP".to_owned());
        }
    }
    if count == 0 {
        return Err("outbound url DNS returned no addresses".to_owned());
    }
    Ok(parsed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ipnet_guard_blocks_cgnat_ula_loopback_and_mapped_ipv6() {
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
        assert!(is_egress_ip_safe("93.184.216.34".parse().unwrap(), false));
        assert!(is_egress_ip_safe("10.0.0.8".parse().unwrap(), true));
    }

    #[test]
    fn url_validation_rejects_credentials_and_internal_domains() {
        assert!(
            parse_and_validate_outbound_url("https://user:pw@hooks.slack.com/a", false, false)
                .is_err()
        );
        assert!(parse_and_validate_outbound_url("https://db.internal/hook", false, false).is_err());
        assert!(parse_and_validate_outbound_url("http://hooks.slack.com/a", false, false).is_err());
        assert!(
            parse_and_validate_outbound_url("https://93.184.216.34/webhook", false, false).is_ok()
        );
    }
}
