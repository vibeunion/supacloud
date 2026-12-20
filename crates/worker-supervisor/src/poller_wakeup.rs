//! High-frequency PGMQ wakeup channel hashing, wakeup signal coalescing,
//! and stateful/stateless adaptive poll-interval coordinator.
//!
//! Maintains 100% behavioral and error-code parity with `packages/worker/src/polling.ts`,
//! `packages/worker/src/wakeup.ts`, and `packages/worker/src/job-policy.ts`.

use dashmap::DashMap;
use ring::digest::{digest, SHA256};
use serde::{Deserialize, Serialize};

pub fn validate_queue_name(raw: &str) -> Result<&str, &'static str> {
    if raw.is_empty()
        || raw.len() > 128
        || raw.trim() != raw
        || raw.starts_with("supacloud_internal_")
    {
        return Err("WORKER_QUEUE_INVALID");
    }
    let bytes = raw.as_bytes();
    if !(bytes[0].is_ascii_lowercase() || bytes[0].is_ascii_digit()) {
        return Err("WORKER_QUEUE_INVALID");
    }
    if !bytes
        .iter()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'_' || *b == b'-')
    {
        return Err("WORKER_QUEUE_INVALID");
    }
    Ok(raw)
}

pub fn validate_job_key(raw: &str) -> Result<&str, &'static str> {
    if raw.is_empty() || raw.len() > 200 || raw.trim() != raw {
        return Err("WORKER_JOB_KEY_INVALID");
    }
    let ok = raw
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b':' | b'@' | b'/' | b'-'));
    if !ok {
        return Err("WORKER_JOB_KEY_INVALID");
    }
    Ok(raw)
}

pub fn stable_job_key(queue_name: &str, job_key: &str) -> Result<String, &'static str> {
    let q = validate_queue_name(queue_name)?;
    let k = validate_job_key(job_key)?;
    let combined = format!("{q}:{k}");
    validate_job_key(&combined)?;
    Ok(combined)
}

/// Computes the 63-byte PostgreSQL `LISTEN` / `pg_notify` wakeup channel for `queue_name`:
/// `supacloud_pgmq_<first 48 lowercase hex chars of SHA-256(queue_name)>`.
pub fn pgmq_wakeup_channel(queue_name: &str) -> Result<String, &'static str> {
    let validated = validate_queue_name(queue_name)?;
    let hash_hex = hex::encode(digest(&SHA256, validated.as_bytes()).as_ref());
    Ok(format!("supacloud_pgmq_{}", &hash_hex[..48]))
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdaptivePollingPolicy {
    #[serde(default = "default_min_interval_ms")]
    pub min_interval_ms: u64,
    #[serde(default = "default_max_interval_ms")]
    pub max_interval_ms: u64,
    #[serde(default = "default_idle_backoff_factor")]
    pub idle_backoff_factor: f64,
}

fn default_min_interval_ms() -> u64 {
    25
}

fn default_max_interval_ms() -> u64 {
    1_000
}

fn default_idle_backoff_factor() -> f64 {
    1.5
}

impl Default for AdaptivePollingPolicy {
    fn default() -> Self {
        Self {
            min_interval_ms: default_min_interval_ms(),
            max_interval_ms: default_max_interval_ms(),
            idle_backoff_factor: default_idle_backoff_factor(),
        }
    }
}

impl AdaptivePollingPolicy {
    pub fn validate(&self) -> Result<(), &'static str> {
        if self.min_interval_ms < 1
            || self.max_interval_ms < self.min_interval_ms
            || self.max_interval_ms > 3_600_000
            || !self.idle_backoff_factor.is_finite()
            || !(1.0..=4.0).contains(&self.idle_backoff_factor)
        {
            return Err("WORKER_POLLING_INVALID");
        }
        Ok(())
    }
}

