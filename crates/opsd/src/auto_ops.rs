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
use supacloud_fs_authority::tenant_env::{
    legacy_api_keys_enabled, parse_env_content, read_tenant_env,
};
use supacloud_fs_authority::{
    FrontendAuthorityStore, FsAuthorityError, FunctionAuthorityStore, PostrustPointerStore,
    SnapshotFileStore,
};
use supacloud_runtime_core::jwt::legacy_project_key_expiry_ms_with_alias;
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

fn project_keys(
    project_ref: &str,
    env: &BTreeMap<String, String>,
    previous: &[OpaqueKeyDigestEntry],
) -> Vec<OpaqueKeyDigestEntry> {
    use ApiPrincipalRole::{Anon, ServiceRole};
    let mut keys = Vec::new();
    for (name, id, role, prefix) in [
        (
            "SUPABASE_PUBLISHABLE_KEY",
            "publishable",
            Anon,
            Some("sb_publishable_"),
        ),
        (
            "SUPABASE_SECRET_KEY",
            "secret",
            ServiceRole,
            Some("sb_secret_"),
        ),
        ("SUPABASE_ANON_KEY", "anon", Anon, None),
        (
            "SUPABASE_SERVICE_ROLE_KEY",
            "service_role",
            ServiceRole,
            None,
        ),
    ] {
        if prefix.is_none() && !legacy_api_keys_enabled(env) {
            continue;
        }
        let old = previous.iter().filter(|k| k.key_id == id && k.role == role);
        let Some(value) = env.get(name).map(|s| s.trim()) else {
            // A missing field may exist only as a control-plane digest. An
            // explicitly empty or rotated key always supersedes that digest.
            keys.extend(old.cloned());
            continue;
        };
        let mut expires_at_ms = match prefix {
            Some(prefix) if value.starts_with(prefix) && value.len() > prefix.len() => None,
            Some(_) => continue,
            None => {
                let legacy_ref_alias = env
                    .get("SUPACLOUD_IMPORTED_LEGACY_JWT_REF")
                    .map(|s| s.trim())
                    .filter(|s| !s.is_empty());
                let Some(exp) = legacy_project_key_expiry_ms_with_alias(
                    value,
                    project_ref,
                    legacy_ref_alias,
                    id,
                ) else {
                    continue;
                };
                Some(exp)
            }
        };
        let digest_sha256 = hash_opaque_api_key(value);
        for prior in old.filter(|k| k.digest_sha256 == digest_sha256) {
            if let Some(limit) = prior.expires_at_ms {
                expires_at_ms = Some(expires_at_ms.map_or(limit, |exp| exp.min(limit)));
            }
        }
        keys.push(OpaqueKeyDigestEntry {
            key_id: id.to_owned(),
            digest_sha256,
            role,
            expires_at_ms,
        });
    }
    keys
}

fn parse_jwks_key_values(raw: &str) -> Option<Vec<serde_json::Value>> {
    let value = serde_json::from_str::<serde_json::Value>(raw).ok()?;
    match value {
        serde_json::Value::Object(mut map) => map.remove("keys")?.as_array().cloned(),
        serde_json::Value::Array(keys) => Some(keys),
        _ => None,
    }
}

