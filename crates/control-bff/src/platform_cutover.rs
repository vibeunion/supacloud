//! Multi-tenant host cutover telemetry admission gate (`GET /v1/platform/cutover-plan`,
//! `POST /v1/platform/cutover`, and `POST /v1/platform/api-keys/retire-legacy`).

use crate::api_key_legacy_policy::{
    evaluate_legacy_api_key_policy, persist_legacy_api_keys_enabled,
};
use crate::project_functions::inspect_and_reactivate_project_functions_compat;
use crate::state::{authorize_admin, json_error, now_utc_iso, ControlBffState};
use axum::extract::{Query, State};
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::sync::Arc;
use supacloud_contracts::{
    snapshot_all_deprecated_signals, snapshot_project_deprecated_signals,
    CatalogDeprecatedGucOffender, DeprecatedContractSignal, DeprecatedSignalSummary,
    PlatformCutoverApplyRequest, PlatformCutoverPlan, PlatformCutoverReceipt,
    PlatformRetireLegacyKeysProjectOutcome, PlatformRetireLegacyKeysReceipt,
    PlatformRetireLegacyKeysRequest, TenantCutoverBlocker, TenantCutoverReadiness,
    CURRENT_EDGE_RUNTIME_COMPAT_EPOCH, MIN_EDGE_RUNTIME_COMPAT_EPOCH, PLATFORM_CUTOVER_PLAN_SCHEMA,
    PLATFORM_CUTOVER_RECEIPT_SCHEMA, PLATFORM_LEGACY_KEY_RETIREMENT_RECEIPT_SCHEMA,
};
use supacloud_meta_db::AuditEventRecord;
use supacloud_runtime_core::security::format_iso8601_utc_ms;
use uuid::Uuid;

#[derive(Debug, Default, Deserialize)]
pub struct CutoverPlanQuery {
    #[serde(default)]
    pub target_version: Option<String>,
    #[serde(default)]
    pub window_hours: Option<u32>,
    #[serde(default)]
    pub project_ref: Option<String>,
}

fn clamp_window_hours(raw: Option<u32>) -> u32 {
    raw.unwrap_or(24).clamp(1, 8760)
}

async fn list_active_projects(state: &ControlBffState) -> Result<Vec<(String, String)>, Response> {
    if let Some(ref pool) = state.meta_pool {
        let client = pool.inner().get().await.map_err(|e| {
            json_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "503",
                format!("control-plane database unavailable: {e}"),
            )
        })?;
        let rows = client
            .query(
                "SELECT ref, status
                 FROM public.projects
                 WHERE deleted_at IS NULL
                 ORDER BY ref ASC",
                &[],
            )
            .await
            .map_err(|e| {
                json_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "500",
                    format!("failed to list projects: {e}"),
                )
            })?;
        return Ok(rows
            .into_iter()
            .map(|r| (r.get::<_, String>(0), r.get::<_, String>(1)))
            .collect());
    }

    let projects: Vec<(String, String)> = state
        .mem
        .lock()
        .projects
        .values()
        .map(|p| (p.project_ref.clone(), p.status.clone()))
        .collect();
    Ok(projects)
}

async fn drain_remote_compat_deltas(
    state: &ControlBffState,
    url: &str,
    bearer_token: Option<&str>,
    fallback_plane: &str,
) -> Vec<(String, DeprecatedContractSignal, String, u64, u64)> {
    let mut req = state
        .http
        .post(url)
        .timeout(std::time::Duration::from_millis(800));
    if let Some(tok) = bearer_token.filter(|t| !t.trim().is_empty()) {
        req = req.bearer_auth(tok.trim());
    }
    let Ok(resp) = req.send().await else {
        return Vec::new();
    };
    if !resp.status().is_success() {
        return Vec::new();
    }
    let Ok(body) = resp.json::<Value>().await else {
        return Vec::new();
    };
    let plane = body
        .get("plane")
        .and_then(Value::as_str)
        .unwrap_or(fallback_plane)
        .to_owned();
    let Some(arr) = body.get("deltas").and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let Some(pref) = item.get("project_ref").and_then(Value::as_str) else {
            continue;
        };
        let Some(sig_raw) = item.get("signal").and_then(Value::as_str) else {
            continue;
        };
        let Some(sig) = DeprecatedContractSignal::parse(sig_raw) else {
            continue;
        };
        let delta = item.get("delta_count").and_then(Value::as_u64).unwrap_or(0);
        let ts = item
            .get("last_seen_epoch_ms")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        if delta > 0 {
            out.push((pref.to_owned(), sig, plane.clone(), delta, ts));
        }
    }
    out
}

