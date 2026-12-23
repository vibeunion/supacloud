//! Native Rust `project_mutations` fencing journal, HTTP blue-green zero-downtime
//! Application Runtime activation (`activate_configured_core`), observational recovery
//! (`reconcile`), verified retirement (`retire`), and historical release/runtime GC (`prune`).

use super::allocation::{
    allocate_runtime_ports, list_unretired_allocations_for_application, read_runtime_allocation,
    retire_runtime_allocation_record, AllocationErrorKind,
};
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

/// Core blue-green activation saga shared by `POST .../activations` and `POST .../deploy`.
#[allow(clippy::too_many_arguments)]
pub(super) async fn activate_configured_core(
    state: &ControlBffState,
    project_ref: &str,
    application_id: &str,
    environment_id: &str,
    activation_id: &str,
    release_id: &str,
    configuration_id: &str,
    expected_activation_id: Option<&str>,
    principal: &AuthPrincipal,
) -> Result<Value, Response> {
    let err_out = |status: StatusCode, code: &str, msg: &str| {
        activation_failure_response(
            project_ref,
            application_id,
            environment_id,
            activation_id,
            status,
            code,
            msg,
        )
    };

    if let Some(exp) = expected_activation_id {
        if !valid_uuid_v4(exp) || exp == activation_id {
            return Err(err_out(
                StatusCode::CONFLICT,
                "APPLICATION_ACTIVATION_CONFLICT",
                "Invalid expected_activation_id",
            ));
        }
    }

    let release = opsd_rpc(
        state,
        "application.read_release",
        json!({
            "projectRef": project_ref,
            "applicationId": application_id,
            "releaseId": release_id,
        }),
    )
    .await?;

    let resolved_cfg = resolve_configuration(
        state,
        project_ref,
        application_id,
        environment_id,
        configuration_id,
        &release,
    )
    .await?;

    let allocation = allocate_runtime_ports(
        state,
        project_ref,
        activation_id,
        environment_id,
        configuration_id,
        &resolved_cfg.bun_version,
        &release,
    )
    .await
    .map_err(|alloc_err| match alloc_err.kind {
        AllocationErrorKind::Conflict => err_out(
            StatusCode::CONFLICT,
            "APPLICATION_ACTIVATION_CONFLICT",
            &alloc_err.message,
        ),
        AllocationErrorKind::Invalid => alloc_err.into_response(),
        AllocationErrorKind::Unavailable => err_out(
            StatusCode::SERVICE_UNAVAILABLE,
            "APPLICATION_ACTIVATION_OUTCOME_UNKNOWN",
            &alloc_err.message,
        ),
    })?;

    if allocation.configuration_id != configuration_id {
        return Err(err_out(
            StatusCode::CONFLICT,
            "APPLICATION_ACTIVATION_CONFLICT",
            "Activation port allocation configuration mismatch",
        ));
    }

    let runtime_plan = opsd_rpc(
        state,
        "application.runtime_plan",
        json!({ "input": allocation.runtime }),
    )
    .await?;
    let resolved_bun = runtime_plan
        .get("bunVersion")
        .and_then(Value::as_str)
        .unwrap_or(&resolved_cfg.bun_version);

    let mut runtime = allocation.runtime.clone();
    if let Some(rt_obj) = runtime.as_object_mut() {
        rt_obj.insert("bunVersion".to_owned(), json!(resolved_bun));
    }
    let env_val = Value::Object(resolved_cfg.environment.clone());
    let hosts_val = Value::Object(resolved_cfg.hosts.clone());
    let desired = json!({
        "schema": "supacloud.application-active.v1",
        "runtime": runtime,
        "configurationDigest": stable_sha256(&env_val),
        "configurationId": configuration_id,
        "hosts": hosts_val,
    });
    let encoded_desired = encode_active_for_checkpoint(&desired).ok_or_else(|| {
        err_out(
            StatusCode::INTERNAL_SERVER_ERROR,
            "APPLICATION_ACTIVATION_OUTCOME_UNKNOWN",
            "Failed to encode activation checkpoint",
        )
    })?;

    let req_fingerprint = stable_sha256(&json!({
        "desired": desired,
        "expectedActivationId": expected_activation_id,
    }));
    let resource_key = application_resource_key(application_id, environment_id);
    let result_false = activation_result_value(
        project_ref,
        application_id,
        environment_id,
        release_id,
        activation_id,
        false,
    );

    let begun = begin_project_mutation(
        state,
        project_ref,
        activation_id,
        ACTIVATION_OPERATION,
        &resource_key,
        &req_fingerprint,
        principal,
        ACTIVATION_LEASE_SECONDS,
    )
    .await?;

    let (lease, initial_row) = match begun {
        BeginMutationOutcome::Existing(row) => {
            if !has_valid_activation_success_receipt(&row, &desired, &result_false) {
                return Err(err_out(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "APPLICATION_ACTIVATION_RECONCILIATION_REQUIRED",
                    "Application activation outcome requires observation",
                ));
            }
            verify_desired_live(
                state,
                project_ref,
                application_id,
                environment_id,
                &desired,
                resolved_cfg.startup_timeout_ms,
            )
            .await
            .map_err(|(st, code, msg)| err_out(st, code, &msg))?;
            return Ok(activation_result_value(
                project_ref,
                application_id,
                environment_id,
                release_id,
                activation_id,
                true,
            ));
        }
        BeginMutationOutcome::Claimed { lease, row } => (lease, row),
    };

    // Determine initial checkpoint (`prepared` vs interrupted)
    let previous: Option<Value>;
    if initial_row
        .checkpoint
        .as_object()
        .is_some_and(|m| !m.is_empty())
    {
        let cp_phase = initial_row
            .checkpoint
            .get("phase")
            .and_then(Value::as_str)
            .unwrap_or("");
        if cp_phase != "prepared" {
            complete_project_mutation_failure(
                state,
                &lease,
                true,
                false,
                "APPLICATION_ACTIVATION_RECONCILIATION_REQUIRED",
                503,
            )
            .await;
            return Err(err_out(
                StatusCode::SERVICE_UNAVAILABLE,
                "APPLICATION_ACTIVATION_RECONCILIATION_REQUIRED",
                "Application activation outcome requires observation",
            ));
        }
        previous = match initial_row.checkpoint.get("previous") {
            None | Some(Value::Null) => None,
            Some(enc_prev) => Some(
                decode_active_from_checkpoint(
                    enc_prev,
                    project_ref,
                    application_id,
                    environment_id,
                )
                .ok_or_else(|| {
                    err_out(
                        StatusCode::SERVICE_UNAVAILABLE,
                        "APPLICATION_ACTIVATION_OUTCOME_UNKNOWN",
                        "Stored previous checkpoint record is invalid",
                    )
                })?,
            ),
        };
    } else {
        let active_now =
            match read_active_record(state, project_ref, application_id, environment_id).await {
                Ok(v) => v,
                Err(_) => {
                    complete_project_mutation_failure(
                        state,
                        &lease,
                        false,
                        false,
                        "APPLICATION_ACTIVE_READ_FAILED",
                        503,
                    )
                    .await;
                    return Err(err_out(
                        StatusCode::SERVICE_UNAVAILABLE,
                        "APPLICATION_ACTIVATION_OUTCOME_UNKNOWN",
                        "Failed to read current active record",
                    ));
                }
            };
        let active_now_id = active_now
            .as_ref()
            .and_then(|v| v.pointer("/runtime/activationId"))
            .and_then(Value::as_str);
        if active_now_id != expected_activation_id {
            complete_project_mutation_failure(
                state,
                &lease,
                false,
                true,
                "APPLICATION_ACTIVATION_REVISION_CONFLICT",
                409,
            )
            .await;
            return Err(err_out(
                StatusCode::CONFLICT,
                "APPLICATION_ACTIVATION_CONFLICT",
                "Application activation CAS revision conflict",
            ));
        }
        previous = active_now;
        let cp_prepared = json!({
            "schema": "supacloud.application-activation.v1",
            "phase": "prepared",
            "desired": encoded_desired,
            "previous": previous.as_ref().and_then(encode_active_for_checkpoint).unwrap_or(Value::Null),
        });
        checkpoint_project_mutation(state, &lease, &cp_prepared, ACTIVATION_LEASE_SECONDS).await?;
    }

    let encoded_previous = previous
        .as_ref()
        .and_then(encode_active_for_checkpoint)
        .unwrap_or(Value::Null);

    // Re-verify active CAS, port disjointness, migrations, compatibility verifier, runtime files & systemd install
    let active_recheck = read_active_record(state, project_ref, application_id, environment_id)
        .await
        .unwrap_or(None);
    if canonical_json(&active_recheck.unwrap_or(Value::Null))
        != canonical_json(&previous.clone().unwrap_or(Value::Null))
    {
        complete_project_mutation_failure(
            state,
            &lease,
            false,
            true,
            "APPLICATION_ACTIVATION_REVISION_CONFLICT",
            409,
        )
        .await;
        return Err(err_out(
            StatusCode::CONFLICT,
            "APPLICATION_ACTIVATION_CONFLICT",
            "Active record changed before transition started",
        ));
    }

    if let Some(ref prev) = previous {
        let prev_ports: BTreeSet<u64> = prev
            .pointer("/runtime/ports")
            .and_then(Value::as_object)
            .map(|m| m.values().filter_map(Value::as_u64).collect())
            .unwrap_or_default();
        let next_ports_overlap = runtime
            .get("ports")
            .and_then(Value::as_object)
            .is_some_and(|m| {
                m.values()
                    .filter_map(Value::as_u64)
                    .any(|p| prev_ports.contains(&p))
            });
        if next_ports_overlap {
            complete_project_mutation_failure(
                state,
                &lease,
                false,
                true,
                "APPLICATION_DEPLOYMENT_PORT_CONFLICT",
                409,
            )
            .await;
            return Err(err_out(
                StatusCode::CONFLICT,
                "APPLICATION_ACTIVATION_CONFLICT",
                "Candidate runtime ports overlap with active runtime ports",
            ));
        }
    }

    let mig_report = match inspect_migrations(state, project_ref, application_id, release_id).await
    {
        Ok(m) => m,
        Err(_) => {
            complete_project_mutation_failure(
                state,
                &lease,
                false,
                false,
                "APPLICATION_MIGRATION_UNVERIFIED",
                503,
            )
            .await;
            return Err(err_out(
                StatusCode::SERVICE_UNAVAILABLE,
                "APPLICATION_ACTIVATION_OUTCOME_UNKNOWN",
                "Failed to verify project migration ledger",
            ));
        }
    };
    if mig_report
        .get("project_migrations_applied")
        .and_then(Value::as_bool)
        != Some(true)
    {
        complete_project_mutation_failure(
            state,
            &lease,
            false,
            true,
            "APPLICATION_MIGRATIONS_NOT_APPLIED",
            409,
        )
        .await;
        return Err(err_out(
            StatusCode::CONFLICT,
            "APPLICATION_ACTIVATION_CONFLICT",
            "Release declares unapplied project migrations",
        ));
    }

    if opsd_rpc(
        state,
        "application.verify_compatibility",
        json!({
            "input": {
                "runtime": runtime,
                "previous": previous.clone().unwrap_or(Value::Null),
                "environment": env_val,
                "migrations": mig_report,
            }
        }),
    )
    .await
    .is_err()
    {
        complete_project_mutation_failure(
            state,
            &lease,
            false,
            true,
            "APPLICATION_COMPATIBILITY_NOT_VERIFIED",
            409,
        )
        .await;
        return Err(err_out(
            StatusCode::CONFLICT,
            "APPLICATION_COMPATIBILITY_NOT_VERIFIED",
            "Operator compatibility verifier rejected candidate activation",
        ));
    }

    if opsd_rpc(
        state,
        "application.prepare_runtime_files",
        json!({
            "input": runtime,
            "environment": env_val,
        }),
    )
    .await
    .is_err()
        || opsd_rpc(
            state,
            "application.systemd_install",
            json!({ "input": runtime }),
        )
        .await
        .is_err()
    {
        complete_project_mutation_failure(
            state,
            &lease,
            false,
            false,
            "APPLICATION_RUNTIME_PREPARE_FAILED",
            503,
        )
        .await;
        return Err(err_out(
            StatusCode::SERVICE_UNAVAILABLE,
            "APPLICATION_ACTIVATION_OUTCOME_UNKNOWN",
            "Failed to prepare runtime files or install systemd units",
        ));
    }

    // Phase: transitioning -> started -> healthy
    let has_worker_targets = release
        .get("targets")
        .and_then(Value::as_array)
        .is_some_and(|arr| {
            arr.iter()
                .any(|t| t.get("kind").and_then(Value::as_str) == Some("worker"))
        });

    checkpoint_project_mutation(
        state,
        &lease,
        &json!({
            "schema": "supacloud.application-activation.v1",
            "phase": "transitioning",
            "desired": encoded_desired,
            "previous": encoded_previous,
        }),
        ACTIVATION_LEASE_SECONDS,
    )
    .await?;

    // If worker targets exist, stop previous first to prevent duplicate queue consumption;
    // for HTTP-only applications, blue-green pre-warm candidate on its disjoint port BEFORE touching traffic or previous!
    if has_worker_targets {
        if let Some(ref prev) = previous {
            if let Some(prev_rt) = prev.get("runtime") {
                if opsd_rpc(
                    state,
                    "application.systemd_stop",
                    json!({ "input": prev_rt }),
                )
                .await
                .is_err()
                {
                    complete_project_mutation_failure(
                        state,
                        &lease,
                        true,
                        false,
                        "APPLICATION_PREVIOUS_STOP_FAILED",
                        503,
                    )
                    .await;
                    return Err(err_out(
                        StatusCode::SERVICE_UNAVAILABLE,
                        "APPLICATION_ACTIVATION_OUTCOME_UNKNOWN",
                        "Failed to stop previous worker runtime",
                    ));
                }
            }
        }
    }

    if opsd_rpc(
        state,
        "application.systemd_start",
        json!({ "input": runtime }),
    )
    .await
    .is_err()
    {
        complete_project_mutation_failure(
            state,
            &lease,
            true,
            false,
            "APPLICATION_START_FAILED",
            503,
        )
        .await;
        return Err(err_out(
            StatusCode::SERVICE_UNAVAILABLE,
            "APPLICATION_ACTIVATION_OUTCOME_UNKNOWN",
            "Failed to start candidate application systemd units",
        ));
    }

    checkpoint_project_mutation(
        state,
        &lease,
        &json!({
            "schema": "supacloud.application-activation.v1",
            "phase": "started",
            "desired": encoded_desired,
            "previous": encoded_previous,
        }),
        ACTIVATION_LEASE_SECONDS,
    )
    .await?;

    if opsd_rpc(
        state,
        "application.readiness_require_ready",
        json!({
            "input": runtime,
            "waitMs": resolved_cfg.startup_timeout_ms,
        }),
    )
    .await
    .is_err()
    {
        if !has_worker_targets {
            // Candidate never received traffic (`active.json` untouched); stop failed candidate cleanly!
            let _ = opsd_rpc(
                state,
                "application.systemd_stop",
                json!({ "input": runtime }),
            )
            .await;
        }
        complete_project_mutation_failure(
            state,
            &lease,
            true,
            false,
            "APPLICATION_DEPLOYMENT_NOT_READY",
            503,
        )
        .await;
        return Err(err_out(
            StatusCode::SERVICE_UNAVAILABLE,
            "APPLICATION_ACTIVATION_OUTCOME_UNKNOWN",
            "Candidate application runtime did not become ready within timeout",
        ));
    }

    checkpoint_project_mutation(
        state,
        &lease,
        &json!({
            "schema": "supacloud.application-activation.v1",
            "phase": "healthy",
            "desired": encoded_desired,
            "previous": encoded_previous,
        }),
        ACTIVATION_LEASE_SECONDS,
    )
    .await?;

    // Write `active.json` authority (Pingap truth-source reads `active.json`), then reconcile & verify Pingap!
    if opsd_rpc(
        state,
        "application.active_write",
        json!({
            "record": desired,
            "expectedActivationId": expected_activation_id,
        }),
    )
    .await
    .is_err()
    {
        if !has_worker_targets {
            let _ = opsd_rpc(
                state,
                "application.systemd_stop",
                json!({ "input": runtime }),
            )
            .await;
        }
        complete_project_mutation_failure(
            state,
            &lease,
            true,
            false,
            "APPLICATION_ACTIVE_WRITE_FAILED",
            503,
        )
        .await;
        return Err(err_out(
            StatusCode::SERVICE_UNAVAILABLE,
            "APPLICATION_ACTIVATION_OUTCOME_UNKNOWN",
            "Failed to commit active.json authority",
        ));
    }

    if let Err((gw_status, gw_msg)) = gateway_reconcile(state, project_ref).await {
        // If Pingap deterministically rejected the route config (4xx), roll back active.json to previous if available!
        if gw_status.is_client_error() {
            if let Some(ref prev) = previous {
                let _ = opsd_rpc(
                    state,
                    "application.active_write",
                    json!({
                        "record": prev,
                        "expectedActivationId": activation_id,
                    }),
                )
                .await;
                let _ = gateway_reconcile(state, project_ref).await;
            }
        }
        complete_project_mutation_failure(
            state,
            &lease,
            true,
            false,
            "APPLICATION_GATEWAY_RECONCILE_FAILED",
            503,
        )
        .await;
        return Err(err_out(
            StatusCode::SERVICE_UNAVAILABLE,
            "APPLICATION_ACTIVATION_OUTCOME_UNKNOWN",
            &format!("Gateway reconcile failed: {gw_msg}"),
        ));
    }

    if let Err((_, verify_msg)) = gateway_verify_application(state, &desired).await {
        complete_project_mutation_failure(
            state,
            &lease,
            true,
            false,
            "APPLICATION_GATEWAY_VERIFY_FAILED",
            503,
        )
        .await;
        return Err(err_out(
            StatusCode::SERVICE_UNAVAILABLE,
            "APPLICATION_ACTIVATION_OUTCOME_UNKNOWN",
            &format!("Gateway verification failed: {verify_msg}"),
        ));
    }

    checkpoint_project_mutation(
        state,
        &lease,
        &json!({
            "schema": "supacloud.application-activation.v1",
            "phase": "routed",
            "desired": encoded_desired,
            "previous": encoded_previous,
        }),
        ACTIVATION_LEASE_SECONDS,
    )
    .await?;

    let _ = opsd_rpc(
        state,
        "application.active_confirm",
        json!({ "record": desired }),
    )
    .await;

    // Enable new systemd units for boot persistence and disable previous units;
    // then stop previous HTTP units now that Pingap has atomically cut over live traffic!
    let prev_runtime_val = previous
        .as_ref()
        .and_then(|p| p.get("runtime"))
        .cloned()
        .unwrap_or(Value::Null);
    let _ = opsd_rpc(
        state,
        "application.systemd_enable",
        json!({
            "input": runtime,
            "previous": prev_runtime_val,
        }),
    )
    .await;

    if !has_worker_targets {
        if let Some(ref prev) = previous {
            if let Some(prev_rt) = prev.get("runtime") {
                let _ = opsd_rpc(
                    state,
                    "application.systemd_stop",
                    json!({ "input": prev_rt }),
                )
                .await;
            }
        }
    }

    verify_desired_live(
        state,
        project_ref,
        application_id,
        environment_id,
        &desired,
        resolved_cfg.startup_timeout_ms,
    )
    .await
    .map_err(|(st, code, msg)| err_out(st, code, &msg))?;

    checkpoint_project_mutation(
        state,
        &lease,
        &json!({
            "schema": "supacloud.application-activation.v1",
            "phase": "committed",
            "desired": encoded_desired,
            "previous": encoded_previous,
        }),
        ACTIVATION_LEASE_SECONDS,
    )
    .await?;

    complete_project_mutation_success(state, &lease, &result_false, 200).await?;
    Ok(result_false)
}

