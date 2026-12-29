//! Application Release Transfer (`GET .../release-transfer-plan`, `POST .../release-transfers`)
//! and Environment Promotion (`GET .../promotion-plan`, `POST .../promotions`,
//! `GET .../promotions/{mutation_id}`, `POST .../promotions/{mutation_id}/reconcile`).

use super::activation::{read_mutation_row, reconcile_activation_handler};
use super::deploy::{execute_application_deploy, DEPLOY_OPERATION};
use super::evidence::{derive_deployment_evidence_status, valid_deployment_evidence};
use super::routes::invalid_application_request;
use super::state::inspect_migrations;
use super::*;
use supacloud_meta_db::AuthPrincipal;

fn compute_application_release_id(
    project_ref: &str,
    application_id: &str,
    manifest_sha256: &str,
) -> String {
    stable_sha256(&json!({
        "application_id": application_id,
        "manifest_sha256": manifest_sha256,
        "project_ref": project_ref,
        "schema": "supacloud.application-release.v1",
    }))
}

#[derive(Debug, Clone)]
struct EnvironmentObservation {
    release_id: Option<String>,
    manifest_sha256: Option<String>,
    activation_id: Option<String>,
    receipt_confirmed: bool,
    ready: bool,
    smoke_verified: bool,
    evidence_sha256: Option<String>,
    migration_ledger_digest: Option<String>,
}

async fn observe_environment_for_promotion(
    state: &ControlBffState,
    project_ref: &str,
    application_id: &str,
    environment_id: &str,
) -> Result<EnvironmentObservation, Response> {
    let Some(active) =
        read_active_record(state, project_ref, application_id, environment_id).await?
    else {
        return Ok(EnvironmentObservation {
            release_id: None,
            manifest_sha256: None,
            activation_id: None,
            receipt_confirmed: false,
            ready: false,
            smoke_verified: false,
            evidence_sha256: None,
            migration_ledger_digest: None,
        });
    };

    let activation_id = active
        .pointer("/runtime/activationId")
        .and_then(Value::as_str)
        .filter(|s| valid_uuid_v4(s))
        .map(str::to_owned);
    let release_id = active
        .pointer("/runtime/release/release_id")
        .and_then(Value::as_str)
        .filter(|s| valid_sha256(s))
        .map(str::to_owned);
    let manifest_sha256 = active
        .pointer("/runtime/release/manifest_sha256")
        .and_then(Value::as_str)
        .filter(|s| valid_sha256(s))
        .map(str::to_owned);

    let Some(act_id) = activation_id else {
        return Ok(EnvironmentObservation {
            release_id,
            manifest_sha256,
            activation_id: None,
            receipt_confirmed: false,
            ready: false,
            smoke_verified: false,
            evidence_sha256: None,
            migration_ledger_digest: None,
        });
    };

    let ready = if let Some(runtime) = active.get("runtime").cloned() {
        opsd_rpc(
            state,
            "application.readiness_inspect",
            json!({ "input": runtime }),
        )
        .await
        .ok()
        .and_then(|rep| rep.get("ready").and_then(Value::as_bool))
        .unwrap_or(false)
    } else {
        false
    };

    let receipt_confirmed = active
        .get("confirmedAt")
        .and_then(Value::as_str)
        .is_some_and(|s| !s.is_empty())
        || ready;

    let evidence_val = opsd_rpc(
        state,
        "application.evidence_read",
        json!({
            "projectRef": project_ref,
            "applicationId": application_id,
            "environmentId": environment_id,
        }),
    )
    .await
    .unwrap_or(Value::Null);

    let (smoke_verified, evidence_sha256, migration_ledger_digest) =
        if !evidence_val.is_null() && valid_deployment_evidence(&evidence_val) {
            let ev_act = evidence_val
                .pointer("/activation/activation_id")
                .and_then(Value::as_str);
            let ev_rel = evidence_val.get("release_id").and_then(Value::as_str);
            let matches_active = ev_act == Some(act_id.as_str()) && ev_rel == release_id.as_deref();
            let ev_status = derive_deployment_evidence_status(&evidence_val);
            let ledger = evidence_val
                .pointer("/migrations/ledger_digest")
                .and_then(Value::as_str)
                .filter(|s| valid_sha256(s))
                .map(str::to_owned);
            let ev_sha = Some(stable_sha256(&evidence_val));
            let verified = matches_active && ev_status == Some("verified") && ledger.is_some();
            (verified, ev_sha, ledger)
        } else {
            (false, None, None)
        };

    Ok(EnvironmentObservation {
        release_id,
        manifest_sha256,
        activation_id: Some(act_id),
        receipt_confirmed,
        ready,
        smoke_verified,
        evidence_sha256,
        migration_ledger_digest,
    })
}

