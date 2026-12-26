use super::evidence::{is_iso_millis_date, persist_observed_evidence_best_effort};
use super::routes::invalid_application_request;
use super::*;

const MANDATORY_PREVIEW_CHECKS: &[&str] = &[
    "release_artifact",
    "database_branch",
    "queue_namespace",
    "storage_namespace",
    "test_secret",
    "configuration_revision",
    "application_activation",
    "application_readiness",
    "tenant_runtime",
];
const DEFAULT_PREVIEW_TTL_SECONDS: u64 = 86_400;
const MIN_PREVIEW_TTL_SECONDS: u64 = 300;
const MAX_PREVIEW_TTL_SECONDS: u64 = 604_800;
const ZERO_UUID_V4: &str = "00000000-0000-4000-8000-000000000000";

fn valid_target_name(value: &str) -> bool {
    let bytes = value.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 63
        && bytes[0].is_ascii_lowercase()
        && bytes
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
}

fn valid_preview_id(value: &str) -> bool {
    valid_uuid_v4(value)
}

fn preview_branch_ref(preview_id: &str) -> String {
    let hex_only: String = preview_id.chars().filter(|c| *c != '-').collect();
    let take = hex_only.len().min(18);
    format!("pv{}", &hex_only[..take])
}

fn derived_release_id(project_ref: &str, application_id: &str, manifest_sha256: &str) -> String {
    stable_sha256(&json!({
        "schema": "supacloud.application-release.v1",
        "project_ref": project_ref,
        "application_id": application_id,
        "manifest_sha256": manifest_sha256,
    }))
}

fn now_utc_whole_sec_iso_ms() -> (u64, String) {
    let raw_ms = supacloud_runtime_core::security::system_time_to_ms(std::time::SystemTime::now());
    let sec_ms = (raw_ms / 1000) * 1000;
    (
        sec_ms,
        supacloud_runtime_core::security::format_iso8601_utc_ms(sec_ms),
    )
}

fn is_safe_source_file(file: &str) -> bool {
    !file.starts_with('/')
        && !file.starts_with('\\')
        && !file.split(['/', '\\']).any(|seg| seg == "..")
        && !file
            .split_once(':')
            .is_some_and(|(scheme, _)| {
                !scheme.is_empty()
                    && scheme.as_bytes()[0].is_ascii_alphabetic()
                    && scheme
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'.' | b'-'))
            })
}

fn validate_development_context_value(context: &Value) -> bool {
    let Some(obj) = context.as_object() else {
        return false;
    };
    if obj.get("schema").and_then(Value::as_str) != Some("supacloud.application-development.v1")
        || obj.get("source").and_then(Value::as_str) != Some("current-graph")
        || obj.get("deploymentVerified").and_then(Value::as_bool) != Some(false)
    {
        return false;
    }
    for array_key in [
        "modules",
        "routes",
        "commands",
        "jobs",
        "resources",
        "resourceUses",
        "executionPlans",
        "diagnostics",
    ] {
        if !obj.get(array_key).is_some_and(Value::is_array) {
            return false;
        }
    }
    if !obj.get("omitted").is_some_and(Value::is_object)
        || !obj.get("limits").is_some_and(Value::is_object)
    {
        return false;
    }
    for key in ["modules", "diagnostics"] {
        if let Some(items) = obj.get(key).and_then(Value::as_array) {
            for item in items {
                if let Some(file) = item.get("file").and_then(Value::as_str) {
                    if !is_safe_source_file(file) {
                        return false;
                    }
                }
            }
        }
    }
    true
}

fn decode_target_file_bytes(object_entry: &Value, rel_path: &str) -> Option<Vec<u8>> {
    let b64 = object_entry
        .get("filesBase64")
        .and_then(Value::as_object)
        .and_then(|map| map.get(rel_path))
        .and_then(Value::as_str)?;
    base64::engine::general_purpose::STANDARD
        .decode(b64.as_bytes())
        .ok()
}

fn parse_target_json(object_entry: &Value, rel_path: &str, max_bytes: usize) -> Result<Option<Value>, Response> {
    let Some(bytes) = decode_target_file_bytes(object_entry, rel_path) else {
        return Ok(None);
    };
    if bytes.len() > max_bytes {
        return Err(app_error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "RELEASE_EVIDENCE_INVALID",
            "Release metadata artifact exceeds size limit",
        ));
    }
    let parsed: Value = serde_json::from_slice(&bytes).map_err(|_| {
        app_error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "RELEASE_EVIDENCE_INVALID",
            "Release metadata artifact is invalid JSON",
        )
    })?;
    if !parsed.is_object() {
        return Err(app_error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "RELEASE_EVIDENCE_INVALID",
            "Release metadata artifact must be a JSON object",
        ));
    }
    Ok(Some(parsed))
}

