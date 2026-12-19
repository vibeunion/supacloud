use crate::public_payload::{
    canonicalize_json, is_environment_id, is_function_slug, is_lower_hex_len, is_migration_name,
    is_strict_project_ref, ContractError,
};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;

pub const RELEASE_CONTRACT_SCHEMA: &str = "supacloud.release-control.v2";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
#[schemars(deny_unknown_fields)]
pub enum ReleaseComponentV2 {
    Migration {
        name: String,
    },
    #[serde(rename_all = "camelCase")]
    Function {
        slug: String,
        artifact_sha256: String,
    },
    #[serde(rename_all = "camelCase")]
    Web {
        artifact_sha256: String,
    },
}

impl ReleaseComponentV2 {
    pub fn component_key(&self) -> String {
        match self {
            Self::Migration { name } => format!("migration:{name}"),
            Self::Function { slug, .. } => format!("function:{slug}"),
            Self::Web { .. } => "web".to_owned(),
        }
    }

    pub fn validate(&self, index: usize) -> Result<(), ContractError> {
        match self {
            Self::Migration { name } => {
                if !is_migration_name(name) {
                    return Err(ContractError::Validation(format!(
                        "Release migration {index} is invalid"
                    )));
                }
            }
            Self::Function {
                slug,
                artifact_sha256,
            } => {
                if !is_function_slug(slug) || !is_lower_hex_len(artifact_sha256, 64) {
                    return Err(ContractError::Validation(format!(
                        "Release Function {index} is invalid"
                    )));
                }
            }
            Self::Web { artifact_sha256 } => {
                if !is_lower_hex_len(artifact_sha256, 64) {
                    return Err(ContractError::Validation(format!(
                        "Release Web {index} is invalid"
                    )));
                }
            }
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[schemars(deny_unknown_fields)]
pub struct ReleaseScopeV2 {
    pub schema: String,
    pub release_id: String,
    pub source_commit: String,
    pub target_project_ref: String,
    pub target_environment_id: String,
    pub components: Vec<ReleaseComponentV2>,
}

impl ReleaseScopeV2 {
    pub fn validate(&self) -> Result<(), ContractError> {
        if self.schema != RELEASE_CONTRACT_SCHEMA {
            return Err(ContractError::Validation(
                "Release scope schema is invalid".to_owned(),
            ));
        }
        if self.release_id.is_empty() {
            return Err(ContractError::Validation(
                "Release scope releaseId is invalid".to_owned(),
            ));
        }
        if !is_lower_hex_len(&self.source_commit, 40) {
            return Err(ContractError::Validation(
                "Release scope sourceCommit is invalid".to_owned(),
            ));
        }
        if !is_strict_project_ref(&self.target_project_ref) {
            return Err(ContractError::Validation(
                "Release scope targetProjectRef is invalid".to_owned(),
            ));
        }
        if !is_environment_id(&self.target_environment_id) {
            return Err(ContractError::Validation(
                "Release scope targetEnvironmentId is invalid".to_owned(),
            ));
        }
        if self.components.is_empty() {
            return Err(ContractError::Validation(
                "Release scope components must be non-empty".to_owned(),
            ));
        }
        for (index, component) in self.components.iter().enumerate() {
            component.validate(index)?;
        }
        let keys: Vec<String> = self
            .components
            .iter()
            .map(ReleaseComponentV2::component_key)
            .collect();
        let unique: BTreeSet<&String> = keys.iter().collect();
        let mut sorted = keys.clone();
        sorted.sort();
        if unique.len() != keys.len() || keys != sorted {
            return Err(ContractError::Validation(
                "Release scope components must be unique and sorted".to_owned(),
            ));
        }
        Ok(())
    }

    pub fn scope_sha256(&self) -> Result<String, ContractError> {
        self.validate()?;
        let value = serde_json::to_value(self)
            .map_err(|err| ContractError::Validation(format!("scope serialize failed: {err}")))?;
        let canonical = canonicalize_json(&value);
        let encoded = serde_json::to_vec(&canonical).map_err(|err| {
            ContractError::Validation(format!("canonical scope encode failed: {err}"))
        })?;
        let mut hasher = Sha256::new();
        hasher.update(&encoded);
        Ok(hex::encode(hasher.finalize()))
    }
}

pub fn parse_release_scope(value: Value) -> Result<ReleaseScopeV2, ContractError> {
    let scope: ReleaseScopeV2 = serde_json::from_value(value)
        .map_err(|err| ContractError::Validation(format!("Release scope parse error: {err}")))?;
    scope.validate()?;
    Ok(scope)
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "kebab-case")]
pub enum ReleaseReceiptPhase {
    Planned,
    Mutating,
    Applied,
    Reconciled,
    RollbackRequired,
    RolledBack,
}

impl ReleaseReceiptPhase {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Planned => "planned",
            Self::Mutating => "mutating",
            Self::Applied => "applied",
            Self::Reconciled => "reconciled",
            Self::RollbackRequired => "rollback-required",
            Self::RolledBack => "rolled-back",
        }
    }

    pub const fn can_transition_to(self, target: Self) -> bool {
        matches!(
            (self, target),
            (Self::Planned, Self::Mutating | Self::RollbackRequired)
                | (Self::Mutating, Self::Applied | Self::RollbackRequired)
                | (Self::Applied, Self::Reconciled | Self::RollbackRequired)
                | (Self::RollbackRequired, Self::RolledBack | Self::Reconciled)
        )
    }

    pub fn assert_transition(self, target: Self) -> Result<(), ContractError> {
        if self.can_transition_to(target) {
            Ok(())
        } else {
            Err(ContractError::InvalidPhaseTransition {
                from: self.as_str().to_owned(),
                to: target.as_str().to_owned(),
            })
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[schemars(deny_unknown_fields)]
pub struct ReleaseReceiptV2 {
    pub schema: String,
    pub release_id: String,
    pub scope_sha256: String,
    pub phase: ReleaseReceiptPhase,
    pub before_read_back: Option<serde_json::Map<String, Value>>,
    pub after_read_back: Option<serde_json::Map<String, Value>>,
}

impl ReleaseReceiptV2 {
    pub fn validate(&self) -> Result<(), ContractError> {
        if self.schema != RELEASE_CONTRACT_SCHEMA {
            return Err(ContractError::Validation(
                "Release receipt identity is invalid".to_owned(),
            ));
        }
        if self.release_id.is_empty() {
            return Err(ContractError::Validation(
                "Release receipt releaseId is invalid".to_owned(),
            ));
        }
        if !is_lower_hex_len(&self.scope_sha256, 64) {
            return Err(ContractError::Validation(
                "Release receipt scopeSha256 is invalid".to_owned(),
            ));
        }
        if matches!(
            self.phase,
            ReleaseReceiptPhase::Applied | ReleaseReceiptPhase::Reconciled
        ) && (self.before_read_back.is_none() || self.after_read_back.is_none())
        {
            return Err(ContractError::Validation(format!(
                "Release receipt {} requires before and after read-back",
                self.phase.as_str()
            )));
        }
        Ok(())
    }
}

pub fn parse_release_receipt(value: Value) -> Result<ReleaseReceiptV2, ContractError> {
    let receipt: ReleaseReceiptV2 = serde_json::from_value(value)
        .map_err(|err| ContractError::Validation(format!("Release receipt parse error: {err}")))?;
    receipt.validate()?;
    Ok(receipt)
}