/// Flushes local and cross-process (`pingap-edge`, `edge-supervisor`) telemetry deltas
/// additively into `public.tenant_compat_telemetry_hourly` when PostgreSQL MetaDB is configured.
pub async fn flush_compat_telemetry_once(state: &ControlBffState) {
    let Some(ref pool) = state.meta_pool else {
        return;
    };
    let Ok(client) = pool.inner().get().await else {
        return;
    };
    let mut deltas: Vec<(String, DeprecatedContractSignal, String, u64, u64)> =
        supacloud_contracts::drain_deprecated_contract_signal_deltas()
            .into_iter()
            .map(|d| {
                (
                    d.project_ref,
                    d.signal,
                    d.signal.default_plane().to_owned(),
                    d.delta_count,
                    d.last_seen_epoch_ms,
                )
            })
            .collect();

    let edge_gw_url = format!(
        "{}/api/v1/telemetry/compat-drain",
        state.gateway_admin_url.trim_end_matches('/')
    );
    let edge_runtime_base = std::env::var("EDGE_RUNTIME_URL")
        .or_else(|_| std::env::var("SUPACLOUD_EDGE_RUNTIME_URL"))
        .unwrap_or_else(|_| "http://127.0.0.1:9005".to_owned());
    let edge_sup_url = format!(
        "{}/internal/telemetry/compat-drain",
        edge_runtime_base.trim_end_matches('/')
    );
    let edge_token = std::env::var("EDGE_RUNTIME_MASTER_KEY")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| state.master_token.clone());

    let (gw_deltas, sup_deltas) = tokio::join!(
        drain_remote_compat_deltas(
            state,
            &edge_gw_url,
            state.gateway_admin_token.as_deref(),
            "edge-gateway",
        ),
        drain_remote_compat_deltas(
            state,
            &edge_sup_url,
            edge_token.as_deref(),
            "edge-supervisor",
        ),
    );
    deltas.extend(gw_deltas);
    deltas.extend(sup_deltas);

    for (pref, sig, plane, delta, ts_ms) in deltas {
        let delta_i64 = i64::try_from(delta).unwrap_or(i64::MAX);
        let ts_secs = (ts_ms as f64) / 1000.0;
        let _ = client
            .execute(
                "INSERT INTO public.tenant_compat_telemetry_hourly
                   (project_ref, signal, plane, bucket_hour, request_count, last_seen_at)
                 VALUES ($1, $2, $3, date_trunc('hour', NOW()), $4,
                         CASE WHEN $5::double precision > 0 THEN to_timestamp($5::double precision) ELSE NOW() END)
                 ON CONFLICT (project_ref, signal, plane, bucket_hour)
                 DO UPDATE SET
                   request_count = public.tenant_compat_telemetry_hourly.request_count + EXCLUDED.request_count,
                   last_seen_at = GREATEST(public.tenant_compat_telemetry_hourly.last_seen_at, EXCLUDED.last_seen_at)",
                &[&pref, &sig.as_str(), &plane, &delta_i64, &ts_secs],
            )
            .await;
    }
}

/// Spawns a 60-second background loop flushing cross-process compat telemetry deltas into MetaDB.
pub fn spawn_compat_telemetry_flush_loop(state: Arc<ControlBffState>) {
    if state.meta_pool.is_none() {
        return;
    }
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(std::time::Duration::from_secs(60));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        interval.tick().await;
        loop {
            interval.tick().await;
            flush_compat_telemetry_once(&state).await;
        }
    });
}

