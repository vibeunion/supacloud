//! Native Rust `project_mutations` fencing journal, HTTP blue-green zero-downtime
//! Application Runtime activation (`activate_configured_core`), observational recovery
//! (`reconcile`), verified retirement (`retire`), and historical release/runtime GC (`prune`).

use super::allocation::{
    allocate_runtime_ports, list_unretired_allocations_for_application, read_runtime_allocation,
    retire_runtime_allocation_record, AllocationErrorKind,
};
use super::evidence::*;
use super::routes::*;
use super::state::{
    decode_active_from_checkpoint, encode_active_for_checkpoint, inspect_migrations,
};
use super::*;
use crate::project_gateway::{
    gateway_reconcile, gateway_verify_application, gateway_verify_application_absent,
};
use supacloud_meta_db::AuthPrincipal;

const ACTIVATION_OPERATION: &str = "application.release.activate";
const ACTIVATION_LEASE_SECONDS: i64 = 3600;

#[derive(Debug, Clone)]
pub(super) struct MutationLease {
    pub(super) project_ref: String,
    pub(super) mutation_uuid: Uuid,
    pub(super) lease_token: Uuid,
    pub(super) fencing_epoch: i64,
}

#[derive(Debug, Clone)]
pub(super) struct StoredMutationRow {
    pub(super) operation: String,
    pub(super) resource_key: Option<String>,
    pub(super) request_fingerprint: String,
    pub(super) principal_type: String,
    pub(super) principal_id: String,
    pub(super) status: String,
    pub(super) checkpoint: Value,
    pub(super) receipt: Option<Value>,
    pub(super) response_status: Option<i32>,
    pub(super) failure_code: Option<String>,
}

pub(super) enum BeginMutationOutcome {
    Claimed {
        lease: MutationLease,
        row: StoredMutationRow,
    },
    Existing(StoredMutationRow),
}

pub(super) fn principal_pair(principal: &AuthPrincipal) -> (&'static str, String) {
    let p_type = match principal {
        AuthPrincipal::Master => "master",
        AuthPrincipal::Admin { .. } => "admin",
        AuthPrincipal::Project { .. } => "project",
    };
    (p_type, principal.principal_id().to_owned())
}

