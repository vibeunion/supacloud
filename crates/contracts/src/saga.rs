use crate::public_payload::{
    assert_public_mutation_payload, is_environment_id, is_function_slug, is_lower_hex_len,
    is_operational_project_ref, is_uuid_v4, ContractError,
};
use crate::release_v2::{ReleaseReceiptV2, ReleaseScopeV2};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

pub const PROJECT_RELEASE_APPLY_SCHEMA: &str = "supacloud.project-release-apply.v1";
pub const PROJECT_RELEASE_CHECKPOINT_SCHEMA: &str = "supacloud.project-release-checkpoint.v1";
pub const RUST_CUTOVER_RECEIPT_SCHEMA: &str = "supacloud.rust-cutover-receipt.v1";

#[derive(
    Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord, JsonSchema,
)]
#[serde(rename_all = "snake_case")]
pub enum EnvironmentResourceKind {
    Bucket,
    Queue,
    Pgredis,
    SecretRef,
}

/// Runtime desired-state binding converged by the server before activation
/// (closing the runtime slice of `supacloud.environments.v1`).
/// Note: field names intentionally avoid `SENSITIVE_PROJECTION_KEYS`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[schemars(deny_unknown_fields)]
pub struct DeclaredResourceBinding {
    pub logical_name: String,
    pub kind: EnvironmentResourceKind,
    pub target_name: String,
    #[serde(default)]
    pub public_read: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[schemars(deny_unknown_fields)]
pub struct StagedFunctionBinding {
    pub slug: String,
    pub version: String,
    pub artifact_sha256: String,
    pub expected_activation_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[schemars(deny_unknown_fields)]
pub struct StagedFrontendBinding {
    pub deployment_id: String,
    pub release_id: String,
    pub tree_sha256: String,
    pub expected_active_release_id: String,
    pub expected_activation_id: String,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "UPPERCASE")]
pub enum ScheduleHttpMethod {
    Get,
    Post,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ScheduleOverlapPolicy {
    Skip,
    BufferOne,
    Allow,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[schemars(deny_unknown_fields)]
pub struct DesiredScheduleSpec {
    pub name: String,
    pub slug: String,
    pub cron: String,
    pub method: ScheduleHttpMethod,
    #[serde(default)]
    pub overlap_policy: Option<ScheduleOverlapPolicy>,
    #[serde(default)]
    pub max_attempts: Option<u8>,
    #[serde(default)]
    pub timeout_seconds: Option<u16>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[schemars(deny_unknown_fields)]
pub struct SmokeProbeSpec {
    pub slug: String,
    pub path: String,
    pub expected_status: u16,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[schemars(deny_unknown_fields)]
pub struct ReleaseCanaryPolicy {
    pub observation_window_seconds: u16,
    pub max_5xx_ratio_permille: u16,
    pub min_sample_requests: u32,
    #[serde(default)]
    pub smoke_paths: Vec<SmokeProbeSpec>,
    #[serde(default)]
    pub run_auth_canary_probe: bool,
}

impl Default for ReleaseCanaryPolicy {
    fn default() -> Self {
        Self {
            observation_window_seconds: 30,
            max_5xx_ratio_permille: 50,
            min_sample_requests: 10,
            smoke_paths: Vec::new(),
            run_auth_canary_probe: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[schemars(deny_unknown_fields)]
pub struct StagedMigrationPayload {
    pub name: String,
    pub version: String,
    pub statements: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[schemars(deny_unknown_fields)]
pub struct SubmitProjectReleaseInput {
    pub schema: String,
    pub mutation_id: String,
    pub scope: ReleaseScopeV2,
    pub expected_function_release_id: Option<String>,
    #[serde(default)]
    pub resource_bindings: Vec<DeclaredResourceBinding>,
    #[serde(default)]
    pub staged_migrations: Vec<StagedMigrationPayload>,
    #[serde(default)]
    pub staged_functions: Vec<StagedFunctionBinding>,
    pub staged_frontend: Option<StagedFrontendBinding>,
    pub desired_schedules: Option<Vec<DesiredScheduleSpec>>,
    #[serde(default)]
    pub allow_removed_functions: bool,
    #[serde(default)]
    pub allow_destructive_migrations: bool,
    #[serde(default)]
    pub canary: ReleaseCanaryPolicy,
}

impl SubmitProjectReleaseInput {
    pub fn validate(&self) -> Result<(), ContractError> {
        if self.schema != PROJECT_RELEASE_APPLY_SCHEMA {
            return Err(ContractError::Validation(
                "Release apply schema is invalid".to_owned(),
            ));
        }
        if !is_uuid_v4(&self.mutation_id) {
            return Err(ContractError::Validation(
                "mutationId must be a lowercase UUIDv4".to_owned(),
            ));
        }
        self.scope.validate()?;
        if let Some(expected_fn_rel) = &self.expected_function_release_id {
            if !is_uuid_v4(expected_fn_rel) {
                return Err(ContractError::Validation(
                    "expectedFunctionReleaseId must be a UUIDv4 or null".to_owned(),
                ));
            }
        }
        if self.staged_functions.len() > 128 {
            return Err(ContractError::Validation(
                "stagedFunctions exceeds maximum of 128 members".to_owned(),
            ));
        }
        let mut seen_slugs = BTreeSet::new();
        for member in &self.staged_functions {
            if !is_function_slug(&member.slug) || !seen_slugs.insert(member.slug.as_str()) {
                return Err(ContractError::Validation(format!(
                    "Invalid or duplicate staged function slug '{}'",
                    member.slug
                )));
            }
            if member
                .version
                .parse::<u64>()
                .ok()
                .filter(|v| *v >= 1)
                .is_none()
            {
                return Err(ContractError::Validation(format!(
                    "Function '{}' staged version must be a positive integer",
                    member.slug
                )));
            }
            if !is_lower_hex_len(&member.artifact_sha256, 64) {
                return Err(ContractError::Validation(format!(
                    "Function '{}' artifactSha256 is invalid",
                    member.slug
                )));
            }
            if member.expected_activation_id != "legacy"
                && member.expected_activation_id != "absent"
                && !is_uuid_v4(&member.expected_activation_id)
            {
                return Err(ContractError::Validation(format!(
                    "Function '{}' expectedActivationId is invalid",
                    member.slug
                )));
            }
        }
        if let Some(web) = &self.staged_frontend {
            if !is_environment_id(&web.deployment_id) || !is_lower_hex_len(&web.tree_sha256, 64) {
                return Err(ContractError::Validation(
                    "stagedFrontend identity or treeSha256 is invalid".to_owned(),
                ));
            }
            if web.expected_active_release_id != "absent"
                && !is_lower_hex_len(&web.expected_active_release_id, 64)
            {
                return Err(ContractError::Validation(
                    "stagedFrontend expectedActiveReleaseId is invalid".to_owned(),
                ));
            }
            if web.expected_activation_id != "absent" && !is_uuid_v4(&web.expected_activation_id) {
                return Err(ContractError::Validation(
                    "stagedFrontend expectedActivationId is invalid".to_owned(),
                ));
            }
        }
        if self.canary.observation_window_seconds > 300 || self.canary.max_5xx_ratio_permille > 1000
        {
            return Err(ContractError::Validation(
                "canary policy bounds exceeded".to_owned(),
            ));
        }
        for probe in &self.canary.smoke_paths {
            if !is_function_slug(&probe.slug) || !probe.path.starts_with('/') {
                return Err(ContractError::Validation(
                    "canary smokePaths entry must reference a valid function slug and '/' path"
                        .to_owned(),
                ));
            }
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ReleaseSagaStep {
    PreflightFenced,
    ResourcesReconciled,
    MigrationsApplied,
    PostrustSchemaSynced,
    CandidatesPreheated,
    FunctionsActivated,
    FrontendActivated,
    SchedulesConverged,
    CanaryVerifying,
    Reconciled,
    RollbackSchedules,
    RollbackFrontend,
    RollbackFunctions,
    RolledBack,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[schemars(deny_unknown_fields)]
pub struct ChildMutationIds {
    pub function_activation_id: String,
    pub frontend_activation_id: String,
    pub rollback_function_id: String,
    pub rollback_frontend_id: String,
}

impl ChildMutationIds {
    pub fn generate() -> Self {
        Self {
            function_activation_id: uuid::Uuid::new_v4().to_string(),
            frontend_activation_id: uuid::Uuid::new_v4().to_string(),
            rollback_function_id: uuid::Uuid::new_v4().to_string(),
            rollback_frontend_id: uuid::Uuid::new_v4().to_string(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[schemars(deny_unknown_fields)]
pub struct ActiveFunctionMemberPointer {
    pub slug: String,
    pub version: String,
    pub activation_id: String,
    pub artifact_sha256: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[schemars(deny_unknown_fields)]
pub struct ActiveFrontendPointer {
    pub deployment_id: String,
    pub release_id: Option<String>,
    pub activation_id: Option<String>,
    pub tree_sha256: Option<String>,
    pub previous_route_kind: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[schemars(deny_unknown_fields)]
pub struct BeforeReadBackSnapshot {
    pub function_release_id: Option<String>,
    pub function_generation: u64,
    pub functions: Vec<ActiveFunctionMemberPointer>,
    pub frontend: Option<ActiveFrontendPointer>,
    pub schedules: Option<Vec<DesiredScheduleSpec>>,
    pub max_migration_version: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[schemars(deny_unknown_fields)]
pub struct AfterReadBackSnapshot {
    pub function_release_id: Option<String>,
    pub function_generation: u64,
    pub functions: Vec<ActiveFunctionMemberPointer>,
    pub frontend: Option<ActiveFrontendPointer>,
    pub schedules: Option<Vec<DesiredScheduleSpec>>,
    pub applied_migrations: Vec<String>,
    pub postrust_reload_tier: String,
    pub reconciled_resources: Vec<String>,
}

/// Durable checkpoint stored in `project_mutations.checkpoint` (verified against
/// 64 KiB cap and `SENSITIVE_PROJECTION_KEYS` ban).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[schemars(deny_unknown_fields)]
pub struct ReleaseSagaCheckpoint {
    pub schema: String,
    pub step: ReleaseSagaStep,
    pub scope_sha256: String,
    pub auto_rollback_eligible: bool,
    pub child_ids: ChildMutationIds,
    pub before_snapshot: BeforeReadBackSnapshot,
    pub after_snapshot: Option<AfterReadBackSnapshot>,
    pub canary_deadline_iso: Option<String>,
    pub failure_reason_code: Option<String>,
    pub retained_expand_migrations: Vec<String>,
    pub receipt_draft: ReleaseReceiptV2,
}

impl ReleaseSagaCheckpoint {
    pub fn to_verified_public_json(&self) -> Result<serde_json::Value, ContractError> {
        if self.schema != PROJECT_RELEASE_CHECKPOINT_SCHEMA {
            return Err(ContractError::Validation(
                "checkpoint schema tag is invalid".to_owned(),
            ));
        }
        self.receipt_draft.validate()?;
        let val = serde_json::to_value(self).map_err(|err| {
            ContractError::Validation(format!("checkpoint serialize failed: {err}"))
        })?;
        assert_public_mutation_payload(&val)?;
        Ok(val)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[schemars(deny_unknown_fields)]
pub struct RustCutoverReceipt {
    pub schema: String,
    pub cutover_id: String,
    pub executed_at: String,
    pub downtime_mode: bool,
    pub quiesced_bun_mutations: usize,
    pub migrated_projects: Vec<String>,
    pub snapshot_generation: u64,
    pub snapshot_hmac_sha256: String,
    pub verified_services: Vec<String>,
}

impl RustCutoverReceipt {
    pub fn validate(&self) -> Result<(), ContractError> {
        if self.schema != RUST_CUTOVER_RECEIPT_SCHEMA {
            return Err(ContractError::Validation(
                "cutover receipt schema is invalid".to_owned(),
            ));
        }
        if !is_uuid_v4(&self.cutover_id) || !is_lower_hex_len(&self.snapshot_hmac_sha256, 64) {
            return Err(ContractError::Validation(
                "cutover receipt identity or digest is invalid".to_owned(),
            ));
        }
        for project in &self.migrated_projects {
            if !is_operational_project_ref(project) {
                return Err(ContractError::Validation(format!(
                    "invalid project ref in cutover receipt: {project}"
                )));
            }
        }
        Ok(())
    }
}
