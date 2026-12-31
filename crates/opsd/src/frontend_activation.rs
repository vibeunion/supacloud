//! 3-phase CAS frontend release activation, Pingap Edge Gateway static-root readback verification,
//! rollback/active snapshots, retention pruning, and crash recovery in Rust.

use crate::frontend_release::{
    assert_frontend_identity, assert_release_id, canonical_json, is_uuid_v4, now_iso_millis,
    sha256_hex, FrontendActiveReleaseRecord, FrontendBlobGcReceipt, FrontendReleaseError,
    FrontendReleaseInventory, FrontendReleaseRecord, FrontendReleaseStorage,
    FRONTEND_ACTIVATION_CHECKPOINT_SCHEMA, FRONTEND_ACTIVE_RELEASE_SCHEMA,
    FRONTEND_GATEWAY_DURABILITY_UNKNOWN_CODE, FRONTEND_RELEASE_PRUNE_MAX_KEEP,
    FRONTEND_RELEASE_PRUNE_SCHEMA,
};
use crate::mutation_store::{
    resource_key_v1, BeginResourceMutationInput, BeginSagaOutcome, BoxFuture, FencedLease,
    MutationPrincipal, MutationRecord, MutationStatus, MutationStoreError, MutationStorePort,
};
use crate::tar_zst::is_lower_hex_sha256;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeSet;
use std::sync::Arc;
use std::time::Duration;