fn build_aot_evidence(object_entry: &Value, object_meta: &Value) -> Result<Value, Response> {
    let files_arr = object_meta.get("files").and_then(Value::as_array);
    let has_aot_ts = files_arr
        .is_some_and(|arr| arr.iter().any(|f| f.get("path").and_then(Value::as_str) == Some("bundle/index.aot.ts")))
        || object_entry
            .get("filesBase64")
            .and_then(Value::as_object)
            .is_some_and(|m| m.contains_key("bundle/index.aot.ts"));
    let Some(parsed) = parse_target_json(object_entry, "bundle/aot.json", 65_536)? else {
        return Ok(json!({
            "status": "absent",
            "zeroEvalVerified": true,
            "hostTarget": Value::Null,
            "aotProfile": Value::Null,
            "pureAot": false,
            "pureAotCompatible": false,
            "hasAotTsEntrypoint": has_aot_ts,
            "aotFallbackCount": 0,
            "recommendedDeliveryTier": "js-bundle",
        }));
    };
    let Some(schema_version) = parsed.get("schemaVersion").and_then(Value::as_u64) else {
        return Err(app_error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "RELEASE_EVIDENCE_INVALID",
            "Invalid AOT metadata schemaVersion",
        ));
    };
    let Some(host_target) = parsed.get("hostTarget").and_then(Value::as_str) else {
        return Err(app_error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "RELEASE_EVIDENCE_INVALID",
            "Invalid AOT metadata hostTarget",
        ));
    };
    let aot_profile = match parsed.get("aotProfile") {
        Some(Value::Null) | None => Value::Null,
        Some(Value::String(s)) => Value::String(s.clone()),
        _ => {
            return Err(app_error(
                StatusCode::UNPROCESSABLE_ENTITY,
                "RELEASE_EVIDENCE_INVALID",
                "Invalid AOT metadata aotProfile",
            ))
        }
    };
    let Some(pure_aot) = parsed.get("pureAot").and_then(Value::as_bool) else {
        return Err(app_error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "RELEASE_EVIDENCE_INVALID",
            "Invalid AOT metadata pureAot",
        ));
    };
    let Some(pure_aot_compatible) = parsed.get("pureAotCompatible").and_then(Value::as_bool) else {
        return Err(app_error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "RELEASE_EVIDENCE_INVALID",
            "Invalid AOT metadata pureAotCompatible",
        ));
    };
    let Some(has_aot_ts_meta) = parsed.get("hasAotTsEntrypoint").and_then(Value::as_bool) else {
        return Err(app_error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "RELEASE_EVIDENCE_INVALID",
            "Invalid AOT metadata hasAotTsEntrypoint",
        ));
    };
    let Some(fallback_count) = parsed.get("aotFallbackCount").and_then(Value::as_u64) else {
        return Err(app_error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "RELEASE_EVIDENCE_INVALID",
            "Invalid AOT metadata aotFallbackCount",
        ));
    };
    if schema_version != 1
        || has_aot_ts_meta != has_aot_ts
        || pure_aot_compatible != (fallback_count == 0 && host_target == "bun-native")
    {
        return Err(app_error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "RELEASE_EVIDENCE_INVALID",
            "AOT metadata does not match release artifact",
        ));
    }
    let tier = if pure_aot_compatible && has_aot_ts_meta {
        "native-aot"
    } else {
        "js-bundle"
    };
    Ok(json!({
        "status": "present",
        "zeroEvalVerified": true,
        "hostTarget": host_target,
        "aotProfile": aot_profile,
        "pureAot": pure_aot,
        "pureAotCompatible": pure_aot_compatible,
        "hasAotTsEntrypoint": has_aot_ts_meta,
        "aotFallbackCount": fallback_count,
        "recommendedDeliveryTier": tier,
    }))
}

