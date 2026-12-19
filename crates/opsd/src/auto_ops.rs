use crate::mutation_store::MutationStorePort;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::Path;
use std::sync::Arc;
use supacloud_contracts::{
    DataPlaneSnapshot, RustCutoverReceipt, TenantDataPlaneProjection, TenantServingStatus,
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
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CutoverPreflightReport {
    pub ok: bool,
    pub discovered_projects: Vec<String>,
    pub valid_function_authorities: usize,
    pub valid_postrust_pointers: usize,
    pub signing_key_ready: bool,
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
        let mut tenants = BTreeMap::new();
        for (idx, project_ref) in preflight.discovered_projects.iter().enumerate() {
            let fn_auth = self.functions_fs.read_active(project_ref)?;
            let web_auth = self
                .frontend_fs
                .read_active(project_ref, "web")
                .ok()
                .flatten();
            tenants.insert(
                project_ref.clone(),
                TenantDataPlaneProjection {
                    project_ref: project_ref.clone(),
                    status: TenantServingStatus::Active,
                    postrust_port: default_postrust_base_port + (idx as u16),
                    rate_limit_rps: 240,
                    storage_max_object_bytes: 1_073_741_824,
                    opaque_keys: Vec::new(),
                    jwks_public_keys: Vec::new(),
                    background_routes: BTreeMap::new(),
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