pub(super) async fn activate_handler(
    state: &ControlBffState,
    project_ref: String,
    application_id: String,
    environment_id: String,
    principal: AuthPrincipal,
    body: Bytes,
) -> Response {
    if let Err(resp) = validate_environment_scope(&project_ref, &application_id, &environment_id) {
        return resp;
    }
    let payload: Value = match serde_json::from_slice(&body) {
        Ok(v @ Value::Object(_)) => v,
        _ => return invalid_application_request(),
    };
    let Some(obj) = payload.as_object() else {
        return invalid_application_request();
    };
    if !closed_keys(
        obj,
        &[
            "activation_id",
            "release_id",
            "configuration_id",
            "expected_activation_id",
        ],
    ) {
        return invalid_application_request();
    }
    let Some(activation_id) = obj
        .get("activation_id")
        .and_then(Value::as_str)
        .filter(|s| valid_uuid_v4(s))
    else {
        return invalid_application_request();
    };
    let Some(release_id) = obj
        .get("release_id")
        .and_then(Value::as_str)
        .filter(|s| valid_sha256(s))
    else {
        return invalid_application_request();
    };
    let Some(configuration_id) = obj
        .get("configuration_id")
        .and_then(Value::as_str)
        .filter(|s| valid_uuid_v4(s))
    else {
        return invalid_application_request();
    };
    let expected_activation_id = match obj.get("expected_activation_id") {
        Some(Value::Null) => None,
        Some(Value::String(s)) if valid_uuid_v4(s) => Some(s.as_str()),
        _ => return invalid_application_request(),
    };

    match activate_configured_core(
        state,
        &project_ref,
        &application_id,
        &environment_id,
        activation_id,
        release_id,
        configuration_id,
        expected_activation_id,
        &principal,
    )
    .await
    {
        Ok(result) => Json(result).into_response(),
        Err(resp) => resp,
    }
}