pub const FRONTEND_ACTIVATE_OPERATION: &str = "frontend.release.activate";
const MUTATION_LEASE_SECONDS: u32 = 300;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct FrontendActivationCheckpoint {
    pub schema: String,
    pub phase: String,
    pub deployment_id: String,
    pub release_id: String,
    pub expected_active_release_id: String,
    pub activation_id: String,
    pub expected_activation_id: String,
    pub activated_at: String,
    pub previous_authority: Option<FrontendActiveReleaseRecord>,
    pub previous_route: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ActivateFrontendReleaseInput {
    pub project_ref: String,
    pub deployment_id: String,
    pub release_id: String,
    pub expected_active_release_id: String,
    pub expected_activation_id: String,
    pub mutation_id: String,
    pub principal: MutationPrincipal,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct FrontendMutationSummary {
    pub mutation_id: String,
    pub status: String,
    pub replayed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct FrontendReleaseActivation {
    pub project_ref: String,
    pub deployment_id: String,
    pub active_release_id: String,
    pub activation_id: String,
    pub release: FrontendReleaseRecord,
    pub mutation: FrontendMutationSummary,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct FrontendRollbackSnapshot {
    pub schema: String,
    pub project_ref: String,
    pub deployment_id: String,
    pub active_release_id: Option<String>,
    pub active_activation_id: Option<String>,
    pub previous_release: Option<FrontendReleaseRecord>,
    pub previous_activation_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct FrontendReleasePruneReceipt {
    pub schema: String,
    pub project_ref: String,
    pub deployment_id: String,
    pub dry_run: bool,
    pub keep: usize,
    pub active_release_id: Option<String>,
    pub protected_release_ids: Vec<String>,
    pub retained_release_ids: Vec<String>,
    pub candidate_release_ids: Vec<String>,
    pub pruned_release_ids: Vec<String>,
    pub pruned_count: usize,
    pub blob_gc: Option<FrontendBlobGcReceipt>,
    pub reclaimable_bytes: u64,
    pub freed_bytes: u64,
}

pub trait FrontendGatewayPort: Send + Sync {
    fn reconcile_frontend_route<'a>(
        &'a self,
        project_ref: &'a str,
        deployment_id: &'a str,
    ) -> BoxFuture<'a, Result<(), FrontendReleaseError>>;

    fn read_frontend_static_root<'a>(
        &'a self,
        project_ref: &'a str,
        deployment_id: &'a str,
    ) -> BoxFuture<'a, Result<Option<String>, FrontendReleaseError>>;
}

pub struct PingapFrontendGatewayAdapter {
    client: reqwest::Client,
    gateway_base_url: String,
    admin_token: Option<String>,
}

impl PingapFrontendGatewayAdapter {
    pub fn from_env() -> Self {
        let default_url = format!("{}://127.0.0.1:2019", "http");
        let gateway_base_url = std::env::var("PINGAP_ADMIN_URL")
            .or_else(|_| std::env::var("GATEWAY_ADMIN_URL"))
            .unwrap_or(default_url)
            .trim_end_matches('/')
            .to_owned();
        let admin_token = std::env::var("PINGAP_ADMIN_TOKEN")
            .or_else(|_| std::env::var("GATEWAY_ADMIN_TOKEN"))
            .ok()
            .filter(|s| !s.trim().is_empty());
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(15))
            .build()
            .unwrap_or_default();
        Self {
            client,
            gateway_base_url,
            admin_token,
        }
    }

    pub fn new(gateway_base_url: String, admin_token: Option<String>) -> Self {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(15))
            .build()
            .unwrap_or_default();
        Self {
            client,
            gateway_base_url: gateway_base_url.trim_end_matches('/').to_owned(),
            admin_token,
        }
    }
}

impl FrontendGatewayPort for PingapFrontendGatewayAdapter {
    fn reconcile_frontend_route<'a>(
        &'a self,
        project_ref: &'a str,
        _deployment_id: &'a str,
    ) -> BoxFuture<'a, Result<(), FrontendReleaseError>> {
        Box::pin(async move {
            let url = format!("{}/api/v1/gateway/reconcile", self.gateway_base_url);
            let mut req = self
                .client
                .post(&url)
                .json(&json!({ "project_ref": project_ref }));
            if let Some(ref tok) = self.admin_token {
                req = req.bearer_auth(tok);
            }
            let resp = req.send().await.map_err(|e| {
                FrontendReleaseError::new(
                    FRONTEND_GATEWAY_DURABILITY_UNKNOWN_CODE,
                    503,
                    format!("Pingap edge gateway unreachable during reconcile: {e}"),
                )
            })?;
            let status = resp.status();
            let body: Value = resp.json().await.unwrap_or_else(|_| json!({}));
            if !status.is_success() || body.get("ok").and_then(Value::as_bool) == Some(false) {
                let err_code = body.get("error_code").and_then(Value::as_str).unwrap_or("");
                let msg = body
                    .get("error")
                    .or_else(|| body.get("message"))
                    .and_then(Value::as_str)
                    .unwrap_or("Gateway route reconcile failed")
                    .to_owned();
                if err_code == FRONTEND_GATEWAY_DURABILITY_UNKNOWN_CODE || status.as_u16() >= 500 {
                    return Err(FrontendReleaseError::new(
                        FRONTEND_GATEWAY_DURABILITY_UNKNOWN_CODE,
                        503,
                        msg,
                    ));
                }
                return Err(FrontendReleaseError::new(
                    "FRONTEND_RELEASE_GATEWAY_FAILED",
                    502,
                    msg,
                ));
            }
            Ok(())
        })
    }

    fn read_frontend_static_root<'a>(
        &'a self,
        project_ref: &'a str,
        deployment_id: &'a str,
    ) -> BoxFuture<'a, Result<Option<String>, FrontendReleaseError>> {
        Box::pin(async move {
            let url = format!(
                "{}/api/v1/frontends/{}/{}",
                self.gateway_base_url, project_ref, deployment_id
            );
            let mut req = self.client.get(&url);
            if let Some(ref tok) = self.admin_token {
                req = req.bearer_auth(tok);
            }
            let resp = req.send().await.map_err(|e| {
                FrontendReleaseError::new(
                    "FRONTEND_RELEASE_READBACK_FAILED",
                    503,
                    format!("Pingap edge gateway readback failed: {e}"),
                )
            })?;
            if resp.status().as_u16() == 404 {
                return Ok(None);
            }
            if !resp.status().is_success() {
                return Err(FrontendReleaseError::new(
                    "FRONTEND_RELEASE_READBACK_FAILED",
                    503,
                    format!("Gateway frontend readback HTTP {}", resp.status()),
                ));
            }
            let body: Value = resp.json().await.map_err(|e| {
                FrontendReleaseError::new("FRONTEND_RELEASE_READBACK_FAILED", 503, e.to_string())
            })?;
            Ok(body
                .get("static_root")
                .or_else(|| body.get("root"))
                .and_then(Value::as_str)
                .map(|s| s.to_owned()))
        })
    }
}

pub fn frontend_release_resource_key(deployment_id: &str) -> String {
    resource_key_v1("frontend_release", deployment_id)
}

pub fn frontend_activation_fingerprint(input: &ActivateFrontendReleaseInput) -> String {
    let payload = json!({
        "activation_id": input.mutation_id,
        "deployment_id": input.deployment_id,
        "expected_activation_id": input.expected_activation_id,
        "expected_active_release_id": input.expected_active_release_id,
        "project_ref": input.project_ref,
        "release_id": input.release_id,
    });
    sha256_hex(canonical_json(&payload).as_bytes())
}

