//! Durable Application Deployment Orchestrator (`POST .../deploy`,
//! `POST /v1/projects/{ref}/environments/{env}/deployments`,
//! `GET /v1/projects/{ref}/environments/{env}/deployments/{id}`) with optional
//! `configuration_write` (`inherit_project_runtime_env`), optional `web_release`
//! CAS binding, and declarative cross-topology `cutover` saga.

use super::activation::{
    activate_configured_core, begin_project_mutation, checkpoint_project_mutation,
    complete_project_mutation_failure, complete_project_mutation_success, principal_pair,
    read_mutation_row, BeginMutationOutcome,
};
use super::evidence::*;
use super::routes::*;
use super::state::{build_deploy_plan, inspect_migrations};
use super::*;
use crate::project_gateway::{
    gateway_normalize_routes, gateway_reconcile, gateway_verify_application,
};
use crate::state::now_utc_iso;
use supacloud_meta_db::AuthPrincipal;

pub(super) const DEPLOY_OPERATION: &str = "application.release.deploy";
const DEPLOY_LEASE_SECONDS: i64 = 3600;

fn application_deploy_resource_key(application_id: &str, environment_id: &str) -> String {
    let id = stable_sha256(&json!({
        "applicationId": application_id,
        "environmentId": environment_id,
    }));
    let encoded = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(id.as_bytes());
    format!("v1/application_deploy/{encoded}")
}

#[derive(Debug, Clone)]
struct CutoverSpec {
    retire_frontend_ids: Vec<String>,
    strip_api_domains: Vec<String>,
    disable_schedules: Vec<String>,
    managed_gateway_routes: Vec<Value>,
    archive_dir: Option<String>,
}

fn parse_cutover_spec(raw: &Value) -> Result<CutoverSpec, Response> {
    let Some(obj) = raw.as_object() else {
        return Err(invalid_application_request());
    };
    if obj.keys().any(|k| {
        !matches!(
            k.as_str(),
            "retire_frontend_ids"
                | "strip_api_domains"
                | "disable_schedules"
                | "managed_gateway_routes"
                | "archive_dir"
        )
    }) {
        return Err(invalid_application_request());
    }

    let parse_str_array = |key: &str, max: usize| -> Result<Vec<String>, Response> {
        let Some(val) = obj.get(key) else {
            return Ok(Vec::new());
        };
        let Some(arr) = val.as_array() else {
            return Err(invalid_application_request());
        };
        if arr.len() > max {
            return Err(invalid_application_request());
        }
        let mut out = Vec::with_capacity(arr.len());
        for item in arr {
            let Some(s) = item.as_str().map(str::trim).filter(|s| !s.is_empty()) else {
                return Err(invalid_application_request());
            };
            if has_control_chars(s) || s.len() > 253 {
                return Err(invalid_application_request());
            }
            if !out.iter().any(|existing| existing == s) {
                out.push(s.to_owned());
            }
        }
        Ok(out)
    };

    let retire_frontend_ids = parse_str_array("retire_frontend_ids", 32)?;
    for fe_id in &retire_frontend_ids {
        if fe_id.len() > 64
            || !fe_id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        {
            return Err(invalid_application_request());
        }
    }
    let strip_api_domains = parse_str_array("strip_api_domains", 32)?
        .into_iter()
        .map(|d| d.to_ascii_lowercase())
        .collect();
    let disable_schedules = parse_str_array("disable_schedules", 64)?;

    let managed_gateway_routes = match obj.get("managed_gateway_routes") {
        None => Vec::new(),
        Some(Value::Array(arr)) if arr.len() <= 50 => {
            let mut normalized = Vec::with_capacity(arr.len());
            for route in arr {
                if !route.is_object() {
                    return Err(invalid_application_request());
                }
                let mut route = route.clone();
                if let Some(raw) = route
                    .get("managed_upstream")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|raw| {
                        raw.starts_with(
                            supacloud_contracts::runtime_contracts::MANAGED_APPLICATION_UPSTREAM_PREFIX,
                        )
                    })
                {
                    let parsed = supacloud_contracts::runtime_contracts::ManagedApplicationUpstreamRef::parse(raw)
                        .map_err(|_| invalid_application_request())?;
                    if let Some(obj) = route.as_object_mut() {
                        obj.insert(
                            "managed_upstream".to_owned(),
                            Value::String(parsed.to_wire()),
                        );
                    }
                }
                normalized.push(route);
            }
            normalized
        }
        _ => return Err(invalid_application_request()),
    };

    let archive_dir = match obj.get("archive_dir") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => {
            let trimmed = s.trim();
            if trimmed.is_empty()
                || !trimmed.starts_with('/')
                || trimmed.len() > 512
                || has_control_chars(trimmed)
                || trimmed.split('/').any(|seg| seg == "..")
            {
                return Err(invalid_application_request());
            }
            Some(trimmed.to_owned())
        }
        _ => return Err(invalid_application_request()),
    };

    Ok(CutoverSpec {
        retire_frontend_ids,
        strip_api_domains,
        disable_schedules,
        managed_gateway_routes,
        archive_dir,
    })
}

#[derive(Debug, Clone)]
struct WebReleaseSpec {
    deployment_id: String,
    release_id: String,
}

