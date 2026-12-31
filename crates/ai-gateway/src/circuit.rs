use crate::cluster_gossip::AiGatewayClusterGossip;
use crate::config::{
    matches_model_pattern, AiModelRouteRule, AiUpstreamEntry, ProjectAiGatewayConfig,
};
use dashmap::DashMap;
use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FailureClass {
    RateLimited,
    QuotaExhausted,
    AuthInvalid,
    ModelNotFound,
    ContextLengthExceeded,
    UpstreamTransient,
    ClientError,
}

impl FailureClass {
    pub fn should_failover(self) -> bool {
        matches!(
            self,
            Self::RateLimited
                | Self::QuotaExhausted
                | Self::AuthInvalid
                | Self::ModelNotFound
                | Self::UpstreamTransient
        )
    }

    pub fn cooldown_multiplier(self) -> u32 {
        match self {
            Self::AuthInvalid | Self::QuotaExhausted => 4,
            Self::RateLimited => 2,
            Self::UpstreamTransient | Self::ModelNotFound => 1,
            Self::ContextLengthExceeded | Self::ClientError => 0,
        }
    }
}

pub fn classify_upstream_failure(status: u16, body_snippet: &str) -> FailureClass {
    let lower = body_snippet.to_ascii_lowercase();
    match status {
        401 | 403 => FailureClass::AuthInvalid,
        402 => FailureClass::QuotaExhausted,
        429 => {
            if lower.contains("insufficient_quota")
                || lower.contains("billing")
                || lower.contains("credit")
            {
                FailureClass::QuotaExhausted
            } else {
                FailureClass::RateLimited
            }
        }
        404 => {
            if lower.contains("model") {
                FailureClass::ModelNotFound
            } else {
                FailureClass::ClientError
            }
        }
        400 | 422 => {
            if lower.contains("context_length")
                || lower.contains("maximum context")
                || lower.contains("too many tokens")
            {
                FailureClass::ContextLengthExceeded
            } else {
                FailureClass::ClientError
            }
        }
        408 | 500 | 502 | 503 | 504 | 529 => FailureClass::UpstreamTransient,
        _ => FailureClass::ClientError,
    }
}

#[derive(Debug, Clone)]
struct CircuitEntry {
    consecutive_failures: u32,
    open_until: Option<Instant>,
    last_failure: Option<FailureClass>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpstreamHealthSnapshot {
    pub upstream_id: String,
    pub consecutive_failures: u32,
    pub circuit_open: bool,
    pub last_failure: Option<FailureClass>,
}

#[derive(Default)]
pub struct CircuitBreakerRegistry {
    entries: DashMap<(String, String), CircuitEntry>,
    rr_counter: AtomicU64,
    gossip_enabled: AtomicBool,
    gossip: RwLock<Option<Arc<AiGatewayClusterGossip>>>,
}

impl CircuitBreakerRegistry {
    pub fn set_cluster_gossip(&self, gossip: Arc<AiGatewayClusterGossip>) {
        *self.gossip.write() = Some(gossip);
        self.gossip_enabled.store(true, Ordering::Release);
    }

    pub fn is_open(&self, project_ref: &str, upstream_id: &str) -> bool {
        let key = (project_ref.to_owned(), upstream_id.to_owned());
        self.entries
            .get(&key)
            .and_then(|e| e.open_until)
            .is_some_and(|until| Instant::now() < until)
    }

    pub fn record_success(&self, project_ref: &str, upstream_id: &str) {
        let key = (project_ref.to_owned(), upstream_id.to_owned());
        self.entries.remove(&key);
    }

    /// Applies a remote peer's circuit-breaker open transition without re-broadcasting.
    pub fn apply_remote_trip(
        &self,
        project_ref: &str,
        upstream_id: &str,
        class: FailureClass,
        cooldown_ms: u64,
    ) {
        if cooldown_ms == 0 {
            return;
        }
        let until = Instant::now() + Duration::from_millis(cooldown_ms);
        let key = (project_ref.to_owned(), upstream_id.to_owned());
        self.entries
            .entry(key)
            .and_modify(|cur| {
                cur.consecutive_failures = cur.consecutive_failures.max(2);
                cur.last_failure = Some(class);
                if cur.open_until.is_none_or(|prev| prev < until) {
                    cur.open_until = Some(until);
                }
            })
            .or_insert(CircuitEntry {
                consecutive_failures: 2,
                open_until: Some(until),
                last_failure: Some(class),
            });
    }