/// Pure interval transition matching `adaptivePollInterval` in `packages/worker/src/polling.ts`.
pub fn compute_next_adaptive_interval_ms(
    policy: &AdaptivePollingPolicy,
    current_interval_ms: u64,
    message_count: Option<u64>,
) -> Result<u64, &'static str> {
    policy.validate()?;
    let base = if current_interval_ms == 0 {
        policy.min_interval_ms
    } else {
        current_interval_ms.clamp(policy.min_interval_ms, policy.max_interval_ms)
    };
    let Some(count) = message_count else {
        return Ok(base);
    };
    if count > 0 {
        return Ok(policy.min_interval_ms);
    }
    let scaled = ((base as f64) * policy.idle_backoff_factor).ceil() as u64;
    Ok(scaled
        .max(policy.min_interval_ms)
        .min(policy.max_interval_ms))
}

#[derive(Debug, Clone)]
struct PollerSlotState {
    policy: AdaptivePollingPolicy,
    current_interval_ms: u64,
    consecutive_empty_polls: u64,
    coalesced_wakeups: u64,
    last_job_key: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PollEvaluateRequest {
    pub project_ref: String,
    pub queue_name: String,
    #[serde(default)]
    pub policy: AdaptivePollingPolicy,
    pub message_count: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PollEvaluateResponse {
    pub project_ref: String,
    pub queue_name: String,
    pub wakeup_channel: String,
    pub current_interval_ms: u64,
    pub recommended_sleep_ms: u64,
    pub immediate_rewake: bool,
    pub coalesced_wakeups_drained: u64,
    pub consecutive_empty_polls: u64,
    pub last_wakeup_job_key: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WakeupSignalRequest {
    pub project_ref: String,
    pub queue_name: String,
    pub job_key: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WakeupSignalResponse {
    pub project_ref: String,
    pub queue_name: String,
    pub channel: String,
    pub payload: String,
    pub pending_wakeups: u64,
}

/// Multi-tenant in-memory adaptive polling & `pg_notify` wakeup coalescing registry.
#[derive(Debug, Default)]
pub struct AdaptivePollerCoordinator {
    slots: DashMap<(String, String), PollerSlotState>,
}

impl AdaptivePollerCoordinator {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn evaluate_poll(
        &self,
        req: PollEvaluateRequest,
    ) -> Result<PollEvaluateResponse, &'static str> {
        req.policy.validate()?;
        let channel = pgmq_wakeup_channel(&req.queue_name)?;
        let key = (req.project_ref.clone(), req.queue_name.clone());

        let mut slot = self.slots.entry(key).or_insert_with(|| PollerSlotState {
            policy: req.policy,
            current_interval_ms: req.policy.min_interval_ms,
            consecutive_empty_polls: 0,
            coalesced_wakeups: 0,
            last_job_key: None,
        });
        slot.policy = req.policy;

        let drained_wakeups = slot.coalesced_wakeups;
        slot.coalesced_wakeups = 0;
        let last_job_key = slot.last_job_key.take();

        if drained_wakeups > 0 {
            slot.current_interval_ms = req.policy.min_interval_ms;
            slot.consecutive_empty_polls = 0;
            return Ok(PollEvaluateResponse {
                project_ref: req.project_ref,
                queue_name: req.queue_name,
                wakeup_channel: channel,
                current_interval_ms: slot.current_interval_ms,
                recommended_sleep_ms: 0,
                immediate_rewake: true,
                coalesced_wakeups_drained: drained_wakeups,
                consecutive_empty_polls: 0,
                last_wakeup_job_key: last_job_key,
            });
        }

        let next = compute_next_adaptive_interval_ms(
            &slot.policy,
            slot.current_interval_ms,
            req.message_count,
        )?;
        slot.current_interval_ms = next;
        match req.message_count {
            Some(0) => {
                slot.consecutive_empty_polls = slot.consecutive_empty_polls.saturating_add(1)
            }
            Some(_) => slot.consecutive_empty_polls = 0,
            None => {}
        }

        Ok(PollEvaluateResponse {
            project_ref: req.project_ref,
            queue_name: req.queue_name,
            wakeup_channel: channel,
            current_interval_ms: slot.current_interval_ms,
            recommended_sleep_ms: slot.current_interval_ms,
            immediate_rewake: false,
            coalesced_wakeups_drained: 0,
            consecutive_empty_polls: slot.consecutive_empty_polls,
            last_wakeup_job_key: None,
        })
    }

    pub fn signal_wakeup(
        &self,
        req: WakeupSignalRequest,
    ) -> Result<WakeupSignalResponse, &'static str> {
        let channel = pgmq_wakeup_channel(&req.queue_name)?;
        let payload = match req.job_key.as_deref() {
            Some(raw) if !raw.is_empty() => validate_job_key(raw)?.to_owned(),
            _ => String::new(),
        };
        let key = (req.project_ref.clone(), req.queue_name.clone());
        let mut slot = self.slots.entry(key).or_insert_with(|| {
            let default_pol = AdaptivePollingPolicy::default();
            PollerSlotState {
                policy: default_pol,
                current_interval_ms: default_pol.min_interval_ms,
                consecutive_empty_polls: 0,
                coalesced_wakeups: 0,
                last_job_key: None,
            }
        });
        slot.coalesced_wakeups = slot.coalesced_wakeups.saturating_add(1);
        slot.current_interval_ms = slot.policy.min_interval_ms;
        if !payload.is_empty() {
            slot.last_job_key = Some(payload.clone());
        }

        Ok(WakeupSignalResponse {
            project_ref: req.project_ref,
            queue_name: req.queue_name,
            channel,
            payload,
            pending_wakeups: slot.coalesced_wakeups,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wakeup_channel_and_adaptive_backoff_match_ts_worker_contracts() {
        let ch = pgmq_wakeup_channel("scw_reports_v1").unwrap();
        assert_eq!(ch.len(), 63);
        assert!(ch.starts_with("supacloud_pgmq_"));
        assert_eq!(
            pgmq_wakeup_channel("supacloud_internal_q"),
            Err("WORKER_QUEUE_INVALID")
        );

        let coord = AdaptivePollerCoordinator::new();
        let pol = AdaptivePollingPolicy {
            min_interval_ms: 25,
            max_interval_ms: 100,
            idle_backoff_factor: 1.5,
        };
        // Empty poll 1: 25 * 1.5 = ceil(37.5) = 38
        let r1 = coord
            .evaluate_poll(PollEvaluateRequest {
                project_ref: "proj-a".into(),
                queue_name: "scw_reports_v1".into(),
                policy: pol,
                message_count: Some(0),
            })
            .unwrap();
        assert_eq!(r1.current_interval_ms, 38);
        assert_eq!(r1.recommended_sleep_ms, 38);

        // Empty poll 2: 38 * 1.5 = 57
        let r2 = coord
            .evaluate_poll(PollEvaluateRequest {
                project_ref: "proj-a".into(),
                queue_name: "scw_reports_v1".into(),
                policy: pol,
                message_count: Some(0),
            })
            .unwrap();
        assert_eq!(r2.current_interval_ms, 57);

        // Coalesced wakeup signals reset interval and recommend 0ms immediate rewake
        let sig = coord
            .signal_wakeup(WakeupSignalRequest {
                project_ref: "proj-a".into(),
                queue_name: "scw_reports_v1".into(),
                job_key: Some("report:42".into()),
            })
            .unwrap();
        assert_eq!(sig.pending_wakeups, 1);

        let r3 = coord
            .evaluate_poll(PollEvaluateRequest {
                project_ref: "proj-a".into(),
                queue_name: "scw_reports_v1".into(),
                policy: pol,
                message_count: Some(0),
            })
            .unwrap();
        assert!(r3.immediate_rewake);
        assert_eq!(r3.recommended_sleep_ms, 0);
        assert_eq!(r3.current_interval_ms, 25);
        assert_eq!(r3.last_wakeup_job_key.as_deref(), Some("report:42"));
    }
}