fn validate_expected_cas(
    expected_release_id: &str,
    expected_activation_id: &str,
) -> Result<(), FrontendReleaseError> {
    let rel_ok = expected_release_id == "absent" || is_lower_hex_sha256(expected_release_id);
    let act_ok = expected_activation_id == "absent" || is_uuid_v4(expected_activation_id);
    if !rel_ok || !act_ok {
        return Err(FrontendReleaseError::new(
            "FRONTEND_RELEASE_CAS_INVALID",
            400,
            "Invalid expected_active_release_id or expected_activation_id",
        ));
    }
    if (expected_release_id == "absent") != (expected_activation_id == "absent") {
        return Err(FrontendReleaseError::new(
            "FRONTEND_RELEASE_CAS_INVALID",
            400,
            "expected_active_release_id and expected_activation_id must both be 'absent' or both set",
        ));
    }
    Ok(())
}

pub struct FrontendReleaseHostEngine {
    pub default_storage: FrontendReleaseStorage,
    pub mutations: Arc<dyn MutationStorePort>,
    pub gateway: Arc<dyn FrontendGatewayPort>,
    pub cluster_publisher: Option<crate::server::OpsdClusterSnapshotPublisher>,
}

impl FrontendReleaseHostEngine {
    pub fn new(
        default_storage: FrontendReleaseStorage,
        mutations: Arc<dyn MutationStorePort>,
        gateway: Arc<dyn FrontendGatewayPort>,
    ) -> Self {
        Self {
            default_storage,
            mutations,
            gateway,
            cluster_publisher: None,
        }
    }

    pub fn with_cluster_publisher(
        mut self,
        cluster_publisher: Option<crate::server::OpsdClusterSnapshotPublisher>,
    ) -> Self {
        self.cluster_publisher = cluster_publisher;
        self
    }

    pub fn storage_for(&self, custom_base_dir: Option<&str>) -> FrontendReleaseStorage {
        match custom_base_dir.filter(|s| !s.trim().is_empty()) {
            Some(dir) => FrontendReleaseStorage::new(dir),
            None => self.default_storage.clone(),
        }
    }

    pub async fn has_unresolved_activation(
        &self,
        project_ref: &str,
        deployment_id: &str,
    ) -> Result<bool, FrontendReleaseError> {
        assert_frontend_identity(project_ref, deployment_id)?;
        let rk = frontend_release_resource_key(deployment_id);
        let active = self
            .mutations
            .active_mutation_for_resource(project_ref.to_owned(), rk)
            .await
            .map_err(|e| {
                FrontendReleaseError::new("FRONTEND_RELEASE_OUTCOME_UNKNOWN", 503, e.to_string())
            })?;
        Ok(active.is_some_and(|m| m.operation == FRONTEND_ACTIVATE_OPERATION))
    }

    pub async fn active_release_snapshot(
        &self,
        storage: &FrontendReleaseStorage,
        project_ref: &str,
        deployment_id: &str,
    ) -> Result<FrontendReleaseInventory, FrontendReleaseError> {
        assert_frontend_identity(project_ref, deployment_id)?;
        let _ = storage.deployment(project_ref, deployment_id)?;
        if self
            .has_unresolved_activation(project_ref, deployment_id)
            .await?
        {
            return Err(FrontendReleaseError::new(
                "FRONTEND_RELEASE_BUSY",
                409,
                "Frontend release activation remains unresolved",
            ));
        }
        let active = storage.active_release(project_ref, deployment_id)?;
        let releases = match active {
            Some(ref act) => {
                let rec = storage.release_record(project_ref, deployment_id, &act.release_id)?;
                let expected_root = storage
                    .release_build_dir(project_ref, deployment_id, &act.release_id)
                    .to_string_lossy()
                    .into_owned();
                let live_root = self
                    .gateway
                    .read_frontend_static_root(project_ref, deployment_id)
                    .await?;
                if live_root.as_deref() != Some(expected_root.as_str()) {
                    return Err(FrontendReleaseError::new(
                        "FRONTEND_RELEASE_READBACK_MISMATCH",
                        503,
                        "Frontend active release and edge gateway route do not match",
                    ));
                }
                vec![rec]
            }
            None => Vec::new(),
        };
        Ok(FrontendReleaseInventory {
            project_ref: project_ref.to_owned(),
            deployment_id: deployment_id.to_owned(),
            active_release_id: active.as_ref().map(|a| a.release_id.clone()),
            active_activation_id: active.as_ref().map(|a| a.activation_id.clone()),
            releases,
            next_cursor: None,
        })
    }