/// Synchronizes local and cross-process atomic telemetry deltas into `tenant_compat_telemetry_hourly`
/// and queries the aggregated window counts when PostgreSQL MetaDB is configured.
async fn collect_windowed_signals(
    state: &ControlBffState,
    window_hours: u32,
) -> BTreeMap<String, Vec<DeprecatedSignalSummary>> {
    let mut merged: BTreeMap<(String, DeprecatedContractSignal), (u64, Option<String>)> =
        BTreeMap::new();

    if state.meta_pool.is_some() {
        flush_compat_telemetry_once(state).await;
    } else {
        let in_mem = snapshot_all_deprecated_signals();
        for ((pref, sig), (count, ts_ms)) in &in_mem {
            merged.insert(
                (pref.clone(), *sig),
                (*count, ts_ms.map(format_iso8601_utc_ms)),
            );
        }
    }

    if let Some(ref pool) = state.meta_pool {
        if let Ok(client) = pool.inner().get().await {
            let hours_i32 = i32::try_from(window_hours).unwrap_or(24);
            if let Ok(rows) = client
                .query(
                    "SELECT
                       project_ref,
                       signal,
                       SUM(request_count)::bigint AS total_count,
                       to_char(MAX(last_seen_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS last_seen_iso
                     FROM public.tenant_compat_telemetry_hourly
                     WHERE bucket_hour >= NOW() - make_interval(hours => $1)
                     GROUP BY project_ref, signal",
                    &[&hours_i32],
                )
                .await
            {
                for row in rows {
                    let pref: String = row.get(0);
                    let sig_raw: String = row.get(1);
                    let db_count: i64 = row.get(2);
                    let db_last_seen: Option<String> = row.get(3);
                    if let Some(sig) = DeprecatedContractSignal::parse(&sig_raw) {
                        let count_u64 = u64::try_from(db_count.max(0)).unwrap_or(0);
                        if count_u64 > 0 {
                            let entry = merged
                                .entry((pref, sig))
                                .or_insert((0, db_last_seen.clone()));
                            if count_u64 > entry.0 {
                                entry.0 = count_u64;
                            }
                            if entry.1.is_none() {
                                entry.1 = db_last_seen;
                            }
                        }
                    }
                }
            }
        }
    }

    let mut by_project: BTreeMap<String, Vec<DeprecatedSignalSummary>> = BTreeMap::new();
    for ((pref, sig), (count, last_seen_at)) in merged {
        if count == 0 {
            continue;
        }
        by_project
            .entry(pref)
            .or_default()
            .push(DeprecatedSignalSummary {
                signal: sig,
                plane: sig.default_plane().to_owned(),
                count_in_window: count,
                last_seen_at,
            });
    }
    by_project
}

async fn inspect_live_tenant_catalog_gucs(
    state: &ControlBffState,
    project_ref: &str,
) -> Vec<CatalogDeprecatedGucOffender> {
    let Some(base_url) = state.database_url.as_deref() else {
        return Vec::new();
    };
    let db_name = state
        .mem
        .lock()
        .projects
        .get(project_ref)
        .map(|p| p.db_name.clone())
        .unwrap_or_else(|| format!("supa_{project_ref}"));
    let Ok(mut parsed) = url::Url::parse(base_url) else {
        return Vec::new();
    };
    parsed.set_path(&format!("/{db_name}"));
    let Ok(client) = state
        .tenant_pools
        .checkout(project_ref, parsed.as_str(), parsed.as_str())
        .await
    else {
        return Vec::new();
    };
    let sql = r#"
        SELECT
            'function'::text AS object_kind,
            n.nspname::text AS schema_name,
            p.proname::text AS object_name,
            COALESCE(p.prosrc, '')::text AS definition_sql
        FROM pg_catalog.pg_proc p
        JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
          AND p.prosrc ILIKE '%request.jwt.claim.%'
        UNION ALL
        SELECT
            'policy'::text AS object_kind,
            schemaname::text AS schema_name,
            (tablename || '.' || policyname)::text AS object_name,
            (COALESCE(qual, '') || E'\n' || COALESCE(with_check, ''))::text AS definition_sql
        FROM pg_catalog.pg_policies
        WHERE schemaname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
          AND (COALESCE(qual, '') ILIKE '%request.jwt.claim.%'
               OR COALESCE(with_check, '') ILIKE '%request.jwt.claim.%')
        ORDER BY 1, 2, 3
    "#;
    let Ok(rows) = client.query(sql, &[]).await else {
        return Vec::new();
    };

    let mut offenders = Vec::new();
    for row in rows {
        let object_kind: String = row.get(0);
        let schema_name: String = row.get(1);
        let object_name: String = row.get(2);
        let definition_sql: String = row.get(3);
        let classification =
            supacloud_contracts::classify_sql_runtime_compat(std::slice::from_ref(&definition_sql));
        for finding in classification.findings {
            offenders.push(CatalogDeprecatedGucOffender {
                object_kind: object_kind.clone(),
                schema_name: schema_name.clone(),
                object_name: object_name.clone(),
                claim_field: finding.claim_field,
                rule_code: finding.rule_code,
            });
        }
    }
    offenders
}

async fn build_platform_cutover_plan(
    state: &ControlBffState,
    target_version: &str,
    window_hours: u32,
    project_filter: Option<&str>,
) -> Result<PlatformCutoverPlan, Response> {
    let projects = list_active_projects(state).await?;
    let mut signals_by_project = collect_windowed_signals(state, window_hours).await;
    let min_supported_epoch = MIN_EDGE_RUNTIME_COMPAT_EPOCH;
    let target_epoch = CURRENT_EDGE_RUNTIME_COMPAT_EPOCH;

    let mut tenants = Vec::new();
    for (project_ref, status) in projects {
        if let Some(filter) = project_filter {
            if project_ref != filter {
                continue;
            }
        }
        let (auto_reactivatable, hard_blocked, _) =
            inspect_and_reactivate_project_functions_compat(
                &project_ref,
                min_supported_epoch,
                target_epoch,
                false,
            )
            .unwrap_or_default();

        let key_policy = evaluate_legacy_api_key_policy(state, &project_ref).await;
        let legacy_api_keys_enabled = key_policy
            .as_ref()
            .map(|p| p.legacy_api_keys_enabled)
            .unwrap_or(true);
        let legacy_api_keys_ready_to_retire = key_policy
            .as_ref()
            .map(|p| p.ready_to_retire)
            .unwrap_or(false);

        let deprecated_signals = signals_by_project.remove(&project_ref).unwrap_or_default();
        let catalog_guc_offenders = inspect_live_tenant_catalog_gucs(state, &project_ref).await;

        let mut blockers = Vec::new();
        for slug in &hard_blocked {
            blockers.push(TenantCutoverBlocker {
                code: "HARD_INCOMPATIBLE_EDGE_FUNCTION".to_owned(),
                hard: true,
                message: format!(
                    "Edge Function '{slug}' carries retired or invalid compat_flags incompatible with compat_epoch >= {min_supported_epoch}"
                ),
            });
        }
        for offender in &catalog_guc_offenders {
            blockers.push(TenantCutoverBlocker {
                code: "CATALOG_RETIRED_GUC_DETECTED".to_owned(),
                hard: true,
                message: format!(
                    "{} '{}.{}' still references retired GUC 'request.jwt.claim.{}'",
                    offender.object_kind,
                    offender.schema_name,
                    offender.object_name,
                    offender.claim_field
                ),
            });
        }
        for sig in &deprecated_signals {
            blockers.push(TenantCutoverBlocker {
                code: "DEPRECATED_CONTRACT_SIGNAL_ACTIVE".to_owned(),
                hard: false,
                message: format!(
                    "Observed {} '{}' request(s) on plane '{}' within the last {window_hours}h window",
                    sig.count_in_window,
                    sig.signal.as_str(),
                    sig.plane
                ),
            });
        }

        let ready = blockers.is_empty();
        tenants.push(TenantCutoverReadiness {
            project_ref,
            status,
            ready,
            auto_reactivatable_functions: auto_reactivatable,
            hard_blocked_functions: hard_blocked,
            legacy_api_keys_enabled,
            legacy_api_keys_ready_to_retire,
            deprecated_signals,
            catalog_guc_offenders,
            blockers,
        });
    }

    let total_projects = tenants.len();
    let ready_projects = tenants.iter().filter(|t| t.ready).count();
    let blocked_projects = total_projects.saturating_sub(ready_projects);
    let ready = blocked_projects == 0;

    let mut plan = PlatformCutoverPlan {
        schema: PLATFORM_CUTOVER_PLAN_SCHEMA.to_owned(),
        generated_at: now_utc_iso(),
        target_version: target_version.to_owned(),
        window_hours,
        min_supported_compat_epoch: min_supported_epoch,
        target_compat_epoch: target_epoch,
        ready,
        total_projects,
        ready_projects,
        blocked_projects,
        tenants,
        plan_sha256: String::new(),
    };
    plan.plan_sha256 = plan.compute_plan_sha256().map_err(|e| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "PLAN_DIGEST_FAILED",
            e.to_string(),
        )
    })?;
    Ok(plan)
}