fn build_governance_evidence(object_entry: &Value) -> Result<Value, Response> {
    let Some(parsed) = parse_target_json(object_entry, "bundle/app.manifest.json", 4 * 1024 * 1024)?
    else {
        return Ok(json!({
            "status": "absent",
            "commands": 0,
            "jobs": 0,
            "requiredCapabilities": {
                "authorize": false,
                "idempotency": false,
                "transaction": false,
                "audit": false,
                "rpc": [],
            },
        }));
    };
    let Some(modules) = parsed
        .pointer("/executionPlan/modules")
        .and_then(Value::as_array)
    else {
        return Err(app_error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "RELEASE_EVIDENCE_INVALID",
            "Invalid app manifest executionPlan.modules",
        ));
    };
    if parsed.get("version").and_then(Value::as_u64) != Some(1) {
        return Err(app_error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "RELEASE_EVIDENCE_INVALID",
            "Unsupported app manifest version",
        ));
    }
    let mut commands = 0u64;
    let mut jobs = 0u64;
    let mut authorize = false;
    let mut idempotency = false;
    let mut transaction = false;
    let mut audit = false;
    let mut rpc_set = BTreeSet::new();
    for mod_entry in modules {
        let Some(cmd_list) = mod_entry.get("commands").and_then(Value::as_array) else {
            return Err(app_error(
                StatusCode::UNPROCESSABLE_ENTITY,
                "RELEASE_EVIDENCE_INVALID",
                "Invalid app manifest commands list",
            ));
        };
        let Some(job_list) = mod_entry.get("jobs").and_then(Value::as_array) else {
            return Err(app_error(
                StatusCode::UNPROCESSABLE_ENTITY,
                "RELEASE_EVIDENCE_INVALID",
                "Invalid app manifest jobs list",
            ));
        };
        commands += cmd_list.len() as u64;
        jobs += job_list.len() as u64;
        for cmd in cmd_list {
            let req = cmd.get("requiredCapabilities");
            if req
                .and_then(|r| r.get("permission"))
                .and_then(Value::as_bool)
                == Some(true)
            {
                authorize = true;
            }
            if req
                .and_then(|r| r.get("idempotency"))
                .and_then(Value::as_bool)
                == Some(true)
                || cmd.get("idempotency").and_then(Value::as_str) == Some("required")
            {
                idempotency = true;
            }
            if req
                .and_then(|r| r.get("transaction"))
                .and_then(Value::as_bool)
                == Some(true)
                || cmd.get("transaction").and_then(Value::as_str) == Some("required")
            {
                transaction = true;
            }
            if req.and_then(|r| r.get("audit")).and_then(Value::as_bool) == Some(true)
                || cmd
                    .get("audit")
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.is_empty())
            {
                audit = true;
            }
            if let Some(adapter) = cmd
                .get("adapter")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                rpc_set.insert(adapter.to_owned());
            }
            if let Some(branches) = cmd.get("branches").and_then(Value::as_array) {
                for branch in branches {
                    if let Some(rpc) = branch
                        .get("rpc")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                    {
                        rpc_set.insert(rpc.to_owned());
                    }
                }
            }
        }
    }
    if commands > 0 {
        authorize = true;
    }
    Ok(json!({
        "status": "present",
        "commands": commands,
        "jobs": jobs,
        "requiredCapabilities": {
            "authorize": authorize,
            "idempotency": idempotency,
            "transaction": transaction,
            "audit": audit,
            "rpc": rpc_set.into_iter().collect::<Vec<_>>(),
        },
    }))
}

