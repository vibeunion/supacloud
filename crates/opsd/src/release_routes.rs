//! Unified Wave 2 HTTP + CLI host RPC dispatcher for immutable frontend releases, content-addressed
//! blobs, 3-phase CAS frontend activation/recovery, and application release/runtime/readiness/state.

use crate::application_lifecycle::{
    archive_frontend_deployment, enable_application_systemd_units,
    prune_application_releases_with_cache, restore_archived_frontend_deployment,
    retire_application_systemd_units, verify_application_compatibility,
    ApplicationCompatibilityVerifyRequest, DEFAULT_FRONTENDS_ARCHIVE_DIR, DEFAULT_FRONTENDS_DIR,
};
use crate::application_release::{
    ApplicationReleaseStorage, ApplicationStateStorage, APPLICATION_RELEASES_BASE_DIR,
    APPLICATION_STATE_BASE_DIR,
};
use crate::application_runtime::{
    application_runtime_plan_with_root, inspect_application_readiness,
    inspect_application_systemd_units, install_application_systemd_units,
    prepare_application_runtime_files_with_options, require_application_ready,
    require_stopped_application_systemd_units, start_application_systemd_units,
    stop_application_systemd_units, ApplicationRuntimeInput, Stage2DeriveOptions,
    APPLICATION_DERIVED_CACHE_ROOT, APPLICATION_RUNTIME_ROOT,
};
use crate::application_tar_zst::{
    export_application_tar_zst, import_application_tar_zst, transfer_application_release_local,
};
use crate::frontend_activation::{ActivateFrontendReleaseInput, FrontendReleaseHostEngine};
use crate::frontend_release::{FrontendReleaseError, FRONTEND_RELEASE_LIST_DEFAULT_LIMIT};
use crate::pre_cutover_hook::{run_pre_cutover_hook, PreCutoverHookError, PreCutoverHookRequest};
use crate::server::{authorized, OpsdAppState, OpsdClusterSnapshotPublisher};
use crate::tar_zst::FrontendManifestFileEntry;
use axum::{
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use base64::Engine;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::path::{Path as FsPath, PathBuf};
use std::sync::Arc;

fn frontend_err(err: FrontendReleaseError) -> (u16, Value) {
    (
        err.status_code,
        json!({
            "ok": false,
            "code": err.code,
            "error_code": err.code,
            "error": err.message,
            "message": err.message,
        }),
    )
}

fn app_err(code: impl Into<String>, status: u16) -> (u16, Value) {
    let c = code.into();
    (
        status,
        json!({
            "ok": false,
            "code": c,
            "error_code": c,
            "error": c,
            "message": c,
        }),
    )
}

fn hook_err(err: PreCutoverHookError) -> (u16, Value) {
    (
        err.status_code,
        json!({
            "ok": false,
            "code": err.code,
            "error_code": err.code,
            "error": err.message,
            "message": err.message,
        }),
    )
}

fn str_field<'a>(payload: &'a Value, key: &str) -> Result<&'a str, (u16, Value)> {
    payload
        .get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| app_err(format!("MISSING_FIELD_{}", key.to_ascii_uppercase()), 400))
}

fn decode_b64_field(payload: &Value, key: &str) -> Result<Vec<u8>, (u16, Value)> {
    let raw = str_field(payload, key)?;
    base64::engine::general_purpose::STANDARD
        .decode(raw.as_bytes())
        .map_err(|_| app_err("INVALID_BASE64_PAYLOAD", 400))
}

fn clean_env_dir(var_name: &str, default_dir: &str) -> String {
    std::env::var(var_name)
        .ok()
        .map(|v| v.trim().to_owned())
        .filter(|v| !v.is_empty() && v.starts_with('/') && !v.split('/').any(|seg| seg == ".."))
        .unwrap_or_else(|| default_dir.to_owned())
}

fn app_storage(payload: &Value) -> ApplicationReleaseStorage {
    let base = payload
        .get("baseDir")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| {
            clean_env_dir("SUPACLOUD_APPLICATIONS_DIR", APPLICATION_RELEASES_BASE_DIR)
        });
    ApplicationReleaseStorage::new(base)
}

fn app_state_storage(payload: &Value) -> ApplicationStateStorage {
    let root = payload
        .get("root")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| {
            clean_env_dir(
                "SUPACLOUD_APPLICATION_STATE_DIR",
                APPLICATION_STATE_BASE_DIR,
            )
        });
    ApplicationStateStorage::new(root)
}

fn app_runtime_root(payload: &Value) -> PathBuf {
    payload
        .get("runtimeRoot")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(crate::application_runtime::resolved_application_runtime_root)
}

pub async fn dispatch_release_rpc(
    frontend_engine: &FrontendReleaseHostEngine,
    action: &str,
    payload: Value,
) -> (u16, Value) {
    dispatch_release_rpc_with_cluster(frontend_engine, None, action, payload).await
}