    pub async fn rollback_snapshot(
        &self,
        storage: &FrontendReleaseStorage,
        project_ref: &str,
        deployment_id: &str,
    ) -> Result<FrontendRollbackSnapshot, FrontendReleaseError> {
        assert_frontend_identity(project_ref, deployment_id)?;
        let _ = storage.deployment(project_ref, deployment_id)?;
        if self
            .has_unresolved_activation(project_ref, deployment_id)
            .await?
        {
            return Err(FrontendReleaseError::new(
                "FRONTEND_RELEASE_BUSY",
                409,
                "Frontend release activation remains unresolved",
            ));
        }
        let active = storage.active_release(project_ref, deployment_id)?;
        let Some(act) = active else {
            return Ok(FrontendRollbackSnapshot {
                schema: "supacloud.frontend-rollback-snapshot.v1".to_owned(),
                project_ref: project_ref.to_owned(),
                deployment_id: deployment_id.to_owned(),
                active_release_id: None,
                active_activation_id: None,
                previous_release: None,
                previous_activation_id: None,
            });
        };
        let mut_rec = self
            .mutations
            .read_mutation(project_ref.to_owned(), act.mutation_id.clone())
            .await
            .map_err(|e| {
                FrontendReleaseError::new("FRONTEND_RELEASE_OUTCOME_UNKNOWN", 503, e.to_string())
            })?
            .ok_or_else(|| {
                FrontendReleaseError::new(
                    "FRONTEND_RELEASE_OUTCOME_UNKNOWN",
                    503,
                    "Active frontend release journal entry is missing",
                )
            })?;
        let cp: FrontendActivationCheckpoint =
            serde_json::from_value(mut_rec.checkpoint).map_err(|_| {
                FrontendReleaseError::new(
                    "FRONTEND_RELEASE_OUTCOME_UNKNOWN",
                    503,
                    "Active frontend release journal checkpoint is malformed",
                )
            })?;
        let (prev_rel, prev_act_id) = match cp.previous_authority {
            Some(prev) => {
                let rec = storage.release_record(project_ref, deployment_id, &prev.release_id)?;
                if rec.sha256 != prev.sha256 || rec.tree_sha256 != prev.tree_sha256 {
                    return Err(FrontendReleaseError::new(
                        "FRONTEND_RELEASE_AUTHORITY_INVALID",
                        500,
                        "Previous rollback release digest does not match journal authority",
                    ));
                }
                (Some(rec), Some(prev.activation_id))
            }
            None => (None, None),
        };
        Ok(FrontendRollbackSnapshot {
            schema: "supacloud.frontend-rollback-snapshot.v1".to_owned(),
            project_ref: project_ref.to_owned(),
            deployment_id: deployment_id.to_owned(),
            active_release_id: Some(act.release_id),
            active_activation_id: Some(act.activation_id),
            previous_release: prev_rel,
            previous_activation_id: prev_act_id,
        })
    }