fn parse_public_jwks(env: &BTreeMap<String, String>) -> Vec<JwksRsaOrEcPublicKey> {
    // Tenant env carries the public JWKS under JWT_JWKS as {"keys": [...]}
    // (including legacy symmetric "oct" keys that must never enter the snapshot).
    // Keep JWT_KEYS array parsing for legacy local-auth env files, but surface a
    // malformed JWT_JWKS rather than silently masking it with legacy keys.
    let keys = match env.get("JWT_JWKS") {
        Some(raw) => match parse_jwks_key_values(raw) {
            Some(keys) => keys,
            None => {
                tracing::warn!(
                    "JWT_JWKS is present but malformed; falling back to legacy JWT_KEYS"
                );
                env.get("JWT_KEYS")
                    .and_then(|raw| parse_jwks_key_values(raw))
                    .unwrap_or_default()
            }
        },
        None => env
            .get("JWT_KEYS")
            .and_then(|raw| parse_jwks_key_values(raw))
            .unwrap_or_default(),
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
        if !matches!(
            (kty.as_str(), alg.as_str()),
            ("EC", "ES256") | ("RSA", "RS256") | ("OKP", "EdDSA")
        ) {
            continue;
        }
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

/// Scans `<functions_dir>/<project_ref>/.project-release.json` (authoritative)
/// and legacy `<slug>.config.json` files to build the project's `background_routes` map.
pub fn discover_project_background_routes(
    functions_dir: &Path,
    project_ref: &str,
) -> BTreeMap<String, Vec<String>> {
    let mut out: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let proj_dir = functions_dir.join(project_ref);
    if !proj_dir.is_dir() {
        return out;
    }
    let extract_routes = |val: &serde_json::Value| -> Vec<String> {
        val.get("background_routes")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|item| {
                        item.as_str()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(ToOwned::to_owned)
                    })
                    .collect()
            })
            .unwrap_or_default()
    };

    let release_path = proj_dir.join(".project-release.json");
    if let Ok(bytes) = fs::read(&release_path) {
        if let Ok(doc) = serde_json::from_slice::<serde_json::Value>(&bytes) {
            if let Some(members) = doc.get("members").and_then(|v| v.as_object()) {
                for (slug, member) in members {
                    let absent = member
                        .get("authority")
                        .and_then(|a| a.get("target_state"))
                        .and_then(|v| v.as_str())
                        == Some("absent");
                    if absent {
                        continue;
                    }
                    let routes = member
                        .get("config")
                        .map(extract_routes)
                        .filter(|r| !r.is_empty())
                        .unwrap_or_else(|| extract_routes(member));
                    if !routes.is_empty() {
                        out.insert(slug.clone(), routes);
                    }
                }
            }
        }
    }

    if let Ok(entries) = fs::read_dir(&proj_dir) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            let Some(slug) = name.strip_suffix(".config.json") else {
                continue;
            };
            if out.contains_key(slug) || slug.starts_with('.') {
                continue;
            }
            if let Ok(bytes) = fs::read(entry.path()) {
                if let Ok(doc) = serde_json::from_slice::<serde_json::Value>(&bytes) {
                    let routes = extract_routes(&doc);
                    if !routes.is_empty() {
                        out.insert(slug.to_owned(), routes);
                    }
                }
            }
        }
    }
    out
}

impl PlannedDowntimeCutoverEngine {
    /// Older control planes publish project key digests but no verification keys.
    /// Enrich those snapshots without restoring any removed API key registrations.
    pub fn publish_control_snapshot(
        &self,
        snapshot: &mut DataPlaneSnapshot,
    ) -> Result<std::path::PathBuf, AutoOpsError> {
        for (project_ref, tenant) in &mut snapshot.tenants {
            if project_ref != &tenant.project_ref {
                return Err(AutoOpsError::OperationFailed(
                    "tenant reference mismatch".to_owned(),
                ));
            }
            let env = read_tenant_env(&self.tenants_root, project_ref)?;
            if tenant.jwks_public_keys.is_empty() {
                tenant.jwks_public_keys = parse_public_jwks(&env);
            }
            let legacy_enabled = legacy_api_keys_enabled(&env);
            tenant.opaque_keys.retain(|key| {
                let field = match key.key_id.as_str() {
                    "anon" => "SUPABASE_ANON_KEY",
                    "service_role" => "SUPABASE_SERVICE_ROLE_KEY",
                    _ => return true,
                };
                legacy_enabled
                    && env.get(field).is_none_or(|value| {
                        !value.trim().is_empty()
                            && hash_opaque_api_key(value.trim()) == key.digest_sha256
                    })
            });
        }
        Ok(self
            .snapshot_fs
            .publish_signed(snapshot, &self.snapshot_signing_key)?)
    }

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

        let previous_snapshot = self.snapshot_fs.load_verified(&self.snapshot_signing_key)?;
        let prev_gen = previous_snapshot.as_ref().map_or(0, |s| s.generation);