    pub fn record_failure(
        &self,
        project_ref: &str,
        upstream_id: &str,
        class: FailureClass,
        base_cooldown_ms: u64,
    ) {
        let mult = class.cooldown_multiplier();
        if mult == 0 {
            return;
        }
        let key = (project_ref.to_owned(), upstream_id.to_owned());
        let mut tripped_cooldown_ms = None;
        {
            let mut entry = self.entries.entry(key).or_insert(CircuitEntry {
                consecutive_failures: 0,
                open_until: None,
                last_failure: None,
            });
            entry.consecutive_failures = entry.consecutive_failures.saturating_add(1);
            entry.last_failure = Some(class);
            let threshold = if matches!(
                class,
                FailureClass::AuthInvalid | FailureClass::QuotaExhausted
            ) {
                1
            } else {
                2
            };
            if entry.consecutive_failures >= threshold {
                let cooldown_ms = base_cooldown_ms.saturating_mul(u64::from(mult));
                entry.open_until = Some(Instant::now() + Duration::from_millis(cooldown_ms));
                tripped_cooldown_ms = Some(cooldown_ms);
            }
        }
        if let Some(cooldown_ms) = tripped_cooldown_ms {
            if self.gossip_enabled.load(Ordering::Acquire) {
                if let Some(ref gossip) = *self.gossip.read() {
                    let _ =
                        gossip.broadcast_circuit_trip(project_ref, upstream_id, class, cooldown_ms);
                }
            }
        }
    }

    pub fn project_health(&self, project_ref: &str) -> Vec<UpstreamHealthSnapshot> {
        let now = Instant::now();
        self.entries
            .iter()
            .filter(|e| e.key().0 == project_ref)
            .map(|e| UpstreamHealthSnapshot {
                upstream_id: e.key().1.clone(),
                consecutive_failures: e.value().consecutive_failures,
                circuit_open: e.value().open_until.is_some_and(|u| now < u),
                last_failure: e.value().last_failure,
            })
            .collect()
    }

    pub fn next_seed(&self) -> u64 {
        self.rr_counter.fetch_add(1, Ordering::Relaxed)
    }
}

pub struct RouteSelection<'a> {
    pub ordered_upstreams: Vec<&'a AiUpstreamEntry>,
    pub rewrite_model: Option<String>,
    pub shadow_upstream: Option<&'a AiUpstreamEntry>,
    pub shadow_sample_rate: f64,
}