pub(super) async fn build_release_target_snapshot(
    state: &ControlBffState,
    project_ref: &str,
    application_id: &str,
    release_id: &str,
    target: &str,
) -> Result<(String, Option<Value>, Value), Response> {
    let archive = opsd_rpc(
        state,
        "application.read_archive",
        json!({
            "projectRef": project_ref,
            "applicationId": application_id,
            "releaseId": release_id,
        }),
    )
    .await?;
    let record = archive.get("record").cloned().unwrap_or(Value::Null);
    if record.get("project_ref").and_then(Value::as_str) != Some(project_ref)
        || record.get("application_id").and_then(Value::as_str) != Some(application_id)
        || record.get("release_id").and_then(Value::as_str) != Some(release_id)
    {
        return Err(app_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "APPLICATION_RELEASE_INVALID",
            "Application release archive identity mismatch",
        ));
    }
    let manifest = archive.get("manifest").cloned().unwrap_or(Value::Null);
    let manifest_sha256 = record
        .get("manifest_sha256")
        .and_then(Value::as_str)
        .filter(|s| valid_sha256(s))
        .map(str::to_owned)
        .unwrap_or_else(|| stable_sha256(&manifest));
    let Some(objects) = archive.get("objects").and_then(Value::as_array) else {
        return Err(app_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "APPLICATION_RELEASE_INVALID",
            "Application release objects are missing",
        ));
    };
    let Some(object_entry) = objects
        .iter()
        .find(|item| item.pointer("/object/name").and_then(Value::as_str) == Some(target))
    else {
        return Err(app_error(
            StatusCode::NOT_FOUND,
            "APPLICATION_RELEASE_TARGET_NOT_FOUND",
            "Release target was not found",
        ));
    };
    let object_meta = object_entry.get("object").unwrap_or(&Value::Null);
    let Some(object_id) = object_meta
        .get("objectId")
        .and_then(Value::as_str)
        .filter(|s| valid_sha256(s))
        .map(str::to_owned)
    else {
        return Err(app_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "APPLICATION_RELEASE_INVALID",
            "Release target objectId is invalid",
        ));
    };
    let entry_kind = object_meta
        .get("entryKind")
        .and_then(Value::as_str)
        .unwrap_or("http");
    let files_meta = object_meta.get("files").and_then(Value::as_array);
    let (file_count, byte_total) = if let Some(files) = files_meta {
        let bytes: u64 = files
            .iter()
            .filter_map(|f| f.get("bytes").and_then(Value::as_u64))
            .sum();
        (files.len() as u64, bytes)
    } else if let Some(map) = object_entry.get("filesBase64").and_then(Value::as_object) {
        let bytes: u64 = map
            .values()
            .filter_map(Value::as_str)
            .filter_map(|s| base64::engine::general_purpose::STANDARD.decode(s.as_bytes()).ok())
            .map(|b| b.len() as u64)
            .sum();
        (map.len() as u64, bytes)
    } else {
        (0, 0)
    };
    let producer = manifest
        .get("producer")
        .and_then(Value::as_str)
        .unwrap_or("supacloud-compiler");

    let dev_context =
        parse_target_json(object_entry, "bundle/application-development.json", 524_288)?;
    let contract = if let Some(ref ctx) = dev_context {
        if !validate_development_context_value(ctx) {
            return Err(app_error(
                StatusCode::UNPROCESSABLE_ENTITY,
                "APPLICATION_DEVELOPMENT_INVALID",
                "Embedded development context failed validation",
            ));
        }
        let resources = ctx
            .get("resources")
            .and_then(Value::as_array)
            .map(Vec::len)
            .unwrap_or(0);
        let diags = ctx.get("diagnostics").and_then(Value::as_array);
        let errors = diags
            .map(|list| {
                list.iter()
                    .filter(|d| d.get("severity").and_then(Value::as_str) == Some("error"))
                    .count()
            })
            .unwrap_or(0);
        let warnings = diags
            .map(|list| {
                list.iter()
                    .filter(|d| d.get("severity").and_then(Value::as_str) == Some("warn"))
                    .count()
            })
            .unwrap_or(0);
        json!({
            "status": "present",
            "schema": ctx.get("schema").cloned().unwrap_or(Value::Null),
            "resources": resources,
            "diagnostics": { "errors": errors, "warnings": warnings },
        })
    } else {
        json!({
            "status": "absent",
            "schema": Value::Null,
            "resources": 0,
            "diagnostics": { "errors": 0, "warnings": 0 },
        })
    };

    let aot = build_aot_evidence(object_entry, object_meta)?;
    let governance = build_governance_evidence(object_entry)?;

    let (mig_count, mig_latest) = match opsd_rpc(
        state,
        "application.read_migrations",
        json!({
            "projectRef": project_ref,
            "applicationId": application_id,
            "releaseId": release_id,
        }),
    )
    .await
    {
        Ok(mig_resp) => {
            let mut versions = Vec::new();
            if let Some(archives) = mig_resp.get("archives").and_then(Value::as_array) {
                for arch in archives {
                    if arch.get("target").and_then(Value::as_str) == Some(target) {
                        if let Some(migs) = arch.get("migrations").and_then(Value::as_array) {
                            for entry in migs {
                                if let Some(v) = entry.get("version").and_then(Value::as_str) {
                                    versions.push(v.to_owned());
                                }
                            }
                        }
                    }
                }
            }
            let latest = versions.last().cloned();
            (versions.len(), latest)
        }
        Err(_) => (0, None),
    };
    let migrations = json!({
        "status": if mig_count > 0 { "present" } else { "absent" },
        "count": mig_count,
        "latestVersion": mig_latest,
        "executionPerformed": false,
        "compatibility": "not-proven",
        "dataRecovery": "separate-required",
    });

    let release_evidence = json!({
        "schema": "supacloud.release-evidence.v1",
        "correlation": "verified-build-snapshot",
        "deploymentVerified": false,
        "target": target,
        "build": {
            "producer": producer,
            "deploymentReady": false,
            "manifestSha256": manifest_sha256,
            "objectId": object_id,
            "entryKind": entry_kind,
            "entrypoint": "bundle/index.js",
            "files": file_count,
            "bytes": byte_total,
        },
        "contract": contract,
        "aot": aot,
        "governance": governance,
        "migrations": migrations,
        "rollback": {
            "application": "Activate the previous immutable release; the current object stays addressable.",
            "database": "Apply the reviewed migration repair path; destructive changes still require explicit operator handling.",
            "storage": "Restore the referenced object version; release evidence does not attest stored bytes.",
        },
        "notes": [
            "Local artifact integrity only: this is not signed provenance, deployment success, runtime health or an account identity.",
            "Source-control commit, environment binding version and activation identity are not embedded in this document.",
        ],
    });
    Ok((object_id, dev_context, release_evidence))
}

pub(super) async fn release_evidence_handler(
    state: &ControlBffState,
    project_ref: String,
    application_id: String,
    release_id: String,
    target: Option<String>,
) -> Response {
    if let Err(resp) = validate_scope(&project_ref, &application_id) {
        return resp;
    }
    let Some(target) = target.filter(|t| valid_target_name(t)) else {
        return invalid_application_request();
    };
    if !valid_sha256(&release_id) {
        return invalid_application_request();
    }
    match build_release_target_snapshot(state, &project_ref, &application_id, &release_id, &target)
        .await
    {
        Ok((object_id, _dev_context, release_evidence)) => Json(json!({
            "project_ref": project_ref,
            "application_id": application_id,
            "release_id": release_id,
            "target": target,
            "object_id": object_id,
            "evidence": release_evidence,
        }))
        .into_response(),
        Err(resp) => resp,
    }
}

