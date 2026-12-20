use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};
use supacloud_contracts::{assert_public_mutation_payload, is_operational_project_ref, is_uuid_v4};
use thiserror::Error;
use uuid::Uuid;

pub const RELEASE_SAGA_OPERATION: &str = "project.release.apply";

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum MutationStatus {
    Pending,
    Running,
    Succeeded,
    FailedRetryable,
    FailedTerminal,
    OutcomeUnknown,
}

impl MutationStatus {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Running => "running",
            Self::Succeeded => "succeeded",
            Self::FailedRetryable => "failed_retryable",
            Self::FailedTerminal => "failed_terminal",
            Self::OutcomeUnknown => "outcome_unknown",
        }
    }

    pub fn from_db(raw: &str) -> Result<Self, MutationStoreError> {
        match raw {
            "pending" => Ok(Self::Pending),
            "running" => Ok(Self::Running),
            "succeeded" => Ok(Self::Succeeded),
            "failed_retryable" => Ok(Self::FailedRetryable),
            "failed_terminal" => Ok(Self::FailedTerminal),
            "outcome_unknown" => Ok(Self::OutcomeUnknown),
            other => Err(MutationStoreError::Storage(format!(
                "unknown project_mutations status '{other}'"
            ))),
        }
    }

    pub const fn is_unresolved(self) -> bool {
        matches!(
            self,
            Self::Pending | Self::Running | Self::FailedRetryable | Self::OutcomeUnknown
        )
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct MutationPrincipal {
    #[serde(rename = "type")]
    pub principal_type: String,
    pub id: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FencedLease {
    pub project_ref: String,
    pub mutation_id: String,
    pub lease_token: String,
    pub fencing_epoch: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MutationRecord {
    pub project_ref: String,
    pub mutation_id: String,
    pub operation: String,
    pub resource_key: Option<String>,
    pub request_fingerprint: String,
    pub principal: MutationPrincipal,
    pub status: MutationStatus,
    pub checkpoint: Value,
    pub receipt: Option<Value>,
    pub response_status: Option<i32>,
    pub failure_code: Option<String>,
    pub fencing_epoch: i64,
}

#[derive(Debug, Clone)]
pub struct BeginSagaInput {
    pub project_ref: String,
    pub mutation_id: String,
    pub environment_id: String,
    pub request_fingerprint: String,
    pub principal: MutationPrincipal,
    pub lease_owner: String,
    pub lease_seconds: u32,
    pub initial_checkpoint: Value,
}

#[derive(Debug, Clone)]
pub struct BeginResourceMutationInput {
    pub project_ref: String,
    pub mutation_id: String,
    pub operation: String,
    pub resource_key: String,
    pub request_fingerprint: String,
    pub principal: MutationPrincipal,
    pub lease_owner: String,
    pub lease_seconds: u32,
    pub initial_checkpoint: Value,
}

#[derive(Debug, Clone)]
pub enum BeginSagaOutcome {
    Claimed {
        record: MutationRecord,
        lease: FencedLease,
    },
    ReplayTerminal(MutationRecord),
}

#[derive(Debug, Error)]
pub enum MutationStoreError {
    #[error("invalid mutation identity: {0}")]
    InvalidInput(String),
    #[error("mutation fingerprint or principal conflict on '{0}'")]
    IdentityConflict(String),
    #[error("project '{project_ref}' has an unresolved conflicting mutation '{blocking_id}' ({operation})")]
    ResourceBusy {
        project_ref: String,
        blocking_id: String,
        operation: String,
    },
    #[error("mutation lease lost for '{0}'")]
    LeaseLost(String),
    #[error("storage error: {0}")]
    Storage(String),
}

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

pub trait MutationStorePort: Send + Sync {
    fn begin_and_claim_saga(
        &self,
        input: BeginSagaInput,
    ) -> BoxFuture<'_, Result<BeginSagaOutcome, MutationStoreError>>;

    fn checkpoint_and_renew(
        &self,
        lease: FencedLease,
        checkpoint: Value,
        lease_seconds: u32,
    ) -> BoxFuture<'_, Result<(), MutationStoreError>>;

    fn renew_lease_only(
        &self,
        lease: FencedLease,
        lease_seconds: u32,
    ) -> BoxFuture<'_, Result<(), MutationStoreError>>;

    fn complete_success(
        &self,
        lease: FencedLease,
        receipt: Value,
        http_status: i32,
    ) -> BoxFuture<'_, Result<(), MutationStoreError>>;

    fn complete_failure(
        &self,
        lease: FencedLease,
        status: MutationStatus,
        failure_code: String,
        receipt: Value,
        http_status: i32,
    ) -> BoxFuture<'_, Result<(), MutationStoreError>>;

    fn read_mutation(
        &self,
        project_ref: String,
        mutation_id: String,
    ) -> BoxFuture<'_, Result<Option<MutationRecord>, MutationStoreError>>;

    fn claim_recoverable_sagas(
        &self,
        lease_owner: String,
        lease_seconds: u32,
        limit: usize,
    ) -> BoxFuture<'_, Result<Vec<(MutationRecord, FencedLease)>, MutationStoreError>>;

    fn has_active_project_mutations(
        &self,
        project_ref: String,
    ) -> BoxFuture<'_, Result<bool, MutationStoreError>>;

    fn quiesce_unresolved_mutations(
        &self,
        reason_code: String,
    ) -> BoxFuture<'_, Result<usize, MutationStoreError>>;

    fn begin_and_claim_resource_mutation(
        &self,
        input: BeginResourceMutationInput,
    ) -> BoxFuture<'_, Result<BeginSagaOutcome, MutationStoreError>>;

    fn active_mutation_for_resource(
        &self,
        project_ref: String,
        resource_key: String,
    ) -> BoxFuture<'_, Result<Option<MutationRecord>, MutationStoreError>>;

    fn claim_recoverable_operation(
        &self,
        operation: String,
        lease_owner: String,
        lease_seconds: u32,
        limit: usize,
    ) -> BoxFuture<'_, Result<Vec<(MutationRecord, FencedLease)>, MutationStoreError>>;
}

pub fn resource_key_v1(resource_type: &str, resource_id: &str) -> String {
    use base64::Engine;
    let encoded = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(resource_id.as_bytes());
    format!("v1/{resource_type}/{encoded}")
}

pub fn saga_resource_key(environment_id: &str) -> String {
    resource_key_v1("project_release", environment_id)
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[derive(Debug, Clone)]
struct MemoryRow {
    record: MutationRecord,
    lease_token: Option<String>,
    lease_expires_at_ms: Option<u64>,
}

#[derive(Debug, Default, Clone)]
pub struct InMemoryMutationStore {
    rows: Arc<Mutex<HashMap<(String, String), MemoryRow>>>,
}

impl InMemoryMutationStore {
    pub fn new() -> Self {
        Self::default()
    }

    /// Test helper to simulate lease expiry or external takeover (fencing bump).
    pub fn force_expire_lease(&self, project_ref: &str, mutation_id: &str) {
        let mut guard = self.rows.lock();
        if let Some(entry) = guard.get_mut(&(project_ref.to_owned(), mutation_id.to_owned())) {
            entry.lease_expires_at_ms = Some(0);
        }
    }
}

impl MutationStorePort for InMemoryMutationStore {
    fn begin_and_claim_saga(
        &self,
        input: BeginSagaInput,
    ) -> BoxFuture<'_, Result<BeginSagaOutcome, MutationStoreError>> {
        Box::pin(async move {
            if !is_operational_project_ref(&input.project_ref) || !is_uuid_v4(&input.mutation_id) {
                return Err(MutationStoreError::InvalidInput(
                    "project_ref or mutation_id is invalid".to_owned(),
                ));
            }
            assert_public_mutation_payload(&input.initial_checkpoint)
                .map_err(|e| MutationStoreError::InvalidInput(e.to_string()))?;

            let mut guard = self.rows.lock();
            let key = (input.project_ref.clone(), input.mutation_id.clone());
            let now = now_ms();

            if let Some(existing) = guard.get_mut(&key) {
                if existing.record.request_fingerprint != input.request_fingerprint
                    || existing.record.principal != input.principal
                {
                    return Err(MutationStoreError::IdentityConflict(input.mutation_id));
                }
                if matches!(
                    existing.record.status,
                    MutationStatus::Succeeded
                        | MutationStatus::FailedTerminal
                        | MutationStatus::OutcomeUnknown
                ) {
                    return Ok(BeginSagaOutcome::ReplayTerminal(existing.record.clone()));
                }
                if existing.record.status == MutationStatus::Running
                    && existing.lease_expires_at_ms.is_some_and(|exp| exp > now)
                {
                    return Err(MutationStoreError::ResourceBusy {
                        project_ref: input.project_ref,
                        blocking_id: input.mutation_id,
                        operation: existing.record.operation.clone(),
                    });
                }
                let token = Uuid::new_v4().to_string();
                existing.record.status = MutationStatus::Running;
                existing.record.fencing_epoch += 1;
                existing.lease_token = Some(token.clone());
                existing.lease_expires_at_ms = Some(now + u64::from(input.lease_seconds) * 1_000);
                let lease = FencedLease {
                    project_ref: input.project_ref,
                    mutation_id: input.mutation_id,
                    lease_token: token,
                    fencing_epoch: existing.record.fencing_epoch,
                };
                return Ok(BeginSagaOutcome::Claimed {
                    record: existing.record.clone(),
                    lease,
                });
            }

            // Cross-resource mutex check across project_release, function_release, frontend_release
            for ((p_ref, m_id), row) in guard.iter() {
                if p_ref == &input.project_ref && row.record.status.is_unresolved() {
                    let is_release_op = row.record.operation == RELEASE_SAGA_OPERATION
                        || row.record.operation.starts_with("functions.release.")
                        || row.record.operation.starts_with("frontend.release.");
                    if is_release_op {
                        return Err(MutationStoreError::ResourceBusy {
                            project_ref: input.project_ref,
                            blocking_id: m_id.clone(),
                            operation: row.record.operation.clone(),
                        });
                    }
                }
            }

            let token = Uuid::new_v4().to_string();
            let record = MutationRecord {
                project_ref: input.project_ref.clone(),
                mutation_id: input.mutation_id.clone(),
                operation: RELEASE_SAGA_OPERATION.to_owned(),
                resource_key: Some(saga_resource_key(&input.environment_id)),
                request_fingerprint: input.request_fingerprint,
                principal: input.principal,
                status: MutationStatus::Running,
                checkpoint: input.initial_checkpoint,
                receipt: None,
                response_status: None,
                failure_code: None,
                fencing_epoch: 1,
            };
            guard.insert(
                key,
                MemoryRow {
                    record: record.clone(),
                    lease_token: Some(token.clone()),
                    lease_expires_at_ms: Some(now + u64::from(input.lease_seconds) * 1_000),
                },
            );
            Ok(BeginSagaOutcome::Claimed {
                record,
                lease: FencedLease {
                    project_ref: input.project_ref,
                    mutation_id: input.mutation_id,
                    lease_token: token,
                    fencing_epoch: 1,
                },
            })
        })
    }

    fn checkpoint_and_renew(
        &self,
        lease: FencedLease,
        checkpoint: Value,
        lease_seconds: u32,
    ) -> BoxFuture<'_, Result<(), MutationStoreError>> {
        Box::pin(async move {
            assert_public_mutation_payload(&checkpoint)
                .map_err(|e| MutationStoreError::InvalidInput(e.to_string()))?;
            let mut guard = self.rows.lock();
            let now = now_ms();
            let Some(entry) =
                guard.get_mut(&(lease.project_ref.clone(), lease.mutation_id.clone()))
            else {
                return Err(MutationStoreError::LeaseLost(lease.mutation_id));
            };
            if entry.record.status != MutationStatus::Running
                || entry.record.fencing_epoch != lease.fencing_epoch
                || entry.lease_token.as_deref() != Some(lease.lease_token.as_str())
                || entry.lease_expires_at_ms.is_none_or(|exp| exp <= now)
            {
                return Err(MutationStoreError::LeaseLost(lease.mutation_id));
            }
            entry.record.checkpoint = checkpoint;
            entry.lease_expires_at_ms = Some(now + u64::from(lease_seconds) * 1_000);
            Ok(())
        })
    }

    fn renew_lease_only(
        &self,
        lease: FencedLease,
        lease_seconds: u32,
    ) -> BoxFuture<'_, Result<(), MutationStoreError>> {
        Box::pin(async move {
            let mut guard = self.rows.lock();
            let now = now_ms();
            let Some(entry) =
                guard.get_mut(&(lease.project_ref.clone(), lease.mutation_id.clone()))
            else {
                return Err(MutationStoreError::LeaseLost(lease.mutation_id));
            };
            if entry.record.status != MutationStatus::Running
                || entry.record.fencing_epoch != lease.fencing_epoch
                || entry.lease_token.as_deref() != Some(lease.lease_token.as_str())
                || entry.lease_expires_at_ms.is_none_or(|exp| exp <= now)
            {
                return Err(MutationStoreError::LeaseLost(lease.mutation_id));
            }
            entry.lease_expires_at_ms = Some(now + u64::from(lease_seconds) * 1_000);
            Ok(())
        })
    }

    fn complete_success(
        &self,
        lease: FencedLease,
        receipt: Value,
        http_status: i32,
    ) -> BoxFuture<'_, Result<(), MutationStoreError>> {
        Box::pin(async move {
            assert_public_mutation_payload(&receipt)
                .map_err(|e| MutationStoreError::InvalidInput(e.to_string()))?;
            let mut guard = self.rows.lock();
            let now = now_ms();
            let Some(entry) =
                guard.get_mut(&(lease.project_ref.clone(), lease.mutation_id.clone()))
            else {
                return Err(MutationStoreError::LeaseLost(lease.mutation_id));
            };
            if entry.record.status != MutationStatus::Running
                || entry.record.fencing_epoch != lease.fencing_epoch
                || entry.lease_token.as_deref() != Some(lease.lease_token.as_str())
                || entry.lease_expires_at_ms.is_none_or(|exp| exp <= now)
            {
                return Err(MutationStoreError::LeaseLost(lease.mutation_id));
            }
            entry.record.status = MutationStatus::Succeeded;
            entry.record.receipt = Some(receipt);
            entry.record.response_status = Some(http_status);
            entry.record.failure_code = None;
            entry.lease_token = None;
            entry.lease_expires_at_ms = None;
            Ok(())
        })
    }

    fn complete_failure(
        &self,
        lease: FencedLease,
        status: MutationStatus,
        failure_code: String,
        receipt: Value,
        http_status: i32,
    ) -> BoxFuture<'_, Result<(), MutationStoreError>> {
        Box::pin(async move {
            assert_public_mutation_payload(&receipt)
                .map_err(|e| MutationStoreError::InvalidInput(e.to_string()))?;
            let mut guard = self.rows.lock();
            let now = now_ms();
            let Some(entry) =
                guard.get_mut(&(lease.project_ref.clone(), lease.mutation_id.clone()))
            else {
                return Err(MutationStoreError::LeaseLost(lease.mutation_id));
            };
            if entry.record.status != MutationStatus::Running
                || entry.record.fencing_epoch != lease.fencing_epoch
                || entry.lease_token.as_deref() != Some(lease.lease_token.as_str())
                || entry.lease_expires_at_ms.is_none_or(|exp| exp <= now)
            {
                return Err(MutationStoreError::LeaseLost(lease.mutation_id));
            }
            entry.record.status = status;
            entry.record.failure_code = Some(failure_code);
            entry.record.receipt = Some(receipt);
            entry.record.response_status = Some(http_status);
            entry.lease_token = None;
            entry.lease_expires_at_ms = None;
            Ok(())
        })
    }

    fn read_mutation(
        &self,
        project_ref: String,
        mutation_id: String,
    ) -> BoxFuture<'_, Result<Option<MutationRecord>, MutationStoreError>> {
        Box::pin(async move {
            let guard = self.rows.lock();
            Ok(guard
                .get(&(project_ref, mutation_id))
                .map(|r| r.record.clone()))
        })
    }

    fn claim_recoverable_sagas(
        &self,
        _lease_owner: String,
        lease_seconds: u32,
        limit: usize,
    ) -> BoxFuture<'_, Result<Vec<(MutationRecord, FencedLease)>, MutationStoreError>> {
        Box::pin(async move {
            let mut guard = self.rows.lock();
            let now = now_ms();
            let mut claimed = Vec::new();
            for entry in guard.values_mut() {
                if claimed.len() >= limit {
                    break;
                }
                if entry.record.operation != RELEASE_SAGA_OPERATION {
                    continue;
                }
                let recoverable = entry.record.status == MutationStatus::FailedRetryable
                    || (entry.record.status == MutationStatus::Running
                        && entry.lease_expires_at_ms.is_some_and(|exp| exp <= now));
                if recoverable {
                    let token = Uuid::new_v4().to_string();
                    entry.record.status = MutationStatus::Running;
                    entry.record.fencing_epoch += 1;
                    entry.lease_token = Some(token.clone());
                    entry.lease_expires_at_ms = Some(now + u64::from(lease_seconds) * 1_000);
                    let lease = FencedLease {
                        project_ref: entry.record.project_ref.clone(),
                        mutation_id: entry.record.mutation_id.clone(),
                        lease_token: token,
                        fencing_epoch: entry.record.fencing_epoch,
                    };
                    claimed.push((entry.record.clone(), lease));
                }
            }
            Ok(claimed)
        })
    }

    fn has_active_project_mutations(
        &self,
        project_ref: String,
    ) -> BoxFuture<'_, Result<bool, MutationStoreError>> {
        Box::pin(async move {
            let guard = self.rows.lock();
            Ok(guard.values().any(|row| {
                row.record.project_ref == project_ref && row.record.status.is_unresolved()
            }))
        })
    }

    fn quiesce_unresolved_mutations(
        &self,
        reason_code: String,
    ) -> BoxFuture<'_, Result<usize, MutationStoreError>> {
        Box::pin(async move {
            let mut guard = self.rows.lock();
            let mut fenced = 0usize;
            for entry in guard.values_mut() {
                if matches!(
                    entry.record.status,
                    MutationStatus::Pending
                        | MutationStatus::Running
                        | MutationStatus::FailedRetryable
                ) {
                    entry.record.status = MutationStatus::FailedTerminal;
                    entry.record.failure_code = Some(reason_code.clone());
                    entry.record.response_status = Some(503);
                    entry.record.receipt = Some(json!({
                        "quiesced_by": "supacloud-opsd-cutover",
                        "reason_code": reason_code,
                    }));
                    entry.lease_token = None;
                    entry.lease_expires_at_ms = None;
                    fenced += 1;
                }
            }
            Ok(fenced)
        })
    }

    fn begin_and_claim_resource_mutation(
        &self,
        input: BeginResourceMutationInput,
    ) -> BoxFuture<'_, Result<BeginSagaOutcome, MutationStoreError>> {
        Box::pin(async move {
            if !is_operational_project_ref(&input.project_ref) || !is_uuid_v4(&input.mutation_id) {
                return Err(MutationStoreError::InvalidInput(
                    "project_ref or mutation_id is invalid".to_owned(),
                ));
            }
            assert_public_mutation_payload(&input.initial_checkpoint)
                .map_err(|e| MutationStoreError::InvalidInput(e.to_string()))?;
            let mut guard = self.rows.lock();
            let key = (input.project_ref.clone(), input.mutation_id.clone());
            let now = now_ms();
            if let Some(existing) = guard.get_mut(&key) {
                if existing.record.request_fingerprint != input.request_fingerprint
                    || existing.record.principal != input.principal
                    || existing.record.operation != input.operation
                    || existing.record.resource_key.as_deref() != Some(input.resource_key.as_str())
                {
                    return Err(MutationStoreError::IdentityConflict(input.mutation_id));
                }
                if matches!(
                    existing.record.status,
                    MutationStatus::Succeeded
                        | MutationStatus::FailedTerminal
                        | MutationStatus::OutcomeUnknown
                ) {
                    return Ok(BeginSagaOutcome::ReplayTerminal(existing.record.clone()));
                }
                if existing.record.status == MutationStatus::Running
                    && existing.lease_expires_at_ms.is_some_and(|exp| exp > now)
                {
                    return Err(MutationStoreError::ResourceBusy {
                        project_ref: input.project_ref,
                        blocking_id: input.mutation_id,
                        operation: existing.record.operation.clone(),
                    });
                }
                let token = Uuid::new_v4().to_string();
                existing.record.status = MutationStatus::Running;
                existing.record.fencing_epoch += 1;
                existing.lease_token = Some(token.clone());
                existing.lease_expires_at_ms = Some(now + u64::from(input.lease_seconds) * 1_000);
                let lease = FencedLease {
                    project_ref: input.project_ref,
                    mutation_id: input.mutation_id,
                    lease_token: token,
                    fencing_epoch: existing.record.fencing_epoch,
                };
                return Ok(BeginSagaOutcome::Claimed {
                    record: existing.record.clone(),
                    lease,
                });
            }
            for ((p_ref, m_id), row) in guard.iter() {
                if p_ref == &input.project_ref
                    && row.record.status.is_unresolved()
                    && (row.record.resource_key.as_deref() == Some(input.resource_key.as_str())
                        || row.record.operation == RELEASE_SAGA_OPERATION)
                {
                    return Err(MutationStoreError::ResourceBusy {
                        project_ref: input.project_ref,
                        blocking_id: m_id.clone(),
                        operation: row.record.operation.clone(),
                    });
                }
            }
            let token = Uuid::new_v4().to_string();
            let record = MutationRecord {
                project_ref: input.project_ref.clone(),
                mutation_id: input.mutation_id.clone(),
                operation: input.operation,
                resource_key: Some(input.resource_key),
                request_fingerprint: input.request_fingerprint,
                principal: input.principal,
                status: MutationStatus::Running,
                checkpoint: input.initial_checkpoint,
                receipt: None,
                response_status: None,
                failure_code: None,
                fencing_epoch: 1,
            };
            guard.insert(
                key,
                MemoryRow {
                    record: record.clone(),
                    lease_token: Some(token.clone()),
                    lease_expires_at_ms: Some(now + u64::from(input.lease_seconds) * 1_000),
                },
            );
            Ok(BeginSagaOutcome::Claimed {
                record,
                lease: FencedLease {
                    project_ref: input.project_ref,
                    mutation_id: input.mutation_id,
                    lease_token: token,
                    fencing_epoch: 1,
                },
            })
        })
    }

    fn active_mutation_for_resource(
        &self,
        project_ref: String,
        resource_key: String,
    ) -> BoxFuture<'_, Result<Option<MutationRecord>, MutationStoreError>> {
        Box::pin(async move {
            let guard = self.rows.lock();
            Ok(guard
                .values()
                .find(|row| {
                    row.record.project_ref == project_ref
                        && row.record.resource_key.as_deref() == Some(resource_key.as_str())
                        && row.record.status.is_unresolved()
                })
                .map(|r| r.record.clone()))
        })
    }

    fn claim_recoverable_operation(
        &self,
        operation: String,
        _lease_owner: String,
        lease_seconds: u32,
        limit: usize,
    ) -> BoxFuture<'_, Result<Vec<(MutationRecord, FencedLease)>, MutationStoreError>> {
        Box::pin(async move {
            let mut guard = self.rows.lock();
            let now = now_ms();
            let mut out = Vec::new();
            for entry in guard.values_mut() {
                if out.len() >= limit {
                    break;
                }
                let recoverable = entry.record.operation == operation
                    && (entry.record.status == MutationStatus::FailedRetryable
                        || (entry.record.status == MutationStatus::Running
                            && entry.lease_expires_at_ms.is_none_or(|exp| exp <= now)));
                if recoverable {
                    let token = Uuid::new_v4().to_string();
                    entry.record.status = MutationStatus::Running;
                    entry.record.fencing_epoch += 1;
                    entry.lease_token = Some(token.clone());
                    entry.lease_expires_at_ms = Some(now + u64::from(lease_seconds) * 1_000);
                    let lease = FencedLease {
                        project_ref: entry.record.project_ref.clone(),
                        mutation_id: entry.record.mutation_id.clone(),
                        lease_token: token,
                        fencing_epoch: entry.record.fencing_epoch,
                    };
                    out.push((entry.record.clone(), lease));
                }
            }
            Ok(out)
        })
    }
}