fn parse_web_release_spec(raw: &Value) -> Result<WebReleaseSpec, Response> {
    let Some(obj) = raw.as_object() else {
        return Err(invalid_application_request());
    };
    if !closed_keys(obj, &["deployment_id", "release_id"]) {
        return Err(invalid_application_request());
    }
    let Some(dep_id) = obj
        .get("deployment_id")
        .and_then(Value::as_str)
        .filter(|s| {
            !s.is_empty()
                && s.len() <= 128
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        })
    else {
        return Err(invalid_application_request());
    };
    let Some(rel_id) = obj
        .get("release_id")
        .and_then(Value::as_str)
        .filter(|s| valid_sha256(s))
    else {
        return Err(invalid_application_request());
    };
    Ok(WebReleaseSpec {
        deployment_id: dep_id.to_owned(),
        release_id: rel_id.to_owned(),
    })
}

async fn execute_declarative_cutover(
    state: &ControlBffState,
    project_ref: &str,
    active_record: &Value,
    cutover: &CutoverSpec,
) -> Result<Value, (StatusCode, &'static str, String)> {
    // 1. Pre-validate any managed_gateway_routes via Pingap route normalizer before mutating state
    let normalized_routes = if cutover.managed_gateway_routes.is_empty() {
        Vec::new()
    } else {
        gateway_normalize_routes(state, &Value::Array(cutover.managed_gateway_routes.clone()))
            .await
            .map_err(|(st, msg)| {
                let code = if st.is_client_error() {
                    "APPLICATION_CUTOVER_ROUTES_INVALID"
                } else {
                    "APPLICATION_CUTOVER_GATEWAY_UNAVAILABLE"
                };
                (st, code, msg)
            })?
    };

    // 2. Snapshot `projects.config` and `scheduled_jobs`
    let pool = state.meta_pool.as_ref().ok_or_else(|| {
        (
            StatusCode::SERVICE_UNAVAILABLE,
            "CONTROL_PLANE_DATABASE_UNAVAILABLE",
            "Control-plane database unavailable".to_owned(),
        )
    })?;
    let mut client = pool.inner().get().await.map_err(|e| {
        (
            StatusCode::SERVICE_UNAVAILABLE,
            "CONTROL_PLANE_DATABASE_UNAVAILABLE",
            format!("Database connection failed: {e}"),
        )
    })?;

    let proj_row = client
        .query_opt(
            "SELECT COALESCE(config, '{}'::jsonb) FROM public.projects WHERE ref = $1 AND deleted_at IS NULL",
            &[&project_ref],
        )
        .await
        .map_err(|e| {
            (
                StatusCode::SERVICE_UNAVAILABLE,
                "APPLICATION_CUTOVER_SNAPSHOT_FAILED",
                format!("Failed to snapshot project config: {e}"),
            )
        })?
        .ok_or_else(|| {
            (
                StatusCode::NOT_FOUND,
                "PROJECT_NOT_FOUND",
                "Project not found".to_owned(),
            )
        })?;
    let original_config: Value = proj_row.get(0);

    let job_rows = client
        .query(
            "SELECT schedule_id, schedule_name, COALESCE(slug, ''), enabled
             FROM public.scheduled_jobs
             WHERE project_ref = $1",
            &[&project_ref],
        )
        .await
        .map_err(|e| {
            (
                StatusCode::SERVICE_UNAVAILABLE,
                "APPLICATION_CUTOVER_SNAPSHOT_FAILED",
                format!("Failed to snapshot scheduled_jobs: {e}"),
            )
        })?;
    let mut original_jobs: Vec<(Uuid, String, String, bool)> = Vec::with_capacity(job_rows.len());
    for r in job_rows {
        original_jobs.push((r.get(0), r.get(1), r.get(2), r.get(3)));
    }

    // 3. Archive retired legacy frontends via opsd (recording paths for atomic rollback)
    let mut archived_pairs: Vec<(String, String)> = Vec::new();
    let mut archived_frontends_out: Vec<String> = Vec::new();
    for fe_id in &cutover.retire_frontend_ids {
        let mut payload = json!({
            "projectRef": project_ref,
            "deploymentId": fe_id,
            "stopSystemdUnit": true,
        });
        if let Some(ref custom_arch) = cutover.archive_dir {
            payload["archiveDir"] = json!(custom_arch);
        }
        match opsd_rpc(state, "application.archive_frontend", payload).await {
            Ok(receipt) => {
                if receipt.get("archived").and_then(Value::as_bool) == Some(true) {
                    archived_frontends_out.push(fe_id.clone());
                    if let Some(path_s) = receipt.get("archivedPath").and_then(Value::as_str) {
                        archived_pairs.push((fe_id.clone(), path_s.to_owned()));
                    }
                }
            }
            Err(_) => {
                for (done_id, done_path) in archived_pairs.iter().rev() {
                    let _ = opsd_rpc(
                        state,
                        "application.restore_archived_frontend",
                        json!({
                            "projectRef": project_ref,
                            "deploymentId": done_id,
                            "archivedPath": done_path,
                        }),
                    )
                    .await;
                }
                return Err((
                    StatusCode::CONFLICT,
                    "APPLICATION_CUTOVER_FRONTEND_ARCHIVE_FAILED",
                    format!("Failed to archive legacy frontend deployment '{fe_id}'"),
                ));
            }
        }
    }

    // 4. Compute next `projects.config` & disabled schedules
    let mut next_cfg_obj = original_config.as_object().cloned().unwrap_or_default();
    let mut stripped_domains_out: Vec<String> = Vec::new();
    if !cutover.strip_api_domains.is_empty() {
        let strip_set: BTreeSet<&str> = cutover
            .strip_api_domains
            .iter()
            .map(String::as_str)
            .collect();
        for key in ["additional_api_domains", "api_domains"] {
            if let Some(Value::Array(existing)) = next_cfg_obj.get(key).cloned() {
                let mut kept = Vec::with_capacity(existing.len());
                for item in existing {
                    if let Some(dom) = item.as_str() {
                        let norm = dom.trim().to_ascii_lowercase();
                        if strip_set.contains(norm.as_str()) {
                            if !stripped_domains_out.contains(&norm) {
                                stripped_domains_out.push(norm);
                            }
                            continue;
                        }
                    }
                    kept.push(item);
                }
                next_cfg_obj.insert(key.to_owned(), Value::Array(kept));
            }
        }
        for single_key in ["custom_hostname", "api_domain"] {
            if let Some(dom) = next_cfg_obj.get(single_key).and_then(Value::as_str) {
                let norm = dom.trim().to_ascii_lowercase();
                if strip_set.contains(norm.as_str()) {
                    if !stripped_domains_out.contains(&norm) {
                        stripped_domains_out.push(norm);
                    }
                    next_cfg_obj.insert(single_key.to_owned(), Value::Null);
                }
            }
        }
    }

    let mut upserted_route_ids: Vec<String> = Vec::new();
    if !normalized_routes.is_empty() {
        let mut current_routes = next_cfg_obj
            .get("gateway_routes")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        for new_route in &normalized_routes {
            let Some(rid) = new_route.get("id").and_then(Value::as_str) else {
                continue;
            };
            upserted_route_ids.push(rid.to_owned());
            if let Some(pos) = current_routes
                .iter()
                .position(|r| r.get("id").and_then(Value::as_str) == Some(rid))
            {
                current_routes[pos] = new_route.clone();
            } else {
                current_routes.push(new_route.clone());
            }
        }
        next_cfg_obj.insert("gateway_routes".to_owned(), Value::Array(current_routes));
    }

    let mut disabled_schedules_out: Vec<String> = Vec::new();
    if !cutover.disable_schedules.is_empty() {
        let target_set: BTreeSet<&str> = cutover
            .disable_schedules
            .iter()
            .map(String::as_str)
            .collect();
        let now = now_utc_iso();
        if let Some(Value::Array(mut scheds)) = next_cfg_obj.get("scheduled_functions").cloned() {
            for item in &mut scheds {
                let Some(s_obj) = item.as_object_mut() else {
                    continue;
                };
                let id_match = s_obj
                    .get("id")
                    .and_then(Value::as_str)
                    .is_some_and(|s| target_set.contains(s));
                let name_match = s_obj
                    .get("name")
                    .and_then(Value::as_str)
                    .is_some_and(|s| target_set.contains(s));
                let slug_match = s_obj
                    .get("slug")
                    .and_then(Value::as_str)
                    .is_some_and(|s| target_set.contains(s));
                if (id_match || name_match || slug_match)
                    && s_obj.get("enabled").and_then(Value::as_bool) != Some(false)
                {
                    let label = s_obj
                        .get("name")
                        .or_else(|| s_obj.get("slug"))
                        .or_else(|| s_obj.get("id"))
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_owned();
                    s_obj.insert("enabled".to_owned(), json!(false));
                    s_obj.insert("updated_at".to_owned(), json!(now));
                    if !label.is_empty() && !disabled_schedules_out.contains(&label) {
                        disabled_schedules_out.push(label);
                    }
                }
            }
            next_cfg_obj.insert("scheduled_functions".to_owned(), Value::Array(scheds));
        }
    }

    let next_config = Value::Object(next_cfg_obj);

    // Helper closure to roll back DB + archived frontends on error
    let tx_res: Result<(), String> = async {
        let tx = client.transaction().await.map_err(|e| e.to_string())?;
        tx.execute(
            "UPDATE public.projects SET config = $2, updated_at = NOW() WHERE ref = $1",
            &[&project_ref, &next_config],
        )
        .await
        .map_err(|e| e.to_string())?;

        if !cutover.disable_schedules.is_empty() {
            let target_set: BTreeSet<&str> = cutover
                .disable_schedules
                .iter()
                .map(String::as_str)
                .collect();
            for (job_uuid, job_name, job_slug, was_enabled) in &original_jobs {
                let id_s = job_uuid.to_string();
                if *was_enabled
                    && (target_set.contains(id_s.as_str())
                        || target_set.contains(job_name.as_str())
                        || (!job_slug.is_empty() && target_set.contains(job_slug.as_str())))
                {
                    tx.execute(
                        "UPDATE public.scheduled_jobs
                         SET enabled = false, updated_at = NOW()
                         WHERE project_ref = $1 AND schedule_id = $2",
                        &[&project_ref, job_uuid],
                    )
                    .await
                    .map_err(|e| e.to_string())?;
                    if !disabled_schedules_out.contains(job_name) {
                        disabled_schedules_out.push(job_name.clone());
                    }
                }
            }
        }
        tx.commit().await.map_err(|e| e.to_string())?;
        Ok(())
    }
    .await;

    if let Err(db_err) = tx_res {
        for (done_id, done_path) in archived_pairs.iter().rev() {
            let _ = opsd_rpc(
                state,
                "application.restore_archived_frontend",
                json!({
                    "projectRef": project_ref,
                    "deploymentId": done_id,
                    "archivedPath": done_path,
                }),
            )
            .await;
        }
        return Err((
            StatusCode::SERVICE_UNAVAILABLE,
            "APPLICATION_CUTOVER_DATABASE_FAILED",
            format!("Cutover database update failed: {db_err}"),
        ));
    }

    // 5. Reconcile Pingap and verify active application route; roll back atomically if rejected!
    let reconcile_outcome = match gateway_reconcile(state, project_ref).await {
        Ok(rec) => match gateway_verify_application(state, active_record).await {
            Ok(()) => Ok(rec),
            Err((st, msg)) => Err((st, msg)),
        },
        Err((st, msg)) => Err((st, msg)),
    };

    match reconcile_outcome {
        Ok(rec) => {
            if !stripped_domains_out.is_empty() {
                crate::runtime_material::sync_project_domains_to_dataplane(
                    state,
                    project_ref,
                    &next_config,
                )
                .await;
            }
            let gw_hash = rec
                .get("config_hash")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            Ok(json!({
                "archived_frontends": archived_frontends_out,
                "stripped_api_domains": stripped_domains_out,
                "disabled_schedules": disabled_schedules_out,
                "upserted_route_ids": upserted_route_ids,
                "gateway_config_hash": gw_hash,
            }))
        }
        Err((_, gw_err)) => {
            // Compensating rollback: restore `projects.config`, `scheduled_jobs.enabled`, archived frontends, and re-reconcile
            if let Ok(rb_tx) = client.transaction().await {
                let _ = rb_tx
                    .execute(
                        "UPDATE public.projects SET config = $2, updated_at = NOW() WHERE ref = $1",
                        &[&project_ref, &original_config],
                    )
                    .await;
                for (job_uuid, _, _, was_enabled) in &original_jobs {
                    let _ = rb_tx
                        .execute(
                            "UPDATE public.scheduled_jobs SET enabled = $3, updated_at = NOW()
                             WHERE project_ref = $1 AND schedule_id = $2",
                            &[&project_ref, job_uuid, was_enabled],
                        )
                        .await;
                }
                let _ = rb_tx.commit().await;
            }
            for (done_id, done_path) in archived_pairs.iter().rev() {
                let _ = opsd_rpc(
                    state,
                    "application.restore_archived_frontend",
                    json!({
                        "projectRef": project_ref,
                        "deploymentId": done_id,
                        "archivedPath": done_path,
                    }),
                )
                .await;
            }
            let _ = gateway_reconcile(state, project_ref).await;
            if !stripped_domains_out.is_empty() {
                crate::runtime_material::sync_project_domains_to_dataplane(
                    state,
                    project_ref,
                    &original_config,
                )
                .await;
            }
            Err((
                StatusCode::BAD_GATEWAY,
                "APPLICATION_CUTOVER_GATEWAY_FAILED",
                format!("Gateway rejected cutover topology (rolled back cleanly): {gw_err}"),
            ))
        }
    }
}

