//! Edge runtime control-shell primitives: outbound egress SSRF enforcement,
//! memory pressure evaluation, and deterministic tenant worker eviction ranking.
//!
//! Mirrors the hot-path safety policies from `packages/edge-runtime`
//! (`outbound-egress-policy.ts`, `memory-pressure.ts`, and `worker-pool.ts`)
//! in zero-GC Rust so host gateways and supervisors share one strict contract.

use ipnet::IpNet;
use serde::{Deserialize, Serialize};
use std::net::IpAddr;
use url::Url;

/// Existing Edge Runtime deployments also accept uppercase and underscores.
pub fn is_dispatch_slug(slug: &str) -> bool {
    (1..=128).contains(&slug.len())
        && slug
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EgressPolicy {
    /// Allowed URL schemes (defaults to `["http", "https"]`).
    pub allowed_schemes: Vec<String>,
    /// Explicit host allowlist that overrides private-range blocking when matched.
    pub allowed_hosts: Vec<String>,
    /// Explicit host denylist (checked before allowlist).
    pub blocked_hosts: Vec<String>,
    /// Block loopback, link-local, RFC1918, ULA, and cloud metadata IPs.
    pub block_private_ips: bool,
    /// Additional blocked CIDRs.
    pub blocked_cidrs: Vec<String>,
}

impl Default for EgressPolicy {
    fn default() -> Self {
        Self {
            allowed_schemes: vec!["http".to_owned(), "https".to_owned()],
            allowed_hosts: Vec::new(),
            blocked_hosts: vec![
                "metadata.google.internal".to_owned(),
                "metadata.goog".to_owned(),
                "169.254.169.254".to_owned(),
            ],
            block_private_ips: true,
            blocked_cidrs: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EgressDecision {
    pub allowed: bool,
    pub reason: &'static str,
    pub normalized_host: Option<String>,
}

fn is_private_or_metadata_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            v4.is_loopback()
                || v4.is_private()
                || v4.is_link_local()
                || v4.is_broadcast()
                || v4.is_unspecified()
                || v4.is_multicast()
                || (v4.octets()[0] == 100 && (64..=127).contains(&v4.octets()[1]))
        }
        IpAddr::V6(v6) => {
            if let Some(mapped) = v6.to_ipv4_mapped() {
                return is_private_or_metadata_ip(IpAddr::V4(mapped));
            }
            v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_multicast()
                || v6.is_unique_local()
                || v6.is_unicast_link_local()
        }
    }
}

/// Evaluates whether an outbound HTTP URL is permitted by the given `EgressPolicy`.
pub fn evaluate_egress_url(raw_url: &str, policy: &EgressPolicy) -> EgressDecision {
    let parsed = match Url::parse(raw_url.trim()) {
        Ok(u) => u,
        Err(_) => {
            return EgressDecision {
                allowed: false,
                reason: "invalid_url",
                normalized_host: None,
            }
        }
    };

    let scheme = parsed.scheme().to_ascii_lowercase();
    if !policy
        .allowed_schemes
        .iter()
        .any(|s| s.eq_ignore_ascii_case(&scheme))
    {
        return EgressDecision {
            allowed: false,
            reason: "disallowed_scheme",
            normalized_host: parsed.host_str().map(|h| h.to_ascii_lowercase()),
        };
    }

    let host = match parsed.host_str() {
        Some(h) if !h.is_empty() => h.trim_end_matches('.').to_ascii_lowercase(),
        _ => {
            return EgressDecision {
                allowed: false,
                reason: "missing_host",
                normalized_host: None,
            }
        }
    };

    if policy.blocked_hosts.iter().any(|b| {
        let b_norm = b.trim().trim_end_matches('.').to_ascii_lowercase();
        host == b_norm || host.ends_with(&format!(".{b_norm}"))
    }) {
        return EgressDecision {
            allowed: false,
            reason: "blocked_host",
            normalized_host: Some(host),
        };
    }

    let explicitly_allowed = policy
        .allowed_hosts
        .iter()
        .any(|a| host.eq_ignore_ascii_case(a.trim().trim_end_matches('.')));

    if !explicitly_allowed {
        let clean_ip_str = host.trim_start_matches('[').trim_end_matches(']');
        if let Ok(ip) = clean_ip_str.parse::<IpAddr>() {
            if policy.block_private_ips && is_private_or_metadata_ip(ip) {
                return EgressDecision {
                    allowed: false,
                    reason: "private_or_metadata_ip_blocked",
                    normalized_host: Some(host),
                };
            }
            for cidr_str in &policy.blocked_cidrs {
                if let Ok(net) = cidr_str.parse::<IpNet>() {
                    if net.contains(&ip) {
                        return EgressDecision {
                            allowed: false,
                            reason: "blocked_cidr",
                            normalized_host: Some(host),
                        };
                    }
                }
            }
        } else if policy.block_private_ips
            && (host == "localhost" || host.ends_with(".localhost") || host.ends_with(".local"))
        {
            return EgressDecision {
                allowed: false,
                reason: "local_hostname_blocked",
                normalized_host: Some(host),
            };
        }
    }

    EgressDecision {
        allowed: true,
        reason: if explicitly_allowed {
            "explicit_allowlist"
        } else {
            "allowed"
        },
        normalized_host: Some(host),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MemoryPressureLevel {
    Normal,
    Elevated,
    Critical,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct MemoryPressureSnapshot {
    pub used_bytes: u64,
    pub limit_bytes: u64,
    pub utilization: f64,
    pub level: MemoryPressureLevel,
    pub should_shed_new_requests: bool,
    pub target_reclaim_bytes: u64,
}

/// Evaluates host/runtime memory pressure against soft and hard watermarks.
pub fn evaluate_memory_pressure(
    used_bytes: u64,
    limit_bytes: u64,
    soft_ratio: f64,
    hard_ratio: f64,
) -> MemoryPressureSnapshot {
    if limit_bytes == 0 {
        return MemoryPressureSnapshot {
            used_bytes,
            limit_bytes,
            utilization: 0.0,
            level: MemoryPressureLevel::Normal,
            should_shed_new_requests: false,
            target_reclaim_bytes: 0,
        };
    }
    let utilization = used_bytes as f64 / limit_bytes as f64;
    let (level, should_shed, target_reclaim) = if utilization >= hard_ratio {
        let target = (limit_bytes as f64 * soft_ratio.max(0.1)) as u64;
        (
            MemoryPressureLevel::Critical,
            true,
            used_bytes.saturating_sub(target),
        )
    } else if utilization >= soft_ratio {
        (MemoryPressureLevel::Elevated, false, 0)
    } else {
        (MemoryPressureLevel::Normal, false, 0)
    };
    MemoryPressureSnapshot {
        used_bytes,
        limit_bytes,
        utilization,
        level,
        should_shed_new_requests: should_shed,
        target_reclaim_bytes: target_reclaim,
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkerEvictionCandidate {
    pub worker_id: String,
    pub tenant_ref: String,
    pub rss_bytes: u64,
    pub idle_ms: u64,
    pub in_flight_requests: u32,
}

/// Ranks idle workers for eviction under memory pressure:
/// strictly skips workers with active in-flight requests, then prefers the
/// highest `rss_bytes * (1 + idle_ms / 1000)` score with deterministic ID tie-break.
pub fn rank_eviction_candidates(
    candidates: &[WorkerEvictionCandidate],
    bytes_to_reclaim: u64,
) -> Vec<String> {
    if bytes_to_reclaim == 0 {
        return Vec::new();
    }
    let mut idle: Vec<&WorkerEvictionCandidate> = candidates
        .iter()
        .filter(|c| c.in_flight_requests == 0 && c.rss_bytes > 0)
        .collect();
    idle.sort_by(|a, b| {
        let score_a = (a.rss_bytes as u128).saturating_mul(1_000 + a.idle_ms as u128);
        let score_b = (b.rss_bytes as u128).saturating_mul(1_000 + b.idle_ms as u128);
        score_b
            .cmp(&score_a)
            .then_with(|| a.worker_id.cmp(&b.worker_id))
    });

    let mut reclaimed = 0u64;
    let mut selected = Vec::new();
    for worker in idle {
        selected.push(worker.worker_id.clone());
        reclaimed = reclaimed.saturating_add(worker.rss_bytes);
        if reclaimed >= bytes_to_reclaim {
            break;
        }
    }
    selected
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mk_url(scheme: &str, host_and_path: &str) -> String {
        format!("{scheme}://{host_and_path}")
    }

    #[test]
    fn egress_blocks_ssrf_and_ipv4_mapped_ipv6() {
        let policy = EgressPolicy::default();
        assert!(evaluate_egress_url(&mk_url("https", "api.example.com/v1"), &policy).allowed);
        assert!(!evaluate_egress_url(&mk_url("http", "127.0.0.1:8080/internal"), &policy).allowed);
        assert!(
            !evaluate_egress_url(&mk_url("http", "169.254.169.254/latest/meta-data"), &policy)
                .allowed
        );
        assert!(
            !evaluate_egress_url(&mk_url("http", "[::ffff:127.0.0.1]/secret"), &policy).allowed
        );
        assert!(!evaluate_egress_url(&mk_url("file", "/etc/passwd"), &policy).allowed);
        assert!(
            !evaluate_egress_url(&mk_url("http", "metadata.google.internal/"), &policy).allowed
        );

        let mut allow_internal = policy.clone();
        allow_internal.allowed_hosts.push("127.0.0.1".to_owned());
        assert!(
            evaluate_egress_url(&mk_url("http", "127.0.0.1:9114/health"), &allow_internal).allowed
        );
    }

    #[test]
    fn memory_pressure_and_eviction_ranking() {
        let snap = evaluate_memory_pressure(920, 1000, 0.75, 0.90);
        assert_eq!(snap.level, MemoryPressureLevel::Critical);
        assert!(snap.should_shed_new_requests);
        assert_eq!(snap.target_reclaim_bytes, 170);

        let workers = vec![
            WorkerEvictionCandidate {
                worker_id: "w-busy".to_owned(),
                tenant_ref: "t1".to_owned(),
                rss_bytes: 500,
                idle_ms: 99_000,
                in_flight_requests: 2,
            },
            WorkerEvictionCandidate {
                worker_id: "w-small-idle".to_owned(),
                tenant_ref: "t2".to_owned(),
                rss_bytes: 100,
                idle_ms: 1_000,
                in_flight_requests: 0,
            },
            WorkerEvictionCandidate {
                worker_id: "w-big-idle".to_owned(),
                tenant_ref: "t3".to_owned(),
                rss_bytes: 200,
                idle_ms: 10_000,
                in_flight_requests: 0,
            },
        ];
        let victims = rank_eviction_candidates(&workers, 150);
        assert_eq!(victims, vec!["w-big-idle".to_owned()]);
    }
}