fn uuid_param(value: &str, field: &str) -> Result<Uuid, MutationStoreError> {
    Uuid::parse_str(value)
        .map_err(|_| MutationStoreError::InvalidInput(format!("{field} must be a UUID")))
}

/// Production PostgreSQL `project_mutations` store sharing the exact table
/// schema and `FOR UPDATE` fencing semantics with Management API.
pub struct PostgresMutationStore {
    pool: deadpool_postgres::Pool,
}

impl PostgresMutationStore {
    pub fn new(pool: deadpool_postgres::Pool) -> Self {
        Self { pool }
    }

    pub fn from_dsn(dsn: &str, max_conns: usize) -> Result<Self, String> {
        let pool = supacloud_runtime_core::pg_pool::build_pg_pool(dsn, max_conns)?;
        Ok(Self { pool })
    }
}

impl MutationStorePort for PostgresMutationStore {
    fn begin_and_claim_saga(
        &self,
        input: BeginSagaInput,
    ) -> BoxFuture<'_, Result<BeginSagaOutcome, MutationStoreError>> {
        Box::pin(async move {
            if !is_operational_project_ref(&input.project_ref) || !is_uuid_v4(&input.mutation_id) {
                return Err(MutationStoreError::InvalidInput(
                    "project_ref or mutation_id is invalid".to_owned(),
                ));
            }
            assert_public_mutation_payload(&input.initial_checkpoint)
                .map_err(|e| MutationStoreError::InvalidInput(e.to_string()))?;
            let mutation_id = uuid_param(&input.mutation_id, "mutation_id")?;
            let mut db = self
                .pool
                .get()
                .await
                .map_err(|e| MutationStoreError::Storage(e.to_string()))?;
            let tx = db
                .transaction()
                .await
                .map_err(|e| MutationStoreError::Storage(e.to_string()))?;

            let existing = tx
                .query_opt(
                    "SELECT operation, resource_key, request_fingerprint, principal_type, principal_id, \
                            status, checkpoint, receipt, response_status, failure_code, fencing_epoch, \
                            COALESCE(lease_expires_at > clock_timestamp(), false) AS lease_active \
                     FROM project_mutations \
                     WHERE project_ref = $1 AND mutation_id = $2 FOR UPDATE",
                    &[&input.project_ref, &mutation_id],
                )
                .await
                .map_err(|e| MutationStoreError::Storage(e.to_string()))?;

            if let Some(row) = existing {
                let fp: String = row.get("request_fingerprint");
                let p_type: String = row.get("principal_type");
                let p_id: String = row.get("principal_id");
                if fp != input.request_fingerprint
                    || p_type != input.principal.principal_type
                    || p_id != input.principal.id
                {
                    return Err(MutationStoreError::IdentityConflict(input.mutation_id));
                }
                let status = MutationStatus::from_db(row.get::<_, &str>("status"))?;
                let lease_active: bool = row.get("lease_active");
                let record = MutationRecord {
                    project_ref: input.project_ref.clone(),
                    mutation_id: input.mutation_id.clone(),
                    operation: row.get("operation"),
                    resource_key: row.get("resource_key"),
                    request_fingerprint: fp,
                    principal: MutationPrincipal {
                        principal_type: p_type,
                        id: p_id,
                    },
                    status,
                    checkpoint: row.get("checkpoint"),
                    receipt: row.get("receipt"),
                    response_status: row.get("response_status"),
                    failure_code: row.get("failure_code"),
                    fencing_epoch: row.get("fencing_epoch"),
                };
                if matches!(
                    status,
                    MutationStatus::Succeeded
                        | MutationStatus::FailedTerminal
                        | MutationStatus::OutcomeUnknown
                ) {
                    tx.commit()
                        .await
                        .map_err(|e| MutationStoreError::Storage(e.to_string()))?;
                    return Ok(BeginSagaOutcome::ReplayTerminal(record));
                }
                if status == MutationStatus::Running && lease_active {
                    return Err(MutationStoreError::ResourceBusy {
                        project_ref: input.project_ref,
                        blocking_id: input.mutation_id,
                        operation: record.operation,
                    });
                }
            } else {
                let blocker = tx
                    .query_opt(
                        "SELECT mutation_id, operation FROM project_mutations \
                         WHERE project_ref = $1 \
                           AND status IN ('pending', 'running', 'failed_retryable', 'outcome_unknown') \
                           AND (operation = 'project.release.apply' \
                                OR operation LIKE 'functions.release.%' \
                                OR operation LIKE 'frontend.release.%') \
                         LIMIT 1 FOR UPDATE",
                        &[&input.project_ref],
                    )
                    .await
                    .map_err(|e| MutationStoreError::Storage(e.to_string()))?;
                if let Some(b) = blocker {
                    return Err(MutationStoreError::ResourceBusy {
                        project_ref: input.project_ref,
                        blocking_id: b.get::<_, Uuid>("mutation_id").to_string(),
                        operation: b.get("operation"),
                    });
                }
                let res_key = saga_resource_key(&input.environment_id);
                tx.execute(
                    "INSERT INTO project_mutations (project_ref, mutation_id, operation, resource_key, \
                     request_fingerprint, principal_type, principal_id, checkpoint) \
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
                    &[
                        &input.project_ref,
                        &mutation_id,
                        &RELEASE_SAGA_OPERATION,
                        &res_key,
                        &input.request_fingerprint,
                        &input.principal.principal_type,
                        &input.principal.id,
                        &input.initial_checkpoint,
                    ],
                )
                .await
                .map_err(|e| MutationStoreError::Storage(e.to_string()))?;
            }

            let lease_token_uuid = Uuid::new_v4();
            let lease_token = lease_token_uuid.to_string();
            let lease_secs = f64::from(input.lease_seconds);
            let claimed_row = tx
                .query_one(
                    "UPDATE project_mutations \
                     SET status = 'running', lease_owner = $3, lease_token = $4, \
                         lease_expires_at = clock_timestamp() + ($5 * INTERVAL '1 second'), \
                         recovery_not_before = COALESCE(recovery_not_before, clock_timestamp()), \
                         fencing_epoch = fencing_epoch + 1, completed_at = NULL, updated_at = clock_timestamp() \
                     WHERE project_ref = $1 AND mutation_id = $2 \
                     RETURNING resource_key, checkpoint, fencing_epoch",
                    &[
                        &input.project_ref,
                        &mutation_id,
                        &input.lease_owner,
                        &lease_token_uuid,
                        &lease_secs,
                    ],
                )
                .await
                .map_err(|e| MutationStoreError::Storage(e.to_string()))?;
            let epoch: i64 = claimed_row.get("fencing_epoch");
            let record = MutationRecord {
                project_ref: input.project_ref.clone(),
                mutation_id: input.mutation_id.clone(),
                operation: RELEASE_SAGA_OPERATION.to_owned(),
                resource_key: claimed_row.get("resource_key"),
                request_fingerprint: input.request_fingerprint,
                principal: input.principal,
                status: MutationStatus::Running,
                checkpoint: claimed_row.get("checkpoint"),
                receipt: None,
                response_status: None,
                failure_code: None,
                fencing_epoch: epoch,
            };
            tx.commit()
                .await
                .map_err(|e| MutationStoreError::Storage(e.to_string()))?;
            Ok(BeginSagaOutcome::Claimed {
                record,
                lease: FencedLease {
                    project_ref: input.project_ref,
                    mutation_id: input.mutation_id,
                    lease_token,
                    fencing_epoch: epoch,
                },
            })
        })
    }

    fn checkpoint_and_renew(
        &self,
        lease: FencedLease,
        checkpoint: Value,
        lease_seconds: u32,
    ) -> BoxFuture<'_, Result<(), MutationStoreError>> {
        Box::pin(async move {
            assert_public_mutation_payload(&checkpoint)
                .map_err(|e| MutationStoreError::InvalidInput(e.to_string()))?;
            let db = self
                .pool
                .get()
                .await
                .map_err(|e| MutationStoreError::Storage(e.to_string()))?;
            let mutation_id = uuid_param(&lease.mutation_id, "mutation_id")?;
            let lease_token = uuid_param(&lease.lease_token, "lease_token")?;
            let secs = f64::from(lease_seconds);
            let rows = db
                .execute(
                    "UPDATE project_mutations \
                     SET checkpoint = $5, \
                         lease_expires_at = clock_timestamp() + ($6 * INTERVAL '1 second'), \
                         updated_at = clock_timestamp() \
                     WHERE project_ref = $1 AND mutation_id = $2 \
                       AND status = 'running' AND lease_token = $3 AND fencing_epoch = $4 \
                       AND lease_expires_at > clock_timestamp()",
                    &[
                        &lease.project_ref,
                        &mutation_id,
                        &lease_token,
                        &lease.fencing_epoch,
                        &checkpoint,
                        &secs,
                    ],
                )
                .await
                .map_err(|e| MutationStoreError::Storage(e.to_string()))?;
            if rows == 0 {
                return Err(MutationStoreError::LeaseLost(lease.mutation_id));
            }
            Ok(())
        })
    }

    fn renew_lease_only(
        &self,
        lease: FencedLease,
        lease_seconds: u32,
    ) -> BoxFuture<'_, Result<(), MutationStoreError>> {
        Box::pin(async move {
            let db = self
                .pool
                .get()
                .await
                .map_err(|e| MutationStoreError::Storage(e.to_string()))?;
            let mutation_id = uuid_param(&lease.mutation_id, "mutation_id")?;
            let lease_token = uuid_param(&lease.lease_token, "lease_token")?;
            let secs = f64::from(lease_seconds);
            let rows = db
                .execute(
                    "UPDATE project_mutations \
                     SET lease_expires_at = clock_timestamp() + ($5 * INTERVAL '1 second'), \
                         updated_at = clock_timestamp() \
                     WHERE project_ref = $1 AND mutation_id = $2 \
                       AND status = 'running' AND lease_token = $3 AND fencing_epoch = $4 \
                       AND lease_expires_at > clock_timestamp()",
                    &[
                        &lease.project_ref,
                        &mutation_id,
                        &lease_token,
                        &lease.fencing_epoch,
                        &secs,
                    ],
                )
                .await
                .map_err(|e| MutationStoreError::Storage(e.to_string()))?;
            if rows == 0 {
                return Err(MutationStoreError::LeaseLost(lease.mutation_id));
            }
            Ok(())
        })
    }

    fn complete_success(
        &self,
        lease: FencedLease,
        receipt: Value,
        http_status: i32,
    ) -> BoxFuture<'_, Result<(), MutationStoreError>> {
        Box::pin(async move {
            assert_public_mutation_payload(&receipt)
                .map_err(|e| MutationStoreError::InvalidInput(e.to_string()))?;
            let db = self
                .pool
                .get()
                .await
                .map_err(|e| MutationStoreError::Storage(e.to_string()))?;
            let mutation_id = uuid_param(&lease.mutation_id, "mutation_id")?;
            let lease_token = uuid_param(&lease.lease_token, "lease_token")?;
            let rows = db
                .execute(
                    "UPDATE project_mutations \
                     SET status = 'succeeded', receipt = $5, response_status = $6, failure_code = NULL, \
                         lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL, \
                         recovery_not_before = NULL, completed_at = clock_timestamp(), updated_at = clock_timestamp() \
                     WHERE project_ref = $1 AND mutation_id = $2 \
                       AND status = 'running' AND lease_token = $3 AND fencing_epoch = $4 \
                       AND lease_expires_at > clock_timestamp()",
                    &[
                        &lease.project_ref,
                        &mutation_id,
                        &lease_token,
                        &lease.fencing_epoch,
                        &receipt,
                        &http_status,
                    ],
                )
                .await
                .map_err(|e| MutationStoreError::Storage(e.to_string()))?;
            if rows == 0 {
                return Err(MutationStoreError::LeaseLost(lease.mutation_id));
            }
            Ok(())
        })
    }

    fn complete_failure(
        &self,
        lease: FencedLease,
        status: MutationStatus,
        failure_code: String,
        receipt: Value,
        http_status: i32,
    ) -> BoxFuture<'_, Result<(), MutationStoreError>> {
        Box::pin(async move {
            assert_public_mutation_payload(&receipt)
                .map_err(|e| MutationStoreError::InvalidInput(e.to_string()))?;
            let db = self
                .pool
                .get()
                .await
                .map_err(|e| MutationStoreError::Storage(e.to_string()))?;
            let status_str = status.as_str();
            let mutation_id = uuid_param(&lease.mutation_id, "mutation_id")?;
            let lease_token = uuid_param(&lease.lease_token, "lease_token")?;
            let rows = db
                .execute(
                    "UPDATE project_mutations \
                     SET status = $5, failure_code = $6, receipt = $7, response_status = $8, \
                         lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL, \
                         completed_at = clock_timestamp(), updated_at = clock_timestamp() \
                     WHERE project_ref = $1 AND mutation_id = $2 \
                       AND status = 'running' AND lease_token = $3 AND fencing_epoch = $4 \
                       AND lease_expires_at > clock_timestamp()",
                    &[
                        &lease.project_ref,
                        &mutation_id,
                        &lease_token,
                        &lease.fencing_epoch,
                        &status_str,
                        &failure_code,
                        &receipt,
                        &http_status,
                    ],
                )
                .await
                .map_err(|e| MutationStoreError::Storage(e.to_string()))?;
            if rows == 0 {
                return Err(MutationStoreError::LeaseLost(lease.mutation_id));
            }
            Ok(())
        })
    }

    fn read_mutation(
        &self,
        project_ref: String,
        mutation_id: String,
    ) -> BoxFuture<'_, Result<Option<MutationRecord>, MutationStoreError>> {
        Box::pin(async move {
            let db = self
                .pool
                .get()
                .await
                .map_err(|e| MutationStoreError::Storage(e.to_string()))?;
            let mutation_uuid = uuid_param(&mutation_id, "mutation_id")?;
            let row = db
                .query_opt(
                    "SELECT operation, resource_key, request_fingerprint, principal_type, principal_id, \
                            status, checkpoint, receipt, response_status, failure_code, fencing_epoch \
                     FROM project_mutations WHERE project_ref = $1 AND mutation_id = $2",
                    &[&project_ref, &mutation_uuid],
                )
                .await
                .map_err(|e| MutationStoreError::Storage(e.to_string()))?;
            let Some(r) = row else { return Ok(None) };
            Ok(Some(MutationRecord {
                project_ref,
                mutation_id,
                operation: r.get("operation"),
                resource_key: r.get("resource_key"),
                request_fingerprint: r.get("request_fingerprint"),
                principal: MutationPrincipal {
                    principal_type: r.get("principal_type"),
                    id: r.get("principal_id"),
                },
                status: MutationStatus::from_db(r.get::<_, &str>("status"))?,
                checkpoint: r.get("checkpoint"),
                receipt: r.get("receipt"),
                response_status: r.get("response_status"),
                failure_code: r.get("failure_code"),
                fencing_epoch: r.get("fencing_epoch"),
            }))
        })
    }

    fn claim_recoverable_sagas(
        &self,
        lease_owner: String,
        lease_seconds: u32,
        limit: usize,
    ) -> BoxFuture<'_, Result<Vec<(MutationRecord, FencedLease)>, MutationStoreError>> {
        Box::pin(async move {
            let mut db = self
                .pool
                .get()
                .await
                .map_err(|e| MutationStoreError::Storage(e.to_string()))?;
            let tx = db
                .transaction()
                .await
                .map_err(|e| MutationStoreError::Storage(e.to_string()))?;
            let lim = i64::try_from(limit).unwrap_or(16);
            let secs = f64::from(lease_seconds);
            let rows = tx
                .query(
                    "WITH candidates AS ( \
                       SELECT project_ref, mutation_id FROM project_mutations \
                       WHERE operation = 'project.release.apply' \
                         AND (status = 'failed_retryable' OR (status = 'running' AND lease_expires_at <= clock_timestamp())) \
                       ORDER BY updated_at ASC LIMIT $1 FOR UPDATE SKIP LOCKED \
                     ) \
                     UPDATE project_mutations AS m \
                     SET status = 'running', lease_owner = $2, lease_token = gen_random_uuid(), \
                         lease_expires_at = clock_timestamp() + ($3 * INTERVAL '1 second'), \
                         fencing_epoch = m.fencing_epoch + 1, updated_at = clock_timestamp() \
                     FROM candidates c \
                     WHERE m.project_ref = c.project_ref AND m.mutation_id = c.mutation_id \
                     RETURNING m.project_ref, m.mutation_id, m.operation, m.resource_key, \
                               m.request_fingerprint, m.principal_type, m.principal_id, \
                               m.checkpoint, m.fencing_epoch, m.lease_token",
                    &[&lim, &lease_owner, &secs],
                )
                .await
                .map_err(|e| MutationStoreError::Storage(e.to_string()))?;
            tx.commit()
                .await
                .map_err(|e| MutationStoreError::Storage(e.to_string()))?;

            let mut out = Vec::with_capacity(rows.len());
            for r in rows {
                let p_ref: String = r.get("project_ref");
                let m_id = r.get::<_, Uuid>("mutation_id").to_string();
                let epoch: i64 = r.get("fencing_epoch");
                let token = r.get::<_, Uuid>("lease_token").to_string();
                let record = MutationRecord {
                    project_ref: p_ref.clone(),
                    mutation_id: m_id.clone(),
                    operation: r.get("operation"),
                    resource_key: r.get("resource_key"),
                    request_fingerprint: r.get("request_fingerprint"),
                    principal: MutationPrincipal {
                        principal_type: r.get("principal_type"),
                        id: r.get("principal_id"),
                    },
                    status: MutationStatus::Running,
                    checkpoint: r.get("checkpoint"),
                    receipt: None,
                    response_status: None,
                    failure_code: None,
                    fencing_epoch: epoch,
                };
                out.push((
                    record,
                    FencedLease {
                        project_ref: p_ref,
                        mutation_id: m_id,
                        lease_token: token,
                        fencing_epoch: epoch,
                    },
                ));
            }
            Ok(out)
        })
    }

    fn has_active_project_mutations(
        &self,
        project_ref: String,
    ) -> BoxFuture<'_, Result<bool, MutationStoreError>> {
        Box::pin(async move {
            let db = self
                .pool
                .get()
                .await
                .map_err(|e| MutationStoreError::Storage(e.to_string()))?;
            let row = db
                .query_one(
                    "SELECT EXISTS ( \
                       SELECT 1 FROM project_mutations \
                       WHERE project_ref = $1 \
                         AND status IN ('pending', 'running', 'failed_retryable', 'outcome_unknown') \
                     ) AS active",
                    &[&project_ref],
                )
                .await
                .map_err(|e| MutationStoreError::Storage(e.to_string()))?;
            Ok(row.get("active"))
        })
    }

    fn quiesce_unresolved_mutations(
        &self,
        reason_code: String,
    ) -> BoxFuture<'_, Result<usize, MutationStoreError>> {
        Box::pin(async move {
            let db = self
                .pool
                .get()
                .await
                .map_err(|e| MutationStoreError::Storage(e.to_string()))?;
            let receipt = json!({
                "quiesced_by": "supacloud-opsd-cutover",
                "reason_code": reason_code,
            });
            let count = db
                .execute(
                    "UPDATE project_mutations \
                     SET status = 'failed_terminal', failure_code = $1, response_status = 503, \
                         receipt = $2, lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL, \
                         completed_at = clock_timestamp(), updated_at = clock_timestamp() \
                     WHERE status IN ('pending', 'running', 'failed_retryable')",
                    &[&reason_code, &receipt],
                )
                .await
                .map_err(|e| MutationStoreError::Storage(e.to_string()))?;
            Ok(count as usize)
        })
    }

    fn begin_and_claim_resource_mutation(
        &self,
        input: BeginResourceMutationInput,
    ) -> BoxFuture<'_, Result<BeginSagaOutcome, MutationStoreError>> {
        Box::pin(async move {
            if !is_operational_project_ref(&input.project_ref) || !is_uuid_v4(&input.mutation_id) {
                return Err(MutationStoreError::InvalidInput(
                    "project_ref or mutation_id is invalid".to_owned(),
                ));
            }
            assert_public_mutation_payload(&input.initial_checkpoint)
                .map_err(|e| MutationStoreError::InvalidInput(e.to_string()))?;
            let mutation_id = uuid_param(&input.mutation_id, "mutation_id")?;
            let mut db = self
                .pool
                .get()
                .await
                .map_err(|e| MutationStoreError::Storage(e.to_string()))?;
            let tx = db
                .transaction()
                .await
                .map_err(|e| MutationStoreError::Storage(e.to_string()))?;
            let _ = tx
                .query_one(
                    "SELECT pg_advisory_xact_lock(hashtext('project_mutation'), hashtext($1))",
                    &[&input.project_ref],
                )
                .await
                .map_err(|e| MutationStoreError::Storage(e.to_string()))?;

            let existing = tx
                .query_opt(
                    "SELECT operation, resource_key, request_fingerprint, principal_type, principal_id, \
                            status, checkpoint, receipt, response_status, failure_code, fencing_epoch, \
                            COALESCE(lease_expires_at > clock_timestamp(), false) AS lease_active \
                     FROM project_mutations WHERE project_ref = $1 AND mutation_id = $2 FOR UPDATE",
                    &[&input.project_ref, &mutation_id],
                )
                .await
                .map_err(|e| MutationStoreError::Storage(e.to_string()))?;

            if let Some(row) = existing {
                let fp: String = row.get("request_fingerprint");
                let p_type: String = row.get("principal_type");
                let p_id: String = row.get("principal_id");
                let op: String = row.get("operation");
                let rk: Option<String> = row.get("resource_key");
                if fp != input.request_fingerprint
                    || p_type != input.principal.principal_type
                    || p_id != input.principal.id
                    || op != input.operation
                    || rk.as_deref() != Some(input.resource_key.as_str())
                {
                    return Err(MutationStoreError::IdentityConflict(input.mutation_id));
                }
                let status = MutationStatus::from_db(row.get::<_, &str>("status"))?;
                let lease_active: bool = row.get("lease_active");
                let record = MutationRecord {
                    project_ref: input.project_ref.clone(),
                    mutation_id: input.mutation_id.clone(),
                    operation: op,
                    resource_key: rk,
                    request_fingerprint: fp,
                    principal: MutationPrincipal {
                        principal_type: p_type,
                        id: p_id,
                    },
                    status,
                    checkpoint: row.get("checkpoint"),
                    receipt: row.get("receipt"),
                    response_status: row.get("response_status"),
                    failure_code: row.get("failure_code"),
                    fencing_epoch: row.get("fencing_epoch"),
                };
                if matches!(
                    status,
                    MutationStatus::Succeeded
                        | MutationStatus::FailedTerminal
                        | MutationStatus::OutcomeUnknown
                ) {
                    tx.commit()
                        .await
                        .map_err(|e| MutationStoreError::Storage(e.to_string()))?;
                    return Ok(BeginSagaOutcome::ReplayTerminal(record));
                }
                if status == MutationStatus::Running && lease_active {
                    return Err(MutationStoreError::ResourceBusy {
                        project_ref: input.project_ref,
                        blocking_id: input.mutation_id,
                        operation: record.operation,
                    });
                }
            } else {
                let blocker = tx
                    .query_opt(
                        "SELECT mutation_id, operation FROM project_mutations \
                         WHERE project_ref = $1 \
                           AND status IN ('pending', 'running', 'failed_retryable', 'outcome_unknown') \
                           AND (resource_key = $2 OR operation = 'project.release.apply') \
                         LIMIT 1 FOR UPDATE",
                        &[&input.project_ref, &input.resource_key],
                    )
                    .await
                    .map_err(|e| MutationStoreError::Storage(e.to_string()))?;
                if let Some(b) = blocker {
                    return Err(MutationStoreError::ResourceBusy {
                        project_ref: input.project_ref,
                        blocking_id: b.get::<_, Uuid>("mutation_id").to_string(),
                        operation: b.get("operation"),
                    });
                }
                tx.execute(
                    "INSERT INTO project_mutations (project_ref, mutation_id, operation, resource_key, \
                     request_fingerprint, principal_type, principal_id, checkpoint) \
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
                    &[
                        &input.project_ref,
                        &mutation_id,
                        &input.operation,
                        &input.resource_key,
                        &input.request_fingerprint,
                        &input.principal.principal_type,
                        &input.principal.id,
                        &input.initial_checkpoint,
                    ],
                )
                .await
                .map_err(|e| MutationStoreError::Storage(e.to_string()))?;
            }

            let lease_token_uuid = Uuid::new_v4();
            let lease_token = lease_token_uuid.to_string();
            let lease_secs = f64::from(input.lease_seconds);
            let claimed_row = tx
                .query_one(
                    "UPDATE project_mutations \
                     SET status = 'running', lease_owner = $3, lease_token = $4, \
                         lease_expires_at = clock_timestamp() + ($5 * INTERVAL '1 second'), \
                         recovery_not_before = COALESCE(recovery_not_before, clock_timestamp()), \
                         fencing_epoch = fencing_epoch + 1, completed_at = NULL, updated_at = clock_timestamp() \
                     WHERE project_ref = $1 AND mutation_id = $2 \
                     RETURNING resource_key, checkpoint, fencing_epoch",
                    &[
                        &input.project_ref,
                        &mutation_id,
                        &input.lease_owner,
                        &lease_token_uuid,
                        &lease_secs,
                    ],
                )
                .await
                .map_err(|e| MutationStoreError::Storage(e.to_string()))?;
            let epoch: i64 = claimed_row.get("fencing_epoch");
            let record = MutationRecord {
                project_ref: input.project_ref.clone(),
                mutation_id: input.mutation_id.clone(),
                operation: input.operation,
                resource_key: claimed_row.get("resource_key"),
                request_fingerprint: input.request_fingerprint,
                principal: input.principal,
                status: MutationStatus::Running,
                checkpoint: claimed_row.get("checkpoint"),
                receipt: None,
                response_status: None,
                failure_code: None,
                fencing_epoch: epoch,
            };
            tx.commit()
                .await
                .map_err(|e| MutationStoreError::Storage(e.to_string()))?;
            Ok(BeginSagaOutcome::Claimed {
                record,
                lease: FencedLease {
                    project_ref: input.project_ref,
                    mutation_id: input.mutation_id,
                    lease_token,
                    fencing_epoch: epoch,
                },
            })
        })
    }

    fn active_mutation_for_resource(
        &self,
        project_ref: String,
        resource_key: String,
    ) -> BoxFuture<'_, Result<Option<MutationRecord>, MutationStoreError>> {
        Box::pin(async move {
            let db = self
                .pool
                .get()
                .await
                .map_err(|e| MutationStoreError::Storage(e.to_string()))?;
            let row = db
                .query_opt(
                    "SELECT operation, resource_key, request_fingerprint, principal_type, principal_id, \
                            status, checkpoint, receipt, response_status, failure_code, fencing_epoch \
                     FROM project_mutations \
                     WHERE project_ref = $1 AND resource_key = $2 \
                       AND status IN ('pending', 'running', 'failed_retryable', 'outcome_unknown') \
                     LIMIT 1",
                    &[&project_ref, &resource_key],
                )
                .await
                .map_err(|e| MutationStoreError::Storage(e.to_string()))?;
            let Some(r) = row else {
                return Ok(None);
            };
            Ok(Some(MutationRecord {
                project_ref,
                mutation_id: String::new(),
                operation: r.get("operation"),
                resource_key: r.get("resource_key"),
                request_fingerprint: r.get("request_fingerprint"),
                principal: MutationPrincipal {
                    principal_type: r.get("principal_type"),
                    id: r.get("principal_id"),
                },
                status: MutationStatus::from_db(r.get::<_, &str>("status"))?,
                checkpoint: r.get("checkpoint"),
                receipt: r.get("receipt"),
                response_status: r.get("response_status"),
                failure_code: r.get("failure_code"),
                fencing_epoch: r.get("fencing_epoch"),
            }))
        })
    }

    fn claim_recoverable_operation(
        &self,
        operation: String,
        lease_owner: String,
        lease_seconds: u32,
        limit: usize,
    ) -> BoxFuture<'_, Result<Vec<(MutationRecord, FencedLease)>, MutationStoreError>> {
        Box::pin(async move {
            let mut db = self
                .pool
                .get()
                .await
                .map_err(|e| MutationStoreError::Storage(e.to_string()))?;
            let tx = db
                .transaction()
                .await
                .map_err(|e| MutationStoreError::Storage(e.to_string()))?;
            let lim = i64::try_from(limit).unwrap_or(16);
            let secs = f64::from(lease_seconds);
            let rows = tx
                .query(
                    "WITH candidates AS ( \
                       SELECT project_ref, mutation_id FROM project_mutations \
                       WHERE operation = $4 \
                         AND (status = 'failed_retryable' OR (status = 'running' AND lease_expires_at <= clock_timestamp())) \
                       ORDER BY updated_at ASC LIMIT $1 FOR UPDATE SKIP LOCKED \
                     ) \
                     UPDATE project_mutations AS m \
                     SET status = 'running', lease_owner = $2, lease_token = gen_random_uuid(), \
                         lease_expires_at = clock_timestamp() + ($3 * INTERVAL '1 second'), \
                         fencing_epoch = m.fencing_epoch + 1, updated_at = clock_timestamp() \
                     FROM candidates c \
                     WHERE m.project_ref = c.project_ref AND m.mutation_id = c.mutation_id \
                     RETURNING m.project_ref, m.mutation_id, m.operation, m.resource_key, \
                               m.request_fingerprint, m.principal_type, m.principal_id, \
                               m.checkpoint, m.fencing_epoch, m.lease_token",
                    &[&lim, &lease_owner, &secs, &operation],
                )
                .await
                .map_err(|e| MutationStoreError::Storage(e.to_string()))?;
            tx.commit()
                .await
                .map_err(|e| MutationStoreError::Storage(e.to_string()))?;
            let mut out = Vec::with_capacity(rows.len());
            for r in rows {
                let p_ref: String = r.get("project_ref");
                let m_id = r.get::<_, Uuid>("mutation_id").to_string();
                let epoch: i64 = r.get("fencing_epoch");
                let token = r.get::<_, Uuid>("lease_token").to_string();
                let record = MutationRecord {
                    project_ref: p_ref.clone(),
                    mutation_id: m_id.clone(),
                    operation: r.get("operation"),
                    resource_key: r.get("resource_key"),
                    request_fingerprint: r.get("request_fingerprint"),
                    principal: MutationPrincipal {
                        principal_type: r.get("principal_type"),
                        id: r.get("principal_id"),
                    },
                    status: MutationStatus::Running,
                    checkpoint: r.get("checkpoint"),
                    receipt: None,
                    response_status: None,
                    failure_code: None,
                    fencing_epoch: epoch,
                };
                out.push((
                    record,
                    FencedLease {
                        project_ref: p_ref,
                        mutation_id: m_id,
                        lease_token: token,
                        fencing_epoch: epoch,
                    },
                ));
            }
            Ok(out)
        })
    }
}