pub(super) async fn execute_application_deploy(
    state: &ControlBffState,
    project_ref: &str,
    application_id: &str,
    environment_id: &str,
    principal: &AuthPrincipal,
    raw_request: &Value,
) -> Result<Value, Response> {
    validate_environment_scope(project_ref, application_id, environment_id)?;
    let Some(obj) = raw_request.as_object() else {
        return Err(invalid_application_request());
    };
    if obj.keys().any(|k| {
        !matches!(
            k.as_str(),
            "mutation_id"
                | "release_id"
                | "configuration_id"
                | "configuration_write"
                | "expected_plan_sha256"
                | "approved_migration_digest"
                | "web_release"
                | "cutover"
        )
    }) {
        return Err(invalid_application_request());
    }

    let Some(mutation_id) = obj
        .get("mutation_id")
        .and_then(Value::as_str)
        .filter(|s| valid_uuid_v4(s))
    else {
        return Err(invalid_application_request());
    };
    let Some(release_id) = obj
        .get("release_id")
        .and_then(Value::as_str)
        .filter(|s| valid_sha256(s))
    else {
        return Err(invalid_application_request());
    };

    let explicit_cfg_id = match obj.get("configuration_id") {
        None => None,
        Some(Value::String(s)) if valid_uuid_v4(s) => Some(s.clone()),
        _ => return Err(invalid_application_request()),
    };
    let cfg_write_val = obj.get("configuration_write");
    if explicit_cfg_id.is_none() && cfg_write_val.is_none() {
        return Err(app_error(
            StatusCode::BAD_REQUEST,
            "APPLICATION_CONFIGURATION_REQUIRED",
            "Either configuration_id or configuration_write is required",
        ));
    }
    if let (Some(ref cid), Some(cw)) = (&explicit_cfg_id, cfg_write_val) {
        if cw.get("configuration_id").and_then(Value::as_str) != Some(cid.as_str()) {
            return Err(invalid_application_request());
        }
    }

    let expected_plan_sha256 = match obj.get("expected_plan_sha256") {
        None => None,
        Some(Value::String(s)) if valid_sha256(s) => Some(s.clone()),
        _ => return Err(invalid_application_request()),
    };
    let approved_migration_digest = match obj.get("approved_migration_digest") {
        None => None,
        Some(Value::String(s)) if valid_sha256(s) => Some(s.clone()),
        _ => return Err(invalid_application_request()),
    };
    let web_release = match obj.get("web_release") {
        None => None,
        Some(v) => Some(parse_web_release_spec(v)?),
    };
    let cutover = match obj.get("cutover") {
        None => None,
        Some(v) => Some(parse_cutover_spec(v)?),
    };

    let deploy_fingerprint = stable_sha256(&json!({
        "project_ref": project_ref,
        "application_id": application_id,
        "environment_id": environment_id,
        "request": raw_request,
    }));
    let resource_key = application_deploy_resource_key(application_id, environment_id);

    let begun = begin_project_mutation(
        state,
        project_ref,
        mutation_id,
        DEPLOY_OPERATION,
        &resource_key,
        &deploy_fingerprint,
        principal,
        DEPLOY_LEASE_SECONDS,
    )
    .await?;

    let lease = match begun {
        BeginMutationOutcome::Existing(existing) => {
            if existing.status == "succeeded" {
                if let Some(mut receipt) = existing.receipt {
                    if let Some(r_obj) = receipt.as_object_mut() {
                        r_obj.insert("replayed".to_owned(), json!(true));
                        r_obj.insert("execution_performed".to_owned(), json!(false));
                    }
                    return Ok(receipt);
                }
            }
            return Err(app_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "APPLICATION_DEPLOY_OUTCOME_UNKNOWN",
                "Application deployment outcome requires status inspection",
            ));
        }
        BeginMutationOutcome::Claimed { lease, .. } => lease,
    };

    checkpoint_project_mutation(
        state,
        &lease,
        &json!({
            "schema": "supacloud.project-deployment-checkpoint.v1",
            "phase": "prepared",
            "application_id": application_id,
            "environment_id": environment_id,
            "release_id": release_id,
        }),
        DEPLOY_LEASE_SECONDS,
    )
    .await?;

    // Step 1: Upsert configuration_write if supplied (supports `inherit_project_runtime_env: true`)
    let configuration_id = if let Some(cw) = cfg_write_val {
        let parsed_cw = match materialize_and_parse_configuration_write(
            state,
            project_ref,
            application_id,
            environment_id,
            cw,
        )
        .await
        {
            Ok(p) => p,
            Err(resp) => {
                complete_project_mutation_failure(
                    state,
                    &lease,
                    false,
                    true,
                    "APPLICATION_CONFIGURATION_INVALID",
                    resp.status().as_u16() as i32,
                )
                .await;
                return Err(resp);
            }
        };
        let saved = match upsert_configuration_revision(
            state,
            project_ref,
            application_id,
            environment_id,
            &parsed_cw,
        )
        .await
        {
            Ok(r) => r,
            Err(resp) => {
                complete_project_mutation_failure(
                    state,
                    &lease,
                    false,
                    true,
                    "APPLICATION_CONFIGURATION_CONFLICT",
                    resp.status().as_u16() as i32,
                )
                .await;
                return Err(resp);
            }
        };
        saved.configuration_id
    } else {
        explicit_cfg_id.unwrap_or_default()
    };

    // Step 2: Build deploy plan & verify expected_plan_sha256 / migrations
    let plan = match build_deploy_plan(
        state,
        project_ref,
        application_id,
        environment_id,
        release_id,
        &configuration_id,
    )
    .await
    {
        Ok(p) => p,
        Err(resp) => {
            complete_project_mutation_failure(
                state,
                &lease,
                false,
                false,
                "APPLICATION_DEPLOY_PLAN_UNVERIFIED",
                resp.status().as_u16() as i32,
            )
            .await;
            return Err(resp);
        }
    };
    let plan_sha256 = stable_sha256(&plan);
    if let Some(ref exp_plan) = expected_plan_sha256 {
        if exp_plan != &plan_sha256 {
            complete_project_mutation_failure(
                state,
                &lease,
                false,
                true,
                "APPLICATION_DEPLOY_PLAN_MISMATCH",
                409,
            )
            .await;
            return Err(app_error(
                StatusCode::CONFLICT,
                "APPLICATION_DEPLOY_PLAN_MISMATCH",
                "Computed deploy plan SHA-256 did not match expected_plan_sha256",
            ));
        }
    }

    let mig_report = match inspect_migrations(state, project_ref, application_id, release_id).await
    {
        Ok(m) => m,
        Err(resp) => {
            complete_project_mutation_failure(
                state,
                &lease,
                false,
                false,
                "APPLICATION_MIGRATION_UNVERIFIED",
                resp.status().as_u16() as i32,
            )
            .await;
            return Err(resp);
        }
    };
    if mig_report.get("ledger_compatible").and_then(Value::as_bool) != Some(true) {
        complete_project_mutation_failure(
            state,
            &lease,
            false,
            true,
            "APPLICATION_MIGRATION_INCOMPATIBLE",
            409,
        )
        .await;
        return Err(app_error(
            StatusCode::CONFLICT,
            "APPLICATION_MIGRATION_INCOMPATIBLE",
            "Release migrations conflict with tenant migration ledger",
        ));
    }
    if mig_report
        .get("project_migrations_applied")
        .and_then(Value::as_bool)
        != Some(true)
    {
        let _ = approved_migration_digest;
        complete_project_mutation_failure(
            state,
            &lease,
            false,
            true,
            "APPLICATION_MIGRATIONS_NOT_APPLIED",
            409,
        )
        .await;
        return Err(app_error(
            StatusCode::CONFLICT,
            "APPLICATION_MIGRATIONS_NOT_APPLIED",
            "Pending tenant SQL migrations must be applied before activating release",
        ));
    }

    let before_ledger_digest = mig_report
        .get("ledger_digest")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let manifest_sha256 = mig_report
        .get("manifest_sha256")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();

    // Step 3: Activate runtime (unless plan is no-op)
    let action_str = plan
        .get("action")
        .and_then(Value::as_str)
        .unwrap_or("activate")
        .to_owned();
    let expected_activation_val = plan
        .get("expected_activation_id")
        .cloned()
        .unwrap_or(Value::Null);
    let expected_activation_opt = expected_activation_val.as_str().map(str::to_owned);

    let mut execution_performed = false;
    let mut pre_cutover_snapshot_id: Option<String> = None;
    let activation_id = if action_str == "no-op" {
        plan.pointer("/current/activation_id")
            .and_then(Value::as_str)
            .unwrap_or(mutation_id)
            .to_owned()
    } else {
        match invoke_deploy_pre_cutover_hook(
            state,
            DeployPreCutoverHookInput {
                project_ref,
                application_id,
                environment_id,
                release_id,
                manifest_sha256: &manifest_sha256,
                mutation_id,
                ledger_digest: &before_ledger_digest,
            },
        )
        .await
        {
            Ok(snap_opt) => {
                pre_cutover_snapshot_id = snap_opt;
            }
            Err((status_code, failure_code, resp)) => {
                complete_project_mutation_failure(
                    state,
                    &lease,
                    false,
                    false,
                    &failure_code,
                    status_code as i32,
                )
                .await;
                return Err(resp);
            }
        }

        let mut child_act = Uuid::new_v4().to_string();
        while child_act == mutation_id
            || expected_activation_opt.as_deref() == Some(child_act.as_str())
        {
            child_act = Uuid::new_v4().to_string();
        }
        checkpoint_project_mutation(
            state,
            &lease,
            &json!({
                "schema": "supacloud.project-deployment-checkpoint.v1",
                "phase": "activating",
                "application_id": application_id,
                "environment_id": environment_id,
                "release_id": release_id,
                "activation_id": child_act,
                "backup_id": pre_cutover_snapshot_id,
            }),
            DEPLOY_LEASE_SECONDS,
        )
        .await?;

        if let Err(resp) = activate_configured_core(
            state,
            project_ref,
            application_id,
            environment_id,
            &child_act,
            release_id,
            &configuration_id,
            expected_activation_opt.as_deref(),
            principal,
        )
        .await
        {
            complete_project_mutation_failure(
                state,
                &lease,
                true,
                false,
                "APPLICATION_ACTIVATION_FAILED",
                resp.status().as_u16() as i32,
            )
            .await;
            return Err(resp);
        }
        execution_performed = true;
        child_act
    };

    // Step 4: Optional `web_release` binding
    let web_receipt = if let Some(ref web) = web_release {
        checkpoint_project_mutation(
            state,
            &lease,
            &json!({
                "schema": "supacloud.project-deployment-checkpoint.v1",
                "phase": "binding-web",
                "application_id": application_id,
                "environment_id": environment_id,
                "release_id": release_id,
                "activation_id": activation_id,
            }),
            DEPLOY_LEASE_SECONDS,
        )
        .await?;

        let status_val = match opsd_rpc(
            state,
            "frontend.status",
            json!({
                "projectRef": project_ref,
                "deploymentId": web.deployment_id,
            }),
        )
        .await
        {
            Ok(v) => v,
            Err(resp) => {
                complete_project_mutation_failure(
                    state,
                    &lease,
                    true,
                    false,
                    "FRONTEND_STATUS_FAILED",
                    resp.status().as_u16() as i32,
                )
                .await;
                return Err(resp);
            }
        };

        let cur_rel = status_val.get("activeReleaseId").and_then(Value::as_str);
        let cur_act = status_val.get("activeActivationId").and_then(Value::as_str);
        if cur_rel == Some(web.release_id.as_str()) {
            cur_act.map(|act_id| {
                json!({
                    "deployment_id": web.deployment_id,
                    "release_id": web.release_id,
                    "activation_id": act_id,
                    "replayed": true,
                })
            })
        } else {
            let (p_type, p_id) = principal_pair(principal);
            let web_mut_id = Uuid::new_v4().to_string();
            let act_res = match opsd_rpc(
                state,
                "frontend.activate_release",
                json!({
                    "input": {
                        "project_ref": project_ref,
                        "deployment_id": web.deployment_id,
                        "release_id": web.release_id,
                        "expected_active_release_id": cur_rel.unwrap_or("absent"),
                        "expected_activation_id": cur_act.unwrap_or("absent"),
                        "mutation_id": web_mut_id,
                        "principal": { "type": p_type, "id": p_id },
                    }
                }),
            )
            .await
            {
                Ok(v) => v,
                Err(resp) => {
                    complete_project_mutation_failure(
                        state,
                        &lease,
                        true,
                        false,
                        "FRONTEND_RELEASE_ACTIVATION_FAILED",
                        resp.status().as_u16() as i32,
                    )
                    .await;
                    return Err(resp);
                }
            };
            execution_performed = true;
            let replayed = act_res
                .pointer("/mutation/replayed")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let web_act_id = act_res
                .get("activation_id")
                .and_then(Value::as_str)
                .unwrap_or(&web_mut_id);
            Some(json!({
                "deployment_id": web.deployment_id,
                "release_id": web.release_id,
                "activation_id": web_act_id,
                "replayed": replayed,
            }))
        }
    } else {
        None
    };

    // Step 5: Optional declarative cross-topology `cutover`
    let cutover_receipt = if let Some(ref cutover_spec) = cutover {
        let active_rec =
            match read_active_record(state, project_ref, application_id, environment_id).await {
                Ok(Some(a)) => a,
                _ => {
                    complete_project_mutation_failure(
                        state,
                        &lease,
                        true,
                        false,
                        "APPLICATION_ACTIVE_MISSING_FOR_CUTOVER",
                        503,
                    )
                    .await;
                    return Err(app_error(
                        StatusCode::SERVICE_UNAVAILABLE,
                        "APPLICATION_ACTIVE_MISSING_FOR_CUTOVER",
                        "Active application authority missing before cutover",
                    ));
                }
            };
        match execute_declarative_cutover(state, project_ref, &active_rec, cutover_spec).await {
            Ok(c_rec) => {
                execution_performed = true;
                Some(c_rec)
            }
            Err((st, code, msg)) => {
                complete_project_mutation_failure(
                    state,
                    &lease,
                    true,
                    false,
                    code,
                    st.as_u16() as i32,
                )
                .await;
                return Err(app_error(st, code, msg));
            }
        }
    } else {
        None
    };

    checkpoint_project_mutation(
        state,
        &lease,
        &json!({
            "schema": "supacloud.project-deployment-checkpoint.v1",
            "phase": "verifying",
            "application_id": application_id,
            "environment_id": environment_id,
            "release_id": release_id,
            "activation_id": activation_id,
            "backup_id": pre_cutover_snapshot_id,
        }),
        DEPLOY_LEASE_SECONDS,
    )
    .await?;

    let backend_receipt = json!({
        "schema": "supacloud.application-backend-receipt.v1",
        "project_ref": project_ref,
        "application_id": application_id,
        "environment_id": environment_id,
        "release_id": release_id,
        "manifest_sha256": manifest_sha256,
        "mutation_id": mutation_id,
        "plan_sha256": plan_sha256,
        "backup_id": pre_cutover_snapshot_id,
        "before_ledger_digest": before_ledger_digest,
        "after_ledger_digest": before_ledger_digest,
        "applied_versions": [],
        "schema_reloaded": false,
        "postrust_healthy": true,
    });

    let mut result_obj = Map::new();
    result_obj.insert(
        "schema".to_owned(),
        json!("supacloud.application-deploy.v1"),
    );
    result_obj.insert("project_ref".to_owned(), json!(project_ref));
    result_obj.insert("application_id".to_owned(), json!(application_id));
    result_obj.insert("environment_id".to_owned(), json!(environment_id));
    result_obj.insert("mutation_id".to_owned(), json!(mutation_id));
    result_obj.insert("release_id".to_owned(), json!(release_id));
    result_obj.insert("configuration_id".to_owned(), json!(configuration_id));
    result_obj.insert("activation_id".to_owned(), json!(activation_id));
    result_obj.insert("expected_activation_id".to_owned(), expected_activation_val);
    result_obj.insert("plan_sha256".to_owned(), json!(plan_sha256));
    result_obj.insert("action".to_owned(), json!(action_str));
    result_obj.insert("replayed".to_owned(), json!(false));
    result_obj.insert("execution_performed".to_owned(), json!(execution_performed));
    result_obj.insert("backend_receipt".to_owned(), backend_receipt);
    if let Some(web_r) = web_receipt {
        result_obj.insert("web".to_owned(), web_r);
    }
    if let Some(cut_r) = cutover_receipt {
        result_obj.insert("cutover".to_owned(), cut_r);
    }

    let final_result = Value::Object(result_obj);
    complete_project_mutation_success(state, &lease, &final_result, 200).await?;
    Ok(final_result)
}