    pub async fn prune_releases(
        &self,
        storage: &FrontendReleaseStorage,
        project_ref: &str,
        deployment_id: &str,
        keep: usize,
        dry_run: bool,
    ) -> Result<FrontendReleasePruneReceipt, FrontendReleaseError> {
        assert_frontend_identity(project_ref, deployment_id)?;
        if keep == 0 || keep > FRONTEND_RELEASE_PRUNE_MAX_KEEP {
            return Err(FrontendReleaseError::new(
                "FRONTEND_RELEASE_RETENTION_INVALID",
                400,
                format!(
                    "Frontend release retention keep must be between 1 and {FRONTEND_RELEASE_PRUNE_MAX_KEEP}"
                ),
            ));
        }
        storage.assert_mutation_supported(project_ref, deployment_id)?;
        if self
            .has_unresolved_activation(project_ref, deployment_id)
            .await?
        {
            return Err(FrontendReleaseError::new(
                "FRONTEND_RELEASE_BUSY",
                409,
                "Frontend release activation remains unresolved",
            ));
        }
        let release_ids = storage.retained_release_ids(project_ref, deployment_id)?;
        let active = storage.active_release(project_ref, deployment_id)?;
        let mut protected_ids = BTreeSet::new();
        let mut prev_auth: Option<FrontendActiveReleaseRecord> = None;
        if let Some(ref act) = active {
            if !release_ids.contains(&act.release_id) {
                return Err(FrontendReleaseError::new(
                    "FRONTEND_RELEASE_AUTHORITY_INVALID",
                    500,
                    "Active frontend release is absent from retained inventory",
                ));
            }
            protected_ids.insert(act.release_id.clone());
            let mut_rec = self
                .mutations
                .read_mutation(project_ref.to_owned(), act.mutation_id.clone())
                .await
                .map_err(|e| {
                    FrontendReleaseError::new(
                        "FRONTEND_RELEASE_OUTCOME_UNKNOWN",
                        503,
                        e.to_string(),
                    )
                })?;
            let Some(m) = mut_rec.filter(|m| {
                m.status == MutationStatus::Succeeded && m.operation == FRONTEND_ACTIVATE_OPERATION
            }) else {
                return Err(FrontendReleaseError::new(
                    "FRONTEND_RELEASE_OUTCOME_UNKNOWN",
                    503,
                    "Frontend release success journal is invalid",
                ));
            };
            let cp: FrontendActivationCheckpoint =
                serde_json::from_value(m.checkpoint).map_err(|_| {
                    FrontendReleaseError::new(
                        "FRONTEND_RELEASE_OUTCOME_UNKNOWN",
                        503,
                        "Frontend release success checkpoint is invalid",
                    )
                })?;
            if let Some(pa) = cp.previous_authority {
                if !release_ids.contains(&pa.release_id) {
                    return Err(FrontendReleaseError::new(
                        "FRONTEND_RELEASE_AUTHORITY_INVALID",
                        500,
                        "Previous frontend rollback release is absent from retained inventory",
                    ));
                }
                protected_ids.insert(pa.release_id.clone());
                prev_auth = Some(pa);
            }
        }

        let mut records = Vec::with_capacity(release_ids.len());
        for rel_id in &release_ids {
            let rec = storage.release_metadata_only(project_ref, deployment_id, rel_id)?;
            if let Some(ref pa) = prev_auth {
                if pa.release_id == *rel_id
                    && (rec.sha256 != pa.sha256 || rec.tree_sha256 != pa.tree_sha256)
                {
                    return Err(FrontendReleaseError::new(
                        "FRONTEND_RELEASE_AUTHORITY_INVALID",
                        500,
                        "Previous frontend rollback release does not match journal authority",
                    ));
                }
            }
            records.push(rec);
        }
        records.sort_by(|l, r| {
            r.created_at
                .cmp(&l.created_at)
                .then_with(|| r.release_id.cmp(&l.release_id))
        });

        let mut retained_set = protected_ids.clone();
        for rec in records.iter().take(keep) {
            retained_set.insert(rec.release_id.clone());
        }
        let retained_ids: Vec<String> = release_ids
            .iter()
            .filter(|id| retained_set.contains(*id))
            .cloned()
            .collect();
        let candidate_ids: Vec<String> = release_ids
            .iter()
            .filter(|id| !retained_set.contains(*id))
            .cloned()
            .collect();

        let mut reclaimable_bytes = 0u64;
        let mut freed_bytes = 0u64;
        let mut pruned_ids = Vec::new();
        let mut blob_gc = None;

        if dry_run {
            for id in &candidate_ids {
                reclaimable_bytes +=
                    storage.release_storage_bytes(project_ref, deployment_id, id)?;
            }
        } else {
            for id in &retained_ids {
                let _ = storage.release_record(project_ref, deployment_id, id)?;
            }
            for id in &candidate_ids {
                let bytes = storage.delete_release(project_ref, deployment_id, id)?;
                reclaimable_bytes += bytes;
                freed_bytes += bytes;
                pruned_ids.push(id.clone());
            }
            blob_gc = Some(storage.gc_unreferenced_blobs(project_ref, deployment_id)?);
        }

        Ok(FrontendReleasePruneReceipt {
            schema: FRONTEND_RELEASE_PRUNE_SCHEMA.to_owned(),
            project_ref: project_ref.to_owned(),
            deployment_id: deployment_id.to_owned(),
            dry_run,
            keep,
            active_release_id: active.map(|a| a.release_id),
            protected_release_ids: protected_ids.into_iter().collect(),
            retained_release_ids: retained_ids,
            candidate_release_ids: candidate_ids,
            pruned_count: pruned_ids.len(),
            pruned_release_ids: pruned_ids,
            blob_gc,
            reclaimable_bytes,
            freed_bytes,
        })
    }