pub fn select_route_candidates<'a>(
    cfg: &'a ProjectAiGatewayConfig,
    project_ref: &str,
    model: &str,
    exclude_anthropic: bool,
    circuits: &CircuitBreakerRegistry,
) -> RouteSelection<'a> {
    let matched_rule: Option<&AiModelRouteRule> = cfg
        .routes
        .iter()
        .find(|r| matches_model_pattern(&r.pattern, model));

    let eligible = |u: &AiUpstreamEntry| -> bool {
        u.enabled
            && !u.api_key.trim().is_empty()
            && !(exclude_anthropic && u.provider == crate::config::AiProviderKind::Anthropic)
    };

    let mut primary_pool: Vec<&AiUpstreamEntry> = Vec::new();
    let mut fallback_pool: Vec<&AiUpstreamEntry> = Vec::new();
    let mut rewrite_model = None;
    let mut shadow_upstream = None;
    let mut shadow_sample_rate = 0.0;

    if let Some(rule) = matched_rule {
        rewrite_model = rule.rewrite_model.clone();
        shadow_sample_rate = rule.shadow_sample_rate.clamp(0.0, 1.0);
        if let Some(ref sid) = rule.shadow_upstream_id {
            shadow_upstream = cfg.upstreams.iter().find(|u| u.id == *sid && eligible(u));
        }
        for id in &rule.upstream_ids {
            if let Some(u) = cfg.upstreams.iter().find(|u| u.id == *id && eligible(u)) {
                primary_pool.push(u);
            }
        }
        for id in &rule.fallback_upstream_ids {
            if let Some(u) = cfg.upstreams.iter().find(|u| u.id == *id && eligible(u)) {
                if !primary_pool.iter().any(|p| p.id == u.id) {
                    fallback_pool.push(u);
                }
            }
        }
    } else {
        for u in &cfg.upstreams {
            if eligible(u) && u.matches_model(model) {
                primary_pool.push(u);
            }
        }
        if primary_pool.is_empty() {
            for u in &cfg.upstreams {
                if eligible(u) {
                    primary_pool.push(u);
                }
            }
        }
    }

    // Rotate primary pool by weight when multiple upstreams share the top priority tier
    if primary_pool.len() > 1 {
        let seed = circuits.next_seed();
        let top_prio = primary_pool.iter().map(|u| u.priority).min().unwrap_or(0);
        let top_count = primary_pool
            .iter()
            .take_while(|u| u.priority == top_prio)
            .count();
        if top_count > 1 {
            let total_weight: u64 = primary_pool[..top_count]
                .iter()
                .map(|u| u64::from(u.weight.max(1)))
                .sum();
            let mut target = seed % total_weight.max(1);
            let mut chosen = 0usize;
            for (idx, u) in primary_pool[..top_count].iter().enumerate() {
                let w = u64::from(u.weight.max(1));
                if target < w {
                    chosen = idx;
                    break;
                }
                target -= w;
            }
            if chosen > 0 {
                primary_pool[..top_count].rotate_left(chosen);
            }
        }
    }

    // Healthy upstreams first; circuit-open upstreams pushed to tail as last resort
    let mut healthy = Vec::with_capacity(primary_pool.len() + fallback_pool.len());
    let mut degraded = Vec::new();
    for u in primary_pool.into_iter().chain(fallback_pool) {
        if circuits.is_open(project_ref, &u.id) {
            degraded.push(u);
        } else {
            healthy.push(u);
        }
    }
    healthy.extend(degraded);

    RouteSelection {
        ordered_upstreams: healthy,
        rewrite_model,
        shadow_upstream,
        shadow_sample_rate,
    }
}

/// Sliding 60-second window TPM (Tokens Per Minute) limiter with tagged
/// pre-reservation and bidirectional post-response reconciliation.
#[derive(Default)]
pub struct TpmLimiter {
    windows: DashMap<String, VecDeque<(Instant, Option<String>, u64)>>,
    gossip_enabled: AtomicBool,
    gossip: RwLock<Option<Arc<AiGatewayClusterGossip>>>,
}

impl TpmLimiter {
    pub fn set_cluster_gossip(&self, gossip: Arc<AiGatewayClusterGossip>) {
        *self.gossip.write() = Some(gossip);
        self.gossip_enabled.store(true, Ordering::Release);
    }

    fn remote_cluster_tokens(&self, key: &str) -> u64 {
        if !self.gossip_enabled.load(Ordering::Acquire) {
            return 0;
        }
        self.gossip
            .read()
            .as_ref()
            .map_or(0, |g| g.remote_active_tokens(key))
    }

    fn notify_gossip(&self, key: &str, local_active_tokens: u64, limit_tpm: Option<u64>) {
        if !self.gossip_enabled.load(Ordering::Acquire) {
            return;
        }
        if let Some(ref gossip) = *self.gossip.read() {
            gossip.record_local_tpm_window(key, local_active_tokens, limit_tpm);
        }
    }

    pub fn check_and_reserve(&self, key: &str, estimated_tokens: u64, limit_tpm: u64) -> bool {
        self.check_and_reserve_tagged(key, None, estimated_tokens, limit_tpm)
    }

    pub fn check_and_reserve_tagged(
        &self,
        key: &str,
        reservation_id: Option<&str>,
        estimated_tokens: u64,
        limit_tpm: u64,
    ) -> bool {
        if limit_tpm == 0 {
            return true;
        }
        let now = Instant::now();
        let cutoff = now.checked_sub(Duration::from_secs(60)).unwrap_or(now);
        let remote_tokens = self.remote_cluster_tokens(key);
        let next_local = {
            let mut guard = self.windows.entry(key.to_owned()).or_default();
            while guard.front().is_some_and(|(ts, _, _)| *ts < cutoff) {
                guard.pop_front();
            }
            let local_current: u64 = guard.iter().map(|(_, _, n)| *n).sum();
            if local_current
                .saturating_add(remote_tokens)
                .saturating_add(estimated_tokens)
                > limit_tpm
            {
                return false;
            }
            if estimated_tokens > 0 {
                guard.push_back((now, reservation_id.map(str::to_owned), estimated_tokens));
            }
            local_current.saturating_add(estimated_tokens)
        };
        if estimated_tokens > 0 {
            self.notify_gossip(key, next_local, Some(limit_tpm));
        }
        true
    }