pub(super) async fn reconcile_activation_handler(
    state: &ControlBffState,
    project_ref: String,
    application_id: String,
    environment_id: String,
    activation_id: String,
    principal: AuthPrincipal,
    body: Bytes,
) -> Response {
    if let Err(resp) = validate_environment_scope(&project_ref, &application_id, &environment_id) {
        return resp;
    }
    if !valid_uuid_v4(&activation_id) {
        return invalid_application_request();
    }
    if !body.is_empty() {
        let Ok(Value::Object(map)) = serde_json::from_slice::<Value>(&body) else {
            return invalid_application_request();
        };
        if !map.is_empty() {
            return invalid_application_request();
        }
    }

    let err_out = |status: StatusCode, code: &str, msg: &str| {
        activation_failure_response(
            &project_ref,
            &application_id,
            &environment_id,
            &activation_id,
            status,
            code,
            msg,
        )
    };

    let mut row = match read_mutation_row(state, &project_ref, &activation_id).await {
        Ok(Some(r)) => r,
        Ok(None) => {
            return err_out(
                StatusCode::CONFLICT,
                "APPLICATION_ACTIVATION_CONFLICT",
                "Activation mutation journal not found",
            )
        }
        Err(resp) => return resp,
    };

    let (p_type, p_id) = principal_pair(&principal);
    if row.operation != ACTIVATION_OPERATION
        || row.principal_type != p_type
        || row.principal_id != p_id
    {
        return err_out(
            StatusCode::CONFLICT,
            "APPLICATION_ACTIVATION_CONFLICT",
            "Activation recovery identity mismatch",
        );
    }

    let Some(desired) = row.checkpoint.get("desired").and_then(|d| {
        decode_active_from_checkpoint(d, &project_ref, &application_id, &environment_id)
    }) else {
        return err_out(
            StatusCode::SERVICE_UNAVAILABLE,
            "APPLICATION_ACTIVATION_RECONCILIATION_REQUIRED",
            "Activation checkpoint desired record is invalid",
        );
    };
    let previous = match row.checkpoint.get("previous") {
        None | Some(Value::Null) => None,
        Some(p) => {
            match decode_active_from_checkpoint(p, &project_ref, &application_id, &environment_id) {
                Some(decoded) => Some(decoded),
                None => {
                    return err_out(
                        StatusCode::SERVICE_UNAVAILABLE,
                        "APPLICATION_ACTIVATION_RECONCILIATION_REQUIRED",
                        "Activation checkpoint previous record is invalid",
                    )
                }
            }
        }
    };
    let prev_act_id = previous
        .as_ref()
        .and_then(|p| p.pointer("/runtime/activationId"))
        .and_then(Value::as_str);
    let expected_fp = stable_sha256(&json!({
        "desired": desired,
        "expectedActivationId": prev_act_id,
    }));
    let phase = row
        .checkpoint
        .get("phase")
        .and_then(Value::as_str)
        .unwrap_or("");
    if row.request_fingerprint != expected_fp
        || desired
            .pointer("/runtime/activationId")
            .and_then(Value::as_str)
            != Some(activation_id.as_str())
    {
        return err_out(
            StatusCode::SERVICE_UNAVAILABLE,
            "APPLICATION_ACTIVATION_OUTCOME_UNKNOWN",
            "Activation checkpoint fingerprint mismatch",
        );
    }
    if !matches!(phase, "routed" | "committed") {
        return err_out(
            StatusCode::SERVICE_UNAVAILABLE,
            "APPLICATION_ACTIVATION_RECONCILIATION_REQUIRED",
            "Activation did not reach routed/committed phase",
        );
    }

    if row.status == "running" {
        // Fence out an expired running owner into outcome_unknown without replaying side effects
        let rk = application_resource_key(&application_id, &environment_id);
        if let Ok(BeginMutationOutcome::Claimed { lease, .. }) = begin_project_mutation(
            state,
            &project_ref,
            &activation_id,
            ACTIVATION_OPERATION,
            &rk,
            &row.request_fingerprint,
            &principal,
            60,
        )
        .await
        {
            complete_project_mutation_failure(
                state,
                &lease,
                true,
                false,
                "APPLICATION_ACTIVATION_RECOVERY_FENCED",
                503,
            )
            .await;
        }
        row = match read_mutation_row(state, &project_ref, &activation_id).await {
            Ok(Some(r)) => r,
            _ => {
                return err_out(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "APPLICATION_ACTIVATION_OUTCOME_UNKNOWN",
                    "Failed to reload fenced mutation row",
                )
            }
        };
    }

    let release_id = desired
        .pointer("/runtime/release/release_id")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let result_false = activation_result_value(
        &project_ref,
        &application_id,
        &environment_id,
        &release_id,
        &activation_id,
        false,
    );

    if row.status == "succeeded" {
        if !has_valid_activation_success_receipt(&row, &desired, &result_false) {
            return err_out(
                StatusCode::SERVICE_UNAVAILABLE,
                "APPLICATION_ACTIVATION_OUTCOME_UNKNOWN",
                "Stored activation success receipt is invalid",
            );
        }
    } else if row.status != "outcome_unknown" {
        return err_out(
            StatusCode::SERVICE_UNAVAILABLE,
            "APPLICATION_ACTIVATION_RECONCILIATION_REQUIRED",
            "Activation status is not recoverable via observation",
        );
    }

    if let Some(ref prev) = previous {
        if let Some(prev_rt) = prev.get("runtime") {
            if opsd_rpc(
                state,
                "application.systemd_require_stopped",
                json!({ "input": prev_rt }),
            )
            .await
            .is_err()
            {
                return err_out(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "APPLICATION_ACTIVATION_OUTCOME_UNKNOWN",
                    "Previous runtime units are still running",
                );
            }
        }
    }

    if opsd_rpc(
        state,
        "application.active_confirm",
        json!({ "record": desired }),
    )
    .await
    .is_err()
    {
        return err_out(
            StatusCode::SERVICE_UNAVAILABLE,
            "APPLICATION_ACTIVATION_OUTCOME_UNKNOWN",
            "Active authority could not be confirmed",
        );
    }

    if let Err((st, code, msg)) = verify_desired_live(
        state,
        &project_ref,
        &application_id,
        &environment_id,
        &desired,
        15_000,
    )
    .await
    {
        return err_out(st, code, &msg);
    }

    if row.status != "succeeded" {
        let observed_at = crate::state::now_utc_iso();
        let rec_receipt = json!({
            "reconciliation": {
                "source": "project.release.authority",
                "observed_at": observed_at,
                "evidence_code": "RELEASE_AUTHORITY_CONFIRMED",
                "evidence_fingerprint": recovery_fingerprint(&desired),
                "target_status": "succeeded",
            }
        });
        let client = match meta_client(state).await {
            Ok(c) => c,
            Err(resp) => return resp,
        };
        let Ok(mut_uuid) = Uuid::parse_str(&activation_id) else {
            return invalid_application_request();
        };
        if client
            .execute(
                "UPDATE project_mutations
                 SET status = 'succeeded',
                     receipt = $3,
                     response_status = 200,
                     failure_code = NULL,
                     completed_at = clock_timestamp(),
                     updated_at = clock_timestamp()
                 WHERE project_ref = $1 AND mutation_id = $2 AND status = 'outcome_unknown'",
                &[&project_ref, &mut_uuid, &rec_receipt],
            )
            .await
            .is_err()
        {
            return err_out(
                StatusCode::SERVICE_UNAVAILABLE,
                "APPLICATION_ACTIVATION_OUTCOME_UNKNOWN",
                "Failed to persist recovery receipt",
            );
        }
    }

    Json(activation_result_value(
        &project_ref,
        &application_id,
        &environment_id,
        &release_id,
        &activation_id,
        true,
    ))
    .into_response()
}