pub(super) async fn read_mutation_row(
    state: &ControlBffState,
    project_ref: &str,
    mutation_id: &str,
) -> Result<Option<StoredMutationRow>, Response> {
    let mutation_uuid = Uuid::parse_str(mutation_id).map_err(|_| {
        app_error(
            StatusCode::BAD_REQUEST,
            "APPLICATION_ACTIVATION_IDENTITY_INVALID",
            "Invalid mutation UUID",
        )
    })?;
    let client = meta_client(state).await?;
    let row = client
        .query_opt(
            "SELECT operation, resource_key,
                    request_fingerprint, principal_type, principal_id, status,
                    checkpoint, receipt, response_status, failure_code
             FROM project_mutations
             WHERE project_ref = $1 AND mutation_id = $2",
            &[&project_ref, &mutation_uuid],
        )
        .await
        .map_err(|err| {
            app_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "APPLICATION_MUTATION_UNAVAILABLE",
                format!("Mutation read failed: {err}"),
            )
        })?;
    Ok(row.map(|r| StoredMutationRow {
        operation: r.get(0),
        resource_key: r.get(1),
        request_fingerprint: r.get(2),
        principal_type: r.get(3),
        principal_id: r.get(4),
        status: r.get(5),
        checkpoint: r.get(6),
        receipt: r.get(7),
        response_status: r.get(8),
        failure_code: r.get(9),
    }))
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn begin_project_mutation(
    state: &ControlBffState,
    project_ref: &str,
    mutation_id: &str,
    operation: &str,
    resource_key: &str,
    request_fingerprint: &str,
    principal: &AuthPrincipal,
    lease_seconds: i64,
) -> Result<BeginMutationOutcome, Response> {
    let mutation_uuid = Uuid::parse_str(mutation_id).map_err(|_| {
        app_error(
            StatusCode::BAD_REQUEST,
            "APPLICATION_ACTIVATION_IDENTITY_INVALID",
            "Invalid mutation UUID",
        )
    })?;
    let (principal_type, principal_id) = principal_pair(principal);
    let lease_owner = format!("supacloud-control-bff:{operation}:{}", std::process::id());
    let lease_token = Uuid::new_v4();

    let mut client = meta_client(state).await?;
    let tx = client.transaction().await.map_err(|err| {
        app_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "APPLICATION_MUTATION_UNAVAILABLE",
            format!("Mutation transaction failed: {err}"),
        )
    })?;

    let lock_key = format!("project-mutation:{project_ref}:{resource_key}");
    tx.execute(
        "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
        &[&lock_key],
    )
    .await
    .map_err(|err| {
        app_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "APPLICATION_MUTATION_UNAVAILABLE",
            format!("Mutation advisory lock failed: {err}"),
        )
    })?;

    let existing = tx
        .query_opt(
            "SELECT operation, resource_key,
                    request_fingerprint, principal_type, principal_id, status,
                    checkpoint, receipt, response_status, failure_code,
                    fencing_epoch, (lease_expires_at IS NULL OR lease_expires_at <= clock_timestamp()) AS expired
             FROM project_mutations
             WHERE project_ref = $1 AND mutation_id = $2
             FOR UPDATE",
            &[&project_ref, &mutation_uuid],
        )
        .await
        .map_err(|err| {
            app_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "APPLICATION_MUTATION_UNAVAILABLE",
                format!("Mutation lookup failed: {err}"),
            )
        })?;

    if let Some(r) = existing {
        let row = StoredMutationRow {
            operation: r.get(0),
            resource_key: r.get(1),
            request_fingerprint: r.get(2),
            principal_type: r.get(3),
            principal_id: r.get(4),
            status: r.get(5),
            checkpoint: r.get(6),
            receipt: r.get(7),
            response_status: r.get(8),
            failure_code: r.get(9),
        };
        let prev_epoch: i64 = r.get(10);
        let expired: bool = r.get(11);

        if row.operation != operation
            || row.resource_key.as_deref() != Some(resource_key)
            || row.request_fingerprint != request_fingerprint
        {
            return Err(app_error(
                StatusCode::CONFLICT,
                "APPLICATION_ACTIVATION_CONFLICT",
                "Mutation ID already exists with different parameters",
            ));
        }

        if matches!(row.status.as_str(), "pending" | "failed_retryable")
            || (row.status == "running" && expired)
        {
            let next_epoch = prev_epoch + 1;
            tx.execute(
                "UPDATE project_mutations
                 SET status = 'running',
                     lease_owner = $3,
                     lease_token = $4,
                     lease_expires_at = clock_timestamp() + ($5::bigint * INTERVAL '1 second'),
                     fencing_epoch = $6,
                     updated_at = clock_timestamp()
                 WHERE project_ref = $1 AND mutation_id = $2",
                &[
                    &project_ref,
                    &mutation_uuid,
                    &lease_owner,
                    &lease_token,
                    &lease_seconds,
                    &next_epoch,
                ],
            )
            .await
            .map_err(|err| {
                app_error(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "APPLICATION_MUTATION_UNAVAILABLE",
                    format!("Mutation re-claim failed: {err}"),
                )
            })?;
            tx.commit().await.map_err(|err| {
                app_error(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "APPLICATION_MUTATION_UNAVAILABLE",
                    format!("Mutation re-claim commit failed: {err}"),
                )
            })?;
            let mut claimed_row = row;
            claimed_row.status = "running".to_owned();
            return Ok(BeginMutationOutcome::Claimed {
                lease: MutationLease {
                    project_ref: project_ref.to_owned(),
                    mutation_uuid,
                    lease_token,
                    fencing_epoch: next_epoch,
                },
                row: claimed_row,
            });
        }

        return Ok(BeginMutationOutcome::Existing(row));
    }

    // Check if another active mutation holds this resource_key
    let busy = tx
        .query_opt(
            "SELECT mutation_id::text
             FROM project_mutations
             WHERE project_ref = $1 AND resource_key = $2
               AND status IN ('pending', 'running', 'failed_retryable', 'outcome_unknown')
             LIMIT 1",
            &[&project_ref, &resource_key],
        )
        .await
        .map_err(|err| {
            app_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "APPLICATION_MUTATION_UNAVAILABLE",
                format!("Mutation resource check failed: {err}"),
            )
        })?;
    if busy.is_some() {
        return Err(app_error(
            StatusCode::CONFLICT,
            "APPLICATION_ACTIVATION_CONFLICT",
            "Another mutation is active or unresolved on this application environment",
        ));
    }

    let empty_cp = json!({});
    let epoch: i64 = 1;
    tx.execute(
        "INSERT INTO project_mutations
           (project_ref, mutation_id, operation, resource_key, request_fingerprint,
            principal_type, principal_id, status, checkpoint, lease_owner, lease_token,
            lease_expires_at, fencing_epoch)
         VALUES
           ($1, $2, $3, $4, $5,
            $6, $7, 'running', $8, $9, $10,
            clock_timestamp() + ($11::bigint * INTERVAL '1 second'), $12)",
        &[
            &project_ref,
            &mutation_uuid,
            &operation,
            &resource_key,
            &request_fingerprint,
            &principal_type,
            &principal_id,
            &empty_cp,
            &lease_owner,
            &lease_token,
            &lease_seconds,
            &epoch,
        ],
    )
    .await
    .map_err(|err| {
        app_error(
            StatusCode::CONFLICT,
            "APPLICATION_ACTIVATION_CONFLICT",
            format!("Mutation insert conflict: {err}"),
        )
    })?;
    tx.commit().await.map_err(|err| {
        app_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "APPLICATION_MUTATION_UNAVAILABLE",
            format!("Mutation begin commit failed: {err}"),
        )
    })?;

    Ok(BeginMutationOutcome::Claimed {
        lease: MutationLease {
            project_ref: project_ref.to_owned(),
            mutation_uuid,
            lease_token,
            fencing_epoch: epoch,
        },
        row: StoredMutationRow {
            operation: operation.to_owned(),
            resource_key: Some(resource_key.to_owned()),
            request_fingerprint: request_fingerprint.to_owned(),
            principal_type: principal_type.to_owned(),
            principal_id,
            status: "running".to_owned(),
            checkpoint: empty_cp,
            receipt: None,
            response_status: None,
            failure_code: None,
        },
    })
}

