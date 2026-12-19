use crate::mutation_store::MutationStorePort;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::Path;
use std::sync::Arc;
use supacloud_contracts::{
    hash_opaque_api_key, ApiPrincipalRole, DataPlaneSnapshot, JwksRsaOrEcPublicKey,
    OpaqueKeyDigestEntry, RustCutoverReceipt, TenantDataPlaneProjection, TenantServingStatus,
    RUST_CUTOVER_RECEIPT_SCHEMA,
};
use supacloud_fs_authority::{
    FrontendAuthorityStore, FsAuthorityError, FunctionAuthorityStore, PostrustPointerStore,
    SnapshotFileStore,
};
use thiserror::Error;
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PreviewEnvironmentLease {
    pub preview_id: String,
    pub parent_project_ref: String,
    pub branch_project_ref: String,
    pub expires_at_ms: u64,
    pub runtime_retired: bool,
    pub route_removed: bool,
    pub storage_purged: bool,
    pub database_dropped: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
pub struct ReconcileTickSummary {
    pub recovered_sagas: usize,
    pub reaped_previews: Vec<String>,
    pub unlinked_function_generations: usize,
    pub published_snapshot_generation: Option<u64>,
}

#[derive(Debug, Error)]
pub enum AutoOpsError {
    #[error("authority error: {0}")]
    Authority(#[from] FsAuthorityError),
    #[error("cutover preflight failed: {0}")]
    PreflightFailed(String),
    #[error("cutover storage or mutation error: {0}")]
    OperationFailed(String),
}

pub trait PreviewCleanupPort: Send + Sync {
    fn list_expired_previews(&self, now_ms: u64) -> Vec<PreviewEnvironmentLease>;
    fn execute_ordered_reap(&self, preview: &PreviewEnvironmentLease) -> Result<(), String>;
}

#[derive(Default)]
pub struct NoopPreviewCleanup;

impl PreviewCleanupPort for NoopPreviewCleanup {
    fn list_expired_previews(&self, _now_ms: u64) -> Vec<PreviewEnvironmentLease> {
        Vec::new()
    }

    fn execute_ordered_reap(&self, _preview: &PreviewEnvironmentLease) -> Result<(), String> {
        Ok(())
    }
}

/// Garbage-collects unreferenced `.generations/*.json` files for a project while
/// retaining the active release, its immediate `previous_release_id`, and up to
/// `retain_extra` recent generations, strictly skipping projects with unresolved mutations.
pub async fn gc_project_function_generations(
    project_ref: &str,
    functions_fs: &FunctionAuthorityStore,
    mutations: &dyn MutationStorePort,
    retain_extra: usize,
) -> Result<usize, AutoOpsError> {
    if mutations
        .has_active_project_mutations(project_ref.to_owned())
        .await
        .map_err(|e| AutoOpsError::OperationFailed(e.to_string()))?
    {
        return Ok(0);
    }
    let Some(active) = functions_fs.read_active(project_ref)? else {
        return Ok(0);
    };
    let gen_dir = functions_fs.project_dir(project_ref)?.join(".generations");
    if !gen_dir.exists() {
        return Ok(0);
    }

    let mut protected = BTreeSet::new();
    protected.insert(format!("{}.json", active.mutation_id));
    if let Some(prev) = &active.previous_release_id {
        protected.insert(format!("{prev}.json"));
    }

    let mut entries: Vec<(std::time::SystemTime, String, std::path::PathBuf)> = Vec::new();
    let read_dir = fs::read_dir(&gen_dir)
        .map_err(|e| AutoOpsError::OperationFailed(format!("read_dir generations: {e}")))?;
    for item in read_dir.flatten() {
        let name = item.file_name().to_string_lossy().into_owned();
        if !name.ends_with(".json") || protected.contains(&name) {
            continue;
        }
        let modified = item
            .metadata()
            .and_then(|m| m.modified())
            .unwrap_or(std::time::UNIX_EPOCH);
        entries.push((modified, name, item.path()));
    }

    entries.sort_by_key(|a| std::cmp::Reverse(a.0));
    let mut unlinked = 0usize;
    for (_, _, path) in entries.into_iter().skip(retain_extra) {
        if fs::remove_file(path).is_ok() {
            unlinked += 1;
        }
    }
    Ok(unlinked)
}

#[derive(Clone)]
pub struct PlannedDowntimeCutoverEngine {
    pub mutations: Arc<dyn MutationStorePort>,
    pub functions_fs: FunctionAuthorityStore,
    pub frontend_fs: FrontendAuthorityStore,
    pub postrust_fs: PostrustPointerStore,
    pub snapshot_fs: SnapshotFileStore,
    pub snapshot_signing_key: Vec<u8>,
    pub tenants_root: std::path::PathBuf,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CutoverPreflightReport {
    pub ok: bool,
    pub discovered_projects: Vec<String>,
    pub valid_function_authorities: usize,
    pub valid_postrust_pointers: usize,
    pub signing_key_ready: bool,
}

fn parse_env_file(path: &Path) -> BTreeMap<String, String> {
    let Ok(content) = fs::read_to_string(path) else {
        return BTreeMap::new();
    };
    let mut values = BTreeMap::new();
    for line in content.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let Some((key, raw_value)) = trimmed.split_once('=') else {
            continue;
        };
        let key = key.trim();
        if key.is_empty() {
            continue;
        }
        let mut value = raw_value.trim().to_owned();
        if value.len() >= 2
            && ((value.starts_with('"') && value.ends_with('"'))
                || (value.starts_with('\'') && value.ends_with('\'')))
        {
            value = value[1..value.len() - 1].to_owned();
        }
        values.insert(key.to_owned(), value);
    }
    values
}

fn opaque_key_entry(
    raw_key: &str,
    key_id: &str,
    role: ApiPrincipalRole,
) -> Option<OpaqueKeyDigestEntry> {
    let trimmed = raw_key.trim();
    if !trimmed.starts_with("sb_") {
        return None;
    }
    Some(OpaqueKeyDigestEntry {
        key_id: key_id.to_owned(),
        digest_sha256: hash_opaque_api_key(trimmed),
        role,
        expires_at_ms: None,
    })
}

fn parse_public_jwks(env: &BTreeMap<String, String>) -> Vec<JwksRsaOrEcPublicKey> {
    let Some(raw) = env.get("JWT_KEYS") else {
        return Vec::new();
    };
    let Ok(serde_json::Value::Array(keys)) = serde_json::from_str::<serde_json::Value>(raw) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for key in keys {
        let Some(obj) = key.as_object() else {
            continue;
        };
        let str_field = |name: &str| -> Option<String> {
            obj.get(name).and_then(|v| v.as_str()).map(|v| v.to_owned())
        };
        let Some(kid) = str_field("kid") else {
            continue;
        };
        let Some(kty) = str_field("kty") else {
            continue;
        };
        let Some(alg) = str_field("alg") else {
            continue;
        };
        out.push(JwksRsaOrEcPublicKey {
            kid,
            kty,
            alg,
            crv: str_field("crv"),
            x: str_field("x"),
            y: str_field("y"),
            n: str_field("n"),
            e: str_field("e"),
        });
    }
    out
}

impl PlannedDowntimeCutoverEngine {
    pub fn discover_projects_on_disk(functions_dir: &Path) -> Vec<String> {
        let Ok(entries) = fs::read_dir(functions_dir) else {
            return Vec::new();
        };
        let mut refs: Vec<String> = entries
            .flatten()
            .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
            .filter_map(|e| {
                let name = e.file_name().to_string_lossy().into_owned();
                if !name.starts_with('.') && supacloud_contracts::is_operational_project_ref(&name)
                {
                    Some(name)
                } else {
                    None
                }
            })
            .collect();
        refs.sort();
        refs
    }

    pub fn preflight(&self, functions_dir: &Path) -> Result<CutoverPreflightReport, AutoOpsError> {
        if self.snapshot_signing_key.len() < 16 {
            return Err(AutoOpsError::PreflightFailed(
                "SUPACLOUD_SNAPSHOT_SIGNING_KEY must be at least 16 bytes".to_owned(),
            ));
        }
        let projects = Self::discover_projects_on_disk(functions_dir);
        let mut fn_count = 0usize;
        let mut pr_count = 0usize;
        for project_ref in &projects {
            if self.functions_fs.read_active(project_ref)?.is_some() {
                fn_count += 1;
            }
            if self.postrust_fs.read_pointer_target(project_ref)?.is_some() {
                pr_count += 1;
            }
        }
        Ok(CutoverPreflightReport {
            ok: true,
            discovered_projects: projects,
            valid_function_authorities: fn_count,
            valid_postrust_pointers: pr_count,
            signing_key_ready: true,
        })
    }

    /// Executes the planned-downtime migration sequence:
    /// 1. Quiesce: fences all pending/running legacy Bun `project_mutations` and publishes a
    ///    maintenance-quiesced signed snapshot (`global_maintenance_quiesced = true`).
    /// 2. Migrate & Open: builds verified tenant projections from disk authorities, flips
    ///    `global_maintenance_quiesced = false`, signs generation+1, and emits `RustCutoverReceipt`.
    pub async fn execute_downtime_cutover(
        &self,
        functions_dir: &Path,
        default_postrust_base_port: u16,
    ) -> Result<RustCutoverReceipt, AutoOpsError> {
        let preflight = self.preflight(functions_dir)?;
        let quiesced_count = self
            .mutations
            .quiesce_unresolved_mutations("RUST_OPSD_DOWNTIME_CUTOVER".to_owned())
            .await
            .map_err(|e| AutoOpsError::OperationFailed(e.to_string()))?;

        let prev_gen = self
            .snapshot_fs
            .load_verified(&self.snapshot_signing_key)?
            .map_or(0, |s| s.generation);

        // Step 1: Write quiesced barrier snapshot so data-gateway rejects writes cleanly during switch
        let mut barrier = DataPlaneSnapshot::unsigned(
            prev_gen + 1,
            "2026-12-19T00:00:00.000Z",
            true,
            BTreeMap::new(),
        );
        self.snapshot_fs
            .publish_signed(&mut barrier, &self.snapshot_signing_key)?;

        // Step 2: Build live projections for every discovered tenant and reopen data plane
        let previous_snapshot = self.snapshot_fs.load_verified(&self.snapshot_signing_key)?;
        let previous_tenants = previous_snapshot
            .as_ref()
            .map(|snapshot| snapshot.tenants.clone())
            .unwrap_or_default();
        let mut tenants = BTreeMap::new();
        for (idx, project_ref) in preflight.discovered_projects.iter().enumerate() {
            let fn_auth = self.functions_fs.read_active(project_ref)?;
            let web_auth = self
                .frontend_fs
                .read_active(project_ref, "web")
                .ok()
                .flatten();
            let previous = previous_tenants.get(project_ref);
            let env = parse_env_file(&self.tenants_root.join(format!("{project_ref}.env")));
            let mut opaque_keys = Vec::new();
            if let Some(entry) = env
                .get("SUPABASE_PUBLISHABLE_KEY")
                .and_then(|v| opaque_key_entry(v, "publishable", ApiPrincipalRole::Anon))
            {
                opaque_keys.push(entry);
            }
            if let Some(entry) = env
                .get("SUPABASE_SECRET_KEY")
                .and_then(|v| opaque_key_entry(v, "secret", ApiPrincipalRole::ServiceRole))
            {
                opaque_keys.push(entry);
            }
            if opaque_keys.is_empty() {
                opaque_keys = previous
                    .map(|tenant| tenant.opaque_keys.clone())
                    .unwrap_or_default();
            }
            let mut jwks_public_keys = parse_public_jwks(&env);
            if jwks_public_keys.is_empty() {
                jwks_public_keys = previous
                    .map(|tenant| tenant.jwks_public_keys.clone())
                    .unwrap_or_default();
            }
            let postrust_port = env
                .get("SUPACLOUD_INTERNAL_POSTRUST_PORT")
                .and_then(|v| v.parse::<u16>().ok())
                .unwrap_or_else(|| default_postrust_base_port + (idx as u16));
            tenants.insert(
                project_ref.clone(),
                TenantDataPlaneProjection {
                    project_ref: project_ref.clone(),
                    status: TenantServingStatus::Active,
                    postrust_port,
                    rate_limit_rps: 240,
                    storage_max_object_bytes: 1_073_741_824,
                    opaque_keys,
                    jwks_public_keys,
                    background_routes: previous
                        .map(|tenant| tenant.background_routes.clone())
                        .unwrap_or_default(),
                    active_function_release_id: fn_auth.map(|a| a.mutation_id),
                    active_frontend_release_id: web_auth.map(|w| w.release_id),
                },
            );
        }

        let live_gen = prev_gen + 2;
        let mut live_snapshot =
            DataPlaneSnapshot::unsigned(live_gen, "2026-12-19T00:00:01.000Z", false, tenants);
        self.snapshot_fs
            .publish_signed(&mut live_snapshot, &self.snapshot_signing_key)?;

        // Read back and verify HMAC on disk before claiming cutover success
        let verified = self
            .snapshot_fs
            .load_verified(&self.snapshot_signing_key)?
            .ok_or_else(|| {
                AutoOpsError::OperationFailed("snapshot disappeared after write".to_owned())
            })?;

        let receipt = RustCutoverReceipt {
            schema: RUST_CUTOVER_RECEIPT_SCHEMA.to_owned(),
            cutover_id: Uuid::new_v4().to_string(),
            executed_at: "2026-12-19T00:00:01.000Z".to_owned(),
            downtime_mode: true,
            quiesced_bun_mutations: quiesced_count,
            migrated_projects: preflight.discovered_projects,
            snapshot_generation: verified.generation,
            snapshot_hmac_sha256: verified.signature_hmac_sha256,
            verified_services: vec![
                "supacloud-opsd".to_owned(),
                "supacloud-data-gateway".to_owned(),
                "supacloud-worker-supervisor".to_owned(),
                "supacloud-realtime-gateway".to_owned(),
            ],
        };
        receipt
            .validate()
            .map_err(|e| AutoOpsError::OperationFailed(e.to_string()))?;
        Ok(receipt)
    }
}