fn promotion_steps(
    action: &str,
    blockers: &[&str],
    backup_required: bool,
    migrations_applied: bool,
    operator_provisioning_required: bool,
    artifact_action: &str,
) -> Vec<&'static str> {
    if action == "no-op" {
        return Vec::new();
    }
    let mut steps = Vec::new();
    if blockers.iter().any(|code| code.starts_with("SOURCE_")) {
        steps.push("verify-source");
    }
    if blockers
        .iter()
        .any(|code| code.starts_with("TARGET_CONFIGURATION_"))
    {
        steps.push("bind-target-configuration");
    }
    if blockers.contains(&"MIGRATION_CONFLICT") {
        steps.push("resolve-migration-conflicts");
    }
    if backup_required {
        steps.push("backup");
    }
    if !migrations_applied {
        steps.push("review-and-apply-migrations");
    }
    if operator_provisioning_required {
        steps.push("verify-operator-provisioning");
    }
    if action == "promote" {
        if artifact_action == "materialize" {
            steps.push("transfer");
        }
        steps.push("activate-with-cas");
        steps.push("verify-runtime-and-smoke");
    }
    steps
}

pub(super) async fn release_transfer_plan_handler(
    state: &ControlBffState,
    project_ref: String,
    application_id: String,
    query: BTreeMap<String, String>,
) -> Response {
    if let Err(resp) = validate_scope(&project_ref, &application_id) {
        return resp;
    }
    let Some(source_project_ref) = query
        .get("source_project_ref")
        .or_else(|| query.get("source_ref"))
        .filter(|s| valid_project_ref(s))
        .cloned()
    else {
        return invalid_application_request();
    };
    let Some(source_release_id) = query.get("release_id").filter(|s| valid_sha256(s)).cloned()
    else {
        return invalid_application_request();
    };

    let src_release = match opsd_rpc(
        state,
        "application.read_release",
        json!({
            "projectRef": source_project_ref,
            "applicationId": application_id,
            "releaseId": source_release_id,
        }),
    )
    .await
    {
        Ok(val) => val,
        Err(resp) => return resp,
    };
    let Some(manifest_sha256) = src_release
        .get("manifest_sha256")
        .and_then(Value::as_str)
        .filter(|s| valid_sha256(s))
        .map(str::to_owned)
    else {
        return app_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "APPLICATION_RELEASE_INVALID",
            "Source release manifest_sha256 is invalid",
        );
    };
    let expected_src =
        compute_application_release_id(&source_project_ref, &application_id, &manifest_sha256);
    if expected_src != source_release_id {
        return app_error(
            StatusCode::CONFLICT,
            "APPLICATION_RELEASE_IDENTITY_MISMATCH",
            "Source release identity mismatch",
        );
    }

    let candidate_release_id =
        compute_application_release_id(&project_ref, &application_id, &manifest_sha256);
    let action = match opsd_rpc_detailed(
        state,
        "application.read_release",
        json!({
            "projectRef": project_ref,
            "applicationId": application_id,
            "releaseId": candidate_release_id,
        }),
    )
    .await
    {
        Ok(_) => "no-op",
        Err((404, _)) => "materialize",
        Err((code, body)) => return rpc_error(code, body),
    };

    Json(json!({
        "schema": "supacloud.application-release-transfer-plan.v1",
        "project_ref": project_ref,
        "application_id": application_id,
        "source": {
            "project_ref": source_project_ref,
            "release_id": source_release_id,
            "manifest_sha256": manifest_sha256,
        },
        "candidate_release_id": candidate_release_id,
        "action": action,
        "execution_performed": false,
    }))
    .into_response()
}