pub(super) async fn checkpoint_project_mutation(
    state: &ControlBffState,
    lease: &MutationLease,
    checkpoint: &Value,
    lease_seconds: i64,
) -> Result<(), Response> {
    let client = meta_client(state).await?;
    let updated = client
        .execute(
            "UPDATE project_mutations
             SET checkpoint = $5,
                 lease_expires_at = clock_timestamp() + ($6::bigint * INTERVAL '1 second'),
                 updated_at = clock_timestamp()
             WHERE project_ref = $1
               AND mutation_id = $2
               AND status = 'running'
               AND lease_token = $3
               AND fencing_epoch = $4
               AND lease_expires_at > clock_timestamp()",
            &[
                &lease.project_ref,
                &lease.mutation_uuid,
                &lease.lease_token,
                &lease.fencing_epoch,
                checkpoint,
                &lease_seconds,
            ],
        )
        .await
        .map_err(|err| {
            app_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "APPLICATION_ACTIVATION_OUTCOME_UNKNOWN",
                format!("Mutation checkpoint failed: {err}"),
            )
        })?;
    if updated != 1 {
        return Err(app_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "APPLICATION_ACTIVATION_OUTCOME_UNKNOWN",
            "Mutation lease lost while recording checkpoint",
        ));
    }
    Ok(())
}

