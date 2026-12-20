//! Native Rust Bounded Admission Controller, Deterministic FNV-1a Shard Router,
//! and Accounting Normalization Hot Path for `packages/worker`.
//!
//! Matches:
//! - `packages/worker/src/native.ts` (`POST /v1/accounting/normalize`)
//! - `packages/worker/src/bounded-admission.ts` & `packages/worker/src/admission.ts`
//! - `packages/delivery/src/worker-execution.ts` (`workerShardForKey`, `workerShardQueue`)

use dashmap::DashMap;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

pub const MAX_BOUNDED_TASK_PAYLOAD_BYTES: usize = 65_536;

pub fn validate_project_ref(raw: &str) -> Result<&str, &'static str> {
    let bytes = raw.as_bytes();
    if bytes.is_empty()
        || bytes.len() > 100
        || !(bytes[0].is_ascii_lowercase() || bytes[0].is_ascii_digit())
        || !bytes
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
    {
        return Err("WORKER_ADMISSION_INVALID");
    }
    Ok(raw)
}

pub fn validate_group_name(raw: &str) -> Result<&str, &'static str> {
    let bytes = raw.as_bytes();
    if bytes.is_empty()
        || bytes.len() > 48
        || !bytes[0].is_ascii_lowercase()
        || !bytes
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
    {
        return Err("WORKER_ADMISSION_INVALID");
    }
    Ok(raw)
}

pub fn validate_scw_queue(raw: &str) -> Result<&str, &'static str> {
    let Some(rest) = raw.strip_prefix("scw_") else {
        return Err("WORKER_QUEUE_INVALID");
    };
    if rest.is_empty()
        || rest.len() > 40
        || !rest
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
    {
        return Err("WORKER_QUEUE_INVALID");
    }
    Ok(raw)
}

pub fn validate_operation_id(raw: &str) -> Result<&str, &'static str> {
    if raw.is_empty()
        || raw.len() > 200
        || !raw.bytes().all(|b| {
            b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b':' | b'@' | b'/' | b'-')
        })
    {
        return Err("WORKER_ADMISSION_INVALID");
    }
    Ok(raw)
}

pub fn validate_sha256_fingerprint(raw: &str) -> Result<&str, &'static str> {
    if raw.len() != 64
        || !raw
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
    {
        return Err("WORKER_ADMISSION_INVALID");
    }
    Ok(raw)
}

fn format_base36_two_digits(shard: u32) -> Result<String, &'static str> {
    if shard >= 64 {
        return Err("WORKER_SHARD_INVALID");
    }
    const DIGITS: &[u8; 36] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let hi = DIGITS[(shard / 36) as usize] as char;
    let lo = DIGITS[(shard % 36) as usize] as char;
    Ok(format!("s{hi}{lo}"))
}

/// Cross-runtime deterministic 32-bit FNV-1a routing matching `workerShardForKey`
/// in `@supacloud/delivery/worker-execution` bit-for-bit.
pub fn worker_shard_for_key(shard_count: u32, key: &str) -> Result<u32, &'static str> {
    if !(1..=64).contains(&shard_count) {
        return Err("WORKER_SHARD_INVALID");
    }
    if key.is_empty() || key.len() > 200 || key.bytes().any(|b| b <= 0x1f || b == 0x7f) {
        return Err("WORKER_SHARD_KEY_INVALID");
    }
    let mut hash: u32 = 2_166_136_261;
    for &byte in key.as_bytes() {
        hash ^= u32::from(byte);
        hash = hash.wrapping_mul(16_777_619);
    }
    Ok(hash % shard_count)
}

/// Resolves the physical PGMQ shard queue name matching `workerShardQueue`
/// in `@supacloud/delivery/worker-execution`.
pub fn worker_shard_queue(
    logical_queue: &str,
    shard_count: u32,
    shard: u32,
) -> Result<String, &'static str> {
    if !(1..=64).contains(&shard_count) || shard >= shard_count {
        return Err("WORKER_SHARD_INVALID");
    }
    if shard_count == 1 {
        validate_scw_queue(logical_queue)?;
        return Ok(logical_queue.to_owned());
    }
    let suffix = format_base36_two_digits(shard)?;
    let physical = format!("{logical_queue}_{suffix}");
    validate_scw_queue(&physical)?;
    Ok(physical)
}

pub fn bounded_queue_name(
    logical_queue: &str,
    shard_count: u32,
    ordering_key: &str,
) -> Result<(u32, String), &'static str> {
    let shard = worker_shard_for_key(shard_count, ordering_key)?;
    let queue = worker_shard_queue(logical_queue, shard_count, shard)?;
    Ok((shard, queue))
}

