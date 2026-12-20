//! Notification delivery deduplication, channel batching, and retry-backoff
//! planner extracted from `management-api/src/services/notification-delivery.service.ts`.

use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationCandidate {
    pub id: String,
    pub channel: String,
    pub idempotency_key: String,
    pub priority: u8,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationBatch {
    pub channel: String,
    pub ids: Vec<String>,
}

/// Deduplicates notification candidates by `idempotency_key`, sorts each channel
/// by descending priority then ascending id, and splits into bounded batches.
pub fn plan_notification_batches(
    candidates: &[NotificationCandidate],
    max_batch_size: usize,
) -> (Vec<NotificationBatch>, Vec<String>) {
    let chunk_size = max_batch_size.max(1);
    let mut seen_keys: HashSet<(&str, &str)> = HashSet::new();
    let mut duplicates = Vec::new();
    let mut by_channel: BTreeMap<String, Vec<&NotificationCandidate>> = BTreeMap::new();

    for candidate in candidates {
        if !candidate.idempotency_key.is_empty()
            && !seen_keys.insert((
                candidate.channel.as_str(),
                candidate.idempotency_key.as_str(),
            ))
        {
            duplicates.push(candidate.id.clone());
            continue;
        }
        by_channel
            .entry(candidate.channel.clone())
            .or_default()
            .push(candidate);
    }

    let mut batches = Vec::new();
    for (channel, mut items) in by_channel {
        items.sort_by(|a, b| b.priority.cmp(&a.priority).then_with(|| a.id.cmp(&b.id)));
        for chunk in items.chunks(chunk_size) {
            batches.push(NotificationBatch {
                channel: channel.clone(),
                ids: chunk.iter().map(|i| i.id.clone()).collect(),
            });
        }
    }
    (batches, duplicates)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DeliveryDisposition {
    Delivered,
    Retry,
    DeadLetter,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeliveryOutcomeDecision {
    pub disposition: DeliveryDisposition,
    pub next_retry_delay_ms: Option<u64>,
    pub reason: &'static str,
}

/// Evaluates an HTTP delivery outcome with bounded exponential backoff.
/// Permanent 4xx errors (except 408 and 429) transition immediately to dead-letter.
pub fn evaluate_delivery_outcome(
    status_code: u16,
    attempt: u32,
    max_attempts: u32,
    base_delay_ms: u64,
    max_delay_ms: u64,
) -> DeliveryOutcomeDecision {
    if (200..300).contains(&status_code) {
        return DeliveryOutcomeDecision {
            disposition: DeliveryDisposition::Delivered,
            next_retry_delay_ms: None,
            reason: "http_2xx",
        };
    }
    let permanent_client_error =
        (400..500).contains(&status_code) && status_code != 408 && status_code != 429;
    if permanent_client_error {
        return DeliveryOutcomeDecision {
            disposition: DeliveryDisposition::DeadLetter,
            next_retry_delay_ms: None,
            reason: "permanent_4xx",
        };
    }
    if attempt >= max_attempts {
        return DeliveryOutcomeDecision {
            disposition: DeliveryDisposition::DeadLetter,
            next_retry_delay_ms: None,
            reason: "max_attempts_exhausted",
        };
    }
    let shift = attempt.saturating_sub(1).min(20);
    let raw = base_delay_ms.saturating_mul(1u64 << shift);
    let capped = raw.min(max_delay_ms.max(base_delay_ms));
    DeliveryOutcomeDecision {
        disposition: DeliveryDisposition::Retry,
        next_retry_delay_ms: Some(capped),
        reason: if status_code == 429 {
            "rate_limited"
        } else if status_code == 408 {
            "request_timeout"
        } else {
            "transient_error"
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dedup_and_priority_batching_work_deterministically() {
        let items = vec![
            NotificationCandidate {
                id: "n1".to_owned(),
                channel: "email".to_owned(),
                idempotency_key: "k1".to_owned(),
                priority: 1,
            },
            NotificationCandidate {
                id: "n2".to_owned(),
                channel: "email".to_owned(),
                idempotency_key: "k1".to_owned(),
                priority: 10,
            },
            NotificationCandidate {
                id: "n3".to_owned(),
                channel: "email".to_owned(),
                idempotency_key: "k2".to_owned(),
                priority: 5,
            },
            NotificationCandidate {
                id: "n4".to_owned(),
                channel: "email".to_owned(),
                idempotency_key: "k3".to_owned(),
                priority: 8,
            },
        ];
        let (batches, dups) = plan_notification_batches(&items, 2);
        assert_eq!(dups, vec!["n2".to_owned()]);
        assert_eq!(batches.len(), 2);
        assert_eq!(batches[0].ids, vec!["n4".to_owned(), "n3".to_owned()]);
        assert_eq!(batches[1].ids, vec!["n1".to_owned()]);
    }

    #[test]
    fn dedup_scopes_idempotency_keys_per_channel() {
        let items = vec![
            NotificationCandidate {
                id: "email-1".to_owned(),
                channel: "email".to_owned(),
                idempotency_key: "shared".to_owned(),
                priority: 1,
            },
            NotificationCandidate {
                id: "sms-1".to_owned(),
                channel: "sms".to_owned(),
                idempotency_key: "shared".to_owned(),
                priority: 1,
            },
            NotificationCandidate {
                id: "sms-2".to_owned(),
                channel: "sms".to_owned(),
                idempotency_key: "shared".to_owned(),
                priority: 2,
            },
        ];
        let (batches, dups) = plan_notification_batches(&items, 10);
        assert_eq!(dups, vec!["sms-2".to_owned()]);
        assert_eq!(batches.len(), 2);
        assert_eq!(batches[0].channel, "email");
        assert_eq!(batches[1].ids, vec!["sms-1".to_owned()]);
    }

    #[test]
    fn delivery_outcome_backoff_and_dead_letter() {
        assert_eq!(
            evaluate_delivery_outcome(204, 1, 5, 1000, 30_000).disposition,
            DeliveryDisposition::Delivered
        );
        assert_eq!(
            evaluate_delivery_outcome(404, 1, 5, 1000, 30_000).disposition,
            DeliveryDisposition::DeadLetter
        );
        let retry_429 = evaluate_delivery_outcome(429, 3, 5, 1000, 30_000);
        assert_eq!(retry_429.disposition, DeliveryDisposition::Retry);
        assert_eq!(retry_429.next_retry_delay_ms, Some(4000));
        assert_eq!(
            evaluate_delivery_outcome(503, 5, 5, 1000, 30_000).disposition,
            DeliveryDisposition::DeadLetter
        );
    }
}
