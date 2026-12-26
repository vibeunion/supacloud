use super::activate::*;
use super::*;

pub(crate) async fn activate_handler(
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

pub(crate) async fn reconcile_activation_handler(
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

    super::super::evidence::persist_observed_evidence_best_effort(
        state,
        &project_ref,
        &application_id,
        &environment_id,
    )
    .await;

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

pub(crate) async fn retire_activation_core(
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

pub(crate) async fn retire_activation_handler(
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

pub(crate) async fn prune_releases_handler(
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