pub(super) async fn complete_project_mutation_success(
    state: &ControlBffState,
    lease: &MutationLease,
    receipt: &Value,
    response_status: i32,
) -> Result<(), Response> {
    let client = meta_client(state).await?;
    let updated = client
        .execute(
            "UPDATE project_mutations
             SET status = 'succeeded',
                 receipt = $5,
                 response_status = $6,
                 failure_code = NULL,
                 lease_owner = NULL,
                 lease_token = NULL,
                 lease_expires_at = NULL,
                 completed_at = clock_timestamp(),
                 updated_at = clock_timestamp()
             WHERE project_ref = $1
               AND mutation_id = $2
               AND status = 'running'
               AND lease_token = $3
               AND fencing_epoch = $4",
            &[
                &lease.project_ref,
                &lease.mutation_uuid,
                &lease.lease_token,
                &lease.fencing_epoch,
                receipt,
                &response_status,
            ],
        )
        .await
        .map_err(|err| {
            app_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "APPLICATION_ACTIVATION_OUTCOME_UNKNOWN",
                format!("Mutation completion failed: {err}"),
            )
        })?;
    if updated != 1 {
        return Err(app_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "APPLICATION_ACTIVATION_OUTCOME_UNKNOWN",
            "Mutation lease lost before completing success",
        ));
    }
    Ok(())
}

pub(super) async fn complete_project_mutation_failure(
    state: &ControlBffState,
    lease: &MutationLease,
    side_effects_started: bool,
    terminal_without_effects: bool,
    failure_code: &str,
    response_status: i32,
) {
    let Ok(client) = meta_client(state).await else {
        return;
    };
    let next_status = if side_effects_started {
        "outcome_unknown"
    } else if terminal_without_effects {
        "failed_terminal"
    } else {
        "failed_retryable"
    };
    let clean_code: String = failure_code
        .chars()
        .filter(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || *c == '_')
        .take(64)
        .collect();
    let code_opt = if clean_code.is_empty() || !clean_code.as_bytes()[0].is_ascii_uppercase() {
        Some("APPLICATION_MUTATION_FAILED".to_owned())
    } else {
        Some(clean_code)
    };
    let _ = client
        .execute(
            "UPDATE project_mutations
             SET status = $5,
                 failure_code = $6,
                 response_status = $7,
                 lease_owner = NULL,
                 lease_token = NULL,
                 lease_expires_at = NULL,
                 completed_at = CASE WHEN $5 = 'failed_terminal' THEN clock_timestamp() ELSE completed_at END,
                 updated_at = clock_timestamp()
             WHERE project_ref = $1
               AND mutation_id = $2
               AND lease_token = $3
               AND fencing_epoch = $4",
            &[
                &lease.project_ref,
                &lease.mutation_uuid,
                &lease.lease_token,
                &lease.fencing_epoch,
                &next_status,
                &code_opt,
                &response_status,
            ],
        )
        .await;
}

fn activation_failure_response(
    project_ref: &str,
    application_id: &str,
    environment_id: &str,
    activation_id: &str,
    status: StatusCode,
    code: &str,
    error_message: &str,
) -> Response {
    (
        status,
        Json(json!({
            "project_ref": project_ref,
            "application_id": application_id,
            "environment_id": environment_id,
            "activation_id": activation_id,
            "code": code,
            "error": error_message,
            "message": error_message,
        })),
    )
        .into_response()
}

fn activation_result_value(
    project_ref: &str,
    application_id: &str,
    environment_id: &str,
    release_id: &str,
    activation_id: &str,
    replayed: bool,
) -> Value {
    json!({
        "project_ref": project_ref,
        "application_id": application_id,
        "environment_id": environment_id,
        "release_id": release_id,
        "activation_id": activation_id,
        "replayed": replayed,
    })
}

fn recovery_fingerprint(desired: &Value) -> String {
    stable_sha256(&json!({
        "schema": "supacloud.application-activation-recovery.v1",
        "desired": desired,
    }))
}