// ── Accounting Normalization (`/v1/accounting/normalize`) ───────────────────

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountingRecordWire {
    pub session_id: String,
    pub sequence: String,
    pub kind: String,
    pub input_octets: String,
    pub output_octets: String,
    pub recorded_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountingRequestWire {
    pub schema_version: u32,
    pub project_ref: String,
    pub operation_id: String,
    pub records: Vec<AccountingRecordWire>,
}

fn is_unsigned_decimal_u128(raw: &str) -> bool {
    !raw.is_empty() && raw.bytes().all(|b| b.is_ascii_digit()) && raw.parse::<u128>().is_ok()
}

/// Validates and canonicalizes an accounting batch without 64-bit float precision loss.
pub fn normalize_accounting_batch(
    mut req: AccountingRequestWire,
) -> Result<AccountingRequestWire, &'static str> {
    if req.schema_version != 1 {
        return Err("ACCOUNTING_SCHEMA_INVALID");
    }
    validate_project_ref(&req.project_ref)?;
    validate_operation_id(&req.operation_id)?;
    if req.records.len() > 10_000 {
        return Err("ACCOUNTING_BATCH_TOO_LARGE");
    }

    for rec in &mut req.records {
        if rec.session_id.trim().is_empty() || rec.session_id.len() > 200 {
            return Err("ACCOUNTING_SESSION_INVALID");
        }
        if !is_unsigned_decimal_u128(&rec.sequence)
            || !is_unsigned_decimal_u128(&rec.input_octets)
            || !is_unsigned_decimal_u128(&rec.output_octets)
        {
            return Err("ACCOUNTING_OCTETS_INVALID");
        }
        if !matches!(rec.kind.as_str(), "start" | "interim" | "stop") {
            return Err("ACCOUNTING_KIND_INVALID");
        }
        let ts: jiff::Timestamp = rec
            .recorded_at
            .parse()
            .map_err(|_| "ACCOUNTING_TIMESTAMP_INVALID")?;
        rec.recorded_at = ts.to_string();
    }

    Ok(req)
}

// ── Bounded Admission State Machine (`/v1/admission/*`) ─────────────────────

#[derive(Debug, Clone)]
struct HeldOperationToken {
    fingerprint: String,
    released: bool,
}