pub(super) async fn release_transfer_handler(
    state: &ControlBffState,
    project_ref: String,
    application_id: String,
    body: Bytes,
) -> Response {
    if let Err(resp) = validate_scope(&project_ref, &application_id) {
        return resp;
    }
    let payload: Value = match serde_json::from_slice(&body) {
        Ok(v @ Value::Object(_)) => v,
        _ => return invalid_application_request(),
    };
    let Some(source_project_ref) = payload
        .get("source_project_ref")
        .or_else(|| payload.get("source_ref"))
        .and_then(Value::as_str)
        .filter(|s| valid_project_ref(s))
    else {
        return invalid_application_request();
    };
    let Some(release_id) = payload
        .get("release_id")
        .and_then(Value::as_str)
        .filter(|s| valid_sha256(s))
    else {
        return invalid_application_request();
    };

    match opsd_rpc(
        state,
        "application.transfer_release",
        json!({
            "sourceProjectRef": source_project_ref,
            "projectRef": project_ref,
            "applicationId": application_id,
            "releaseId": release_id,
        }),
    )
    .await
    {
        Ok(result) => Json(result).into_response(),
        Err(resp) => resp,
    }
}

pub(super) async fn promotion_plan_handler(
    state: &ControlBffState,
    project_ref: String,
    application_id: String,
    environment_id: String,
    query: BTreeMap<String, String>,
) -> Response {
    if let Err(resp) = validate_environment_scope(&project_ref, &application_id, &environment_id) {
        return resp;
    }
    let source_project_ref = query
        .get("source_ref")
        .or_else(|| query.get("source_project_ref"))
        .cloned()
        .unwrap_or_else(|| project_ref.clone());
    let source_env = query
        .get("source_environment_id")
        .cloned()
        .unwrap_or_else(|| "staging".to_owned());
    if !valid_project_ref(&source_project_ref)
        || !valid_application_id(&source_env)
        || (source_project_ref == project_ref && source_env == environment_id)
    {
        return invalid_application_request();
    }

    let requested_cfg = match query.get("configuration_id").map(String::as_str) {
        None | Some("") | Some("current") => None,
        Some(id) if valid_uuid_v4(id) => Some(id.to_owned()),
        _ => return invalid_application_request(),
    };

    let src_obs = match observe_environment_for_promotion(
        state,
        &source_project_ref,
        &application_id,
        &source_env,
    )
    .await
    {
        Ok(obs) => obs,
        Err(resp) => return resp,
    };

    let (Some(src_release_id), Some(manifest_sha256)) =
        (src_obs.release_id.clone(), src_obs.manifest_sha256.clone())
    else {
        return app_error(
            StatusCode::CONFLICT,
            "APPLICATION_PROMOTION_SOURCE_INACTIVE",
            "Source environment does not have an active application release",
        );
    };

    let candidate_release_id =
        compute_application_release_id(&project_ref, &application_id, &manifest_sha256);
    let artifact_action = match opsd_rpc_detailed(
        state,
        "application.read_release",
        json!({
            "projectRef": project_ref,
            "applicationId": application_id,
            "releaseId": candidate_release_id,
        }),
    )
    .await
    {
        Ok(_) => "reuse",
        Err((404, _)) => "materialize",
        Err((code, body)) => return rpc_error(code, body),
    };

    let client = match meta_client(state).await {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    let cfg_row = match query_configuration_row(
        &client,
        &project_ref,
        &application_id,
        &environment_id,
        requested_cfg.as_deref(),
    )
    .await
    {
        Ok(r) => r,
        Err(resp) => return resp,
    };
    let (target_cfg_id, target_cfg_view) = match cfg_row {
        Some(ref row) => {
            match configuration_view(&project_ref, &application_id, &environment_id, row) {
                Ok(view) => (Some(row.configuration_id.clone()), Some(view)),
                Err(resp) => return resp,
            }
        }
        None => (None, None),
    };

    let tgt_obs = match observe_environment_for_promotion(
        state,
        &project_ref,
        &application_id,
        &environment_id,
    )
    .await
    {
        Ok(obs) => obs,
        Err(resp) => return resp,
    };

    let mig_inspect = if artifact_action == "reuse" {
        inspect_migrations(state, &project_ref, &application_id, &candidate_release_id).await
    } else {
        inspect_migrations(state, &source_project_ref, &application_id, &src_release_id).await
    };
    let mig_report = match mig_inspect {
        Ok(m) => m,
        Err(resp) => return resp,
    };

    let ledger_digest = mig_report
        .get("ledger_digest")
        .and_then(Value::as_str)
        .filter(|s| valid_sha256(s))
        .unwrap_or(&manifest_sha256)
        .to_owned();
    let ledger_compatible = mig_report
        .get("ledger_compatible")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let project_migrations_applied = mig_report
        .get("project_migrations_applied")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let pending_versions: Vec<String> = mig_report
        .get("pending_versions")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    let operator_provisioning_required = mig_report
        .get("operator_provisioning")
        .and_then(Value::as_str)
        .is_some_and(|v| v != "not-declared");

    let backup_required = !project_migrations_applied;
    let mut blockers: Vec<&'static str> = Vec::new();
    if src_obs.activation_id.is_none() {
        blockers.push("SOURCE_NOT_ACTIVE");
    } else {
        if !src_obs.receipt_confirmed {
            blockers.push("SOURCE_RECEIPT_UNCONFIRMED");
        }
        if !src_obs.ready {
            blockers.push("SOURCE_NOT_READY");
        }
        if !src_obs.smoke_verified {
            blockers.push("SOURCE_SMOKE_UNVERIFIED");
        }
    }
    if target_cfg_view.is_none() {
        blockers.push("TARGET_CONFIGURATION_MISSING");
    }
    if !ledger_compatible {
        blockers.push("MIGRATION_CONFLICT");
    } else if !project_migrations_applied {
        blockers.push("MIGRATION_PENDING");
    }
    if operator_provisioning_required {
        blockers.push("OPERATOR_PROVISIONING_REQUIRED");
    }
    if backup_required {
        blockers.push("BACKUP_REQUIRED");
    }

    let tgt_smoke = tgt_obs.smoke_verified
        && tgt_obs.migration_ledger_digest.as_deref() == Some(ledger_digest.as_str());

    let action = if !blockers.is_empty() {
        "blocked"
    } else if artifact_action == "reuse"
        && tgt_obs.release_id.as_deref() == Some(candidate_release_id.as_str())
        && target_cfg_view.is_some()
        && tgt_obs.activation_id.is_some()
        && tgt_obs.receipt_confirmed
        && tgt_obs.ready
        && tgt_smoke
        && project_migrations_applied
        && !operator_provisioning_required
        && !backup_required
    {
        "no-op"
    } else {
        "promote"
    };

    let steps = promotion_steps(
        action,
        &blockers,
        backup_required,
        project_migrations_applied,
        operator_provisioning_required,
        artifact_action,
    );

    let mut content = json!({
        "schema": "supacloud.application-promotion-plan.v1",
        "project_ref": project_ref,
        "application_id": application_id,
        "environment_id": environment_id,
        "manifest_sha256": manifest_sha256,
        "source": {
            "project_ref": source_project_ref,
            "environment_id": source_env,
            "release_id": src_release_id,
            "activation_id": src_obs.activation_id,
            "receipt_confirmed": src_obs.receipt_confirmed,
            "ready": src_obs.ready,
            "smoke_verified": src_obs.smoke_verified,
            "evidence_sha256": if src_obs.smoke_verified { src_obs.evidence_sha256 } else { None },
            "migration_ledger_digest": if src_obs.smoke_verified { src_obs.migration_ledger_digest } else { None },
        },
        "target": {
            "candidate_release_id": candidate_release_id,
            "current_release_id": tgt_obs.release_id,
            "artifact_action": artifact_action,
            "configuration_id": target_cfg_id,
            "configuration": target_cfg_view,
            "activation_id": tgt_obs.activation_id,
            "receipt_confirmed": tgt_obs.receipt_confirmed,
            "ready": tgt_obs.ready,
            "smoke_verified": tgt_smoke,
            "evidence_sha256": if tgt_smoke { tgt_obs.evidence_sha256 } else { None },
            "migration_ledger_digest": if tgt_smoke { Some(ledger_digest.clone()) } else { None },
        },
        "migrations": {
            "ledger_digest": ledger_digest,
            "ledger_compatible": ledger_compatible,
            "project_migrations_applied": project_migrations_applied,
            "pending_versions": pending_versions,
            "operator_provisioning_required": operator_provisioning_required,
        },
        "backup": {
            "required": backup_required,
            "confirmed": false,
        },
        "action": action,
        "blockers": blockers,
        "steps": steps,
        "execution_performed": false,
        "data_recovery": "separate-required",
    });

    let plan_sha256 = stable_sha256(&content);
    if let Some(obj) = content.as_object_mut() {
        obj.insert("plan_sha256".to_owned(), json!(plan_sha256));
    }
    Json(content).into_response()
}

pub(super) async fn promote_application_handler(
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

    let source_project_ref = obj
        .get("source_project_ref")
        .or_else(|| obj.get("source_ref"))
        .and_then(Value::as_str)
        .unwrap_or(&project_ref)
        .to_owned();
    let source_env = obj
        .get("source_environment_id")
        .and_then(Value::as_str)
        .unwrap_or("staging")
        .to_owned();
    if !valid_project_ref(&source_project_ref)
        || !valid_application_id(&source_env)
        || (source_project_ref == project_ref && source_env == environment_id)
    {
        return invalid_application_request();
    }
    let allow_unready = obj
        .get("allow_unready_source")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    let (source_release_id, source_activation_id) =
        if let Some(explicit_rel) = obj.get("release_id").and_then(Value::as_str) {
            if !valid_sha256(explicit_rel) {
                return invalid_application_request();
            }
            (explicit_rel.to_owned(), None)
        } else {
            let src_obs = match observe_environment_for_promotion(
                state,
                &source_project_ref,
                &application_id,
                &source_env,
            )
            .await
            {
                Ok(obs) => obs,
                Err(resp) => return resp,
            };
            let Some(rel_id) = src_obs.release_id else {
                return app_error(
                    StatusCode::CONFLICT,
                    "APPLICATION_PROMOTION_SOURCE_INACTIVE",
                    "Source environment has no active release to promote",
                );
            };
            if !allow_unready && !src_obs.ready {
                return app_error(
                    StatusCode::CONFLICT,
                    "APPLICATION_PROMOTION_SOURCE_NOT_READY",
                    "Source environment active runtime is not ready",
                );
            }
            (rel_id, src_obs.activation_id)
        };

    let target_release_id = if source_project_ref != project_ref {
        let transferred = match opsd_rpc(
            state,
            "application.transfer_release",
            json!({
                "sourceProjectRef": source_project_ref,
                "projectRef": project_ref,
                "applicationId": application_id,
                "releaseId": source_release_id,
            }),
        )
        .await
        {
            Ok(res) => res,
            Err(resp) => return resp,
        };
        match transferred
            .get("candidate_release_id")
            .and_then(Value::as_str)
            .filter(|s| valid_sha256(s))
        {
            Some(cid) => cid.to_owned(),
            None => {
                return app_error(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "APPLICATION_RELEASE_TRANSFER_FAILED",
                    "Transferred release identity is invalid",
                )
            }
        }
    } else {
        source_release_id.clone()
    };

    let mutation_id = match obj.get("mutation_id").and_then(Value::as_str) {
        Some(id) if valid_uuid_v4(id) => id.to_owned(),
        None => Uuid::new_v4().to_string(),
        _ => return invalid_application_request(),
    };

    let mut deploy_req = Map::new();
    deploy_req.insert("mutation_id".to_owned(), json!(mutation_id));
    deploy_req.insert("release_id".to_owned(), json!(target_release_id));

    if let Some(cw) = obj.get("configuration_write") {
        deploy_req.insert("configuration_write".to_owned(), cw.clone());
        if let Some(cid) = obj.get("configuration_id") {
            deploy_req.insert("configuration_id".to_owned(), cid.clone());
        }
    } else {
        let resolved_cfg_id = match obj.get("configuration_id").and_then(Value::as_str) {
            Some(id) if id != "current" && !id.is_empty() => {
                if !valid_uuid_v4(id) {
                    return invalid_application_request();
                }
                id.to_owned()
            }
            _ => {
                let client = match meta_client(state).await {
                    Ok(c) => c,
                    Err(resp) => return resp,
                };
                let row = match query_configuration_row(
                    &client,
                    &project_ref,
                    &application_id,
                    &environment_id,
                    None,
                )
                .await
                {
                    Ok(Some(r)) => r,
                    Ok(None) => {
                        return app_error(
                            StatusCode::CONFLICT,
                            "APPLICATION_CONFIGURATION_REQUIRED",
                            "Target environment has no saved configuration",
                        )
                    }
                    Err(resp) => return resp,
                };
                row.configuration_id
            }
        };
        deploy_req.insert("configuration_id".to_owned(), json!(resolved_cfg_id));
    }

    for optional_key in [
        "expected_plan_sha256",
        "approved_migration_digest",
        "web_release",
        "cutover",
    ] {
        if let Some(val) = obj.get(optional_key) {
            deploy_req.insert(optional_key.to_owned(), val.clone());
        }
    }

    match execute_application_deploy(
        state,
        &project_ref,
        &application_id,
        &environment_id,
        &principal,
        &Value::Object(deploy_req),
    )
    .await
    {
        Ok(mut res) => {
            if let Some(res_obj) = res.as_object_mut() {
                res_obj.insert(
                    "promoted_from".to_owned(),
                    json!({
                        "project_ref": source_project_ref,
                        "environment_id": source_env,
                        "release_id": source_release_id,
                        "activation_id": source_activation_id,
                    }),
                );
            }
            Json(res).into_response()
        }
        Err(resp) => resp,
    }
}

pub(super) async fn promote_status_handler(
    state: &ControlBffState,
    project_ref: String,
    application_id: String,
    environment_id: String,
    mutation_id: String,
) -> Response {
    if let Err(resp) = validate_environment_scope(&project_ref, &application_id, &environment_id) {
        return resp;
    }
    if !valid_uuid_v4(&mutation_id) {
        return invalid_application_request();
    }
    let Some(row) = (match read_mutation_row(state, &project_ref, &mutation_id).await {
        Ok(r) => r,
        Err(resp) => return resp,
    }) else {
        return app_error(
            StatusCode::NOT_FOUND,
            "APPLICATION_PROMOTION_NOT_FOUND",
            "Application promotion mutation not found",
        );
    };
    if row.operation != DEPLOY_OPERATION {
        return app_error(
            StatusCode::NOT_FOUND,
            "APPLICATION_PROMOTION_NOT_FOUND",
            "Application promotion mutation not found",
        );
    }
    let cp_env = row
        .checkpoint
        .get("environment_id")
        .and_then(Value::as_str)
        .unwrap_or(&environment_id);
    let cp_app = row
        .checkpoint
        .get("application_id")
        .and_then(Value::as_str)
        .unwrap_or(&application_id);
    if cp_env != environment_id || cp_app != application_id {
        return app_error(
            StatusCode::NOT_FOUND,
            "APPLICATION_PROMOTION_NOT_FOUND",
            "Application promotion scope mismatch",
        );
    }
    let phase = row
        .checkpoint
        .get("phase")
        .and_then(Value::as_str)
        .unwrap_or(if row.status == "succeeded" {
            "verifying"
        } else {
            "prepared"
        });
    let mut out = Map::new();
    out.insert(
        "schema".to_owned(),
        json!("supacloud.application-promotion-status.v1"),
    );
    out.insert("mutation_id".to_owned(), json!(mutation_id));
    out.insert("status".to_owned(), json!(row.status));
    out.insert("phase".to_owned(), json!(phase));
    out.insert("project_ref".to_owned(), json!(project_ref));
    out.insert("application_id".to_owned(), json!(application_id));
    out.insert("environment_id".to_owned(), json!(environment_id));
    if row.status == "succeeded" {
        if let Some(receipt) = row.receipt {
            out.insert("receipt".to_owned(), receipt);
        }
    } else if let Some(fc) = row.failure_code {
        out.insert("failure_code".to_owned(), json!(fc));
    }
    Json(Value::Object(out)).into_response()
}

pub(super) async fn promote_reconcile_handler(
    state: &ControlBffState,
    project_ref: String,
    application_id: String,
    environment_id: String,
    mutation_id: String,
    principal: AuthPrincipal,
    body: Bytes,
) -> Response {
    if let Err(resp) = validate_environment_scope(&project_ref, &application_id, &environment_id) {
        return resp;
    }
    if !valid_uuid_v4(&mutation_id) {
        return invalid_application_request();
    }
    let Some(row) = (match read_mutation_row(state, &project_ref, &mutation_id).await {
        Ok(r) => r,
        Err(resp) => return resp,
    }) else {
        return app_error(
            StatusCode::NOT_FOUND,
            "APPLICATION_PROMOTION_NOT_FOUND",
            "Application promotion mutation not found",
        );
    };
    if row.operation != DEPLOY_OPERATION {
        return app_error(
            StatusCode::NOT_FOUND,
            "APPLICATION_PROMOTION_NOT_FOUND",
            "Application promotion mutation not found",
        );
    }
    if let Some(act_id) = row
        .checkpoint
        .get("activation_id")
        .and_then(Value::as_str)
        .filter(|s| valid_uuid_v4(s))
    {
        return reconcile_activation_handler(
            state,
            project_ref,
            application_id,
            environment_id,
            act_id.to_owned(),
            principal,
            body,
        )
        .await;
    }
    promote_status_handler(
        state,
        project_ref,
        application_id,
        environment_id,
        mutation_id,
    )
    .await
}