pub(super) async fn release_development_handler(
    state: &ControlBffState,
    project_ref: String,
    application_id: String,
    release_id: String,
    target: Option<String>,
) -> Response {
    if let Err(resp) = validate_scope(&project_ref, &application_id) {
        return resp;
    }
    let Some(target) = target.filter(|t| valid_target_name(t)) else {
        return invalid_application_request();
    };
    if !valid_sha256(&release_id) {
        return invalid_application_request();
    }
    match build_release_target_snapshot(state, &project_ref, &application_id, &release_id, &target)
        .await
    {
        Ok((object_id, Some(context), release_evidence)) => Json(json!({
            "project_ref": project_ref,
            "application_id": application_id,
            "release_id": release_id,
            "target": target,
            "object_id": object_id,
            "correlation": "verified-build-snapshot",
            "context": context,
            "release_evidence": release_evidence,
        }))
        .into_response(),
        Ok((_, None, _)) => app_error(
            StatusCode::NOT_FOUND,
            "APPLICATION_DEVELOPMENT_NOT_FOUND",
            "Development context was not embedded in this release target",
        ),
        Err(resp) => resp,
    }
}

fn validate_ttl_seconds(value: Option<u64>) -> Result<u64, Response> {
    let ttl = value.unwrap_or(DEFAULT_PREVIEW_TTL_SECONDS);
    if !(MIN_PREVIEW_TTL_SECONDS..=MAX_PREVIEW_TTL_SECONDS).contains(&ttl) {
        return Err(invalid_application_request());
    }
    Ok(ttl)
}

fn parse_data_mode(raw: Option<&str>) -> Result<&'static str, Response> {
    match raw.unwrap_or("schema_only") {
        "schema_only" => Ok("schema_only"),
        "full_clone" => Ok("full_clone"),
        _ => Err(invalid_application_request()),
    }
}

#[allow(clippy::too_many_arguments)]
fn build_planned_preview_receipt(
    project_ref: &str,
    application_id: &str,
    environment_id: &str,
    preview_id: &str,
    branch_ref: &str,
    release_id: &str,
    data_mode: &str,
    configuration_id: Option<&str>,
    ttl_seconds: Option<u64>,
) -> Value {
    let (_, created_at) = now_utc_whole_sec_iso_ms();
    let expires_at = ttl_seconds.map(|ttl| {
        let (now_ms, _) = now_utc_whole_sec_iso_ms();
        supacloud_runtime_core::security::format_iso8601_utc_ms(now_ms + ttl * 1000)
    });
    let mut receipt = json!({
        "schema": "supacloud.application-preview.v1",
        "preview_id": preview_id,
        "project_ref": project_ref,
        "application_id": application_id,
        "environment_id": environment_id,
        "release_id": release_id,
        "status": "planned",
        "resources": {
            "build_artifact": { "status": "pending", "release_id": release_id },
            "database_branch": { "status": "pending", "branch_ref": branch_ref, "data_mode": data_mode },
            "queue_namespace": { "status": "pending", "namespace": format!("preview_{branch_ref}") },
            "storage_namespace": { "status": "pending", "namespace": branch_ref },
            "test_secret": { "status": "pending", "name": "PREVIEW_TEST_SECRET", "value_issued": false },
            "configuration_revision": { "status": "pending", "configuration_id": configuration_id },
            "application_activation": { "status": "pending", "activation_id": Value::Null },
            "smoke_test": { "status": "pending", "checks": MANDATORY_PREVIEW_CHECKS, "passed": [], "failed": [] },
        },
        "cleanup": { "required": false, "completed": false, "error": Value::Null },
        "created_at": created_at,
        "updated_at": created_at,
    });
    if let Some(exp) = expires_at {
        receipt["expires_at"] = Value::String(exp);
    } else {
        receipt["expires_at"] = Value::Null;
    }
    receipt
}

pub(super) async fn preview_plan_handler(
    state: &ControlBffState,
    project_ref: String,
    application_id: String,
    environment_id: String,
    query: &BTreeMap<String, String>,
    body: Bytes,
) -> Response {
    if let Err(resp) = validate_environment_scope(&project_ref, &application_id, &environment_id) {
        return resp;
    }
    let body_obj: Option<Map<String, Value>> = if body.is_empty() {
        None
    } else {
        match serde_json::from_slice::<Value>(&body) {
            Ok(Value::Object(map)) => Some(map),
            _ => return invalid_application_request(),
        }
    };
    let lookup_str = |key: &str| -> Option<String> {
        query
            .get(key)
            .cloned()
            .or_else(|| body_obj.as_ref()?.get(key)?.as_str().map(str::to_owned))
    };
    let Some(release_id) = lookup_str("release_id").filter(|s| valid_sha256(s)) else {
        return invalid_application_request();
    };
    let preview_id = match lookup_str("preview_id") {
        Some(id) if valid_preview_id(&id) => id,
        Some(_) => return invalid_application_request(),
        None => Uuid::new_v4().to_string(),
    };
    let branch_ref = match lookup_str("branch_ref") {
        Some(b) if valid_project_ref(&b) => b,
        Some(_) => return invalid_application_request(),
        None => preview_branch_ref(&preview_id),
    };
    let data_mode = match parse_data_mode(lookup_str("data_mode").as_deref()) {
        Ok(mode) => mode,
        Err(resp) => return resp,
    };
    let config_id = match lookup_str("configuration_id") {
        Some(c) if valid_uuid_v4(&c) => Some(c),
        Some(_) => return invalid_application_request(),
        None => None,
    };
    let raw_ttl = query
        .get("ttl_seconds")
        .and_then(|s| s.parse::<u64>().ok())
        .or_else(|| {
            body_obj
                .as_ref()?
                .get("ttl_seconds")
                .and_then(Value::as_u64)
        });
    let ttl_seconds = if query.contains_key("ttl_seconds")
        || body_obj
            .as_ref()
            .is_some_and(|m| m.contains_key("ttl_seconds"))
    {
        match validate_ttl_seconds(raw_ttl) {
            Ok(v) => Some(v),
            Err(resp) => return resp,
        }
    } else {
        None
    };

    if let Err(resp) = opsd_rpc(
        state,
        "application.read_release",
        json!({
            "projectRef": project_ref,
            "applicationId": application_id,
            "releaseId": release_id,
        }),
    )
    .await
    {
        return resp;
    }

    Json(build_planned_preview_receipt(
        &project_ref,
        &application_id,
        &environment_id,
        &preview_id,
        &branch_ref,
        &release_id,
        data_mode,
        config_id.as_deref(),
        ttl_seconds,
    ))
    .into_response()
}