#[derive(Debug)]
struct GroupAdmissionState {
    accepting: bool,
    max_group_inflight: usize,
    outstanding: usize,
    operations: HashMap<String, HeldOperationToken>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoundedAdmissionEvaluateRequest {
    pub project_ref: String,
    pub group: String,
    pub queue_name: String,
    #[serde(default = "default_shard_count")]
    pub shard_count: u32,
    pub ordering_key: Option<String>,
    pub operation_id: String,
    pub fingerprint: String,
    #[serde(default)]
    pub payload_bytes: usize,
    pub max_group_inflight: Option<usize>,
    pub max_project_inflight: Option<usize>,
}

fn default_shard_count() -> u32 {
    1
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoundedAdmissionEvaluateResponse {
    pub admitted: bool,
    pub replay: bool,
    pub code: Option<String>,
    pub shard: u32,
    pub physical_queue: String,
    pub group_outstanding: usize,
    pub project_outstanding: usize,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoundedAdmissionReleaseRequest {
    pub project_ref: String,
    pub group: String,
    pub operation_id: String,
    pub terminal_state: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoundedAdmissionReleaseResponse {
    pub released: bool,
    pub group_outstanding: usize,
    pub project_outstanding: usize,
}

pub struct BoundedAdmissionController {
    default_max_project_inflight: usize,
    default_max_group_inflight: usize,
    projects: DashMap<String, ArcProjectLedger>,
}

type ArcProjectLedger = std::sync::Arc<Mutex<ProjectAdmissionLedger>>;

#[derive(Debug)]
struct ProjectAdmissionLedger {
    max_project_inflight: usize,
    total_outstanding: usize,
    groups: HashMap<String, GroupAdmissionState>,
}

impl Default for BoundedAdmissionController {
    fn default() -> Self {
        Self::new(256, 64)
    }
}

impl BoundedAdmissionController {
    pub fn new(default_max_project_inflight: usize, default_max_group_inflight: usize) -> Self {
        Self {
            default_max_project_inflight: default_max_project_inflight.max(1),
            default_max_group_inflight: default_max_group_inflight.max(1),
            projects: DashMap::new(),
        }
    }

    pub fn set_group_accepting(
        &self,
        project_ref: &str,
        group: &str,
        accepting: bool,
    ) -> Result<(), &'static str> {
        validate_project_ref(project_ref)?;
        validate_group_name(group)?;
        let ledger = self
            .projects
            .entry(project_ref.to_owned())
            .or_insert_with(|| {
                std::sync::Arc::new(Mutex::new(ProjectAdmissionLedger {
                    max_project_inflight: self.default_max_project_inflight,
                    total_outstanding: 0,
                    groups: HashMap::new(),
                }))
            })
            .clone();
        let mut guard = ledger.lock();
        let g = guard
            .groups
            .entry(group.to_owned())
            .or_insert_with(|| GroupAdmissionState {
                accepting: true,
                max_group_inflight: self.default_max_group_inflight,
                outstanding: 0,
                operations: HashMap::new(),
            });
        g.accepting = accepting;
        Ok(())
    }

    pub fn evaluate(
        &self,
        req: BoundedAdmissionEvaluateRequest,
    ) -> Result<BoundedAdmissionEvaluateResponse, &'static str> {
        validate_project_ref(&req.project_ref)?;
        validate_group_name(&req.group)?;
        validate_operation_id(&req.operation_id)?;
        validate_sha256_fingerprint(&req.fingerprint)?;
        if req.payload_bytes > MAX_BOUNDED_TASK_PAYLOAD_BYTES {
            return Err("WORKER_PAYLOAD_TOO_LARGE");
        }

        let ordering = req
            .ordering_key
            .as_deref()
            .filter(|s| !s.is_empty())
            .unwrap_or(&req.operation_id);
        let (shard, physical_queue) =
            bounded_queue_name(&req.queue_name, req.shard_count, ordering)?;

        let ledger = self
            .projects
            .entry(req.project_ref.clone())
            .or_insert_with(|| {
                std::sync::Arc::new(Mutex::new(ProjectAdmissionLedger {
                    max_project_inflight: self.default_max_project_inflight,
                    total_outstanding: 0,
                    groups: HashMap::new(),
                }))
            })
            .clone();

        let mut guard = ledger.lock();
        if let Some(p_cap) = req.max_project_inflight {
            guard.max_project_inflight = p_cap.clamp(1, 10_000);
        }
        let max_project = guard.max_project_inflight;
        let total_before = guard.total_outstanding;

        let default_group_cap = self.default_max_group_inflight;
        let group_state =
            guard
                .groups
                .entry(req.group.clone())
                .or_insert_with(|| GroupAdmissionState {
                    accepting: true,
                    max_group_inflight: default_group_cap,
                    outstanding: 0,
                    operations: HashMap::new(),
                });
        if let Some(g_cap) = req.max_group_inflight {
            group_state.max_group_inflight = g_cap.clamp(1, 10_000);
        }

        if let Some(existing) = group_state.operations.get(&req.operation_id) {
            if existing.fingerprint != req.fingerprint {
                return Err("WORKER_ADMISSION_INVALID");
            }
            let g_out = group_state.outstanding;
            return Ok(BoundedAdmissionEvaluateResponse {
                admitted: true,
                replay: true,
                code: None,
                shard,
                physical_queue,
                group_outstanding: g_out,
                project_outstanding: total_before,
            });
        }

        if !group_state.accepting {
            return Err("WORKER_RATE_LIMITED");
        }
        if total_before >= max_project {
            return Err("WORKER_PROJECT_FULL");
        }
        if group_state.outstanding >= group_state.max_group_inflight {
            return Err("WORKER_QUEUE_FULL");
        }

        group_state.operations.insert(
            req.operation_id,
            HeldOperationToken {
                fingerprint: req.fingerprint,
                released: false,
            },
        );
        group_state.outstanding += 1;
        let g_out = group_state.outstanding;
        guard.total_outstanding += 1;

        Ok(BoundedAdmissionEvaluateResponse {
            admitted: true,
            replay: false,
            code: None,
            shard,
            physical_queue,
            group_outstanding: g_out,
            project_outstanding: guard.total_outstanding,
        })
    }

    pub fn release(
        &self,
        req: BoundedAdmissionReleaseRequest,
    ) -> Result<BoundedAdmissionReleaseResponse, &'static str> {
        validate_project_ref(&req.project_ref)?;
        validate_group_name(&req.group)?;
        validate_operation_id(&req.operation_id)?;
        if !matches!(
            req.terminal_state.as_str(),
            "succeeded" | "failed" | "cancelled"
        ) {
            return Err("WORKER_OPERATION_NOT_TERMINAL");
        }

        let Some(ledger) = self
            .projects
            .get(&req.project_ref)
            .map(|e| e.value().clone())
        else {
            return Ok(BoundedAdmissionReleaseResponse {
                released: false,
                group_outstanding: 0,
                project_outstanding: 0,
            });
        };

        let mut guard = ledger.lock();
        let mut did_release = false;
        let mut g_out = 0;
        if let Some(group_state) = guard.groups.get_mut(&req.group) {
            if let Some(tok) = group_state.operations.get_mut(&req.operation_id) {
                if !tok.released {
                    tok.released = true;
                    group_state.outstanding = group_state.outstanding.saturating_sub(1);
                    did_release = true;
                }
            }
            g_out = group_state.outstanding;
        }
        if did_release {
            guard.total_outstanding = guard.total_outstanding.saturating_sub(1);
        }

        Ok(BoundedAdmissionReleaseResponse {
            released: did_release,
            group_outstanding: g_out,
            project_outstanding: guard.total_outstanding,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fnv1a_shard_routing_and_base36_queue_names_match_delivery_contract() {
        assert_eq!(worker_shard_for_key(1, "tenant-alpha").unwrap(), 0);
        let shard = worker_shard_for_key(16, "report:42:revision:3").unwrap();
        assert!(shard < 16);
        let q = worker_shard_queue("scw_reports_v1", 16, 10).unwrap();
        assert_eq!(q, "scw_reports_v1_s0a");
    }

    #[test]
    fn bounded_admission_enforces_payload_caps_idempotent_replay_and_terminal_release() {
        let ctrl = BoundedAdmissionController::new(4, 1);
        let fp = "a".repeat(64);

        let r1 = ctrl
            .evaluate(BoundedAdmissionEvaluateRequest {
                project_ref: "project-a".into(),
                group: "reports".into(),
                queue_name: "scw_reports_v1".into(),
                shard_count: 4,
                ordering_key: Some("org-1".into()),
                operation_id: "op-1".into(),
                fingerprint: fp.clone(),
                payload_bytes: 128,
                max_group_inflight: Some(1),
                max_project_inflight: Some(4),
            })
            .unwrap();
        assert!(r1.admitted && !r1.replay);
        assert_eq!(r1.group_outstanding, 1);

        // Idempotent replay with same fingerprint succeeds without consuming extra slot
        let replay = ctrl
            .evaluate(BoundedAdmissionEvaluateRequest {
                project_ref: "project-a".into(),
                group: "reports".into(),
                queue_name: "scw_reports_v1".into(),
                shard_count: 4,
                ordering_key: Some("org-1".into()),
                operation_id: "op-1".into(),
                fingerprint: fp.clone(),
                payload_bytes: 128,
                max_group_inflight: Some(1),
                max_project_inflight: Some(4),
            })
            .unwrap();
        assert!(replay.admitted && replay.replay);

        // Second distinct operation exceeds group cap (1) -> WORKER_QUEUE_FULL
        let full = ctrl.evaluate(BoundedAdmissionEvaluateRequest {
            project_ref: "project-a".into(),
            group: "reports".into(),
            queue_name: "scw_reports_v1".into(),
            shard_count: 4,
            ordering_key: Some("org-2".into()),
            operation_id: "op-2".into(),
            fingerprint: "b".repeat(64),
            payload_bytes: 128,
            max_group_inflight: Some(1),
            max_project_inflight: Some(4),
        });
        assert_eq!(full, Err("WORKER_QUEUE_FULL"));

        // Non-terminal release is rejected
        assert_eq!(
            ctrl.release(BoundedAdmissionReleaseRequest {
                project_ref: "project-a".into(),
                group: "reports".into(),
                operation_id: "op-1".into(),
                terminal_state: "pending".into(),
            }),
            Err("WORKER_OPERATION_NOT_TERMINAL")
        );

        // Terminal release frees capacity
        let rel = ctrl
            .release(BoundedAdmissionReleaseRequest {
                project_ref: "project-a".into(),
                group: "reports".into(),
                operation_id: "op-1".into(),
                terminal_state: "succeeded".into(),
            })
            .unwrap();
        assert!(rel.released);
        assert_eq!(rel.group_outstanding, 0);
    }

    #[test]
    fn accounting_normalization_preserves_u64_u128_strings_and_canonicalizes_iso8601() {
        let out = normalize_accounting_batch(AccountingRequestWire {
            schema_version: 1,
            project_ref: "fixture".into(),
            operation_id: "operation:1".into(),
            records: vec![AccountingRecordWire {
                session_id: "session-1".into(),
                sequence: "1".into(),
                kind: "interim".into(),
                input_octets: "18446744073709551615".into(),
                output_octets: "9007199254740993".into(),
                recorded_at: "2026-10-04T08:00:00+08:00".into(),
            }],
        })
        .unwrap();
        assert_eq!(out.records[0].input_octets, "18446744073709551615");
        assert_eq!(out.records[0].output_octets, "9007199254740993");
        assert_eq!(out.records[0].recorded_at, "2026-10-04T00:00:00Z");
    }
}
