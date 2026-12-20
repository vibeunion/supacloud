//! High-frequency Outbox Relay Batch Planner, Exponential Backoff / DLQ Transition
//! State Machine, and Approval Workflow SLA Sweeper for `packages/worker`.
//!
//! Offloads tight CPU planning, backoff computation, error sanitization, and SLA
//! deadline evaluation from Bun worker loops into `supacloud-worker-supervisor` while
//! keeping TypeScript handler callbacks in Bun.

use crate::poller_wakeup::stable_job_key;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobRetryPolicyWire {
    #[serde(default = "default_max_retries")]
    pub max_retries: u32,
    #[serde(default = "default_base_delay_seconds")]
    pub base_delay_seconds: u64,
    #[serde(default = "default_max_delay_seconds")]
    pub max_delay_seconds: u64,
    #[serde(default)]
    pub priority: i32,
}

fn default_max_retries() -> u32 {
    5
}

fn default_base_delay_seconds() -> u64 {
    5
}

fn default_max_delay_seconds() -> u64 {
    300
}

impl Default for JobRetryPolicyWire {
    fn default() -> Self {
        Self {
            max_retries: default_max_retries(),
            base_delay_seconds: default_base_delay_seconds(),
            max_delay_seconds: default_max_delay_seconds(),
            priority: 0,
        }
    }
}

pub fn normalize_job_policy(
    policy: JobRetryPolicyWire,
) -> Result<JobRetryPolicyWire, &'static str> {
    if policy.max_retries > 100
        || policy.base_delay_seconds > 86_400
        || policy.max_delay_seconds > 86_400
        || policy.max_delay_seconds < policy.base_delay_seconds
        || !(-1000..=1000).contains(&policy.priority)
    {
        return Err("WORKER_RETRY_POLICY_INVALID");
    }
    Ok(policy)
}

/// Computes exponential retry delay in seconds after a failed 1-based attempt,
/// matching `retryDelaySeconds` in `packages/worker/src/job-policy.ts`.
pub fn retry_delay_seconds(policy: JobRetryPolicyWire, attempt: u32) -> Result<u64, &'static str> {
    let captured = normalize_job_policy(policy)?;
    if attempt < 1 {
        return Err("WORKER_RETRY_ATTEMPT_INVALID");
    }
    if attempt > captured.max_retries {
        return Ok(0);
    }
    let shift = (attempt - 1).min(62);
    let factor = 1_u64 << shift;
    let raw = captured.base_delay_seconds.saturating_mul(factor);
    Ok(raw.min(captured.max_delay_seconds))
}

fn format_epoch_ms_iso(ms: i64) -> String {
    jiff::Timestamp::from_millisecond(ms)
        .map(|ts| ts.to_string())
        .unwrap_or_else(|_| "1970-01-01T00:00:00Z".to_owned())
}

fn parse_iso_to_epoch_ms(raw: &str) -> Result<i64, &'static str> {
    raw.parse::<jiff::Timestamp>()
        .map(|ts| ts.as_millisecond())
        .map_err(|_| "OUTBOX_TIMESTAMP_INVALID")
}

fn sanitize_outbox_error(raw: Option<&str>) -> String {
    let trimmed = raw.map(str::trim).unwrap_or("");
    if trimmed.is_empty() {
        return "OUTBOX_DISPATCH_FAILED".to_owned();
    }
    trimmed.chars().take(512).collect()
}