pub(super) async fn retire_activation_core(
    state: &ControlBffState,
    project_ref: &str,
    application_id: &str,
    environment_id: &str,
    activation_id: &str,
) -> Result<String, (StatusCode, &'static str, String)> {
    let allocation = read_runtime_allocation(state, project_ref, activation_id)
        .await
        .map_err(|e| {
            (
                StatusCode::SERVICE_UNAVAILABLE,
                "APPLICATION_ACTIVATION_OUTCOME_UNKNOWN",
                e.message,
            )
        })?
        .ok_or_else(|| {
            (
                StatusCode::SERVICE_UNAVAILABLE,
                "APPLICATION_ACTIVATION_OUTCOME_UNKNOWN",
                "Port allocation not found".to_owned(),
            )
        })?;

    let rel = allocation
        .runtime
        .get("release")
        .cloned()
        .unwrap_or(Value::Null);
    if rel.get("project_ref").and_then(Value::as_str) != Some(project_ref)
        || rel.get("application_id").and_then(Value::as_str) != Some(application_id)
        || allocation
            .runtime
            .get("environmentId")
            .and_then(Value::as_str)
            != Some(environment_id)
    {
        return Err((
            StatusCode::CONFLICT,
            "APPLICATION_ACTIVATION_CONFLICT",
            "Allocation identity does not match route scope".to_owned(),
        ));
    }

    let active = read_active_record(state, project_ref, application_id, environment_id)
        .await
        .map_err(|_| {
            (
                StatusCode::SERVICE_UNAVAILABLE,
                "APPLICATION_ACTIVATION_OUTCOME_UNKNOWN",
                "Failed to read active authority".to_owned(),
            )
        })?;
    if active
        .as_ref()
        .and_then(|a| a.pointer("/runtime/activationId"))
        .and_then(Value::as_str)
        == Some(activation_id)
    {
        return Err((
            StatusCode::CONFLICT,
            "APPLICATION_ACTIVATION_CONFLICT",
            "Active allocation cannot be retired".to_owned(),
        ));
    }

    if let Some(already_retired) = allocation.retired_at {
        return Ok(already_retired);
    }

    let cfg = resolve_configuration(
        state,
        project_ref,
        application_id,
        environment_id,
        &allocation.configuration_id,
        &rel,
    )
    .await
    .map_err(|_| {
        (
            StatusCode::SERVICE_UNAVAILABLE,
            "APPLICATION_ACTIVATION_OUTCOME_UNKNOWN",
            "Failed to resolve allocation configuration".to_owned(),
        )
    })?;

    let route_spec = json!({
        "schema": "supacloud.application-active.v1",
        "configurationId": allocation.configuration_id,
        "configurationDigest": stable_sha256(&Value::Object(cfg.environment)),
        "hosts": Value::Object(cfg.hosts),
        "runtime": allocation.runtime,
    });

    // Verify gateway does not route to this retired activation's ports
    gateway_verify_application_absent(state, &route_spec)
        .await
        .map_err(|(_, msg)| {
            (
                StatusCode::CONFLICT,
                "APPLICATION_ACTIVATION_CONFLICT",
                format!("Activation is still referenced by gateway: {msg}"),
            )
        })?;

    // Stop, disable, remove systemd unit files & runtime directory via opsd
    opsd_rpc(
        state,
        "application.systemd_retire",
        json!({ "input": allocation.runtime }),
    )
    .await
    .map_err(|_| {
        (
            StatusCode::SERVICE_UNAVAILABLE,
            "APPLICATION_ACTIVATION_OUTCOME_UNKNOWN",
            "Failed to retire systemd units and runtime directory".to_owned(),
        )
    })?;

    let retired = retire_runtime_allocation_record(
        state,
        project_ref,
        activation_id,
        &allocation.request_fingerprint,
        &allocation.runtime,
    )
    .await
    .map_err(|e| {
        (
            StatusCode::SERVICE_UNAVAILABLE,
            "APPLICATION_ACTIVATION_OUTCOME_UNKNOWN",
            e.message,
        )
    })?;

    retired.retired_at.ok_or_else(|| {
        (
            StatusCode::SERVICE_UNAVAILABLE,
            "APPLICATION_ACTIVATION_OUTCOME_UNKNOWN",
            "Port allocation retirement timestamp missing".to_owned(),
        )
    })
}