pub async fn dispatch_release_rpc_with_cluster(
    frontend_engine: &FrontendReleaseHostEngine,
    cluster_pub: Option<&OpsdClusterSnapshotPublisher>,
    action: &str,
    payload: Value,
) -> (u16, Value) {
    match dispatch_inner(frontend_engine, cluster_pub, action, payload).await {
        Ok(val) => (200, json!({ "ok": true, "result": val })),
        Err(pair) => pair,
    }
}

async fn dispatch_inner(
    frontend_engine: &FrontendReleaseHostEngine,
    cluster_pub: Option<&OpsdClusterSnapshotPublisher>,
    action: &str,
    payload: Value,
) -> Result<Value, (u16, Value)> {
    let custom_base = payload.get("baseDir").and_then(Value::as_str);
    let fe_storage = frontend_engine.storage_for(custom_base);

    match action {
        // === Frontend Release Host RPCs ===
        "frontend.assert_supported" => {
            let p = str_field(&payload, "projectRef")?;
            let d = str_field(&payload, "deploymentId")?;
            fe_storage
                .assert_mutation_supported(p, d)
                .map_err(frontend_err)?;
            Ok(json!({ "supported": true }))
        }
        "frontend.create_release" => {
            let p = str_field(&payload, "projectRef")?;
            let d = str_field(&payload, "deploymentId")?;
            let expected_sha = payload.get("expectedSha256").and_then(Value::as_str);
            let bytes = if let Some(archive_path) = payload
                .get("archivePath")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                std::fs::read(archive_path).map_err(|e| {
                    frontend_err(FrontendReleaseError::new(
                        "FRONTEND_RELEASE_ARCHIVE_INVALID",
                        400,
                        e.to_string(),
                    ))
                })?
            } else {
                decode_b64_field(&payload, "archiveBase64")?
            };
            let rec = fe_storage
                .create_release_from_bytes(p, d, &bytes, expected_sha)
                .map_err(frontend_err)?;
            serde_json::to_value(rec).map_err(|e| app_err(e.to_string(), 500))
        }
        "frontend.get_release" => {
            let p = str_field(&payload, "projectRef")?;
            let d = str_field(&payload, "deploymentId")?;
            let r = str_field(&payload, "releaseId")?;
            let rec = fe_storage.release_record(p, d, r).map_err(frontend_err)?;
            serde_json::to_value(rec).map_err(|e| app_err(e.to_string(), 500))
        }
        "frontend.list_releases" => {
            let p = str_field(&payload, "projectRef")?;
            let d = str_field(&payload, "deploymentId")?;
            let cursor = payload.get("cursor").and_then(Value::as_str);
            let limit = payload
                .get("limit")
                .and_then(Value::as_u64)
                .map(|n| n as usize)
                .unwrap_or(FRONTEND_RELEASE_LIST_DEFAULT_LIMIT);
            let inv = fe_storage
                .list_releases(p, d, cursor, limit)
                .map_err(frontend_err)?;
            serde_json::to_value(inv).map_err(|e| app_err(e.to_string(), 500))
        }
        "frontend.active_snapshot" => {
            let p = str_field(&payload, "projectRef")?;
            let d = str_field(&payload, "deploymentId")?;
            let snap = frontend_engine
                .active_release_snapshot(&fe_storage, p, d)
                .await
                .map_err(frontend_err)?;
            serde_json::to_value(snap).map_err(|e| app_err(e.to_string(), 500))
        }
        "frontend.rollback_snapshot" => {
            let p = str_field(&payload, "projectRef")?;
            let d = str_field(&payload, "deploymentId")?;
            let snap = frontend_engine
                .rollback_snapshot(&fe_storage, p, d)
                .await
                .map_err(frontend_err)?;
            serde_json::to_value(snap).map_err(|e| app_err(e.to_string(), 500))
        }
        "frontend.prune_releases" => {
            let p = str_field(&payload, "projectRef")?;
            let d = str_field(&payload, "deploymentId")?;
            let keep = payload.get("keep").and_then(Value::as_u64).ok_or_else(|| {
                frontend_err(FrontendReleaseError::new(
                    "FRONTEND_RELEASE_RETENTION_INVALID",
                    400,
                    "Missing keep count",
                ))
            })? as usize;
            let dry_run = payload
                .get("dryRun")
                .and_then(Value::as_bool)
                .ok_or_else(|| {
                    frontend_err(FrontendReleaseError::new(
                        "FRONTEND_RELEASE_RETENTION_INVALID",
                        400,
                        "Missing dryRun boolean",
                    ))
                })?;
            let receipt = frontend_engine
                .prune_releases(&fe_storage, p, d, keep, dry_run)
                .await
                .map_err(frontend_err)?;
            serde_json::to_value(receipt).map_err(|e| app_err(e.to_string(), 500))
        }
        "frontend.activate_release" => {
            let input: ActivateFrontendReleaseInput = serde_json::from_value(
                payload
                    .get("input")
                    .cloned()
                    .unwrap_or_else(|| payload.clone()),
            )
            .map_err(|e| {
                frontend_err(FrontendReleaseError::new(
                    "FRONTEND_RELEASE_MUTATION_INVALID",
                    400,
                    e.to_string(),
                ))
            })?;
            let act = frontend_engine
                .activate_release(&fe_storage, input)
                .await
                .map_err(frontend_err)?;
            serde_json::to_value(act).map_err(|e| app_err(e.to_string(), 500))
        }
        "frontend.status" => {
            let p = str_field(&payload, "projectRef")?;
            let d = str_field(&payload, "deploymentId")?;
            let active = fe_storage.active_release(p, d).map_err(frontend_err)?;
            let build_dir = active.as_ref().map(|a| {
                fe_storage
                    .release_build_dir(p, d, &a.release_id)
                    .to_string_lossy()
                    .into_owned()
            });
            let unresolved = frontend_engine
                .has_unresolved_activation(p, d)
                .await
                .map_err(frontend_err)?;
            Ok(json!({
                "activeReleaseId": active.as_ref().map(|a| a.release_id.clone()),
                "activeActivationId": active.as_ref().map(|a| a.activation_id.clone()),
                "activeBuildDir": build_dir,
                "hasActiveRelease": active.is_some(),
                "hasUnresolvedActivation": unresolved,
            }))
        }
        "frontend.plan_blobs" => {
            let p = str_field(&payload, "projectRef")?;
            let d = str_field(&payload, "deploymentId")?;
            let entries: Vec<FrontendManifestFileEntry> = serde_json::from_value(
                payload.get("entries").cloned().unwrap_or_else(|| json!([])),
            )
            .map_err(|e| {
                frontend_err(FrontendReleaseError::new(
                    "FRONTEND_RELEASE_MANIFEST_INVALID",
                    400,
                    e.to_string(),
                ))
            })?;
            let plan = fe_storage
                .plan_blob_release(p, d, &entries)
                .map_err(frontend_err)?;
            serde_json::to_value(plan).map_err(|e| app_err(e.to_string(), 500))
        }
        "frontend.commit_blob" => {
            let p = str_field(&payload, "projectRef")?;
            let d = str_field(&payload, "deploymentId")?;
            let blob_sha = str_field(&payload, "blobSha256")?;
            let expected_sha = payload.get("expectedSha256").and_then(Value::as_str);
            let bytes = if let Some(blob_path) = payload
                .get("blobPath")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                std::fs::read(blob_path).map_err(|e| {
                    frontend_err(FrontendReleaseError::new(
                        "FRONTEND_RELEASE_BLOB_INVALID",
                        400,
                        e.to_string(),
                    ))
                })?
            } else {
                decode_b64_field(&payload, "blobBase64")?
            };
            let receipt = fe_storage
                .commit_blob_bytes(p, d, blob_sha, &bytes, expected_sha)
                .map_err(frontend_err)?;
            serde_json::to_value(receipt).map_err(|e| app_err(e.to_string(), 500))
        }
        "frontend.assemble_blobs" => {
            let p = str_field(&payload, "projectRef")?;
            let d = str_field(&payload, "deploymentId")?;
            let entries: Vec<FrontendManifestFileEntry> = serde_json::from_value(
                payload.get("entries").cloned().unwrap_or_else(|| json!([])),
            )
            .map_err(|e| {
                frontend_err(FrontendReleaseError::new(
                    "FRONTEND_RELEASE_MANIFEST_INVALID",
                    400,
                    e.to_string(),
                ))
            })?;
            let rec = fe_storage
                .assemble_release_from_blobs(p, d, &entries)
                .map_err(frontend_err)?;
            serde_json::to_value(rec).map_err(|e| app_err(e.to_string(), 500))
        }
        "frontend.gc_blobs" => {
            let p = str_field(&payload, "projectRef")?;
            let d = str_field(&payload, "deploymentId")?;
            if frontend_engine
                .has_unresolved_activation(p, d)
                .await
                .map_err(frontend_err)?
            {
                return Err(frontend_err(FrontendReleaseError::new(
                    "FRONTEND_RELEASE_BUSY",
                    409,
                    "Frontend release activation remains unresolved",
                )));
            }
            let receipt = fe_storage
                .gc_unreferenced_blobs(p, d)
                .map_err(frontend_err)?;
            serde_json::to_value(receipt).map_err(|e| app_err(e.to_string(), 500))
        }
        "frontend.recover_batch" => {
            let owner = payload
                .get("leaseOwner")
                .and_then(Value::as_str)
                .unwrap_or("supacloud-opsd:frontend-recovery");
            let limit = payload
                .get("limit")
                .and_then(Value::as_u64)
                .map(|n| n as usize)
                .unwrap_or(16);
            let recovered = frontend_engine
                .recover_available_batch(&fe_storage, owner, limit)
                .await
                .map_err(frontend_err)?;
            Ok(json!({ "recovered": recovered }))
        }

        // === Application Release, Runtime, Readiness & State Host RPCs ===
        "application.import_release" => {
            let storage = app_storage(&payload);
            let p = str_field(&payload, "projectRef")?;
            let a = str_field(&payload, "applicationId")?;
            let manifest_path = str_field(&payload, "manifestPath")?;
            let expected_objects: BTreeMap<String, String> = serde_json::from_value(
                payload
                    .get("expectedObjects")
                    .cloned()
                    .unwrap_or_else(|| json!({})),
            )
            .map_err(|_| app_err("APPLICATION_RELEASE_INVALID", 400))?;
            let rec = storage
                .import_release(p, a, FsPath::new(manifest_path), &expected_objects)
                .map_err(|e| app_err(e.code, e.status_code))?;
            serde_json::to_value(rec).map_err(|e| app_err(e.to_string(), 500))
        }
        "application.import_tar_zst" => {
            let storage = app_storage(&payload);
            let p = str_field(&payload, "projectRef")?;
            let a = str_field(&payload, "applicationId")?;
            let expected_objects: Option<BTreeMap<String, String>> =
                match payload.get("expectedObjects") {
                    None | Some(Value::Null) => None,
                    Some(val) => Some(
                        serde_json::from_value(val.clone())
                            .map_err(|_| app_err("APPLICATION_RELEASE_INVALID", 400))?,
                    ),
                };
            let expected_manifest_sha = payload
                .get("expectedManifestSha256")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty());
            let rec = if let Some(archive_path) = payload
                .get("archivePath")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                let file = std::fs::File::open(archive_path)
                    .map_err(|_| app_err("APPLICATION_RELEASE_INVALID", 400))?;
                import_application_tar_zst(
                    &storage,
                    p,
                    a,
                    file,
                    expected_objects.as_ref(),
                    expected_manifest_sha,
                )
                .map_err(|e| app_err(e.code, e.status_code))?
            } else {
                let bytes = decode_b64_field(&payload, "archiveBase64")?;
                import_application_tar_zst(
                    &storage,
                    p,
                    a,
                    bytes.as_slice(),
                    expected_objects.as_ref(),
                    expected_manifest_sha,
                )
                .map_err(|e| app_err(e.code, e.status_code))?
            };
            serde_json::to_value(rec).map_err(|e| app_err(e.to_string(), 500))
        }
        "application.export_tar_zst" => {
            let storage = app_storage(&payload);
            let p = str_field(&payload, "projectRef")?;
            let a = str_field(&payload, "applicationId")?;
            let r = str_field(&payload, "releaseId")?;
            let (rec, bytes, archive_sha) = export_application_tar_zst(&storage, p, a, r)
                .map_err(|e| app_err(e.code, e.status_code))?;
            if let Some(out_path) = payload
                .get("outputPath")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                use std::io::Write;
                use std::os::unix::fs::OpenOptionsExt;
                let mut f = std::fs::OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .mode(0o600)
                    .open(out_path)
                    .map_err(|_| app_err("APPLICATION_RELEASE_EXPORT_FAILED", 503))?;
                f.write_all(&bytes)
                    .map_err(|_| app_err("APPLICATION_RELEASE_EXPORT_FAILED", 503))?;
                Ok(json!({
                    "release": rec,
                    "archiveSha256": archive_sha,
                    "archiveBytes": bytes.len(),
                }))
            } else {
                Ok(json!({
                    "release": rec,
                    "archiveSha256": archive_sha,
                    "archiveBytes": bytes.len(),
                    "archiveBase64": base64::engine::general_purpose::STANDARD.encode(&bytes),
                }))
            }
        }
        "application.transfer_release" => {
            let storage = app_storage(&payload);
            let src_p = str_field(&payload, "sourceProjectRef")?;
            let dst_p = str_field(&payload, "projectRef")?;
            let a = str_field(&payload, "applicationId")?;
            let r = str_field(&payload, "releaseId")?;
            transfer_application_release_local(&storage, src_p, dst_p, a, r)
                .map_err(|e| app_err(e.code, e.status_code))
        }
        "application.list_releases" => {
            let storage = app_storage(&payload);
            let p = str_field(&payload, "projectRef")?;
            let a = str_field(&payload, "applicationId")?;
            let cursor = payload.get("cursor").and_then(Value::as_str);
            let limit = payload
                .get("limit")
                .and_then(Value::as_u64)
                .map(|n| n as usize)
                .unwrap_or(50);
            let inv = storage
                .list_releases(p, a, cursor, limit)
                .map_err(|e| app_err(e.code, e.status_code))?;
            serde_json::to_value(inv).map_err(|e| app_err(e.to_string(), 500))
        }
        "application.read_release" => {
            let storage = app_storage(&payload);
            let p = str_field(&payload, "projectRef")?;
            let a = str_field(&payload, "applicationId")?;
            let r = str_field(&payload, "releaseId")?;
            if let Some(cp) = cluster_pub {
                let env_hint = payload.get("environmentId").and_then(Value::as_str);
                let _ = cp
                    .materialize_application_release_if_missing(&storage, p, a, env_hint, r)
                    .await;
            }
            let rec = storage
                .read_release(p, a, r)
                .map_err(|e| app_err(e.code, e.status_code))?;
            serde_json::to_value(rec).map_err(|e| app_err(e.to_string(), 500))
        }
        "application.read_archive" => {
            let storage = app_storage(&payload);
            let p = str_field(&payload, "projectRef")?;
            let a = str_field(&payload, "applicationId")?;
            let r = str_field(&payload, "releaseId")?;
            let (rec, arch) = storage
                .read_archive(p, a, r)
                .map_err(|e| app_err(e.code, e.status_code))?;
            let objects_json: Vec<Value> = arch
                .objects
                .iter()
                .map(|o| {
                    let files_b64: BTreeMap<String, String> = o
                        .files
                        .iter()
                        .map(|(k, v)| {
                            (
                                k.clone(),
                                base64::engine::general_purpose::STANDARD.encode(v),
                            )
                        })
                        .collect();
                    let obj_meta = arch
                        .manifest
                        .get("objects")
                        .and_then(Value::as_array)
                        .and_then(|arr| {
                            arr.iter().find(|item| {
                                item.get("name").and_then(Value::as_str) == Some(&o.name)
                            })
                        })
                        .cloned()
                        .unwrap_or_else(|| json!({ "name": o.name, "objectId": o.object_id }));
                    json!({
                        "object": obj_meta,
                        "filesBase64": files_b64,
                    })
                })
                .collect();
            Ok(json!({
                "record": rec,
                "manifest": arch.manifest,
                "objects": objects_json,
            }))
        }
        "application.read_migrations" => {
            let storage = app_storage(&payload);
            let p = str_field(&payload, "projectRef")?;
            let a = str_field(&payload, "applicationId")?;
            let r = str_field(&payload, "releaseId")?;
            let (rec, migs) = storage
                .read_migrations(p, a, r)
                .map_err(|e| app_err(e.code, e.status_code))?;
            Ok(json!({
                "record": rec,
                "archives": migs,
            }))
        }
        "application.materialize_release" => {
            let storage = app_storage(&payload);
            let sp = str_field(&payload, "sourceProjectRef")?;
            let a = str_field(&payload, "applicationId")?;
            let sr = str_field(&payload, "sourceReleaseId")?;
            let tp = str_field(&payload, "targetProjectRef")?;
            let exp_sha = payload
                .get("expectedManifestSha256")
                .and_then(Value::as_str);
            let rec = storage
                .materialize_release(sp, a, sr, tp, exp_sha)
                .map_err(|e| app_err(e.code, e.status_code))?;
            serde_json::to_value(rec).map_err(|e| app_err(e.to_string(), 500))
        }
        "application.runtime_plan" => {
            let input: ApplicationRuntimeInput = serde_json::from_value(
                payload
                    .get("input")
                    .cloned()
                    .unwrap_or_else(|| payload.clone()),
            )
            .map_err(|e| app_err(e.to_string(), 400))?;
            let root = app_runtime_root(&payload);
            let plan =
                application_runtime_plan_with_root(&input, &root).map_err(|e| app_err(e, 400))?;
            serde_json::to_value(plan).map_err(|e| app_err(e.to_string(), 500))
        }
        "application.prepare_runtime_files" => {
            let storage = app_storage(&payload);
            let runtime_root = PathBuf::from(
                payload
                    .get("runtimeRoot")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(APPLICATION_RUNTIME_ROOT),
            );
            let mut stage2_opts = Stage2DeriveOptions::default();
            if let Some(cache_dir) = payload
                .get("derivedCacheRoot")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                stage2_opts.derived_cache_root = PathBuf::from(cache_dir);
            }
            let allow_bun_override = cfg!(test)
                || std::env::var("SUPACLOUD_ALLOW_STAGE2_BUN_OVERRIDE")
                    .ok()
                    .as_deref()
                    == Some("1");
            if allow_bun_override {
                if let Some(bun_bin) = payload
                    .get("bunExecutable")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                {
                    stage2_opts.bun_executable_override = Some(PathBuf::from(bun_bin));
                }
            }
            if let Some(timeout_ms) = payload.get("stage2TimeoutMs").and_then(Value::as_u64) {
                stage2_opts.timeout_ms = timeout_ms;
            }
            let input: ApplicationRuntimeInput =
                serde_json::from_value(payload.get("input").cloned().unwrap_or_else(|| json!({})))
                    .map_err(|e| app_err(e.to_string(), 400))?;
            if let Some(cp) = cluster_pub {
                let _ = cp
                    .materialize_application_release_if_missing(
                        &storage,
                        &input.release.project_ref,
                        &input.release.application_id,
                        Some(&input.environment_id),
                        &input.release.release_id,
                    )
                    .await;
            }
            let env: BTreeMap<String, BTreeMap<String, String>> = serde_json::from_value(
                payload
                    .get("environment")
                    .cloned()
                    .unwrap_or_else(|| json!({})),
            )
            .map_err(|_| app_err("APPLICATION_RUNTIME_ENVIRONMENT_INVALID", 400))?;
            let receipt = tokio::task::spawn_blocking(move || {
                prepare_application_runtime_files_with_options(
                    &storage,
                    &runtime_root,
                    &input,
                    &env,
                    &stage2_opts,
                )
            })
            .await
            .map_err(|e| app_err(e.to_string(), 500))?
            .map_err(|e| app_err(e, 409))?;
            serde_json::to_value(receipt).map_err(|e| app_err(e.to_string(), 500))
        }
        "application.systemd_install" => {
            let input: ApplicationRuntimeInput = serde_json::from_value(
                payload
                    .get("input")
                    .cloned()
                    .unwrap_or_else(|| payload.clone()),
            )
            .map_err(|e| app_err(e.to_string(), 400))?;
            let plan = install_application_systemd_units(&input)
                .await
                .map_err(|e| app_err(e, 500))?;
            serde_json::to_value(plan).map_err(|e| app_err(e.to_string(), 500))
        }
        "application.systemd_start" => {
            let input: ApplicationRuntimeInput = serde_json::from_value(
                payload
                    .get("input")
                    .cloned()
                    .unwrap_or_else(|| payload.clone()),
            )
            .map_err(|e| app_err(e.to_string(), 400))?;
            let obs = start_application_systemd_units(&input)
                .await
                .map_err(|e| app_err(e, 500))?;
            serde_json::to_value(obs).map_err(|e| app_err(e.to_string(), 500))
        }
        "application.systemd_stop" => {
            let input: ApplicationRuntimeInput = serde_json::from_value(
                payload
                    .get("input")
                    .cloned()
                    .unwrap_or_else(|| payload.clone()),
            )
            .map_err(|e| app_err(e.to_string(), 400))?;
            let obs = stop_application_systemd_units(&input)
                .await
                .map_err(|e| app_err(e, 500))?;
            serde_json::to_value(obs).map_err(|e| app_err(e.to_string(), 500))
        }
        "application.systemd_require_stopped" => {
            let input: ApplicationRuntimeInput = serde_json::from_value(
                payload
                    .get("input")
                    .cloned()
                    .unwrap_or_else(|| payload.clone()),
            )
            .map_err(|e| app_err(e.to_string(), 400))?;
            let obs = require_stopped_application_systemd_units(&input)
                .await
                .map_err(|e| app_err(e, 409))?;
            serde_json::to_value(obs).map_err(|e| app_err(e.to_string(), 500))
        }
        "application.systemd_inspect" => {
            let input: ApplicationRuntimeInput = serde_json::from_value(
                payload
                    .get("input")
                    .cloned()
                    .unwrap_or_else(|| payload.clone()),
            )
            .map_err(|e| app_err(e.to_string(), 400))?;
            let obs = inspect_application_systemd_units(&input)
                .await
                .map_err(|e| app_err(e, 500))?;
            serde_json::to_value(obs).map_err(|e| app_err(e.to_string(), 500))
        }
        "application.readiness_inspect" => {
            let input: ApplicationRuntimeInput = serde_json::from_value(
                payload
                    .get("input")
                    .cloned()
                    .unwrap_or_else(|| payload.clone()),
            )
            .map_err(|e| app_err(e.to_string(), 400))?;
            let report = inspect_application_readiness(&input)
                .await
                .map_err(|e| app_err(e, 500))?;
            serde_json::to_value(report).map_err(|e| app_err(e.to_string(), 500))
        }
        "application.readiness_require_ready" => {
            let input: ApplicationRuntimeInput =
                serde_json::from_value(payload.get("input").cloned().unwrap_or_else(|| json!({})))
                    .map_err(|e| app_err(e.to_string(), 400))?;
            let wait_ms = payload
                .get("waitMs")
                .and_then(Value::as_u64)
                .unwrap_or(30_000);
            match require_application_ready(&input, wait_ms).await {
                Ok(report) => serde_json::to_value(report).map_err(|e| app_err(e.to_string(), 500)),
                Err(report) => Err((
                    503,
                    json!({
                        "ok": false,
                        "code": "APPLICATION_NOT_READY",
                        "error_code": "APPLICATION_NOT_READY",
                        "report": report,
                    }),
                )),
            }
        }
        "application.active_read" => {
            let state_store = app_state_storage(&payload);
            let p = str_field(&payload, "projectRef")?;
            let a = str_field(&payload, "applicationId")?;
            let e = str_field(&payload, "environmentId")?;
            let rec = state_store
                .read_active(p, a, e)
                .map_err(|err| app_err(err, 409))?;
            Ok(rec.unwrap_or(Value::Null))
        }
        "application.active_write" => {
            let state_store = app_state_storage(&payload);
            let rec = payload
                .get("record")
                .ok_or_else(|| app_err("APPLICATION_ACTIVE_INVALID", 400))?;
            let expected = payload.get("expectedActivationId").and_then(Value::as_str);
            state_store
                .write_active(rec, expected)
                .map_err(|err| app_err(err, 409))?;
            Ok(json!({ "written": true }))
        }
        "application.active_confirm" => {
            let state_store = app_state_storage(&payload);
            let storage = app_storage(&payload);
            let rec = payload
                .get("record")
                .ok_or_else(|| app_err("APPLICATION_ACTIVE_INVALID", 400))?;
            state_store
                .confirm_active(rec)
                .map_err(|err| app_err(err, 409))?;
            if let Some(cp) = cluster_pub {
                cp.publish_application_activation(&storage, rec).await;
            }
            Ok(json!({ "confirmed": true }))
        }
        "application.active_clear" => {
            let state_store = app_state_storage(&payload);
            let p = str_field(&payload, "projectRef")?;
            let a = str_field(&payload, "applicationId")?;
            let e = str_field(&payload, "environmentId")?;
            let exp = str_field(&payload, "expectedActivationId")?;
            state_store
                .clear_active(p, a, e, exp)
                .map_err(|err| app_err(err, 409))?;
            if let Some(cp) = cluster_pub {
                cp.publish_application_retirement(p, a, e, exp).await;
            }
            Ok(json!({ "cleared": true }))
        }
        "application.evidence_read" => {
            let state_store = app_state_storage(&payload);
            let p = str_field(&payload, "projectRef")?;
            let a = str_field(&payload, "applicationId")?;
            let e = str_field(&payload, "environmentId")?;
            let ev = state_store
                .read_evidence(p, a, e)
                .map_err(|err| app_err(err, 409))?;
            Ok(ev.unwrap_or(Value::Null))
        }
        "application.evidence_write" => {
            let state_store = app_state_storage(&payload);
            let ev = payload
                .get("evidence")
                .ok_or_else(|| app_err("APPLICATION_DEPLOYMENT_EVIDENCE_INVALID", 400))?;
            state_store
                .write_evidence(ev)
                .map_err(|err| app_err(err, 409))
        }
        "application.verify_compatibility" => {
            let req: ApplicationCompatibilityVerifyRequest = serde_json::from_value(payload)
                .map_err(|_| app_err("APPLICATION_COMPATIBILITY_NOT_VERIFIED", 409))?;
            let receipt = verify_application_compatibility(&req)
                .await
                .map_err(|code| app_err(code, 409))?;
            serde_json::to_value(receipt).map_err(|e| app_err(e.to_string(), 500))
        }
        "application.systemd_enable" => {
            let input: ApplicationRuntimeInput = serde_json::from_value(
                payload
                    .get("input")
                    .cloned()
                    .unwrap_or_else(|| payload.clone()),
            )
            .map_err(|e| app_err(e.to_string(), 400))?;
            let previous: Option<ApplicationRuntimeInput> = match payload.get("previous") {
                Some(v) if !v.is_null() => Some(
                    serde_json::from_value(v.clone()).map_err(|e| app_err(e.to_string(), 400))?,
                ),
                _ => None,
            };
            let receipt = enable_application_systemd_units(&input, previous.as_ref())
                .await
                .map_err(|e| app_err(e, 500))?;
            serde_json::to_value(receipt).map_err(|e| app_err(e.to_string(), 500))
        }
        "application.systemd_retire" => {
            let input: ApplicationRuntimeInput = serde_json::from_value(
                payload
                    .get("input")
                    .cloned()
                    .unwrap_or_else(|| payload.clone()),
            )
            .map_err(|e| app_err(e.to_string(), 400))?;
            let runtime_root = app_runtime_root(&payload);
            let receipt = retire_application_systemd_units(&input, &runtime_root)
                .await
                .map_err(|e| app_err(e, 500))?;
            serde_json::to_value(receipt).map_err(|e| app_err(e.to_string(), 500))
        }
        "application.archive_frontend" => {
            let p = str_field(&payload, "projectRef")?;
            let d = str_field(&payload, "deploymentId")?;
            let frontends_dir = PathBuf::from(
                payload
                    .get("frontendsDir")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(DEFAULT_FRONTENDS_DIR),
            );
            let archive_dir = PathBuf::from(
                payload
                    .get("archiveDir")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(DEFAULT_FRONTENDS_ARCHIVE_DIR),
            );
            let stop_unit = payload
                .get("stopSystemdUnit")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            let receipt =
                archive_frontend_deployment(p, d, &frontends_dir, &archive_dir, stop_unit)
                    .await
                    .map_err(|code| app_err(code, 409))?;
            serde_json::to_value(receipt).map_err(|e| app_err(e.to_string(), 500))
        }
        "application.restore_archived_frontend" => {
            let p = str_field(&payload, "projectRef")?;
            let d = str_field(&payload, "deploymentId")?;
            let arch = str_field(&payload, "archivedPath")?;
            let frontends_dir = PathBuf::from(
                payload
                    .get("frontendsDir")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(DEFAULT_FRONTENDS_DIR),
            );
            let restored =
                restore_archived_frontend_deployment(p, d, FsPath::new(arch), &frontends_dir)
                    .map_err(|code| app_err(code, 409))?;
            Ok(json!({ "restored": restored }))
        }
        "application.prune_releases" => {
            let storage = app_storage(&payload);
            let runtime_root = PathBuf::from(
                payload
                    .get("runtimeRoot")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(APPLICATION_RUNTIME_ROOT),
            );
            let derived_cache_root: Option<PathBuf> = match payload
                .get("derivedCacheRoot")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                Some(custom) => Some(PathBuf::from(custom)),
                None => {
                    let default_cache = FsPath::new(APPLICATION_DERIVED_CACHE_ROOT);
                    if default_cache.exists() {
                        Some(default_cache.to_path_buf())
                    } else {
                        None
                    }
                }
            };
            let p = str_field(&payload, "projectRef")?;
            let a = str_field(&payload, "applicationId")?;
            let keep = payload.get("keep").and_then(Value::as_u64).unwrap_or(5) as usize;
            let dry_run = payload
                .get("dryRun")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let retain_releases: Vec<String> = serde_json::from_value(
                payload
                    .get("retainReleaseIds")
                    .cloned()
                    .unwrap_or_else(|| json!([])),
            )
            .map_err(|_| app_err("APPLICATION_PRUNE_RELEASE_ID_INVALID", 400))?;
            let retain_activations: Option<Vec<String>> = match payload.get("retainActivationIds") {
                Some(v) if !v.is_null() => Some(
                    serde_json::from_value(v.clone())
                        .map_err(|_| app_err("APPLICATION_PRUNE_ACTIVATION_ID_INVALID", 400))?,
                ),
                _ => None,
            };
            let receipt = prune_application_releases_with_cache(
                &storage,
                &runtime_root,
                derived_cache_root.as_deref(),
                p,
                a,
                &retain_releases,
                retain_activations.as_deref(),
                keep,
                dry_run,
            )
            .map_err(|code| app_err(code, 400))?;
            serde_json::to_value(receipt).map_err(|e| app_err(e.to_string(), 500))
        }
        "application.run_pre_cutover_hook" => {
            let normalized = if payload.get("input").is_some() {
                payload.clone()
            } else {
                json!({
                    "input": payload,
                })
            };
            let req: PreCutoverHookRequest = serde_json::from_value(normalized).map_err(|e| {
                hook_err(PreCutoverHookError::new(
                    "APPLICATION_PRE_CUTOVER_HOOK_INPUT_INVALID",
                    400,
                    e.to_string(),
                ))
            })?;
            let receipt = run_pre_cutover_hook(&req).await.map_err(hook_err)?;
            serde_json::to_value(receipt).map_err(|e| app_err(e.to_string(), 500))
        }
        "frontend.prepare_sveltekit_runtime" => {
            let src = str_field(&payload, "sourceDir")?;
            let bld = str_field(&payload, "buildDir")?;
            crate::sveltekit_runtime::prepare_sveltekit_runtime(FsPath::new(src), FsPath::new(bld))
                .map_err(|msg| {
                    frontend_err(FrontendReleaseError::new(
                        "SVELTEKIT_RUNTIME_INVALID",
                        400,
                        msg,
                    ))
                })?;
            Ok(json!({ "prepared": true }))
        }
        "frontend.render_sveltekit_unit" => {
            let input: crate::sveltekit_runtime::SvelteKitSystemdUnitInput =
                serde_json::from_value(
                    payload
                        .get("input")
                        .cloned()
                        .unwrap_or_else(|| payload.clone()),
                )
                .map_err(|e| {
                    frontend_err(FrontendReleaseError::new(
                        "SVELTEKIT_UNIT_INVALID",
                        400,
                        e.to_string(),
                    ))
                })?;
            let unit_content = crate::sveltekit_runtime::render_sveltekit_systemd_unit(&input)
                .map_err(|msg| {
                    frontend_err(FrontendReleaseError::new(
                        "SVELTEKIT_UNIT_INVALID",
                        400,
                        msg,
                    ))
                })?;
            Ok(json!({ "unitContent": unit_content }))
        }
        other => Err(app_err(format!("UNKNOWN_RELEASE_RPC_ACTION:{other}"), 404)),
    }
}

pub async fn http_release_rpc(
    State(state): State<Arc<OpsdAppState>>,
    cluster_pub: Option<axum::Extension<Option<OpsdClusterSnapshotPublisher>>>,
    headers: HeaderMap,
    Path(action): Path<String>,
    Json(payload): Json<Value>,
) -> Response {
    if !authorized(&headers, state.control_token.as_deref()) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "ok": false, "error": "UNAUTHORIZED" })),
        )
            .into_response();
    }
    let cp_ref = cluster_pub.as_ref().and_then(|ext| ext.0.as_ref());
    let (status_u16, body) =
        dispatch_release_rpc_with_cluster(&state.frontend_release, cp_ref, &action, payload).await;
    let status = StatusCode::from_u16(status_u16).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    (status, Json(body)).into_response()
}