// ── Outbox Batch Planning & Outcome Evaluation (`/v1/outbox/*`) ──────────────

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutboxClaimCandidate {
    pub event_id: String,
    pub queue_name: String,
    pub event_type: String,
    pub attempts: u32,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutboxBatchPlanRequest {
    pub now_iso: String,
    #[serde(default = "default_outbox_max_attempts")]
    pub max_attempts: u32,
    #[serde(default)]
    pub retry_policy: Option<JobRetryPolicyWire>,
    #[serde(default)]
    pub registered_handlers: Vec<String>,
    #[serde(default)]
    pub has_default_handler: bool,
    pub items: Vec<OutboxClaimCandidate>,
}

fn default_outbox_max_attempts() -> u32 {
    4
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlannedOutboxItem {
    pub event_id: String,
    pub queue_name: String,
    pub event_type: String,
    pub attempt: u32,
    pub idempotency_key: String,
    pub route_kind: String,
    pub handler_key: Option<String>,
    pub immediate_dlq_error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutboxBatchPlanResponse {
    pub max_attempts: u32,
    pub policy: JobRetryPolicyWire,
    pub items: Vec<PlannedOutboxItem>,
}

pub fn plan_outbox_batch(
    req: OutboxBatchPlanRequest,
) -> Result<OutboxBatchPlanResponse, &'static str> {
    let _ = parse_iso_to_epoch_ms(&req.now_iso)?;
    let max_attempts = req.max_attempts.clamp(1, 15);
    let mut base_policy = req.retry_policy.unwrap_or_default();
    base_policy.max_retries = max_attempts.saturating_sub(1);
    let policy = normalize_job_policy(base_policy)?;

    let handler_set: HashSet<&str> = req.registered_handlers.iter().map(String::as_str).collect();
    let mut planned = Vec::with_capacity(req.items.len());

    for item in req.items {
        let attempt = item.attempts.saturating_add(1);
        let idempotency_key = format!("supacloud-outbox:{}:{}", item.queue_name, item.event_id);
        let queue_key = format!("queue:{}", item.queue_name);

        let (route_kind, handler_key, immediate_dlq_error) =
            if handler_set.contains(item.event_type.as_str()) {
                ("event_type".to_owned(), Some(item.event_type.clone()), None)
            } else if handler_set.contains(queue_key.as_str()) {
                ("queue".to_owned(), Some(queue_key), None)
            } else if handler_set.contains("*") {
                ("wildcard".to_owned(), Some("*".to_owned()), None)
            } else if req.has_default_handler {
                ("default".to_owned(), None, None)
            } else {
                (
                    "unroutable".to_owned(),
                    None,
                    Some(format!(
                        "No outbox handler registered for event_type={}",
                        item.event_type
                    )),
                )
            };

        planned.push(PlannedOutboxItem {
            event_id: item.event_id,
            queue_name: item.queue_name,
            event_type: item.event_type,
            attempt,
            idempotency_key,
            route_kind,
            handler_key,
            immediate_dlq_error,
        });
    }

    Ok(OutboxBatchPlanResponse {
        max_attempts,
        policy,
        items: planned,
    })
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutboxDispatchOutcomeInput {
    pub event_id: String,
    pub attempt: u32,
    pub delivered: bool,
    #[serde(default)]
    pub unroutable: bool,
    pub error_message: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutboxEvaluateOutcomesRequest {
    pub now_iso: String,
    #[serde(default = "default_outbox_max_attempts")]
    pub max_attempts: u32,
    pub policy: JobRetryPolicyWire,
    pub outcomes: Vec<OutboxDispatchOutcomeInput>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutboxEvaluatedTransition {
    pub event_id: String,
    pub attempt: u32,
    pub next_status: String,
    pub next_attempt_at_iso: String,
    pub error_message: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutboxEvaluateOutcomesResponse {
    pub claimed: usize,
    pub delivered: usize,
    pub retried: usize,
    pub dead_lettered: usize,
    pub transitions: Vec<OutboxEvaluatedTransition>,
}

pub fn evaluate_outbox_outcomes(
    req: OutboxEvaluateOutcomesRequest,
) -> Result<OutboxEvaluateOutcomesResponse, &'static str> {
    let now_ms = parse_iso_to_epoch_ms(&req.now_iso)?;
    let max_attempts = req.max_attempts.clamp(1, 15);
    let mut policy = req.policy;
    policy.max_retries = max_attempts.saturating_sub(1);
    let policy = normalize_job_policy(policy)?;

    let claimed = req.outcomes.len();
    let mut delivered = 0usize;
    let mut retried = 0usize;
    let mut dead_lettered = 0usize;
    let mut transitions = Vec::with_capacity(claimed);

    for item in req.outcomes {
        if item.delivered {
            delivered += 1;
            transitions.push(OutboxEvaluatedTransition {
                event_id: item.event_id,
                attempt: item.attempt,
                next_status: "delivered".to_owned(),
                next_attempt_at_iso: req.now_iso.clone(),
                error_message: None,
            });
            continue;
        }

        let is_exhausted = item.unroutable || item.attempt >= max_attempts;
        let delay_sec = if is_exhausted {
            0
        } else {
            retry_delay_seconds(policy, item.attempt)?
        };
        let next_ms = now_ms.saturating_add(i64::try_from(delay_sec).unwrap_or(0) * 1_000);
        let next_iso = if delay_sec == 0 {
            req.now_iso.clone()
        } else {
            format_epoch_ms_iso(next_ms)
        };
        let next_status = if is_exhausted {
            dead_lettered += 1;
            "dlq"
        } else {
            retried += 1;
            "pending"
        };

        transitions.push(OutboxEvaluatedTransition {
            event_id: item.event_id,
            attempt: item.attempt,
            next_status: next_status.to_owned(),
            next_attempt_at_iso: next_iso,
            error_message: Some(sanitize_outbox_error(item.error_message.as_deref())),
        });
    }

    Ok(OutboxEvaluateOutcomesResponse {
        claimed,
        delivered,
        retried,
        dead_lettered,
        transitions,
    })
}

// ── Approval Workflow SLA Batch Sweeper (`/v1/sla/evaluate`) ─────────────────

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowTransitionEdgeWire {
    pub from: String,
    pub event: String,
    pub to: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalWorkflowWire {
    pub key: String,
    pub terminal: Vec<String>,
    pub transitions: Vec<WorkflowTransitionEdgeWire>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalStateSlaPolicyWire {
    pub state: String,
    pub sla_hours: f64,
    pub escalation_event: Option<String>,
    pub escalation_role: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveApprovalInstanceWire {
    pub definition_key: String,
    pub tenant_id: String,
    pub entity_id: String,
    pub state: String,
    pub row_version: i64,
    pub entered_state_at_iso: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalSlaEvaluateRequest {
    pub now_iso: String,
    pub workflow: ApprovalWorkflowWire,
    pub sla_policies: Vec<ApprovalStateSlaPolicyWire>,
    #[serde(default)]
    pub already_escalated_keys: Vec<String>,
    pub instances: Vec<ActiveApprovalInstanceWire>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalSlaActionWire {
    pub idempotency_key: String,
    pub definition_key: String,
    pub tenant_id: String,
    pub entity_id: String,
    pub from_state: String,
    pub target_state: Option<String>,
    pub escalation_event: Option<String>,
    pub escalation_role: String,
    pub overdue_ms: i64,
    pub expected_row_version: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalSlaEvaluateResponse {
    pub scanned: usize,
    pub overdue: usize,
    pub skipped_terminal: usize,
    pub skipped_already_escalated: usize,
    pub actions: Vec<ApprovalSlaActionWire>,
}

pub fn evaluate_approval_sla_sweep(
    req: ApprovalSlaEvaluateRequest,
) -> Result<ApprovalSlaEvaluateResponse, &'static str> {
    let now_ms = parse_iso_to_epoch_ms(&req.now_iso)?;
    let terminal: HashSet<&str> = req.workflow.terminal.iter().map(String::as_str).collect();
    let mut policy_by_state: HashMap<&str, &ApprovalStateSlaPolicyWire> = HashMap::new();
    for pol in &req.sla_policies {
        if !pol.sla_hours.is_finite() || pol.sla_hours <= 0.0 {
            return Err("SLA_POLICY_INVALID");
        }
        policy_by_state.insert(pol.state.as_str(), pol);
    }

    let mut emitted: HashSet<String> = req.already_escalated_keys.into_iter().collect();
    let scanned = req.instances.len();
    let mut skipped_terminal = 0usize;
    let mut skipped_already_escalated = 0usize;
    let mut actions = Vec::new();

    for inst in req.instances {
        if inst.definition_key != req.workflow.key {
            continue;
        }
        if terminal.contains(inst.state.as_str()) {
            skipped_terminal += 1;
            continue;
        }
        let Some(sla) = policy_by_state.get(inst.state.as_str()).copied() else {
            continue;
        };
        let Ok(entered_ms) = parse_iso_to_epoch_ms(&inst.entered_state_at_iso) else {
            continue;
        };
        let sla_ms = (sla.sla_hours * 3_600_000.0).round() as i64;
        let deadline_ms = entered_ms.saturating_add(sla_ms);
        if now_ms < deadline_ms {
            continue;
        }

        let raw_job_id = format!(
            "{}:{}:{}:{}:{}",
            inst.definition_key, inst.tenant_id, inst.entity_id, inst.state, inst.row_version
        );
        let idempotency_key = stable_job_key("approval-sla", &raw_job_id)?;
        if emitted.contains(&idempotency_key) {
            skipped_already_escalated += 1;
            continue;
        }

        let target_state = sla.escalation_event.as_deref().and_then(|ev_name| {
            req.workflow
                .transitions
                .iter()
                .find(|edge| edge.from == inst.state && edge.event == ev_name)
                .map(|edge| edge.to.clone())
        });

        emitted.insert(idempotency_key.clone());
        actions.push(ApprovalSlaActionWire {
            idempotency_key,
            definition_key: inst.definition_key,
            tenant_id: inst.tenant_id,
            entity_id: inst.entity_id,
            from_state: inst.state,
            target_state,
            escalation_event: sla.escalation_event.clone(),
            escalation_role: sla.escalation_role.clone(),
            overdue_ms: now_ms - deadline_ms,
            expected_row_version: inst.row_version,
        });
    }

    Ok(ApprovalSlaEvaluateResponse {
        scanned,
        overdue: actions.len(),
        skipped_terminal,
        skipped_already_escalated,
        actions,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn outbox_planner_and_outcome_evaluator_match_ts_backoff_and_dlq_transitions() {
        let plan = plan_outbox_batch(OutboxBatchPlanRequest {
            now_iso: "2026-12-15T04:00:00Z".into(),
            max_attempts: 3,
            retry_policy: Some(JobRetryPolicyWire {
                max_retries: 2,
                base_delay_seconds: 10,
                max_delay_seconds: 60,
                priority: 0,
            }),
            registered_handlers: vec!["expense_claims.insert".into()],
            has_default_handler: false,
            items: vec![
                OutboxClaimCandidate {
                    event_id: "101".into(),
                    queue_name: "expense_events".into(),
                    event_type: "expense_claims.insert".into(),
                    attempts: 0,
                },
                OutboxClaimCandidate {
                    event_id: "102".into(),
                    queue_name: "expense_events".into(),
                    event_type: "unknown.event".into(),
                    attempts: 0,
                },
            ],
        })
        .unwrap();

        assert_eq!(plan.items[0].route_kind, "event_type");
        assert_eq!(
            plan.items[0].idempotency_key,
            "supacloud-outbox:expense_events:101"
        );
        assert_eq!(plan.items[1].route_kind, "unroutable");

        let eval = evaluate_outbox_outcomes(OutboxEvaluateOutcomesRequest {
            now_iso: "2026-12-15T04:00:00Z".into(),
            max_attempts: 3,
            policy: plan.policy,
            outcomes: vec![
                OutboxDispatchOutcomeInput {
                    event_id: "101".into(),
                    attempt: 1,
                    delivered: false,
                    unroutable: false,
                    error_message: Some("Webhook 503".into()),
                },
                OutboxDispatchOutcomeInput {
                    event_id: "102".into(),
                    attempt: 1,
                    delivered: false,
                    unroutable: true,
                    error_message: plan.items[1].immediate_dlq_error.clone(),
                },
            ],
        })
        .unwrap();

        assert_eq!(eval.retried, 1);
        assert_eq!(eval.dead_lettered, 1);
        assert_eq!(eval.transitions[0].next_status, "pending");
        assert_eq!(
            eval.transitions[0].next_attempt_at_iso,
            "2026-12-15T04:00:10Z"
        );
        assert_eq!(eval.transitions[1].next_status, "dlq");
    }

    #[test]
    fn approval_sla_sweeper_identifies_overdue_instances_and_deduplicates_escalations() {
        let res = evaluate_approval_sla_sweep(ApprovalSlaEvaluateRequest {
            now_iso: "2026-12-15T12:00:00Z".into(),
            workflow: ApprovalWorkflowWire {
                key: "expense-claim-approval".into(),
                terminal: vec!["approved".into(), "rejected".into()],
                transitions: vec![WorkflowTransitionEdgeWire {
                    from: "manager_review".into(),
                    event: "SLA_ESCALATE".into(),
                    to: "director_escalation".into(),
                }],
            },
            sla_policies: vec![ApprovalStateSlaPolicyWire {
                state: "manager_review".into(),
                sla_hours: 24.0,
                escalation_event: Some("SLA_ESCALATE".into()),
                escalation_role: "finance_director".into(),
            }],
            already_escalated_keys: Vec::new(),
            instances: vec![
                ActiveApprovalInstanceWire {
                    definition_key: "expense-claim-approval".into(),
                    tenant_id: "tenant_1".into(),
                    entity_id: "exp_overdue".into(),
                    state: "manager_review".into(),
                    row_version: 2,
                    entered_state_at_iso: "2026-12-14T08:00:00Z".into(),
                },
                ActiveApprovalInstanceWire {
                    definition_key: "expense-claim-approval".into(),
                    tenant_id: "tenant_1".into(),
                    entity_id: "exp_done".into(),
                    state: "approved".into(),
                    row_version: 3,
                    entered_state_at_iso: "2026-12-10T00:00:00Z".into(),
                },
            ],
        })
        .unwrap();

        assert_eq!(res.scanned, 2);
        assert_eq!(res.overdue, 1);
        assert_eq!(res.skipped_terminal, 1);
        assert_eq!(
            res.actions[0].target_state.as_deref(),
            Some("director_escalation")
        );
        assert_eq!(res.actions[0].overdue_ms, 4 * 3_600_000);
    }
}
