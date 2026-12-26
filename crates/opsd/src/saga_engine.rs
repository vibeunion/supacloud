use crate::mutation_store::{
    BeginSagaInput, BeginSagaOutcome, FencedLease, MutationPrincipal, MutationStatus,
    MutationStoreError, MutationStorePort,
};
use crate::postrust_gate::{
    await_postrust_schema_convergence, ExpectedSchemaSurface, PostrustGateTimings,
    PostrustRuntimePort,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use std::time::Duration;
use supacloud_contracts::{
    classify_migration_rollback_safety, stable_sha256, ActiveFrontendPointer,
    ActiveFunctionMemberPointer, AfterReadBackSnapshot, BeforeReadBackSnapshot, ChildMutationIds,
    DeclaredResourceBinding, DesiredScheduleSpec, ReleaseCanaryPolicy, ReleaseComponentV2,
    ReleaseReceiptPhase, ReleaseReceiptV2, ReleaseSagaCheckpoint, ReleaseSagaStep,
    StagedMigrationPayload, SubmitProjectReleaseInput, PROJECT_RELEASE_CHECKPOINT_SCHEMA,
    RELEASE_CONTRACT_SCHEMA,
};
use supacloud_fs_authority::{
    FrontendAuthorityStore, FsAuthorityError, FunctionAuthorityStore,
    StoredFrontendActiveAuthority, StoredFunctionMemberEntry, StoredFunctionReleaseAuthority,
    FRONTEND_ACTIVE_RELEASE_SCHEMA,
};
use thiserror::Error;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CanaryObservationMetrics {
    pub total_requests: u32,
    pub server_error_5xx: u32,
    pub worker_crashes: u32,
}

pub trait PlatformAdaptersPort: Send + Sync {
    fn reconcile_resource_bindings(
        &self,
        project_ref: String,
        bindings: Vec<DeclaredResourceBinding>,
    ) -> crate::mutation_store::BoxFuture<'_, Result<Vec<String>, String>>;

    fn apply_migrations(
        &self,
        project_ref: String,
        migrations: Vec<StagedMigrationPayload>,
    ) -> crate::mutation_store::BoxFuture<'_, Result<(Vec<String>, ExpectedSchemaSurface), String>>;

    fn read_max_migration_version(
        &self,
        project_ref: String,
    ) -> crate::mutation_store::BoxFuture<'_, Result<Option<String>, String>>;

    fn preheat_functions(
        &self,
        project_ref: String,
        members: Vec<(String, String, String)>,
    ) -> crate::mutation_store::BoxFuture<'_, Result<(), String>>;

    fn configure_frontend_gateway_route(
        &self,
        project_ref: String,
        deployment_id: String,
        release_id: Option<String>,
    ) -> crate::mutation_store::BoxFuture<'_, Result<(), String>>;

    fn read_frontend_gateway_route(
        &self,
        project_ref: String,
        deployment_id: String,
    ) -> crate::mutation_store::BoxFuture<'_, Result<Option<String>, String>>;

    fn read_schedules(
        &self,
        project_ref: String,
    ) -> crate::mutation_store::BoxFuture<'_, Result<Vec<DesiredScheduleSpec>, String>>;

    fn converge_schedules(
        &self,
        project_ref: String,
        desired: Vec<DesiredScheduleSpec>,
    ) -> crate::mutation_store::BoxFuture<'_, Result<(), String>>;

    fn verify_canary(
        &self,
        project_ref: String,
        policy: ReleaseCanaryPolicy,
    ) -> crate::mutation_store::BoxFuture<'_, Result<CanaryObservationMetrics, String>>;
}

#[derive(Debug, Error)]
pub enum SagaError {
    #[error("validation error: {0}")]
    Validation(String),
    #[error("conflict: {0}")]
    Conflict(String),
    #[error("destructive migration requires explicit approval: {0}")]
    DestructiveMigrationBlocked(String),
    #[error("active function members omitted without allowRemovedFunctions: {0:?}")]
    RemovedFunctionsBlocked(Vec<String>),
    #[error("mutation store failure: {0}")]
    Store(#[from] MutationStoreError),
    #[error("authority storage failure: {0}")]
    Fs(#[from] FsAuthorityError),
    #[error("release failed and auto-rolled back cleanly ({reason_code}): {detail}")]
    AutoRolledBack { reason_code: String, detail: String },
    #[error("release failed prior to traffic cutover ({reason_code}): {detail}")]
    AbortedPreCutover { reason_code: String, detail: String },
    #[error("release outcome unknown or superseded ({reason_code}): {detail}")]
    OutcomeUnknown { reason_code: String, detail: String },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SagaExecutionResult {
    pub mutation_id: String,
    pub release_id: String,
    pub scope_sha256: String,
    pub replayed: bool,
    pub receipt: ReleaseReceiptV2,
}

pub struct ReleaseSagaOrchestrator {
    pub mutations: Arc<dyn MutationStorePort>,
    pub functions_fs: FunctionAuthorityStore,
    pub frontend_fs: FrontendAuthorityStore,
    pub postrust: Arc<dyn PostrustRuntimePort>,
    pub adapters: Arc<dyn PlatformAdaptersPort>,
    pub gate_timings: PostrustGateTimings,
    pub lease_seconds: u32,
    pub heartbeat_interval: Duration,
}

use std::sync::atomic::{AtomicU64, Ordering};

static SAGA_RECONCILED_TOTAL: AtomicU64 = AtomicU64::new(0);
static SAGA_AUTO_ROLLED_BACK_TOTAL: AtomicU64 = AtomicU64::new(0);
static SAGA_ABORTED_PRE_CUTOVER_TOTAL: AtomicU64 = AtomicU64::new(0);
static SAGA_OUTCOME_UNKNOWN_TOTAL: AtomicU64 = AtomicU64::new(0);
static SAGA_OUTCOME_UNKNOWN_ACTIVE: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct OpsdSagaMetricsSnapshot {
    pub reconciled: u64,
    pub auto_rolled_back: u64,
    pub aborted_pre_cutover: u64,
    pub outcome_unknown_total: u64,
    pub outcome_unknown_active: u64,
}

pub fn saga_metrics_snapshot() -> OpsdSagaMetricsSnapshot {
    OpsdSagaMetricsSnapshot {
        reconciled: SAGA_RECONCILED_TOTAL.load(Ordering::Relaxed),
        auto_rolled_back: SAGA_AUTO_ROLLED_BACK_TOTAL.load(Ordering::Relaxed),
        aborted_pre_cutover: SAGA_ABORTED_PRE_CUTOVER_TOTAL.load(Ordering::Relaxed),
        outcome_unknown_total: SAGA_OUTCOME_UNKNOWN_TOTAL.load(Ordering::Relaxed),
        outcome_unknown_active: SAGA_OUTCOME_UNKNOWN_ACTIVE.load(Ordering::Relaxed),
    }
}

pub fn set_outcome_unknown_active_for_metrics(val: u64) {
    SAGA_OUTCOME_UNKNOWN_ACTIVE.store(val, Ordering::Relaxed);
}

impl ReleaseSagaOrchestrator {
    pub async fn execute(
        &self,
        input: SubmitProjectReleaseInput,
        principal: MutationPrincipal,
    ) -> Result<SagaExecutionResult, SagaError> {
        let outcome = self.execute_inner(input, principal).await;
        match &outcome {
            Ok(res) if !res.replayed => {
                SAGA_RECONCILED_TOTAL.fetch_add(1, Ordering::Relaxed);
            }
            Err(SagaError::AutoRolledBack { .. }) => {
                SAGA_AUTO_ROLLED_BACK_TOTAL.fetch_add(1, Ordering::Relaxed);
            }
            Err(SagaError::AbortedPreCutover { .. }) => {
                SAGA_ABORTED_PRE_CUTOVER_TOTAL.fetch_add(1, Ordering::Relaxed);
            }
            Err(SagaError::OutcomeUnknown { .. }) => {
                SAGA_OUTCOME_UNKNOWN_TOTAL.fetch_add(1, Ordering::Relaxed);
                SAGA_OUTCOME_UNKNOWN_ACTIVE.fetch_add(1, Ordering::Relaxed);
            }
            _ => {}
        }
        outcome
    }

    async fn execute_inner(
        &self,
        input: SubmitProjectReleaseInput,
        principal: MutationPrincipal,
    ) -> Result<SagaExecutionResult, SagaError> {
        input
            .validate()
            .map_err(|e| SagaError::Validation(e.to_string()))?;
        let scope_sha256 = input
            .scope
            .scope_sha256()
            .map_err(|e| SagaError::Validation(e.to_string()))?;

        self.verify_staged_matches_scope(&input)?;

        let req_fp_val = serde_json::to_value(&input)
            .map_err(|e| SagaError::Validation(format!("serialize input: {e}")))?;
        let request_fingerprint =
            stable_sha256(&req_fp_val).map_err(|e| SagaError::Validation(e.to_string()))?;

        let project_ref = input.scope.target_project_ref.clone();

        // Check existing durable mutation FIRST so lost-response replays and post-crash
        // resumptions never fail on already-advanced live CAS pointers!
        let existing = self
            .mutations
            .read_mutation(project_ref.clone(), input.mutation_id.clone())
            .await?;

        let cp_json = if let Some(existing_rec) = &existing {
            if existing_rec.request_fingerprint != request_fingerprint
                || existing_rec.principal != principal
            {
                return Err(SagaError::Conflict(
                    "mutation_id fingerprint or principal conflict".to_owned(),
                ));
            }
            if existing_rec.status == MutationStatus::Succeeded {
                let receipt: ReleaseReceiptV2 = existing_rec
                    .receipt
                    .clone()
                    .ok_or_else(|| SagaError::Conflict("missing stored receipt".to_owned()))
                    .and_then(|v| {
                        serde_json::from_value(v).map_err(|e| SagaError::Conflict(e.to_string()))
                    })?;
                return Ok(SagaExecutionResult {
                    mutation_id: input.mutation_id,
                    release_id: input.scope.release_id,
                    scope_sha256,
                    replayed: true,
                    receipt,
                });
            }
            if matches!(
                existing_rec.status,
                MutationStatus::FailedTerminal | MutationStatus::OutcomeUnknown
            ) {
                return Err(SagaError::Conflict(format!(
                    "mutation '{}' is already terminal ({:?})",
                    existing_rec.mutation_id, existing_rec.status
                )));
            }
            existing_rec.checkpoint.clone()
        } else {
            let sql_batches: Vec<String> = input
                .staged_migrations
                .iter()
                .flat_map(|m| m.statements.iter().cloned())
                .collect();
            let safety = classify_migration_rollback_safety(&sql_batches);
            if !safety.auto_rollback_eligible && !input.allow_destructive_migrations {
                return Err(SagaError::DestructiveMigrationBlocked(format!(
                    "{:?}",
                    safety.destructive_findings
                )));
            }

            let current_fn_auth = self.functions_fs.read_active(&project_ref)?;
            self.verify_no_implicit_function_removal(&input, current_fn_auth.as_ref())?;

            let before_snapshot = self
                .capture_before_snapshot(&project_ref, &input, current_fn_auth.as_ref())
                .await?;

            let before_map = serde_json::to_value(&before_snapshot)
                .ok()
                .and_then(|v| v.as_object().cloned())
                .unwrap_or_default();

            let initial_cp = ReleaseSagaCheckpoint {
                schema: PROJECT_RELEASE_CHECKPOINT_SCHEMA.to_owned(),
                step: ReleaseSagaStep::PreflightFenced,
                scope_sha256: scope_sha256.clone(),
                auto_rollback_eligible: safety.auto_rollback_eligible,
                child_ids: ChildMutationIds::generate(),
                before_snapshot,
                after_snapshot: None,
                canary_deadline_iso: None,
                failure_reason_code: None,
                retained_expand_migrations: Vec::new(),
                receipt_draft: ReleaseReceiptV2 {
                    schema: RELEASE_CONTRACT_SCHEMA.to_owned(),
                    release_id: input.scope.release_id.clone(),
                    scope_sha256: scope_sha256.clone(),
                    phase: ReleaseReceiptPhase::Planned,
                    before_read_back: Some(before_map),
                    after_read_back: None,
                },
            };
            initial_cp
                .to_verified_public_json()
                .map_err(|e| SagaError::Validation(e.to_string()))?
        };

        let claim = self
            .mutations
            .begin_and_claim_saga(BeginSagaInput {
                project_ref: project_ref.clone(),
                mutation_id: input.mutation_id.clone(),
                environment_id: input.scope.target_environment_id.clone(),
                request_fingerprint: request_fingerprint.clone(),
                principal,
                lease_owner: format!("supacloud-opsd:{}", std::process::id()),
                lease_seconds: self.lease_seconds,
                initial_checkpoint: cp_json,
            })
            .await?;

        let (record, lease) = match claim {
            BeginSagaOutcome::ReplayTerminal(rec) => {
                if rec.status == MutationStatus::Succeeded {
                    let receipt: ReleaseReceiptV2 = rec
                        .receipt
                        .ok_or_else(|| SagaError::Conflict("missing stored receipt".to_owned()))
                        .and_then(|v| {
                            serde_json::from_value(v)
                                .map_err(|e| SagaError::Conflict(e.to_string()))
                        })?;
                    return Ok(SagaExecutionResult {
                        mutation_id: input.mutation_id,
                        release_id: input.scope.release_id,
                        scope_sha256,
                        replayed: true,
                        receipt,
                    });
                }
                return Err(SagaError::Conflict(format!(
                    "mutation '{}' is already terminal ({:?})",
                    rec.mutation_id, rec.status
                )));
            }
            BeginSagaOutcome::Claimed { record, lease } => (record, lease),
        };

        let cp: ReleaseSagaCheckpoint = serde_json::from_value(record.checkpoint)
            .map_err(|e| SagaError::Validation(format!("corrupt checkpoint: {e}")))?;

        let heartbeat_store = Arc::clone(&self.mutations);
        let hb_lease = lease.clone();
        let hb_interval = self.heartbeat_interval;
        let hb_secs = self.lease_seconds;

        let lease_watch = async move {
            loop {
                tokio::time::sleep(hb_interval).await;
                if let Err(err) = heartbeat_store
                    .renew_lease_only(hb_lease.clone(), hb_secs)
                    .await
                {
                    return err;
                }
            }
        };

        tokio::select! {
            lost_err = lease_watch => Err(SagaError::Store(lost_err)),
            res = self.drive_claimed_saga(&input, &request_fingerprint, lease, cp) => res,
        }
    }

    fn verify_staged_matches_scope(
        &self,
        input: &SubmitProjectReleaseInput,
    ) -> Result<(), SagaError> {
        let mut scope_fns = BTreeMap::new();
        let mut scope_migrations = BTreeSet::new();
        let mut scope_web_sha: Option<&str> = None;

        for comp in &input.scope.components {
            match comp {
                ReleaseComponentV2::Migration { name } => {
                    scope_migrations.insert(name.as_str());
                }
                ReleaseComponentV2::Function {
                    slug,
                    artifact_sha256,
                } => {
                    scope_fns.insert(slug.as_str(), artifact_sha256.as_str());
                }
                ReleaseComponentV2::Web { artifact_sha256 } => {
                    scope_web_sha = Some(artifact_sha256.as_str());
                }
            }
        }

        if !scope_fns.is_empty() || !input.staged_functions.is_empty() {
            if scope_fns.len() != input.staged_functions.len() {
                return Err(SagaError::Validation(
                    "stagedFunctions count does not match ReleaseScope function components"
                        .to_owned(),
                ));
            }
            for f in &input.staged_functions {
                if scope_fns.get(f.slug.as_str()) != Some(&f.artifact_sha256.as_str()) {
                    return Err(SagaError::Validation(format!(
                        "staged function '{}' digest does not match ReleaseScope",
                        f.slug
                    )));
                }
            }
        }

        let staged_mig_names: BTreeSet<&str> = input
            .staged_migrations
            .iter()
            .map(|m| m.name.as_str())
            .collect();
        if scope_migrations != staged_mig_names {
            return Err(SagaError::Validation(
                "stagedMigrations set does not match ReleaseScope migration components".to_owned(),
            ));
        }

        match (scope_web_sha, &input.staged_frontend) {
            (Some(expected_sha), Some(web)) if expected_sha == web.tree_sha256 => {}
            (None, None) => {}
            _ => {
                return Err(SagaError::Validation(
                    "stagedFrontend treeSha256 does not match ReleaseScope web component"
                        .to_owned(),
                ));
            }
        }
        Ok(())
    }

    fn verify_no_implicit_function_removal(
        &self,
        input: &SubmitProjectReleaseInput,
        current: Option<&StoredFunctionReleaseAuthority>,
    ) -> Result<(), SagaError> {
        if input.allow_removed_functions {
            return Ok(());
        }
        let Some(active) = current else {
            return Ok(());
        };
        let next_slugs: BTreeSet<&str> = input
            .staged_functions
            .iter()
            .map(|f| f.slug.as_str())
            .collect();
        let removed: Vec<String> = active
            .members
            .keys()
            .filter(|slug| !next_slugs.contains(slug.as_str()))
            .cloned()
            .collect();
        if !removed.is_empty() {
            return Err(SagaError::RemovedFunctionsBlocked(removed));
        }
        Ok(())
    }

    async fn capture_before_snapshot(
        &self,
        project_ref: &str,
        input: &SubmitProjectReleaseInput,
        current_fn: Option<&StoredFunctionReleaseAuthority>,
    ) -> Result<BeforeReadBackSnapshot, SagaError> {
        let observed_fn_id = current_fn.map(|c| c.mutation_id.clone());
        if observed_fn_id != input.expected_function_release_id {
            return Err(SagaError::Conflict(format!(
                "function release CAS mismatch: expected {:?}, observed {:?}",
                input.expected_function_release_id, observed_fn_id
            )));
        }

        let frontend = if let Some(web_in) = &input.staged_frontend {
            let active_web = self
                .frontend_fs
                .read_active(project_ref, &web_in.deployment_id)?;
            let obs_rel = active_web
                .as_ref()
                .map_or("absent", |a| a.release_id.as_str());
            let obs_act = active_web
                .as_ref()
                .map_or("absent", |a| a.activation_id.as_str());
            if obs_rel != web_in.expected_active_release_id
                || obs_act != web_in.expected_activation_id
            {
                return Err(SagaError::Conflict(format!(
                    "frontend CAS mismatch: expected {}@{}, observed {}@{}",
                    web_in.expected_active_release_id,
                    web_in.expected_activation_id,
                    obs_rel,
                    obs_act
                )));
            }
            let live_route = self
                .adapters
                .read_frontend_gateway_route(project_ref.to_owned(), web_in.deployment_id.clone())
                .await
                .map_err(SagaError::Conflict)?;
            Some(ActiveFrontendPointer {
                deployment_id: web_in.deployment_id.clone(),
                release_id: active_web.as_ref().map(|a| a.release_id.clone()),
                activation_id: active_web.as_ref().map(|a| a.activation_id.clone()),
                tree_sha256: active_web.as_ref().map(|a| a.tree_sha256.clone()),
                previous_route_kind: if live_route.is_some() {
                    "release".to_owned()
                } else {
                    "absent".to_owned()
                },
            })
        } else {
            None
        };

        let schedules = if input.desired_schedules.is_some() {
            Some(
                self.adapters
                    .read_schedules(project_ref.to_owned())
                    .await
                    .map_err(SagaError::Conflict)?,
            )
        } else {
            None
        };

        let max_mig = self
            .adapters
            .read_max_migration_version(project_ref.to_owned())
            .await
            .map_err(SagaError::Conflict)?;

        Ok(BeforeReadBackSnapshot {
            function_release_id: observed_fn_id,
            function_generation: current_fn.map_or(0, |c| c.activation_generation),
            functions: current_fn
                .map(|c| {
                    c.members
                        .values()
                        .map(|m| ActiveFunctionMemberPointer {
                            slug: m.slug.clone(),
                            version: m.version.clone(),
                            activation_id: m.activation_id.clone(),
                            artifact_sha256: m.artifact_sha256.clone(),
                        })
                        .collect()
                })
                .unwrap_or_default(),
            frontend,
            schedules,
            max_migration_version: max_mig,
        })
    }

    async fn save_cp(
        &self,
        lease: &FencedLease,
        cp: &ReleaseSagaCheckpoint,
    ) -> Result<(), SagaError> {
        let val = cp
            .to_verified_public_json()
            .map_err(|e| SagaError::Validation(e.to_string()))?;
        self.mutations
            .checkpoint_and_renew(lease.clone(), val, self.lease_seconds)
            .await?;
        Ok(())
    }

    async fn drive_claimed_saga(
        &self,
        input: &SubmitProjectReleaseInput,
        request_fingerprint: &str,
        lease: FencedLease,
        mut cp: ReleaseSagaCheckpoint,
    ) -> Result<SagaExecutionResult, SagaError> {
        let project_ref = input.scope.target_project_ref.clone();
        let mut reconciled_resources = Vec::new();
        let mut applied_migrations = cp.retained_expand_migrations.clone();
        let mut postrust_tier = String::from("skipped");
        let mut expected_schema = ExpectedSchemaSurface::default();

        if cp.step == ReleaseSagaStep::PreflightFenced {
            if cp.receipt_draft.phase == ReleaseReceiptPhase::Planned {
                cp.receipt_draft
                    .phase
                    .assert_transition(ReleaseReceiptPhase::Mutating)
                    .map_err(|e| SagaError::Validation(e.to_string()))?;
                cp.receipt_draft.phase = ReleaseReceiptPhase::Mutating;
            }
            if !input.resource_bindings.is_empty() {
                match self
                    .adapters
                    .reconcile_resource_bindings(
                        project_ref.clone(),
                        input.resource_bindings.clone(),
                    )
                    .await
                {
                    Ok(res) => reconciled_resources = res,
                    Err(detail) => {
                        return self
                            .abort_pre_cutover(&lease, &mut cp, "BINDING_RECONCILE_FAILED", detail)
                            .await;
                    }
                }
            }
            cp.step = ReleaseSagaStep::ResourcesReconciled;
            self.save_cp(&lease, &cp).await?;
        }

        if cp.step == ReleaseSagaStep::ResourcesReconciled {
            if !input.staged_migrations.is_empty() {
                match self
                    .adapters
                    .apply_migrations(project_ref.clone(), input.staged_migrations.clone())
                    .await
                {
                    Ok((applied, surface)) => {
                        applied_migrations = applied;
                        expected_schema = surface;
                        cp.retained_expand_migrations
                            .clone_from(&applied_migrations);
                    }
                    Err(detail) => {
                        return self
                            .abort_pre_cutover(&lease, &mut cp, "MIGRATION_APPLY_FAILED", detail)
                            .await;
                    }
                }
            }
            cp.step = ReleaseSagaStep::MigrationsApplied;
            self.save_cp(&lease, &cp).await?;
        }

        if cp.step == ReleaseSagaStep::MigrationsApplied {
            if !input.staged_migrations.is_empty() {
                match await_postrust_schema_convergence(
                    &project_ref,
                    &expected_schema,
                    self.postrust.as_ref(),
                    &self.gate_timings,
                )
                .await
                {
                    Ok(gate_receipt) => {
                        postrust_tier = gate_receipt.tier_used.as_str().to_owned();
                    }
                    Err(err) => {
                        return self
                            .abort_pre_cutover(
                                &lease,
                                &mut cp,
                                "POSTRUST_SCHEMA_GATE_FAILED",
                                err.to_string(),
                            )
                            .await;
                    }
                }
            }
            cp.step = ReleaseSagaStep::PostrustSchemaSynced;
            self.save_cp(&lease, &cp).await?;
        }

        if cp.step == ReleaseSagaStep::PostrustSchemaSynced {
            if !input.staged_functions.is_empty() {
                let members: Vec<(String, String, String)> = input
                    .staged_functions
                    .iter()
                    .map(|f| (f.slug.clone(), f.version.clone(), f.artifact_sha256.clone()))
                    .collect();
                if let Err(detail) = self
                    .adapters
                    .preheat_functions(project_ref.clone(), members)
                    .await
                {
                    return self
                        .abort_pre_cutover(&lease, &mut cp, "FUNCTION_PREHEAT_FAILED", detail)
                        .await;
                }
            }
            cp.step = ReleaseSagaStep::CandidatesPreheated;
            self.save_cp(&lease, &cp).await?;
        }

        if cp.step == ReleaseSagaStep::CandidatesPreheated {
            if !input.staged_functions.is_empty() || input.allow_removed_functions {
                let current_fn = self.functions_fs.read_active(&project_ref)?;
                let mut map = BTreeMap::new();
                for f in &input.staged_functions {
                    map.insert(
                        f.slug.clone(),
                        StoredFunctionMemberEntry {
                            slug: f.slug.clone(),
                            version: f.version.clone(),
                            activation_id: cp.child_ids.function_activation_id.clone(),
                            artifact_sha256: f.artifact_sha256.clone(),
                        },
                    );
                }
                let next_fn = StoredFunctionReleaseAuthority::build(
                    &project_ref,
                    &cp.child_ids.function_activation_id,
                    current_fn.as_ref(),
                    request_fingerprint,
                    map,
                )?;
                if let Err(err) = self.functions_fs.compare_and_swap_active(
                    cp.before_snapshot.function_release_id.as_deref(),
                    &next_fn,
                ) {
                    return self
                        .abort_pre_cutover(
                            &lease,
                            &mut cp,
                            "FUNCTION_CAS_CONFLICT",
                            err.to_string(),
                        )
                        .await;
                }
            }
            cp.step = ReleaseSagaStep::FunctionsActivated;
            self.save_cp(&lease, &cp).await?;
        }

        if cp.step == ReleaseSagaStep::FunctionsActivated {
            if let Some(web) = &input.staged_frontend {
                let next_web = StoredFrontendActiveAuthority {
                    schema: FRONTEND_ACTIVE_RELEASE_SCHEMA.to_owned(),
                    project_ref: project_ref.clone(),
                    deployment_id: web.deployment_id.clone(),
                    release_id: web.release_id.clone(),
                    sha256: web.tree_sha256.clone(),
                    tree_sha256: web.tree_sha256.clone(),
                    activation_id: cp.child_ids.frontend_activation_id.clone(),
                    activated_at: "2026-12-19T00:00:00.000Z".to_owned(),
                    mutation_id: cp.child_ids.frontend_activation_id.clone(),
                };
                if let Err(err) = self.frontend_fs.compare_and_swap_active(
                    &project_ref,
                    &web.deployment_id,
                    &web.expected_active_release_id,
                    &web.expected_activation_id,
                    Some(&next_web),
                ) {
                    return self
                        .trigger_rollback(
                            &lease,
                            input,
                            request_fingerprint,
                            &mut cp,
                            "FRONTEND_AUTHORITY_FAILED",
                            err.to_string(),
                        )
                        .await;
                }
                if let Err(detail) = self
                    .adapters
                    .configure_frontend_gateway_route(
                        project_ref.clone(),
                        web.deployment_id.clone(),
                        Some(web.release_id.clone()),
                    )
                    .await
                {
                    return self
                        .trigger_rollback(
                            &lease,
                            input,
                            request_fingerprint,
                            &mut cp,
                            "FRONTEND_ROUTE_REJECTED",
                            detail,
                        )
                        .await;
                }
            }
            cp.step = ReleaseSagaStep::FrontendActivated;
            self.save_cp(&lease, &cp).await?;
        }

        if cp.step == ReleaseSagaStep::FrontendActivated {
            if let Some(schedules) = &input.desired_schedules {
                if let Err(detail) = self
                    .adapters
                    .converge_schedules(project_ref.clone(), schedules.clone())
                    .await
                {
                    return self
                        .trigger_rollback(
                            &lease,
                            input,
                            request_fingerprint,
                            &mut cp,
                            "SCHEDULE_CONVERGENCE_FAILED",
                            detail,
                        )
                        .await;
                }
            }
            let current_fn = self.functions_fs.read_active(&project_ref)?;
            let after_snap = AfterReadBackSnapshot {
                function_release_id: current_fn.as_ref().map(|c| c.mutation_id.clone()),
                function_generation: current_fn.as_ref().map_or(0, |c| c.activation_generation),
                functions: current_fn
                    .map(|c| {
                        c.members
                            .values()
                            .map(|m| ActiveFunctionMemberPointer {
                                slug: m.slug.clone(),
                                version: m.version.clone(),
                                activation_id: m.activation_id.clone(),
                                artifact_sha256: m.artifact_sha256.clone(),
                            })
                            .collect()
                    })
                    .unwrap_or_default(),
                frontend: input
                    .staged_frontend
                    .as_ref()
                    .map(|w| ActiveFrontendPointer {
                        deployment_id: w.deployment_id.clone(),
                        release_id: Some(w.release_id.clone()),
                        activation_id: Some(cp.child_ids.frontend_activation_id.clone()),
                        tree_sha256: Some(w.tree_sha256.clone()),
                        previous_route_kind: "release".to_owned(),
                    }),
                schedules: input.desired_schedules.clone(),
                applied_migrations,
                postrust_reload_tier: postrust_tier,
                reconciled_resources,
            };
            let after_map = serde_json::to_value(&after_snap)
                .ok()
                .and_then(|v| v.as_object().cloned())
                .unwrap_or_default();
            cp.after_snapshot = Some(after_snap);
            if cp.receipt_draft.phase == ReleaseReceiptPhase::Mutating {
                cp.receipt_draft
                    .phase
                    .assert_transition(ReleaseReceiptPhase::Applied)
                    .map_err(|e| SagaError::Validation(e.to_string()))?;
                cp.receipt_draft.phase = ReleaseReceiptPhase::Applied;
            }
            cp.receipt_draft.after_read_back = Some(after_map);
            cp.step = ReleaseSagaStep::CanaryVerifying;
            self.save_cp(&lease, &cp).await?;
        }

        if cp.step == ReleaseSagaStep::CanaryVerifying {
            match self
                .adapters
                .verify_canary(project_ref.clone(), input.canary.clone())
                .await
            {
                Ok(metrics) => {
                    if metrics.worker_crashes > 0 {
                        return self
                            .trigger_rollback(
                                &lease,
                                input,
                                request_fingerprint,
                                &mut cp,
                                "CANARY_WORKER_CRASH_DETECTED",
                                format!("{} worker crashes observed", metrics.worker_crashes),
                            )
                            .await;
                    }
                    if metrics.total_requests >= input.canary.min_sample_requests {
                        let ratio_permille = (u64::from(metrics.server_error_5xx) * 1_000)
                            / u64::from(metrics.total_requests.max(1));
                        if ratio_permille > u64::from(input.canary.max_5xx_ratio_permille) {
                            return self
                                .trigger_rollback(
                                    &lease,
                                    input,
                                    request_fingerprint,
                                    &mut cp,
                                    "CANARY_SLO_5XX_EXCEEDED",
                                    format!(
                                        "5xx ratio {ratio_permille}‰ exceeded max {}‰",
                                        input.canary.max_5xx_ratio_permille
                                    ),
                                )
                                .await;
                        }
                    }
                }
                Err(probe_err) => {
                    return self
                        .trigger_rollback(
                            &lease,
                            input,
                            request_fingerprint,
                            &mut cp,
                            "CANARY_SMOKE_PROBE_FAILED",
                            probe_err,
                        )
                        .await;
                }
            }

            cp.receipt_draft
                .phase
                .assert_transition(ReleaseReceiptPhase::Reconciled)
                .map_err(|e| SagaError::Validation(e.to_string()))?;
            cp.receipt_draft.phase = ReleaseReceiptPhase::Reconciled;
            cp.step = ReleaseSagaStep::Reconciled;
            self.save_cp(&lease, &cp).await?;

            let receipt_val = serde_json::to_value(&cp.receipt_draft)
                .map_err(|e| SagaError::Validation(e.to_string()))?;
            self.mutations
                .complete_success(lease, receipt_val, 200)
                .await?;
            return Ok(SagaExecutionResult {
                mutation_id: input.mutation_id.clone(),
                release_id: input.scope.release_id.clone(),
                scope_sha256: cp.scope_sha256,
                replayed: false,
                receipt: cp.receipt_draft,
            });
        }

        if matches!(
            cp.step,
            ReleaseSagaStep::RollbackSchedules
                | ReleaseSagaStep::RollbackFrontend
                | ReleaseSagaStep::RollbackFunctions
        ) {
            let reason = cp
                .failure_reason_code
                .clone()
                .unwrap_or_else(|| "RESUMED_ROLLBACK".to_owned());
            return self
                .execute_reverse_rollback(
                    &lease,
                    input,
                    request_fingerprint,
                    &mut cp,
                    &reason,
                    "resumed after lease recovery".to_owned(),
                )
                .await;
        }

        Err(SagaError::Conflict(format!(
            "unexpected saga step {:?}",
            cp.step
        )))
    }

    async fn abort_pre_cutover(
        &self,
        lease: &FencedLease,
        cp: &mut ReleaseSagaCheckpoint,
        reason_code: &str,
        detail: String,
    ) -> Result<SagaExecutionResult, SagaError> {
        cp.failure_reason_code = Some(reason_code.to_owned());
        let receipt_json = json!({
            "release_id": cp.receipt_draft.release_id,
            "scope_sha256": cp.scope_sha256,
            "phase": cp.receipt_draft.phase.as_str(),
            "failure_reason": reason_code,
            "traffic_switched": false,
        });
        self.mutations
            .complete_failure(
                lease.clone(),
                MutationStatus::FailedTerminal,
                reason_code.to_owned(),
                receipt_json,
                422,
            )
            .await?;
        Err(SagaError::AbortedPreCutover {
            reason_code: reason_code.to_owned(),
            detail,
        })
    }

    async fn trigger_rollback(
        &self,
        lease: &FencedLease,
        input: &SubmitProjectReleaseInput,
        request_fingerprint: &str,
        cp: &mut ReleaseSagaCheckpoint,
        reason_code: &str,
        detail: String,
    ) -> Result<SagaExecutionResult, SagaError> {
        if cp.receipt_draft.phase != ReleaseReceiptPhase::RollbackRequired {
            cp.receipt_draft
                .phase
                .assert_transition(ReleaseReceiptPhase::RollbackRequired)
                .map_err(|e| SagaError::Validation(e.to_string()))?;
            cp.receipt_draft.phase = ReleaseReceiptPhase::RollbackRequired;
        }
        cp.failure_reason_code = Some(reason_code.to_owned());

        if !cp.auto_rollback_eligible {
            self.save_cp(lease, cp).await?;
            let frozen = serde_json::to_value(&cp.receipt_draft)
                .map_err(|e| SagaError::Validation(e.to_string()))?;
            self.mutations
                .complete_failure(
                    lease.clone(),
                    MutationStatus::OutcomeUnknown,
                    "DESTRUCTIVE_MIGRATION_MANUAL_ROLLBACK_REQUIRED".to_owned(),
                    frozen,
                    503,
                )
                .await?;
            return Err(SagaError::OutcomeUnknown {
                reason_code: "DESTRUCTIVE_MIGRATION_MANUAL_ROLLBACK_REQUIRED".to_owned(),
                detail,
            });
        }

        cp.step = ReleaseSagaStep::RollbackSchedules;
        self.save_cp(lease, cp).await?;
        self.execute_reverse_rollback(lease, input, request_fingerprint, cp, reason_code, detail)
            .await
    }

    async fn execute_reverse_rollback(
        &self,
        lease: &FencedLease,
        input: &SubmitProjectReleaseInput,
        request_fingerprint: &str,
        cp: &mut ReleaseSagaCheckpoint,
        reason_code: &str,
        detail: String,
    ) -> Result<SagaExecutionResult, SagaError> {
        let project_ref = input.scope.target_project_ref.clone();

        if cp.step == ReleaseSagaStep::RollbackSchedules {
            if let Some(prev_schedules) = &cp.before_snapshot.schedules {
                if let Err(err) = self
                    .adapters
                    .converge_schedules(project_ref.clone(), prev_schedules.clone())
                    .await
                {
                    return self
                        .halt_unknown(lease, cp, "ROLLBACK_SCHEDULE_FAILED", err)
                        .await;
                }
            }
            cp.step = ReleaseSagaStep::RollbackFrontend;
            self.save_cp(lease, cp).await?;
        }

        if cp.step == ReleaseSagaStep::RollbackFrontend {
            if let (Some(web_in), Some(prev_web)) =
                (&input.staged_frontend, &cp.before_snapshot.frontend)
            {
                let live_web = self
                    .frontend_fs
                    .read_active(&project_ref, &web_in.deployment_id)?;
                let live_act = live_web.as_ref().map(|a| a.activation_id.as_str());

                let untouched = live_act == prev_web.activation_id.as_deref()
                    || (live_act.is_none() && prev_web.activation_id.is_none());
                let already_rolled_back =
                    live_act == Some(cp.child_ids.rollback_frontend_id.as_str());

                if !untouched && !already_rolled_back {
                    if live_act != Some(cp.child_ids.frontend_activation_id.as_str()) {
                        return self
                            .halt_unknown(
                                lease,
                                cp,
                                "STALE_AUTHORITY_SUPERSEDED",
                                "frontend active authority was superseded by a newer publisher"
                                    .to_owned(),
                            )
                            .await;
                    }
                    let restore_target = match (&prev_web.release_id, &prev_web.tree_sha256) {
                        (Some(rel_id), Some(tree_sha)) => Some(StoredFrontendActiveAuthority {
                            schema: FRONTEND_ACTIVE_RELEASE_SCHEMA.to_owned(),
                            project_ref: project_ref.clone(),
                            deployment_id: web_in.deployment_id.clone(),
                            release_id: rel_id.clone(),
                            sha256: tree_sha.clone(),
                            tree_sha256: tree_sha.clone(),
                            activation_id: cp.child_ids.rollback_frontend_id.clone(),
                            activated_at: "2026-12-19T00:00:01.000Z".to_owned(),
                            mutation_id: cp.child_ids.rollback_frontend_id.clone(),
                        }),
                        _ => None,
                    };
                    if let Err(err) = self.frontend_fs.compare_and_swap_active(
                        &project_ref,
                        &web_in.deployment_id,
                        &web_in.release_id,
                        &cp.child_ids.frontend_activation_id,
                        restore_target.as_ref(),
                    ) {
                        return self
                            .halt_unknown(lease, cp, "STALE_AUTHORITY_SUPERSEDED", err.to_string())
                            .await;
                    }
                    if let Err(err) = self
                        .adapters
                        .configure_frontend_gateway_route(
                            project_ref.clone(),
                            web_in.deployment_id.clone(),
                            prev_web.release_id.clone(),
                        )
                        .await
                    {
                        return self
                            .halt_unknown(lease, cp, "ROLLBACK_FRONTEND_ROUTE_FAILED", err)
                            .await;
                    }
                }
            }
            cp.step = ReleaseSagaStep::RollbackFunctions;
            self.save_cp(lease, cp).await?;
        }

        if cp.step == ReleaseSagaStep::RollbackFunctions {
            if !input.staged_functions.is_empty() || input.allow_removed_functions {
                let current_fn = self.functions_fs.read_active(&project_ref)?;
                let live_id = current_fn.as_ref().map(|c| c.mutation_id.as_str());
                let already_rolled_back =
                    live_id == Some(cp.child_ids.rollback_function_id.as_str());

                if !already_rolled_back {
                    if live_id != Some(cp.child_ids.function_activation_id.as_str()) {
                        return self
                            .halt_unknown(
                                lease,
                                cp,
                                "STALE_AUTHORITY_SUPERSEDED",
                                "function release authority was superseded by a newer publisher"
                                    .to_owned(),
                            )
                            .await;
                    }
                    let prev_members_preheat: Vec<(String, String, String)> = cp
                        .before_snapshot
                        .functions
                        .iter()
                        .map(|m| (m.slug.clone(), m.version.clone(), m.artifact_sha256.clone()))
                        .collect();
                    if !prev_members_preheat.is_empty() {
                        if let Err(err) = self
                            .adapters
                            .preheat_functions(project_ref.clone(), prev_members_preheat)
                            .await
                        {
                            return self
                                .halt_unknown(lease, cp, "ROLLBACK_PREHEAT_FAILED", err)
                                .await;
                        }
                    }
                    let mut restore_map = BTreeMap::new();
                    for m in &cp.before_snapshot.functions {
                        restore_map.insert(
                            m.slug.clone(),
                            StoredFunctionMemberEntry {
                                slug: m.slug.clone(),
                                version: m.version.clone(),
                                activation_id: m.activation_id.clone(),
                                artifact_sha256: m.artifact_sha256.clone(),
                            },
                        );
                    }
                    let rollback_auth = StoredFunctionReleaseAuthority::build(
                        &project_ref,
                        &cp.child_ids.rollback_function_id,
                        current_fn.as_ref(),
                        request_fingerprint,
                        restore_map,
                    )?;
                    if let Err(err) = self.functions_fs.compare_and_swap_active(
                        Some(cp.child_ids.function_activation_id.as_str()),
                        &rollback_auth,
                    ) {
                        return self
                            .halt_unknown(lease, cp, "STALE_AUTHORITY_SUPERSEDED", err.to_string())
                            .await;
                    }
                }
            }

            cp.receipt_draft
                .phase
                .assert_transition(ReleaseReceiptPhase::RolledBack)
                .map_err(|e| SagaError::Validation(e.to_string()))?;
            cp.receipt_draft.phase = ReleaseReceiptPhase::RolledBack;
            cp.step = ReleaseSagaStep::RolledBack;
            self.save_cp(lease, cp).await?;

            let receipt_val = serde_json::to_value(&cp.receipt_draft)
                .map_err(|e| SagaError::Validation(e.to_string()))?;
            self.mutations
                .complete_failure(
                    lease.clone(),
                    MutationStatus::FailedTerminal,
                    "RELEASE_AUTO_ROLLED_BACK".to_owned(),
                    receipt_val,
                    422,
                )
                .await?;
            return Err(SagaError::AutoRolledBack {
                reason_code: reason_code.to_owned(),
                detail,
            });
        }

        Err(SagaError::OutcomeUnknown {
            reason_code: reason_code.to_owned(),
            detail,
        })
    }

    async fn halt_unknown(
        &self,
        lease: &FencedLease,
        cp: &mut ReleaseSagaCheckpoint,
        code: &str,
        detail: String,
    ) -> Result<SagaExecutionResult, SagaError> {
        cp.failure_reason_code = Some(code.to_owned());
        let _ = self.save_cp(lease, cp).await;
        let receipt_val = serde_json::to_value(&cp.receipt_draft).unwrap_or_else(|_| json!({}));
        let _ = self
            .mutations
            .complete_failure(
                lease.clone(),
                MutationStatus::OutcomeUnknown,
                code.to_owned(),
                receipt_val,
                503,
            )
            .await;
        Err(SagaError::OutcomeUnknown {
            reason_code: code.to_owned(),
            detail,
        })
    }
}
