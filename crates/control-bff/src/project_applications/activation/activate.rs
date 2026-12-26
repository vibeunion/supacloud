use super::*;

/// Core blue-green activation saga shared by `POST .../activations` and `POST .../deploy`.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn activate_configured_core(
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
        &resolved_cfg.delivery_tiers,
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
            super::super::evidence::persist_observed_evidence_best_effort(
                state,
                project_ref,
                application_id,
                environment_id,
            )
            .await;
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

    if let Err((prep_status, prep_body)) = opsd_rpc_detailed(
        state,
        "application.prepare_runtime_files",
        json!({
            "input": runtime,
            "environment": env_val,
        }),
    )
    .await
    {
        let upstream_code = prep_body
            .get("code")
            .or_else(|| prep_body.get("error_code"))
            .and_then(Value::as_str)
            .unwrap_or("");
        if prep_status == 409
            && matches!(
                upstream_code,
                "APPLICATION_DELIVERY_TIER_INCOMPATIBLE"
                    | "APPLICATION_DELIVERY_TIER_ELYSIA_FORBIDDEN"
                    | "APPLICATION_DELIVERY_TIER_ZERO_EVAL_REJECTED"
                    | "APPLICATION_DELIVERY_TIER_UNSUPPORTED_TARGET"
                    | "APPLICATION_DELIVERY_TIER_TOOLCHAIN_UNSUPPORTED"
                    | "APPLICATION_DELIVERY_TIER_INVALID"
            )
        {
            complete_project_mutation_failure(
                state,
                &lease,
                false,
                true,
                upstream_code,
                409,
            )
            .await;
            return Err(err_out(
                StatusCode::CONFLICT,
                upstream_code,
                "Candidate release bundle is incompatible with configured delivery_tier",
            ));
        }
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
            "Failed to prepare runtime files",
        ));
    }

    if opsd_rpc(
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
            "Failed to install systemd units",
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
    super::super::evidence::persist_observed_evidence_best_effort(
        state,
        project_ref,
        application_id,
        environment_id,
    )
    .await;
    Ok(result_false)
}