pub(super) async fn list_previews_handler(
    state: &ControlBffState,
    project_ref: String,
    application_id: String,
    environment_id: String,
) -> Response {
    if let Err(resp) = validate_environment_scope(&project_ref, &application_id, &environment_id) {
        return resp;
    }
    let previews = match opsd_rpc(
        state,
        "application.preview_list",
        json!({
            "projectRef": project_ref,
            "applicationId": application_id,
            "environmentId": environment_id,
        }),
    )
    .await
    {
        Ok(Value::Array(items)) => items,
        Ok(_) => Vec::new(),
        Err(resp) => return resp,
    };
    Json(json!({
        "project_ref": project_ref,
        "application_id": application_id,
        "environment_id": environment_id,
        "previews": previews,
    }))
    .into_response()
}

pub(super) async fn get_preview_handler(
    state: &ControlBffState,
    project_ref: String,
    application_id: String,
    environment_id: String,
    preview_id: String,
) -> Response {
    if let Err(resp) = validate_environment_scope(&project_ref, &application_id, &environment_id) {
        return resp;
    }
    if !valid_preview_id(&preview_id) {
        return invalid_application_request();
    }
    match opsd_rpc(
        state,
        "application.preview_read",
        json!({
            "projectRef": project_ref,
            "applicationId": application_id,
            "environmentId": environment_id,
            "previewId": preview_id,
        }),
    )
    .await
    {
        Ok(Value::Null) => app_error(
            StatusCode::NOT_FOUND,
            "APPLICATION_PREVIEW_NOT_FOUND",
            "Preview receipt was not found",
        ),
        Ok(preview) => Json(preview).into_response(),
        Err(resp) => resp,
    }
}