/// `GET /v1/platform/cutover-plan`
pub async fn get_platform_cutover_plan(
    State(state): State<Arc<ControlBffState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Query(query): Query<CutoverPlanQuery>,
) -> Response {
    if let Err(resp) = authorize_admin(&state, &method, &uri, &headers).await {
        return resp;
    }
    let target_version = query
        .target_version
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(env!("CARGO_PKG_VERSION"));
    let window_hours = clamp_window_hours(query.window_hours);
    let project_filter = query
        .project_ref
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    match build_platform_cutover_plan(&state, target_version, window_hours, project_filter).await {
        Ok(plan) => Json(plan).into_response(),
        Err(resp) => resp,
    }
}

/// `POST /v1/platform/cutover`
pub async fn apply_platform_cutover(
    State(state): State<Arc<ControlBffState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(payload): Json<PlatformCutoverApplyRequest>,
) -> Response {
    let principal = match authorize_admin(&state, &method, &uri, &headers).await {
        Ok(p) => p,
        Err(resp) => return resp,
    };

    let target_version = payload.target_version.trim();
    if target_version.is_empty() {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "targetVersion must not be empty",
        );
    }
    let window_hours = clamp_window_hours(Some(payload.window_hours));
    let current_plan =
        match build_platform_cutover_plan(&state, target_version, window_hours, None).await {
            Ok(p) => p,
            Err(resp) => return resp,
        };

    // 1. Strict CAS verification against `expectedPlanSha256`
    if !current_plan
        .plan_sha256
        .eq_ignore_ascii_case(payload.expected_plan_sha256.trim())
    {
        return (
            StatusCode::CONFLICT,
            Json(json!({
                "error": "PLAN_STALE_CONFLICT",
                "code": "PLAN_STALE_CONFLICT",
                "message": format!(
                    "Platform cutover plan SHA-256 drifted: expected '{}', current '{}'",
                    payload.expected_plan_sha256, current_plan.plan_sha256
                ),
                "currentPlan": current_plan,
            })),
        )
            .into_response();
    }

    // 2. Fail-Closed blocker admission gate (hard blockers cannot be overridden even with `force: true`)
    let mut active_blockers = Vec::new();
    for tenant in &current_plan.tenants {
        for blocker in &tenant.blockers {
            if blocker.hard || !payload.force {
                active_blockers.push(format!(
                    "{} [{}]: {}",
                    tenant.project_ref, blocker.code, blocker.message
                ));
            }
        }
    }
    if !active_blockers.is_empty() {
        return (
            StatusCode::CONFLICT,
            Json(json!({
                "error": "PLATFORM_CUTOVER_BLOCKED",
                "code": "PLATFORM_CUTOVER_BLOCKED",
                "message": active_blockers.join("; "),
                "currentPlan": current_plan,
            })),
        )
            .into_response();
    }

    // 3. Execute optional compat_epoch reactivation & legacy API key retirement
    let mut reactivated_functions: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut retired_legacy_key_projects = Vec::new();

    for tenant in &current_plan.tenants {
        if payload.auto_reactivate_compat && !tenant.auto_reactivatable_functions.is_empty() {
            match inspect_and_reactivate_project_functions_compat(
                &tenant.project_ref,
                current_plan.min_supported_compat_epoch,
                current_plan.target_compat_epoch,
                true,
            ) {
                Ok((_, _, reactivated)) if !reactivated.is_empty() => {
                    reactivated_functions.insert(tenant.project_ref.clone(), reactivated);
                }
                Ok(_) => {}
                Err(err) => {
                    return json_error(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        "FUNCTION_COMPAT_REACTIVATION_FAILED",
                        format!(
                            "Failed to reactivate Edge Functions for '{}': {err}",
                            tenant.project_ref
                        ),
                    );
                }
            }
        }

        if payload.retire_legacy_keys
            && tenant.legacy_api_keys_enabled
            && tenant.legacy_api_keys_ready_to_retire
        {
            let legacy_jwt_traffic = tenant
                .deprecated_signals
                .iter()
                .find(|s| s.signal == DeprecatedContractSignal::LegacyJwtApiKey)
                .map(|s| s.count_in_window)
                .unwrap_or(0);
            if legacy_jwt_traffic == 0 || payload.force {
                if let Err(resp) =
                    persist_legacy_api_keys_enabled(&state, &tenant.project_ref, false).await
                {
                    return resp;
                }
                retired_legacy_key_projects.push(tenant.project_ref.clone());
            }
        }
    }

    let cutover_id = Uuid::new_v4().to_string();
    let receipt = PlatformCutoverReceipt {
        schema: PLATFORM_CUTOVER_RECEIPT_SCHEMA.to_owned(),
        cutover_id: cutover_id.clone(),
        executed_at: now_utc_iso(),
        target_version: target_version.to_owned(),
        verified_plan_sha256: current_plan.plan_sha256.clone(),
        forced: payload.force,
        reactivated_functions,
        retired_legacy_key_projects,
        evaluated_projects: current_plan.total_projects,
    };

    state
        .audit
        .record_event(AuditEventRecord {
            project_ref: None,
            actor: format!("{principal:?}"),
            actor_type: "operator".to_owned(),
            action: "platform.cutover.apply".to_owned(),
            method: "POST".to_owned(),
            path: "/v1/platform/cutover/apply".to_owned(),
            status: 200,
            ip_address: None,
            user_agent: None,
            request_id: cutover_id.clone(),
            metadata: json!({
                "cutoverId": cutover_id,
                "targetVersion": target_version,
                "verifiedPlanSha256": current_plan.plan_sha256,
                "forced": payload.force,
            }),
        })
        .await;

    Json(receipt).into_response()
}