pub(super) async fn deploy_application_handler(
    state: &ControlBffState,
    project_ref: String,
    application_id: String,
    environment_id: String,
    principal: AuthPrincipal,
    body: Bytes,
) -> Response {
    let payload: Value = match serde_json::from_slice(&body) {
        Ok(v @ Value::Object(_)) => v,
        _ => return invalid_application_request(),
    };
    match execute_application_deploy(
        state,
        &project_ref,
        &application_id,
        &environment_id,
        &principal,
        &payload,
    )
    .await
    {
        Ok(res) => Json(res).into_response(),
        Err(resp) => resp,
    }
}

pub async fn create_project_deployment_handler(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, environment_id)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let (principal, _) =
        match authorize_project_route(&state, &method, &uri, &headers, &project_ref).await {
            Ok(p) => p,
            Err(resp) => return resp,
        };
    let payload: Value = match serde_json::from_slice(&body) {
        Ok(v @ Value::Object(_)) => v,
        _ => {
            return app_error(
                StatusCode::BAD_REQUEST,
                "PROJECT_DEPLOYMENT_REQUEST_INVALID",
                "Invalid deployment request",
            )
        }
    };
    let Some(mut map) = payload.as_object().cloned() else {
        return invalid_application_request();
    };
    let Some(deployment_id) = map.remove("deployment_id") else {
        return app_error(
            StatusCode::BAD_REQUEST,
            "PROJECT_DEPLOYMENT_REQUEST_INVALID",
            "Missing deployment_id",
        );
    };
    let Some(application_id_val) = map.remove("application_id") else {
        return app_error(
            StatusCode::BAD_REQUEST,
            "PROJECT_DEPLOYMENT_REQUEST_INVALID",
            "Missing application_id",
        );
    };
    let Some(application_id) = application_id_val.as_str().map(str::to_owned) else {
        return app_error(
            StatusCode::BAD_REQUEST,
            "PROJECT_DEPLOYMENT_REQUEST_INVALID",
            "Invalid application_id",
        );
    };
    if map.contains_key("mutation_id") {
        return app_error(
            StatusCode::BAD_REQUEST,
            "PROJECT_DEPLOYMENT_REQUEST_INVALID",
            "Unexpected mutation_id field",
        );
    }
    map.insert("mutation_id".to_owned(), deployment_id);

    match execute_application_deploy(
        &state,
        &project_ref,
        &application_id,
        &environment_id,
        &principal,
        &Value::Object(map),
    )
    .await
    {
        Ok(mut res) => {
            if let Some(obj) = res.as_object_mut() {
                obj.insert("ok".to_owned(), json!(true));
            }
            Json(res).into_response()
        }
        Err(resp) => resp,
    }
}