    pub async fn activate_release(
        &self,
        storage: &FrontendReleaseStorage,
        input: ActivateFrontendReleaseInput,
    ) -> Result<FrontendReleaseActivation, FrontendReleaseError> {
        assert_frontend_identity(&input.project_ref, &input.deployment_id)?;
        assert_release_id(&input.release_id)?;
        if !is_uuid_v4(&input.mutation_id) {
            return Err(FrontendReleaseError::new(
                "FRONTEND_RELEASE_MUTATION_INVALID",
                400,
                "mutation_id must be a canonical UUIDv4",
            ));
        }
        validate_expected_cas(
            &input.expected_active_release_id,
            &input.expected_activation_id,
        )?;
        storage.assert_mutation_supported(&input.project_ref, &input.deployment_id)?;
        let release =
            storage.release_record(&input.project_ref, &input.deployment_id, &input.release_id)?;

        let current_active = storage.active_release(&input.project_ref, &input.deployment_id)?;
        let legacy_exists = storage
            .legacy_build_dir(&input.project_ref, &input.deployment_id)
            .exists();
        let prev_route = if current_active.is_some() {
            "release"
        } else if legacy_exists {
            "legacy"
        } else {
            "absent"
        };
        let initial_cp = FrontendActivationCheckpoint {
            schema: FRONTEND_ACTIVATION_CHECKPOINT_SCHEMA.to_owned(),
            phase: "prepared".to_owned(),
            deployment_id: input.deployment_id.clone(),
            release_id: input.release_id.clone(),
            expected_active_release_id: input.expected_active_release_id.clone(),
            activation_id: input.mutation_id.clone(),
            expected_activation_id: input.expected_activation_id.clone(),
            activated_at: now_iso_millis(),
            previous_authority: current_active,
            previous_route: prev_route.to_owned(),
        };
        let initial_cp_val = serde_json::to_value(&initial_cp).map_err(|e| {
            FrontendReleaseError::new("FRONTEND_RELEASE_STORAGE_INVALID", 500, e.to_string())
        })?;

        let begin_outcome = self
            .mutations
            .begin_and_claim_resource_mutation(BeginResourceMutationInput {
                project_ref: input.project_ref.clone(),
                mutation_id: input.mutation_id.clone(),
                operation: FRONTEND_ACTIVATE_OPERATION.to_owned(),
                resource_key: frontend_release_resource_key(&input.deployment_id),
                request_fingerprint: frontend_activation_fingerprint(&input),
                principal: input.principal.clone(),
                lease_owner: format!("supacloud-opsd:frontend-release:{}", std::process::id()),
                lease_seconds: MUTATION_LEASE_SECONDS,
                initial_checkpoint: initial_cp_val,
            })
            .await
            .map_err(|e| match e {
                MutationStoreError::InvalidInput(msg) => {
                    FrontendReleaseError::new("FRONTEND_RELEASE_MUTATION_INVALID", 400, msg)
                }
                MutationStoreError::IdentityConflict(msg) => FrontendReleaseError::new(
                    "FRONTEND_RELEASE_MUTATION_CONFLICT",
                    409,
                    format!("Mutation identity conflict on {msg}"),
                ),
                MutationStoreError::ResourceBusy { .. } => FrontendReleaseError::new(
                    "FRONTEND_RELEASE_BUSY",
                    409,
                    "Another frontend release mutation is currently active",
                ),
                MutationStoreError::LeaseLost(msg) | MutationStoreError::Storage(msg) => {
                    FrontendReleaseError::new("FRONTEND_RELEASE_OUTCOME_UNKNOWN", 503, msg)
                }
            })?;

        match begin_outcome {
            BeginSagaOutcome::ReplayTerminal(rec) => match rec.status {
                MutationStatus::Succeeded => Ok(FrontendReleaseActivation {
                    project_ref: input.project_ref,
                    deployment_id: input.deployment_id,
                    active_release_id: release.release_id.clone(),
                    activation_id: input.mutation_id.clone(),
                    release,
                    mutation: FrontendMutationSummary {
                        mutation_id: input.mutation_id,
                        status: "succeeded".to_owned(),
                        replayed: true,
                    },
                }),
                MutationStatus::FailedTerminal => {
                    let code = rec
                        .failure_code
                        .as_deref()
                        .unwrap_or("FRONTEND_RELEASE_ACTIVATION_FAILED");
                    let status_code = rec.response_status.unwrap_or(409) as u16;
                    Err(FrontendReleaseError::new(
                        if code == "FRONTEND_RELEASE_CAS_CONFLICT" {
                            "FRONTEND_RELEASE_CAS_CONFLICT"
                        } else {
                            "FRONTEND_RELEASE_ACTIVATION_FAILED"
                        },
                        status_code,
                        format!("Replayed terminal activation failure ({code})"),
                    ))
                }
                _ => Err(FrontendReleaseError::new(
                    "FRONTEND_RELEASE_OUTCOME_UNKNOWN",
                    503,
                    "Frontend release mutation outcome requires reconciliation",
                )),
            },
            BeginSagaOutcome::Claimed { record, lease } => {
                self.resume_claimed_activation(storage, &input, &release, record, lease)
                    .await
            }
        }
    }