/// `POST /v1/platform/api-keys/retire-legacy`
pub async fn retire_platform_legacy_api_keys(
    State(state): State<Arc<ControlBffState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(payload): Json<PlatformRetireLegacyKeysRequest>,
) -> Response {
    let principal = match authorize_admin(&state, &method, &uri, &headers).await {
        Ok(p) => p,
        Err(resp) => return resp,
    };

    let window_hours = clamp_window_hours(Some(payload.window_hours));
    let mut signals_by_project = collect_windowed_signals(&state, window_hours).await;

    let target_projects: Vec<String> = if let Some(single) = payload
        .project_ref
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        vec![single.to_owned()]
    } else {
        match list_active_projects(&state).await {
            Ok(list) => list.into_iter().map(|(r, _)| r).collect(),
            Err(resp) => return resp,
        }
    };

    let mut outcomes = Vec::with_capacity(target_projects.len());
    let mut any_active_blocker = false;

    for pref in &target_projects {
        let Some(policy) = evaluate_legacy_api_key_policy(&state, pref).await else {
            return json_error(
                StatusCode::NOT_FOUND,
                "404",
                format!("Project '{pref}' not found"),
            );
        };
        let windowed_uses = signals_by_project
            .remove(pref)
            .and_then(|list| {
                list.into_iter()
                    .find(|s| s.signal == DeprecatedContractSignal::LegacyJwtApiKey)
                    .map(|s| s.count_in_window)
            })
            .unwrap_or_else(|| {
                snapshot_project_deprecated_signals(pref)
                    .get(&DeprecatedContractSignal::LegacyJwtApiKey)
                    .map(|(c, _)| *c)
                    .unwrap_or(policy.checks.observed_legacy_uses_total)
            });

        let mut blockers: Vec<TenantCutoverBlocker> = policy
            .blockers
            .iter()
            .map(|b| TenantCutoverBlocker {
                code: b.code.to_owned(),
                hard: b.hard,
                message: b.message.clone(),
            })
            .collect();

        if windowed_uses > 0 {
            blockers.push(TenantCutoverBlocker {
                code: "OBSERVED_LEGACY_JWT_API_KEY_TRAFFIC".to_owned(),
                hard: false,
                message: format!(
                    "Observed {windowed_uses} legacy HS256 JWT API key request(s) in the last {window_hours}h window"
                ),
            });
        }

        if blockers.iter().any(|b| b.hard || !payload.force) {
            any_active_blocker = true;
        }

        outcomes.push(PlatformRetireLegacyKeysProjectOutcome {
            project_ref: pref.clone(),
            previous_legacy_api_keys_enabled: policy.legacy_api_keys_enabled,
            legacy_api_keys_enabled: policy.legacy_api_keys_enabled,
            retired: false,
            observed_legacy_jwt_uses: windowed_uses,
            blockers,
        });
    }

    if any_active_blocker && !payload.dry_run {
        let blocked_count = outcomes
            .iter()
            .filter(|o| o.blockers.iter().any(|b| b.hard || !payload.force))
            .count();
        let receipt = PlatformRetireLegacyKeysReceipt {
            schema: PLATFORM_LEGACY_KEY_RETIREMENT_RECEIPT_SCHEMA.to_owned(),
            executed_at: now_utc_iso(),
            window_hours,
            dry_run: payload.dry_run,
            ready: false,
            retired_count: 0,
            blocked_count,
            projects: outcomes,
        };
        return (
            StatusCode::CONFLICT,
            Json(json!({
                "error": "LEGACY_API_KEY_RETIREMENT_BLOCKED",
                "code": "LEGACY_API_KEY_RETIREMENT_BLOCKED",
                "message": "One or more target projects failed legacy API key retirement admission checks",
                "receipt": receipt,
            })),
        )
            .into_response();
    }

    let mut retired_count = 0usize;
    if !payload.dry_run {
        for outcome in &mut outcomes {
            if outcome.previous_legacy_api_keys_enabled {
                if let Err(resp) =
                    persist_legacy_api_keys_enabled(&state, &outcome.project_ref, false).await
                {
                    return resp;
                }
                outcome.legacy_api_keys_enabled = false;
                outcome.retired = true;
                retired_count += 1;
            }
        }
        state
            .audit
            .record_event(AuditEventRecord {
                project_ref: payload.project_ref.clone(),
                actor: format!("{principal:?}"),
                actor_type: "operator".to_owned(),
                action: "platform.api_keys.retire_legacy".to_owned(),
                method: "POST".to_owned(),
                path: "/v1/platform/api-keys/retire-legacy".to_owned(),
                status: 200,
                ip_address: None,
                user_agent: None,
                request_id: Uuid::new_v4().to_string(),
                metadata: json!({
                    "retiredCount": retired_count,
                    "windowHours": window_hours,
                    "forced": payload.force,
                }),
            })
            .await;
    }

    let blocked_count = outcomes
        .iter()
        .filter(|o| o.blockers.iter().any(|b| b.hard || !payload.force))
        .count();
    let receipt = PlatformRetireLegacyKeysReceipt {
        schema: PLATFORM_LEGACY_KEY_RETIREMENT_RECEIPT_SCHEMA.to_owned(),
        executed_at: now_utc_iso(),
        window_hours,
        dry_run: payload.dry_run,
        ready: blocked_count == 0,
        retired_count,
        blocked_count,
        projects: outcomes,
    };
    Json(receipt).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api_key_legacy_policy::reset_legacy_api_key_uses_for_test;
    use crate::state::ProjectRuntimeMaterialRecord;
    use axum::body::to_bytes;
    use axum::http::HeaderValue;
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use base64::Engine as _;
    use p256::elliptic_curve::sec1::ToSec1Point as _;
    use supacloud_contracts::record_deprecated_contract_signal;
    use supacloud_meta_db::crypto::{
        generate_publishable_api_key, generate_secret_api_key, hash_secret_api_key,
    };
    use supacloud_meta_db::{
        ControlPlaneAuthResolver, InMemoryProjectCatalogStore, InMemoryStudioSessionStore,
        MemoryAuditSink, ProjectCatalogEntry, StudioSessionManager,
    };
    use tempfile::TempDir;

    fn loopback_endpoint(port: u16) -> String {
        format!("{}://127.0.0.1:{port}", "http")
    }

    fn sample_es256_jwk_json() -> String {
        let secret = p256::SecretKey::from_bytes(&[9u8; 32].into()).expect("valid p256 key");
        let point = secret.public_key().to_sec1_point(false);
        let d = URL_SAFE_NO_PAD.encode(secret.to_bytes());
        let x = URL_SAFE_NO_PAD.encode(point.x().expect("x"));
        let y = URL_SAFE_NO_PAD.encode(point.y().expect("y"));
        json!([{
            "kty": "EC",
            "alg": "ES256",
            "crv": "P-256",
            "use": "sig",
            "kid": "cutover-es256-kid",
            "x": x,
            "y": y,
            "d": d,
        }])
        .to_string()
    }

    #[tokio::test]
    async fn cutover_plan_and_apply_enforce_cas_telemetry_gate_and_retire_legacy_keys() {
        let proj = "cutoverproj000000001";
        reset_legacy_api_key_uses_for_test(Some(proj));

        let tenants_tmp = TempDir::new().expect("tempdir");
        let env_path = tenants_tmp.path().join(format!("{proj}.env"));
        std::fs::write(
            &env_path,
            format!(
                "SUPACLOUD_PROJECT_REF={proj}\nJWT_KEYS='{}'\n",
                sample_es256_jwk_json()
            ),
        )
        .expect("write tenant env");

        let sessions = StudioSessionManager::new(
            Arc::new(InMemoryStudioSessionStore::new()),
            "admin",
            "test-password",
        );
        let auth = ControlPlaneAuthResolver::new(
            Some("master-cutover-token".to_owned()),
            sessions,
            Arc::new(InMemoryProjectCatalogStore::default()),
        );
        let mut bff = ControlBffState::new(
            auth,
            None,
            Arc::new(MemoryAuditSink::new()),
            "0123456789abcdef0123456789abcdef-enc-key",
            "edge-runtime",
            loopback_endpoint(8080),
            loopback_endpoint(9091),
        )
        .with_master_token(Some("master-cutover-token".to_owned()));
        bff.tenants_dir = tenants_tmp.path().to_path_buf();

        let pub_key = generate_publishable_api_key().expect("pub key");
        let sec_key = generate_secret_api_key().expect("sec key");
        let sec_hash = hash_secret_api_key(&sec_key);
        {
            let mut guard = bff.mem.lock();
            guard.projects.insert(
                proj.to_owned(),
                ProjectCatalogEntry {
                    id: "1".to_owned(),
                    project_ref: proj.to_owned(),
                    name: "Cutover Demo".to_owned(),
                    status: "active".to_owned(),
                    region: "local".to_owned(),
                    db_name: format!("supa_{proj}"),
                    db_user: format!("role_{proj}"),
                    secret_key_hash: Some(sec_hash),
                    created_at_iso: "2026-12-28T00:00:00.000Z".to_owned(),
                    updated_at_iso: None,
                },
            );
            guard
                .project_api_keys
                .insert(proj.to_owned(), (pub_key.clone(), sec_key.clone()));
            guard.project_runtime_materials.insert(
                proj.to_owned(),
                ProjectRuntimeMaterialRecord {
                    jwt_secret: "0123456789abcdef0123456789abcdef-jwt-secret".to_owned(),
                    publishable_key: pub_key,
                    secret_key: sec_key,
                    config: json!({}),
                    ..Default::default()
                },
            );
        }

        let state = Arc::new(bff);
        let mut headers = HeaderMap::new();
        headers.insert(
            axum::http::header::AUTHORIZATION,
            HeaderValue::from_static("Bearer master-cutover-token"),
        );

        let plan_uri: Uri = "/v1/platform/cutover-plan?target_version=0.162.0&window_hours=24"
            .parse()
            .unwrap();
        let plan_resp = get_platform_cutover_plan(
            State(Arc::clone(&state)),
            Method::GET,
            plan_uri.clone(),
            headers.clone(),
            Query(CutoverPlanQuery {
                target_version: Some("0.162.0".to_owned()),
                window_hours: Some(24),
                project_ref: None,
            }),
        )
        .await;
        assert_eq!(plan_resp.status(), StatusCode::OK);
        let clean_plan: PlatformCutoverPlan =
            serde_json::from_slice(&to_bytes(plan_resp.into_body(), 64 * 1024).await.unwrap())
                .unwrap();
        assert!(clean_plan.ready);

        // Simulate new deprecated header traffic arriving BEFORE `POST /v1/platform/cutover` -> CAS fails closed with 409 PLAN_STALE_CONFLICT!
        record_deprecated_contract_signal(
            proj,
            DeprecatedContractSignal::LegacyHeaderXProjectRefOnly,
        );
        let apply_uri: Uri = "/v1/platform/cutover".parse().unwrap();
        let stale_resp = apply_platform_cutover(
            State(Arc::clone(&state)),
            Method::POST,
            apply_uri.clone(),
            headers.clone(),
            Json(PlatformCutoverApplyRequest {
                target_version: "0.162.0".to_owned(),
                expected_plan_sha256: clean_plan.plan_sha256.clone(),
                window_hours: 24,
                auto_reactivate_compat: true,
                retire_legacy_keys: false,
                force: false,
            }),
        )
        .await;
        assert_eq!(stale_resp.status(), StatusCode::CONFLICT);
        let stale_json: serde_json::Value =
            serde_json::from_slice(&to_bytes(stale_resp.into_body(), 64 * 1024).await.unwrap())
                .unwrap();
        assert_eq!(stale_json["code"], "PLAN_STALE_CONFLICT");

        // Re-plan with active signal -> blocked without `force: true` (409 PLATFORM_CUTOVER_BLOCKED)
        let blocked_sha = stale_json["currentPlan"]["planSha256"]
            .as_str()
            .unwrap()
            .to_owned();
        let blocked_resp = apply_platform_cutover(
            State(Arc::clone(&state)),
            Method::POST,
            apply_uri.clone(),
            headers.clone(),
            Json(PlatformCutoverApplyRequest {
                target_version: "0.162.0".to_owned(),
                expected_plan_sha256: blocked_sha,
                window_hours: 24,
                auto_reactivate_compat: true,
                retire_legacy_keys: false,
                force: false,
            }),
        )
        .await;
        assert_eq!(blocked_resp.status(), StatusCode::CONFLICT);

        // Drain telemetry -> apply with `retire_legacy_keys: true` succeeds!
        reset_legacy_api_key_uses_for_test(Some(proj));
        let apply_resp = apply_platform_cutover(
            State(Arc::clone(&state)),
            Method::POST,
            apply_uri,
            headers,
            Json(PlatformCutoverApplyRequest {
                target_version: "0.162.0".to_owned(),
                expected_plan_sha256: clean_plan.plan_sha256,
                window_hours: 24,
                auto_reactivate_compat: true,
                retire_legacy_keys: true,
                force: false,
            }),
        )
        .await;
        assert_eq!(apply_resp.status(), StatusCode::OK);
        let receipt: PlatformCutoverReceipt =
            serde_json::from_slice(&to_bytes(apply_resp.into_body(), 64 * 1024).await.unwrap())
                .unwrap();
        assert_eq!(receipt.retired_legacy_key_projects, vec![proj.to_owned()]);
    }
}