        // Step 1: Write quiesced barrier snapshot so data-gateway rejects writes cleanly during switch
        let mut barrier = DataPlaneSnapshot::unsigned(
            prev_gen + 1,
            "2026-12-19T00:00:00.000Z",
            true,
            // Keep the signed registrations available even if a retry starts at this barrier.
            previous_snapshot.map(|s| s.tenants).unwrap_or_default(),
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
            let previous = barrier.tenants.get(project_ref);
            let env = read_tenant_env(&self.tenants_root, project_ref)?;
            let opaque_keys = project_keys(
                project_ref,
                &env,
                previous.map_or(&[], |t| t.opaque_keys.as_slice()),
            );
            let jwks_public_keys = if env.contains_key("JWT_JWKS") || env.contains_key("JWT_KEYS") {
                parse_public_jwks(&env)
            } else {
                previous
                    .map(|tenant| tenant.jwks_public_keys.clone())
                    .unwrap_or_default()
            };
            let postrust_port = env
                .get("SUPACLOUD_INTERNAL_POSTRUST_PORT")
                .and_then(|v| v.parse::<u16>().ok())
                .unwrap_or_else(|| default_postrust_base_port + (idx as u16));
            tenants.insert(
                project_ref.clone(),
                TenantDataPlaneProjection {
                    project_ref: project_ref.clone(),
                    status: previous.map_or(TenantServingStatus::Active, |t| t.status),
                    postrust_port,
                    rate_limit_rps: 240,
                    storage_max_object_bytes: 1_073_741_824,
                    opaque_keys,
                    jwks_public_keys,
                    background_routes: {
                        let discovered =
                            discover_project_background_routes(functions_dir, project_ref);
                        if !discovered.is_empty() {
                            discovered
                        } else {
                            previous
                                .map(|tenant| tenant.background_routes.clone())
                                .unwrap_or_default()
                        }
                    },
                    active_function_release_id: fn_auth.map(|a| a.mutation_id),
                    active_frontend_release_id: web_auth.map(|w| w.release_id),
                    ai_gateway_config: env
                        .get("SUPACLOUD_AI_GATEWAY_CONFIG")
                        .and_then(|raw| serde_json::from_str::<serde_json::Value>(raw).ok())
                        .or_else(|| previous.and_then(|t| t.ai_gateway_config.clone())),
                    api_hosts: collect_cutover_api_hosts(
                        &env,
                        previous.map_or(&[], |tenant| tenant.api_hosts.as_slice()),
                    ),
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

/// Copies unexpired control-plane `project_idempotency_keys` rows into each tenant's
/// isolated `public.supacloud_idempotency_keys` table during planned-downtime cutover so
/// multi-day idempotency replay barriers survive single-track convergence to Rust `data-gateway`.
pub async fn migrate_unexpired_idempotency_keys(
    control_dsn: &str,
    pgredis_tenants_dir: &Path,
    project_refs: &[String],
) -> Result<usize, String> {
    let ctrl_pool = supacloud_runtime_core::pg_pool::build_pg_pool(control_dsn, 2)
        .map_err(|e| format!("failed to build control-plane pool: {e}"))?;
    let ctrl_client = ctrl_pool
        .get()
        .await
        .map_err(|e| format!("failed to connect to control-plane database: {e}"))?;

    let has_table = ctrl_client
        .query_opt(
            "SELECT to_regclass('public.project_idempotency_keys') IS NOT NULL",
            &[],
        )
        .await
        .map_err(|e| format!("failed to inspect project_idempotency_keys table: {e}"))?
        .is_some_and(|r| r.get::<_, bool>(0));
    if !has_table {
        return Ok(0);
    }

    let mut migrated_total = 0usize;
    for project_ref in project_refs {
        let rows = ctrl_client
            .query(
                "SELECT idem_key, request_hash, status, status_code,
                        COALESCE(response_headers::text, '{}'),
                        response_body::text,
                        expires_at, created_at, updated_at
                 FROM public.project_idempotency_keys
                 WHERE project_ref = $1 AND expires_at > NOW()",
                &[project_ref],
            )
            .await
            .map_err(|e| format!("failed to read idempotency rows for {project_ref}: {e}"))?;
        if rows.is_empty() {
            continue;
        }
        let env_map =
            fs::read_to_string(pgredis_tenants_dir.join(format!("{project_ref}_pgredis.env")))
                .map(|content| parse_env_content(&content))
                .unwrap_or_default();
        let Some(tenant_dsn) = env_map
            .get("PGREDIS_DATABASE_URL")
            .filter(|s| !s.is_empty())
        else {
            return Err(format!(
                "missing PGREDIS_DATABASE_URL for project {project_ref} with unexpired idempotency rows"
            ));
        };
        let ten_pool = supacloud_runtime_core::pg_pool::build_pg_pool(tenant_dsn, 2)
            .map_err(|e| format!("failed to build tenant pool for {project_ref}: {e}"))?;
        let ten_client = ten_pool
            .get()
            .await
            .map_err(|e| format!("failed to connect to tenant database for {project_ref}: {e}"))?;
        ten_client
            .batch_execute(
                "CREATE TABLE IF NOT EXISTS public.supacloud_idempotency_keys (
                    project_ref text NOT NULL,
                    idem_key text NOT NULL,
                    request_hash text NOT NULL,
                    status text NOT NULL CHECK (status IN ('in_progress', 'completed')),
                    status_code integer,
                    response_headers jsonb NOT NULL DEFAULT '{}'::jsonb,
                    response_body jsonb,
                    expires_at timestamptz NOT NULL,
                    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
                    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
                    PRIMARY KEY (project_ref, idem_key)
                );
                CREATE INDEX IF NOT EXISTS idx_supacloud_idempotency_exp
                    ON public.supacloud_idempotency_keys (expires_at);",
            )
            .await
            .map_err(|e| {
                format!("failed to ensure tenant idempotency table for {project_ref}: {e}")
            })?;
        for row in rows {
            let idem_key: String = row.get(0);
            let request_hash: String = row.get(1);
            let status: String = row.get(2);
            let status_code: Option<i32> = row.get(3);
            let headers_txt: String = row.get(4);
            let body_txt: Option<String> = row.get(5);
            let expires_at: std::time::SystemTime = row.get(6);
            let created_at: std::time::SystemTime = row.get(7);
            let updated_at: std::time::SystemTime = row.get(8);
            let inserted = ten_client
                .execute(
                    "INSERT INTO public.supacloud_idempotency_keys (
                       project_ref, idem_key, request_hash, status, status_code,
                       response_headers, response_body, expires_at, created_at, updated_at
                     ) VALUES (
                       $1, $2, $3, $4, $5,
                       $6::text::jsonb, $7::text::jsonb, $8, $9, $10
                     )
                     ON CONFLICT (project_ref, idem_key) DO NOTHING",
                    &[
                        project_ref,
                        &idem_key,
                        &request_hash,
                        &status,
                        &status_code,
                        &headers_txt,
                        &body_txt,
                        &expires_at,
                        &created_at,
                        &updated_at,
                    ],
                )
                .await
                .map_err(|e| {
                    format!("failed to copy idempotency key {idem_key} for {project_ref}: {e}")
                })?;
            migrated_total += inserted as usize;
        }
    }
    Ok(migrated_total)
}

fn normalize_cutover_api_host(raw: &str) -> Option<String> {
    let first = raw.split(',').next().unwrap_or(raw).trim();
    if first.is_empty() {
        return None;
    }
    let without_scheme = first
        .strip_prefix("https://")
        .or_else(|| first.strip_prefix("http://"))
        .unwrap_or(first);
    let authority = without_scheme
        .split('/')
        .next()
        .unwrap_or(without_scheme)
        .trim();
    let hostname = authority
        .strip_prefix('[')
        .and_then(|s| s.split_once(']').map(|(ip, _)| ip))
        .unwrap_or_else(|| authority.split(':').next().unwrap_or(authority))
        .trim()
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if hostname.is_empty()
        || hostname == "localhost"
        || hostname.parse::<std::net::IpAddr>().is_ok()
    {
        return None;
    }
    Some(hostname)
}

fn collect_cutover_api_hosts(env: &BTreeMap<String, String>, previous: &[String]) -> Vec<String> {
    let mut hosts = Vec::new();
    let mut push_host = |raw: &str| {
        for item in raw.split(',') {
            if let Some(host) = normalize_cutover_api_host(item) {
                if !hosts.contains(&host) {
                    hosts.push(host);
                }
            }
        }
    };
    let has_explicit_domains = env.contains_key("SUPACLOUD_API_DOMAINS");
    for key in [
        "SUPABASE_URL",
        "SUPACLOUD_PROJECT_API_HOST",
        "API_EXTERNAL_URL",
        "SUPABASE_PUBLIC_URL",
        "SUPACLOUD_API_DOMAINS",
    ] {
        if let Some(val) = env.get(key) {
            push_host(val);
        }
    }
    if !has_explicit_domains {
        for host in previous {
            push_host(host);
        }
    }
    hosts
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_env_content_unescapes_systemd_double_quoted_json() {
        let env = parse_env_content(
            r#"
# comment
JWT_JWKS="{\"keys\":[{\"kty\":\"EC\",\"kid\":\"k1\"}]}"
SINGLE='{"keys":[]}'
PLAIN=value
"#,
        );
        assert_eq!(
            env.get("JWT_JWKS").map(String::as_str),
            Some(r#"{"keys":[{"kty":"EC","kid":"k1"}]}"#)
        );
        assert_eq!(
            env.get("SINGLE").map(String::as_str),
            Some(r#"{"keys":[]}"#)
        );
        assert_eq!(env.get("PLAIN").map(String::as_str), Some("value"));
    }

    #[test]
    fn parse_env_content_preserves_unknown_escapes_and_literal_single_quotes() {
        let env = parse_env_content(
            r#"
DOUBLE="a\qb\\c\"d"
SINGLE='C:\temp\n'
"#,
        );
        assert_eq!(env.get("DOUBLE").map(String::as_str), Some(r#"a\qb\c"d"#));
        assert_eq!(env.get("SINGLE").map(String::as_str), Some(r#"C:\temp\n"#));
    }

    #[test]
    fn parse_public_jwks_reads_jwt_jwks_and_skips_symmetric_keys() {
        let mut env = BTreeMap::new();
        env.insert(
            "JWT_JWKS".to_owned(),
            r#"{"keys":[{"kty":"oct","kid":"legacy-hs256","alg":"HS256","k":"secret"},{"kty":"EC","kid":"k1","alg":"ES256","crv":"P-256","x":"x1","y":"y1"}]}"#.to_owned(),
        );
        let keys = parse_public_jwks(&env);
        assert_eq!(keys.len(), 1);
        assert_eq!(keys[0].kid, "k1");
        assert_eq!(keys[0].kty, "EC");
        assert_eq!(keys[0].alg, "ES256");
        assert_eq!(keys[0].crv.as_deref(), Some("P-256"));
        assert_eq!(keys[0].x.as_deref(), Some("x1"));
        assert_eq!(keys[0].y.as_deref(), Some("y1"));
    }

    #[test]
    fn parse_public_jwks_falls_back_to_legacy_jwt_keys_array() {
        let mut env = BTreeMap::new();
        env.insert(
            "JWT_KEYS".to_owned(),
            r#"[{"kty":"RSA","kid":"rsa1","alg":"RS256","n":"n1","e":"AQAB"}]"#.to_owned(),
        );
        let keys = parse_public_jwks(&env);
        assert_eq!(keys.len(), 1);
        assert_eq!(keys[0].kid, "rsa1");
        assert_eq!(keys[0].kty, "RSA");
        assert_eq!(keys[0].n.as_deref(), Some("n1"));
        assert_eq!(keys[0].e.as_deref(), Some("AQAB"));
    }

    #[test]
    fn parse_public_jwks_falls_back_when_jwt_jwks_is_malformed() {
        let mut env = BTreeMap::new();
        env.insert("JWT_JWKS".to_owned(), "{not-json".to_owned());
        env.insert(
            "JWT_KEYS".to_owned(),
            r#"[{"kty":"EC","kid":"k2","alg":"ES256","crv":"P-256","x":"x2","y":"y2"}]"#.to_owned(),
        );
        let keys = parse_public_jwks(&env);
        assert_eq!(keys.len(), 1);
        assert_eq!(keys[0].kid, "k2");

        let mut malformed_only = BTreeMap::new();
        malformed_only.insert("JWT_JWKS".to_owned(), "{not-json".to_owned());
        assert!(parse_public_jwks(&malformed_only).is_empty());
    }

    #[test]
    fn collect_cutover_api_hosts_reads_env_domains_and_respects_explicit_override() {
        let mut env = BTreeMap::new();
        env.insert(
            "API_EXTERNAL_URL".to_owned(),
            "https://SAPI.Seagoo.Top/".to_owned(),
        );
        env.insert(
            "SUPABASE_PUBLIC_URL".to_owned(),
            "https://pub.seagoo.top:443".to_owned(),
        );
        env.insert(
            "SUPABASE_URL".to_owned(),
            "http://127.0.0.1:8000".to_owned(),
        );
        let prev = vec!["old.seagoo.top".to_owned()];
        assert_eq!(
            collect_cutover_api_hosts(&env, &prev),
            vec!["sapi.seagoo.top", "pub.seagoo.top", "old.seagoo.top"]
        );

        env.insert(
            "SUPACLOUD_API_DOMAINS".to_owned(),
            "new.seagoo.top, sapi.seagoo.top".to_owned(),
        );
        assert_eq!(
            collect_cutover_api_hosts(&env, &prev),
            vec!["sapi.seagoo.top", "pub.seagoo.top", "new.seagoo.top"]
        );
    }
}