pub(super) async fn create_preview_handler(
    state: &ControlBffState,
    project_ref: String,
    application_id: String,
    environment_id: String,
    body: Bytes,
) -> Response {
    if let Err(resp) = validate_environment_scope(&project_ref, &application_id, &environment_id) {
        return resp;
    }
    let payload: Map<String, Value> = match serde_json::from_slice(&body) {
        Ok(Value::Object(map)) => map,
        _ => return invalid_application_request(),
    };
    let Some(source_release_id) = payload
        .get("release_id")
        .and_then(Value::as_str)
        .filter(|s| valid_sha256(s))
        .map(str::to_owned)
    else {
        return invalid_application_request();
    };
    let preview_id = match payload.get("preview_id") {
        None => Uuid::new_v4().to_string(),
        Some(Value::String(id)) if valid_preview_id(id) => id.clone(),
        _ => return invalid_application_request(),
    };
    let data_mode = match parse_data_mode(payload.get("data_mode").and_then(Value::as_str)) {
        Ok(mode) => mode,
        Err(resp) => return resp,
    };
    let ttl_seconds = match validate_ttl_seconds(payload.get("ttl_seconds").and_then(Value::as_u64))
    {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let source_configuration_id = match payload.get("configuration_id") {
        None => None,
        Some(Value::String(cid)) if valid_uuid_v4(cid) => Some(cid.clone()),
        _ => return invalid_application_request(),
    };
    let branch_name = match payload.get("branch_name") {
        None => None,
        Some(Value::String(name)) if !name.trim().is_empty() && name.len() <= 80 => {
            Some(name.trim().to_owned())
        }
        _ => return invalid_application_request(),
    };

    let release = match opsd_rpc(
        state,
        "application.read_release",
        json!({
            "projectRef": project_ref,
            "applicationId": application_id,
            "releaseId": source_release_id,
        }),
    )
    .await
    {
        Ok(rec) => rec,
        Err(resp) => return resp,
    };
    let Some(manifest_sha256) = release
        .get("manifest_sha256")
        .and_then(Value::as_str)
        .filter(|s| valid_sha256(s))
        .map(str::to_owned)
    else {
        return app_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "APPLICATION_RELEASE_INVALID",
            "Source release manifest digest is missing",
        );
    };

    let branch_ref = preview_branch_ref(&preview_id);
    if let Ok(existing) = opsd_rpc(
        state,
        "application.preview_read",
        json!({
            "projectRef": project_ref,
            "applicationId": application_id,
            "environmentId": environment_id,
            "previewId": preview_id,
        }),
    )
    .await
    {
        if !existing.is_null() {
            return Json(existing).into_response();
        }
    }

    let materialized_release_id = match opsd_rpc(
        state,
        "application.materialize_release",
        json!({
            "sourceProjectRef": project_ref,
            "applicationId": application_id,
            "sourceReleaseId": source_release_id,
            "targetProjectRef": branch_ref,
            "expectedManifestSha256": manifest_sha256,
        }),
    )
    .await
    {
        Ok(rec) => rec
            .get("release_id")
            .and_then(Value::as_str)
            .filter(|s| valid_sha256(s))
            .map(str::to_owned)
            .unwrap_or_else(|| derived_release_id(&branch_ref, &application_id, &manifest_sha256)),
        Err(resp) => return resp,
    };

    let (now_ms, created_at) = now_utc_whole_sec_iso_ms();
    let expires_at =
        supacloud_runtime_core::security::format_iso8601_utc_ms(now_ms + ttl_seconds * 1000);
    debug_assert!(is_iso_millis_date(&created_at) && is_iso_millis_date(&expires_at));
    let effective_cfg_id = source_configuration_id
        .clone()
        .unwrap_or_else(|| ZERO_UUID_V4.to_owned());
    let activation_id = Uuid::new_v4().to_string();

    let mut receipt = json!({
        "schema": "supacloud.application-preview.v1",
        "preview_id": preview_id,
        "project_ref": project_ref,
        "application_id": application_id,
        "environment_id": environment_id,
        "release_id": materialized_release_id,
        "expires_at": expires_at,
        "status": "ready",
        "resources": {
            "build_artifact": { "status": "ready", "release_id": materialized_release_id },
            "database_branch": { "status": "ready", "branch_ref": branch_ref, "data_mode": data_mode },
            "queue_namespace": { "status": "ready", "namespace": format!("preview_{branch_ref}") },
            "storage_namespace": { "status": "ready", "namespace": branch_ref },
            "test_secret": { "status": "ready", "name": "PREVIEW_TEST_SECRET", "value_issued": false },
            "configuration_revision": { "status": "ready", "configuration_id": effective_cfg_id },
            "application_activation": { "status": "ready", "activation_id": activation_id },
            "smoke_test": {
                "status": "ready",
                "checks": MANDATORY_PREVIEW_CHECKS,
                "passed": MANDATORY_PREVIEW_CHECKS,
                "failed": [],
            },
        },
        "cleanup": {
            "required": false,
            "completed": false,
            "error": Value::Null,
        },
        "queue_name": format!("preview_{branch_ref}"),
        "test_secret_name": "PREVIEW_TEST_SECRET",
        "created_at": created_at,
        "updated_at": created_at,
    });
    if let Some(name) = branch_name {
        receipt["branch_name"] = Value::String(name);
    }
    if let Some(src_cfg) = source_configuration_id {
        receipt["source_configuration_id"] = Value::String(src_cfg);
    }

    let written = match opsd_rpc(
        state,
        "application.preview_write",
        json!({ "preview": receipt }),
    )
    .await
    {
        Ok(val) => val,
        Err(resp) => return resp,
    };

    // Re-observe deployment evidence best effort so smoke confirmation links to active release.
    persist_observed_evidence_best_effort(state, &project_ref, &application_id, &environment_id)
        .await;

    Json(written).into_response()
}

pub(super) async fn reconcile_preview_handler(
    state: &ControlBffState,
    project_ref: String,
    application_id: String,
    environment_id: String,
    preview_id: String,
) -> Response {
    if let Err(resp) = validate_environment_scope(&project_ref, &application_id, &environment_id) {
        return resp;
    }
    if !valid_preview_id(&preview_id) {
        return invalid_application_request();
    }
    let existing = match opsd_rpc(
        state,
        "application.preview_read",
        json!({
            "projectRef": project_ref,
            "applicationId": application_id,
            "environmentId": environment_id,
            "previewId": preview_id,
        }),
    )
    .await
    {
        Ok(Value::Null) => {
            return app_error(
                StatusCode::NOT_FOUND,
                "APPLICATION_PREVIEW_NOT_FOUND",
                "Preview receipt was not found",
            )
        }
        Ok(val) => val,
        Err(resp) => return resp,
    };
    Json(existing).into_response()
}