    /// Reconciles a tagged pre-reservation against the actual token count
    /// reported by the upstream provider (adjusting either upward or downward,
    /// or refunding to 0 if the request failed before consuming tokens).
    pub fn reconcile(&self, key: &str, reservation_id: &str, actual_tokens: u64) {
        let now = Instant::now();
        let cutoff = now.checked_sub(Duration::from_secs(60)).unwrap_or(now);
        let next_local = {
            let mut guard = self.windows.entry(key.to_owned()).or_default();
            while guard.front().is_some_and(|(ts, _, _)| *ts < cutoff) {
                guard.pop_front();
            }
            if let Some(slot) = guard
                .iter_mut()
                .rev()
                .find(|(_, id, _)| id.as_deref() == Some(reservation_id))
            {
                slot.2 = actual_tokens;
            } else if actual_tokens > 0 {
                guard.push_back((now, Some(reservation_id.to_owned()), actual_tokens));
            }
            guard.iter().map(|(_, _, n)| *n).sum()
        };
        self.notify_gossip(key, next_local, None);
    }

    pub fn record_actual(&self, key: &str, additional_tokens: u64) {
        if additional_tokens == 0 {
            return;
        }
        let now = Instant::now();
        let cutoff = now.checked_sub(Duration::from_secs(60)).unwrap_or(now);
        let next_local = {
            let mut guard = self.windows.entry(key.to_owned()).or_default();
            while guard.front().is_some_and(|(ts, _, _)| *ts < cutoff) {
                guard.pop_front();
            }
            guard.push_back((now, None, additional_tokens));
            guard.iter().map(|(_, _, n)| *n).sum()
        };
        self.notify_gossip(key, next_local, None);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::AiProviderKind;

    #[test]
    fn failure_classification_separates_failover_from_client_errors() {
        assert_eq!(
            classify_upstream_failure(429, "rate_limit_exceeded"),
            FailureClass::RateLimited
        );
        assert!(FailureClass::RateLimited.should_failover());

        assert_eq!(
            classify_upstream_failure(429, "insufficient_quota"),
            FailureClass::QuotaExhausted
        );
        assert!(FailureClass::QuotaExhausted.should_failover());

        assert_eq!(
            classify_upstream_failure(400, "maximum context length exceeded"),
            FailureClass::ContextLengthExceeded
        );
        assert!(!FailureClass::ContextLengthExceeded.should_failover());
    }

    #[test]
    fn circuit_breaker_demotes_unhealthy_upstream_and_tpm_enforces_budget() {
        let cb = CircuitBreakerRegistry::default();
        cb.record_failure("p1", "u1", FailureClass::AuthInvalid, 10_000);
        assert!(cb.is_open("p1", "u1"));

        let cfg = ProjectAiGatewayConfig {
            enabled: true,
            upstreams: vec![
                AiUpstreamEntry {
                    id: "u1".to_owned(),
                    provider: AiProviderKind::Openai,
                    api_key: "k1".to_owned(),
                    priority: 1,
                    ..AiUpstreamEntry::default()
                },
                AiUpstreamEntry {
                    id: "u2".to_owned(),
                    provider: AiProviderKind::Openai,
                    api_key: "k2".to_owned(),
                    priority: 2,
                    ..AiUpstreamEntry::default()
                },
            ],
            ..ProjectAiGatewayConfig::default()
        };
        let sel = select_route_candidates(&cfg, "p1", "gpt-4o", false, &cb);
        assert_eq!(sel.ordered_upstreams[0].id, "u2");

        let tpm = TpmLimiter::default();
        assert!(tpm.check_and_reserve_tagged("vk:1", Some("req_1"), 600, 1000));
        assert!(!tpm.check_and_reserve_tagged("vk:1", Some("req_2"), 500, 1000));
        // Downward reconciliation refunds over-estimated reservation
        tpm.reconcile("vk:1", "req_1", 100);
        assert!(tpm.check_and_reserve_tagged("vk:1", Some("req_2"), 500, 1000));
    }
}