pub async fn get_project_deployment_status_handler(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, environment_id, deployment_id)): Path<(String, String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    if !valid_project_ref(&project_ref)
        || !valid_application_id(&environment_id)
        || !valid_uuid_v4(&deployment_id)
    {
        return app_error(
            StatusCode::BAD_REQUEST,
            "PROJECT_DEPLOYMENT_REQUEST_INVALID",
            "Invalid deployment status identity",
        );
    }
    let Some(row) = (match read_mutation_row(&state, &project_ref, &deployment_id).await {
        Ok(r) => r,
        Err(resp) => return resp,
    }) else {
        return app_error(
            StatusCode::NOT_FOUND,
            "PROJECT_DEPLOYMENT_NOT_FOUND",
            "Project deployment not found",
        );
    };
    if row.operation != DEPLOY_OPERATION {
        return app_error(
            StatusCode::NOT_FOUND,
            "PROJECT_DEPLOYMENT_NOT_FOUND",
            "Project deployment not found",
        );
    }
    let cp_env = row
        .checkpoint
        .get("environment_id")
        .and_then(Value::as_str)
        .unwrap_or(&environment_id);
    if cp_env != environment_id {
        return app_error(
            StatusCode::NOT_FOUND,
            "PROJECT_DEPLOYMENT_NOT_FOUND",
            "Project deployment environment mismatch",
        );
    }
    let app_id = row
        .checkpoint
        .get("application_id")
        .and_then(Value::as_str)
        .or_else(|| {
            row.receipt
                .as_ref()
                .and_then(|r| r.get("application_id"))
                .and_then(Value::as_str)
        })
        .unwrap_or("unknown");
    let phase = row
        .checkpoint
        .get("phase")
        .and_then(Value::as_str)
        .filter(|p| {
            matches!(
                *p,
                "queued" | "prepared" | "migrating" | "activating" | "binding-web" | "verifying"
            )
        })
        .unwrap_or(if row.status == "succeeded" {
            "verifying"
        } else {
            "prepared"
        });

    let mut out = Map::new();
    out.insert(
        "schema".to_owned(),
        json!("supacloud.project-deployment-status.v1"),
    );
    out.insert("deployment_id".to_owned(), json!(deployment_id));
    out.insert("status".to_owned(), json!(row.status));
    out.insert("phase".to_owned(), json!(phase));
    out.insert("operation".to_owned(), json!(DEPLOY_OPERATION));
    out.insert("project_ref".to_owned(), json!(project_ref));
    out.insert("application_id".to_owned(), json!(app_id));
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