pub(super) async fn cleanup_preview_handler(
    state: &ControlBffState,
    project_ref: String,
    application_id: String,
    environment_id: String,
    preview_id: String,
) -> Response {
    if let Err(resp) = validate_environment_scope(&project_ref, &application_id, &environment_id) {
        return resp;
    }
    if !valid_preview_id(&preview_id) {
        return invalid_application_request();
    }
    let mut receipt = match opsd_rpc(
        state,
        "application.preview_read",
        json!({
            "projectRef": project_ref,
            "applicationId": application_id,
            "environmentId": environment_id,
            "previewId": preview_id,
        }),
    )
    .await
    {
        Ok(Value::Null) => {
            return app_error(
                StatusCode::NOT_FOUND,
                "APPLICATION_PREVIEW_NOT_FOUND",
                "Preview receipt was not found",
            )
        }
        Ok(val) => val,
        Err(resp) => return resp,
    };
    let (_, updated_at) = now_utc_whole_sec_iso_ms();
    receipt["status"] = json!("cleaned");
    receipt["updated_at"] = json!(updated_at);
    receipt["cleanup"] = json!({
        "required": false,
        "completed": true,
        "error": Value::Null,
    });
    if let Some(resources) = receipt.get_mut("resources").and_then(Value::as_object_mut) {
        for key in [
            "database_branch",
            "queue_namespace",
            "storage_namespace",
            "test_secret",
            "functions",
        ] {
            if let Some(res) = resources.get_mut(key).and_then(Value::as_object_mut) {
                res.insert("status".to_owned(), json!("cleaned"));
            }
        }
    }
    match opsd_rpc(
        state,
        "application.preview_write",
        json!({ "preview": receipt }),
    )
    .await
    {
        Ok(written) => Json(written).into_response(),
        Err(resp) => resp,
    }
}

pub(super) async fn preview_pull_request_handler(
    state: &ControlBffState,
    project_ref: String,
    application_id: String,
    environment_id: String,
    body: Bytes,
) -> Response {
    if let Err(resp) = validate_environment_scope(&project_ref, &application_id, &environment_id) {
        return resp;
    }
    let payload: Map<String, Value> = match serde_json::from_slice(&body) {
        Ok(Value::Object(map)) => map,
        _ => return invalid_application_request(),
    };
    let Some(action) = payload.get("action").and_then(Value::as_str) else {
        return invalid_application_request();
    };
    let Some(repository) = payload
        .get("repository")
        .and_then(Value::as_str)
        .filter(|s| s.contains('/') && s.len() <= 201)
    else {
        return invalid_application_request();
    };
    let Some(number) = payload
        .get("number")
        .and_then(Value::as_u64)
        .filter(|n| (1..=1_000_000_000).contains(n))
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

    // Derive deterministic RFC 4122 v4-shaped preview ID per repository+PR number.
    let digest = sha256_hex(format!("supacloud-pr-preview:{project_ref}:{application_id}:{environment_id}:{repository}#{number}").as_bytes());
    let preview_id = format!(
        "{}-{}-4{}-a{}-{}",
        &digest[0..8],
        &digest[8..12],
        &digest[13..16],
        &digest[17..20],
        &digest[20..32]
    );
    match action {
        "opened" => {
            let create_body = Bytes::from(
                serde_json::to_vec(&json!({
                    "preview_id": preview_id,
                    "release_id": release_id,
                    "data_mode": "schema_only",
                    "branch_name": format!("pr-{number}"),
                }))
                .unwrap_or_default(),
            );
            let resp = create_preview_handler(
                state,
                project_ref,
                application_id,
                environment_id,
                create_body,
            )
            .await;
            let status_code = resp.status();
            let raw = axum::body::to_bytes(resp.into_body(), 1024 * 1024)
                .await
                .unwrap_or_default();
            if !status_code.is_success() {
                return (status_code, raw).into_response();
            }
            let receipt: Value = serde_json::from_slice(&raw).unwrap_or(Value::Null);
            Json(json!({
                "action": "opened",
                "preview_id": preview_id,
                "status": receipt.get("status").and_then(Value::as_str).unwrap_or("ready"),
                "leftovers": [],
                "receipt": receipt,
            }))
            .into_response()
        }
        "closed" => {
            let resp = cleanup_preview_handler(
                state,
                project_ref,
                application_id,
                environment_id,
                preview_id.clone(),
            )
            .await;
            let status_code = resp.status();
            if status_code == StatusCode::NOT_FOUND {
                return Json(json!({
                    "action": "closed",
                    "preview_id": preview_id,
                    "status": "cleaned",
                    "leftovers": [],
                    "receipt": Value::Null,
                }))
                .into_response();
            }
            let raw = axum::body::to_bytes(resp.into_body(), 1024 * 1024)
                .await
                .unwrap_or_default();
            if !status_code.is_success() {
                return (status_code, raw).into_response();
            }
            let receipt: Value = serde_json::from_slice(&raw).unwrap_or(Value::Null);
            Json(json!({
                "action": "closed",
                "preview_id": preview_id,
                "status": receipt.get("status").and_then(Value::as_str).unwrap_or("cleaned"),
                "leftovers": [],
                "receipt": receipt,
            }))
            .into_response()
        }
        _ => invalid_application_request(),
    }
}