    async fn resume_claimed_activation(
        &self,
        storage: &FrontendReleaseStorage,
        input: &ActivateFrontendReleaseInput,
        release: &FrontendReleaseRecord,
        record: MutationRecord,
        lease: FencedLease,
    ) -> Result<FrontendReleaseActivation, FrontendReleaseError> {
        let mut cp: FrontendActivationCheckpoint = serde_json::from_value(record.checkpoint)
            .map_err(|_| {
                FrontendReleaseError::new(
                    "FRONTEND_RELEASE_OUTCOME_UNKNOWN",
                    503,
                    "Stored activation checkpoint is invalid",
                )
            })?;

        let desired_authority = FrontendActiveReleaseRecord {
            schema: FRONTEND_ACTIVE_RELEASE_SCHEMA.to_owned(),
            project_ref: input.project_ref.clone(),
            deployment_id: input.deployment_id.clone(),
            release_id: release.release_id.clone(),
            sha256: release.sha256.clone(),
            tree_sha256: release.tree_sha256.clone(),
            activation_id: input.mutation_id.clone(),
            activated_at: cp.activated_at.clone(),
            mutation_id: input.mutation_id.clone(),
        };

        // Phase 1: `prepared` -> `authority_applied`
        if cp.phase == "prepared" {
            let current = storage.active_release(&input.project_ref, &input.deployment_id)?;
            let already_applied = current.as_ref() == Some(&desired_authority);
            if !already_applied {
                match storage.compare_and_swap_active_release(
                    &input.project_ref,
                    &input.deployment_id,
                    &cp.expected_active_release_id,
                    &cp.expected_activation_id,
                    &desired_authority,
                ) {
                    Ok(prev) => {
                        cp.previous_authority = prev;
                    }
                    Err(err) if err.code == "FRONTEND_RELEASE_CAS_CONFLICT" => {
                        let _ = self
                            .mutations
                            .complete_failure(
                                lease,
                                MutationStatus::FailedTerminal,
                                "FRONTEND_RELEASE_CAS_CONFLICT".to_owned(),
                                json!({
                                    "project_ref": input.project_ref,
                                    "deployment_id": input.deployment_id,
                                }),
                                409,
                            )
                            .await;
                        return Err(err);
                    }
                    Err(err) => return Err(err),
                }
            }
            cp.phase = "authority_applied".to_owned();
            let cp_val = serde_json::to_value(&cp).map_err(|e| {
                FrontendReleaseError::new("FRONTEND_RELEASE_OUTCOME_UNKNOWN", 503, e.to_string())
            })?;
            self.mutations
                .checkpoint_and_renew(lease.clone(), cp_val, MUTATION_LEASE_SECONDS)
                .await
                .map_err(|e| {
                    FrontendReleaseError::new(
                        "FRONTEND_RELEASE_OUTCOME_UNKNOWN",
                        503,
                        e.to_string(),
                    )
                })?;
        }

        // Phase 2: `authority_applied` -> `route_applied`
        if cp.phase == "authority_applied" {
            if let Some(ref pub_handle) = self.cluster_publisher {
                pub_handle
                    .publish_frontend_release(
                        storage.base_dir(),
                        &input.project_ref,
                        &input.deployment_id,
                        Some(&release.release_id),
                    )
                    .await;
            }
            if let Err(gw_err) = self
                .gateway
                .reconcile_frontend_route(&input.project_ref, &input.deployment_id)
                .await
            {
                if gw_err.code == FRONTEND_GATEWAY_DURABILITY_UNKNOWN_CODE {
                    let _ = self
                        .mutations
                        .complete_failure(
                            lease,
                            MutationStatus::FailedRetryable,
                            FRONTEND_GATEWAY_DURABILITY_UNKNOWN_CODE.to_owned(),
                            json!({
                                "project_ref": input.project_ref,
                                "deployment_id": input.deployment_id,
                            }),
                            503,
                        )
                        .await;
                    return Err(gw_err);
                }
                // Deterministic gateway rejection: roll back `active-release.json` to `previous_authority`
                storage.write_active_release(
                    &input.project_ref,
                    &input.deployment_id,
                    cp.previous_authority.as_ref(),
                )?;
                if let Some(ref pub_handle) = self.cluster_publisher {
                    pub_handle
                        .publish_frontend_release(
                            storage.base_dir(),
                            &input.project_ref,
                            &input.deployment_id,
                            cp.previous_authority
                                .as_ref()
                                .map(|a| a.release_id.as_str()),
                        )
                        .await;
                }
                let _ = self
                    .gateway
                    .reconcile_frontend_route(&input.project_ref, &input.deployment_id)
                    .await;
                let _ = self
                    .mutations
                    .complete_failure(
                        lease,
                        MutationStatus::FailedTerminal,
                        gw_err.code.to_owned(),
                        json!({
                            "project_ref": input.project_ref,
                            "deployment_id": input.deployment_id,
                        }),
                        i32::from(gw_err.status_code),
                    )
                    .await;
                return Err(gw_err);
            }

            let expected_root = storage
                .release_build_dir(
                    &input.project_ref,
                    &input.deployment_id,
                    &release.release_id,
                )
                .to_string_lossy()
                .into_owned();
            let live_root = self
                .gateway
                .read_frontend_static_root(&input.project_ref, &input.deployment_id)
                .await?;
            if live_root.as_deref() != Some(expected_root.as_str()) {
                let _ = self
                    .mutations
                    .complete_failure(
                        lease,
                        MutationStatus::FailedRetryable,
                        "FRONTEND_RELEASE_READBACK_MISMATCH".to_owned(),
                        json!({
                            "project_ref": input.project_ref,
                            "deployment_id": input.deployment_id,
                        }),
                        503,
                    )
                    .await;
                return Err(FrontendReleaseError::new(
                    "FRONTEND_RELEASE_READBACK_MISMATCH",
                    503,
                    "Gateway static root readback did not match activated frontend release",
                ));
            }

            cp.phase = "route_applied".to_owned();
            let cp_val = serde_json::to_value(&cp).map_err(|e| {
                FrontendReleaseError::new("FRONTEND_RELEASE_OUTCOME_UNKNOWN", 503, e.to_string())
            })?;
            self.mutations
                .checkpoint_and_renew(lease.clone(), cp_val, MUTATION_LEASE_SECONDS)
                .await
                .map_err(|e| {
                    FrontendReleaseError::new(
                        "FRONTEND_RELEASE_OUTCOME_UNKNOWN",
                        503,
                        e.to_string(),
                    )
                })?;
        }

        // Phase 3: Finalize `route_applied` -> `succeeded`
        let receipt = json!({
            "project_ref": input.project_ref,
            "deployment_id": input.deployment_id,
            "active_release_id": release.release_id,
            "release_id": release.release_id,
            "sha256": release.sha256,
            "tree_sha256": release.tree_sha256,
            "activation_id": input.mutation_id,
        });
        self.mutations
            .complete_success(lease, receipt, 200)
            .await
            .map_err(|e| {
                FrontendReleaseError::new("FRONTEND_RELEASE_OUTCOME_UNKNOWN", 503, e.to_string())
            })?;

        Ok(FrontendReleaseActivation {
            project_ref: input.project_ref.clone(),
            deployment_id: input.deployment_id.clone(),
            active_release_id: release.release_id.clone(),
            activation_id: input.mutation_id.clone(),
            release: release.clone(),
            mutation: FrontendMutationSummary {
                mutation_id: input.mutation_id.clone(),
                status: "succeeded".to_owned(),
                replayed: false,
            },
        })
    }