fn has_valid_activation_success_receipt(
    row: &StoredMutationRow,
    desired: &Value,
    expected_result_false: &Value,
) -> bool {
    if row.status != "succeeded" || row.response_status != Some(200) {
        return false;
    }
    let Some(ref receipt) = row.receipt else {
        return false;
    };
    if canonical_json(receipt) == canonical_json(expected_result_false) {
        return true;
    }
    let Some(rec_obj) = receipt.get("reconciliation").and_then(Value::as_object) else {
        return false;
    };
    let Some(observed_at) = rec_obj.get("observed_at").and_then(Value::as_str) else {
        return false;
    };
    if !is_iso_millis_date(observed_at) {
        return false;
    }
    let expected_recovery = json!({
        "reconciliation": {
            "source": "project.release.authority",
            "observed_at": observed_at,
            "evidence_code": "RELEASE_AUTHORITY_CONFIRMED",
            "evidence_fingerprint": recovery_fingerprint(desired),
            "target_status": "succeeded",
        }
    });
    canonical_json(receipt) == canonical_json(&expected_recovery)
}

async fn verify_desired_live(
    state: &ControlBffState,
    project_ref: &str,
    application_id: &str,
    environment_id: &str,
    desired: &Value,
    wait_ms: u64,
) -> Result<(), (StatusCode, &'static str, String)> {
    let current = read_active_record(state, project_ref, application_id, environment_id)
        .await
        .map_err(|_| {
            (
                StatusCode::SERVICE_UNAVAILABLE,
                "APPLICATION_ACTIVATION_OUTCOME_UNKNOWN",
                "Failed to read active application authority".to_owned(),
            )
        })?;
    let Some(current_val) = current else {
        return Err((
            StatusCode::SERVICE_UNAVAILABLE,
            "APPLICATION_ACTIVATION_OUTCOME_UNKNOWN",
            "Active application authority is absent".to_owned(),
        ));
    };
    if canonical_json(&current_val) != canonical_json(desired) {
        return Err((
            StatusCode::SERVICE_UNAVAILABLE,
            "APPLICATION_ACTIVATION_OUTCOME_UNKNOWN",
            "Active application authority readback mismatch".to_owned(),
        ));
    }
    let runtime = desired.get("runtime").cloned().unwrap_or(Value::Null);
    opsd_rpc(
        state,
        "application.readiness_require_ready",
        json!({ "input": runtime, "waitMs": wait_ms }),
    )
    .await
    .map_err(|_| {
        (
            StatusCode::SERVICE_UNAVAILABLE,
            "APPLICATION_ACTIVATION_OUTCOME_UNKNOWN",
            "Activated application runtime failed readiness check".to_owned(),
        )
    })?;
    gateway_verify_application(state, desired)
        .await
        .map_err(|(_, msg)| {
            (
                StatusCode::SERVICE_UNAVAILABLE,
                "APPLICATION_ACTIVATION_OUTCOME_UNKNOWN",
                format!("Gateway application verification failed: {msg}"),
            )
        })?;
    let after = read_active_record(state, project_ref, application_id, environment_id)
        .await
        .map_err(|_| {
            (
                StatusCode::SERVICE_UNAVAILABLE,
                "APPLICATION_ACTIVATION_OUTCOME_UNKNOWN",
                "Failed to re-read active application authority".to_owned(),
            )
        })?;
    if after
        .as_ref()
        .is_none_or(|v| canonical_json(v) != canonical_json(desired))
    {
        return Err((
            StatusCode::SERVICE_UNAVAILABLE,
            "APPLICATION_ACTIVATION_OUTCOME_UNKNOWN",
            "Active application authority changed during verification".to_owned(),
        ));
    }
    Ok(())
}

mod activate;
mod handlers;

pub(super) use activate::activate_configured_core;
pub(super) use handlers::{
    activate_handler, prune_releases_handler, reconcile_activation_handler,
    retire_activation_handler,
};