pub(super) async fn retire_activation_handler(
    state: &ControlBffState,
    project_ref: String,
    application_id: String,
    environment_id: String,
    activation_id: String,
    body: Bytes,
) -> Response {
    if let Err(resp) = validate_environment_scope(&project_ref, &application_id, &environment_id) {
        return resp;
    }
    if !valid_uuid_v4(&activation_id) {
        return invalid_application_request();
    }
    if !body.is_empty() {
        let Ok(Value::Object(map)) = serde_json::from_slice::<Value>(&body) else {
            return invalid_application_request();
        };
        if !map.is_empty() {
            return invalid_application_request();
        }
    }

    match retire_activation_core(
        state,
        &project_ref,
        &application_id,
        &environment_id,
        &activation_id,
    )
    .await
    {
        Ok(retired_at) => Json(json!({
            "project_ref": project_ref,
            "application_id": application_id,
            "environment_id": environment_id,
            "activation_id": activation_id,
            "retired_at": retired_at,
        }))
        .into_response(),
        Err((status, code, msg)) => activation_failure_response(
            &project_ref,
            &application_id,
            &environment_id,
            &activation_id,
            status,
            code,
            &msg,
        ),
    }
}

pub(super) async fn prune_releases_handler(
    state: &ControlBffState,
    project_ref: String,
    application_id: String,
    environment_id: String,
    body: Bytes,
) -> Response {
    if let Err(resp) = validate_environment_scope(&project_ref, &application_id, &environment_id) {
        return resp;
    }
    let payload: Value = if body.is_empty() {
        json!({})
    } else {
        match serde_json::from_slice(&body) {
            Ok(v @ Value::Object(_)) => v,
            _ => return invalid_application_request(),
        }
    };
    let Some(obj) = payload.as_object() else {
        return invalid_application_request();
    };
    if obj
        .keys()
        .any(|k| !matches!(k.as_str(), "keep" | "dry_run"))
    {
        return invalid_application_request();
    }
    let keep = match obj.get("keep") {
        None => 5u64,
        Some(v) => match v.as_u64() {
            Some(n) if (1..=100).contains(&n) => n,
            _ => {
                return app_error(
                    StatusCode::BAD_REQUEST,
                    "APPLICATION_PRUNE_RETENTION_INVALID",
                    "keep must be an integer between 1 and 100",
                )
            }
        },
    };
    let dry_run = match obj.get("dry_run") {
        None => false,
        Some(Value::Bool(b)) => *b,
        _ => return invalid_application_request(),
    };

    // Protect current active + rollback previous for this environment
    let mut protected_releases = BTreeSet::new();
    let mut protected_activations = BTreeSet::new();

    let active =
        match read_active_record(state, &project_ref, &application_id, &environment_id).await {
            Ok(a) => a,
            Err(resp) => return resp,
        };
    if let Some(ref act) = active {
        if let Some(rel_id) = act
            .pointer("/runtime/release/release_id")
            .and_then(Value::as_str)
            .filter(|s| valid_sha256(s))
        {
            protected_releases.insert(rel_id.to_owned());
        }
        if let Some(act_id) = act
            .pointer("/runtime/activationId")
            .and_then(Value::as_str)
            .filter(|s| valid_uuid_v4(s))
        {
            protected_activations.insert(act_id.to_owned());
            if let Ok(Some(mut_row)) = read_mutation_row(state, &project_ref, act_id).await {
                if let Some(prev_act) = mut_row
                    .checkpoint
                    .pointer("/previous/runtime/activationId")
                    .and_then(Value::as_str)
                    .filter(|s| valid_uuid_v4(s))
                {
                    protected_activations.insert(prev_act.to_owned());
                }
                if let Some(prev_rel) = mut_row
                    .checkpoint
                    .pointer("/previous/runtime/release/release_id")
                    .and_then(Value::as_str)
                    .filter(|s| valid_sha256(s))
                {
                    protected_releases.insert(prev_rel.to_owned());
                }
            }
        }
    }

    // Inspect all unretired allocations across environments of this application:
    // - Allocations in OTHER environments stay protected!
    // - Stale unretired allocations in THIS environment (not active and not rollback previous)
    //   are retired cleanly when `!dry_run`.
    let mut retired_activation_ids = Vec::new();
    if let Ok(allocs) =
        list_unretired_allocations_for_application(state, &project_ref, &application_id).await
    {
        for (act_id, alloc_env, rel_id, _) in allocs {
            if alloc_env != environment_id {
                if valid_uuid_v4(&act_id) {
                    protected_activations.insert(act_id);
                }
                if valid_sha256(&rel_id) {
                    protected_releases.insert(rel_id);
                }
            } else if !protected_activations.contains(&act_id) {
                if dry_run
                    || retire_activation_core(
                        state,
                        &project_ref,
                        &application_id,
                        &environment_id,
                        &act_id,
                    )
                    .await
                    .is_ok()
                {
                    retired_activation_ids.push(act_id);
                } else {
                    // If an old allocation cannot be retired safely, keep it protected rather than deleting files under it
                    if valid_uuid_v4(&act_id) {
                        protected_activations.insert(act_id);
                    }
                    if valid_sha256(&rel_id) {
                        protected_releases.insert(rel_id);
                    }
                }
            }
        }
    }
    retired_activation_ids.sort();

    let retain_releases: Vec<String> = protected_releases.into_iter().collect();
    let retain_activations: Vec<String> = protected_activations.into_iter().collect();
    let prune_receipt = match opsd_rpc(
        state,
        "application.prune_releases",
        json!({
            "projectRef": project_ref,
            "applicationId": application_id,
            "keep": keep,
            "dryRun": dry_run,
            "retainReleaseIds": retain_releases,
            "retainActivationIds": retain_activations,
        }),
    )
    .await
    {
        Ok(v) => v,
        Err(resp) => return resp,
    };

    Json(json!({
        "schema": "supacloud.application-release-prune.v1",
        "project_ref": project_ref,
        "application_id": application_id,
        "environment_id": environment_id,
        "keep": keep,
        "dry_run": dry_run,
        "kept_release_ids": prune_receipt.get("kept_release_ids").cloned().unwrap_or_else(|| json!([])),
        "pruned_release_ids": prune_receipt.get("pruned_release_ids").cloned().unwrap_or_else(|| json!([])),
        "retired_activation_ids": retired_activation_ids,
        "pruned_runtime_activation_ids": prune_receipt.get("pruned_runtime_activation_ids").cloned().unwrap_or_else(|| json!([])),
    }))
    .into_response()
}