    pub async fn recover_available_batch(
        &self,
        storage: &FrontendReleaseStorage,
        lease_owner: &str,
        limit: usize,
    ) -> Result<usize, FrontendReleaseError> {
        let claims = self
            .mutations
            .claim_recoverable_operation(
                FRONTEND_ACTIVATE_OPERATION.to_owned(),
                lease_owner.to_owned(),
                MUTATION_LEASE_SECONDS,
                limit,
            )
            .await
            .map_err(|e| {
                FrontendReleaseError::new("FRONTEND_RELEASE_OUTCOME_UNKNOWN", 503, e.to_string())
            })?;
        let count = claims.len();
        for (rec, lease) in claims {
            if rec.checkpoint.as_object().is_none_or(|m| m.is_empty()) {
                let _ = self
                    .mutations
                    .complete_failure(
                        lease,
                        MutationStatus::FailedTerminal,
                        "ACTIVATION_NOT_STARTED".to_owned(),
                        json!({ "project_ref": rec.project_ref }),
                        409,
                    )
                    .await;
                continue;
            }
            let cp: FrontendActivationCheckpoint = serde_json::from_value(rec.checkpoint.clone())
                .map_err(|_| {
                FrontendReleaseError::new(
                    "FRONTEND_RELEASE_OUTCOME_UNKNOWN",
                    503,
                    "Malformed checkpoint during recovery",
                )
            })?;
            let input = ActivateFrontendReleaseInput {
                project_ref: rec.project_ref.clone(),
                deployment_id: cp.deployment_id.clone(),
                release_id: cp.release_id.clone(),
                expected_active_release_id: cp.expected_active_release_id.clone(),
                expected_activation_id: cp.expected_activation_id.clone(),
                mutation_id: rec.mutation_id.clone(),
                principal: rec.principal.clone(),
            };
            let release = storage.release_record(
                &input.project_ref,
                &input.deployment_id,
                &input.release_id,
            )?;
            let _ = self
                .resume_claimed_activation(storage, &input, &release, rec, lease)
                .await?;
        }
        Ok(count)
    }
}
