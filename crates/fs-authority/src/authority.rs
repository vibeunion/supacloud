use crate::safe_fs::{
    atomic_remove_confined, atomic_write_confined, read_confined_regular, validate_safe_segment,
    FsAuthorityError,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use supacloud_contracts::{
    is_lower_hex_len, is_operational_project_ref, is_uuid_v4, stable_sha256, DataPlaneSnapshot,
};

pub const PROJECT_FUNCTION_RELEASE_FILE: &str = ".project-release.json";
pub const PROJECT_FUNCTION_RELEASE_SCHEMA: &str = "supacloud.project-function-release.v1";
pub const FRONTEND_ACTIVE_RELEASE_FILE: &str = "active-release.json";
pub const FRONTEND_ACTIVE_RELEASE_SCHEMA: &str = "supacloud.frontend-active-release.v1";
pub const DATA_PLANE_SNAPSHOT_FILE: &str = "data-plane-snapshot.json";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct StoredFunctionMemberEntry {
    pub slug: String,
    pub version: String,
    pub activation_id: String,
    pub artifact_sha256: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct StoredFunctionReleaseAuthority {
    pub schema: String,
    pub project_ref: String,
    pub mutation_id: String,
    pub previous_release_id: Option<String>,
    pub activation_generation: u64,
    pub request_fingerprint: String,
    pub manifest_sha256: String,
    pub members: BTreeMap<String, StoredFunctionMemberEntry>,
}

impl StoredFunctionReleaseAuthority {
    pub fn build(
        project_ref: &str,
        mutation_id: &str,
        previous: Option<&Self>,
        request_fingerprint: &str,
        members: BTreeMap<String, StoredFunctionMemberEntry>,
    ) -> Result<Self, FsAuthorityError> {
        if !is_operational_project_ref(project_ref) || !is_uuid_v4(mutation_id) {
            return Err(FsAuthorityError::InvalidPath(
                "invalid function release project_ref or mutation_id".to_owned(),
            ));
        }
        if !is_lower_hex_len(request_fingerprint, 64) {
            return Err(FsAuthorityError::DigestMismatch(
                "request_fingerprint must be 64-char hex".to_owned(),
            ));
        }
        let members_json = serde_json::to_value(&members).map_err(|err| {
            FsAuthorityError::DigestMismatch(format!("members serialize failed: {err}"))
        })?;
        let manifest_sha256 = stable_sha256(&members_json)?;
        Ok(Self {
            schema: PROJECT_FUNCTION_RELEASE_SCHEMA.to_owned(),
            project_ref: project_ref.to_owned(),
            mutation_id: mutation_id.to_owned(),
            previous_release_id: previous.map(|p| p.mutation_id.clone()),
            activation_generation: previous.map_or(1, |p| p.activation_generation + 1),
            request_fingerprint: request_fingerprint.to_owned(),
            manifest_sha256,
            members,
        })
    }
}

#[derive(Debug, Clone)]
pub struct FunctionAuthorityStore {
    functions_root: PathBuf,
}

impl FunctionAuthorityStore {
    pub fn new(functions_root: impl Into<PathBuf>) -> Self {
        Self {
            functions_root: functions_root.into(),
        }
    }

    pub fn project_dir(&self, project_ref: &str) -> Result<PathBuf, FsAuthorityError> {
        validate_safe_segment(project_ref, "project_ref")?;
        Ok(self.functions_root.join(project_ref))
    }

    pub fn read_active(
        &self,
        project_ref: &str,
    ) -> Result<Option<StoredFunctionReleaseAuthority>, FsAuthorityError> {
        validate_safe_segment(project_ref, "project_ref")?;
        let Some(bytes) = read_confined_regular(
            &self.functions_root,
            Path::new(project_ref),
            PROJECT_FUNCTION_RELEASE_FILE,
        )?
        else {
            return Ok(None);
        };
        let parsed: StoredFunctionReleaseAuthority =
            serde_json::from_slice(&bytes).map_err(|err| {
                FsAuthorityError::DigestMismatch(format!(
                    "corrupt .project-release.json for '{project_ref}': {err}"
                ))
            })?;
        if parsed.schema != PROJECT_FUNCTION_RELEASE_SCHEMA || parsed.project_ref != project_ref {
            return Err(FsAuthorityError::DigestMismatch(format!(
                "function release authority identity mismatch for '{project_ref}'"
            )));
        }
        Ok(Some(parsed))
    }

    pub fn write_generation(
        &self,
        snapshot: &StoredFunctionReleaseAuthority,
    ) -> Result<PathBuf, FsAuthorityError> {
        validate_safe_segment(&snapshot.project_ref, "project_ref")?;
        let rel_gen = Path::new(&snapshot.project_ref).join(".generations");
        let filename = format!("{}.json", snapshot.mutation_id);
        let mut encoded = serde_json::to_vec_pretty(snapshot).map_err(|err| {
            FsAuthorityError::DigestMismatch(format!("generation serialize failed: {err}"))
        })?;
        encoded.push(b'\n');
        atomic_write_confined(&self.functions_root, &rel_gen, &filename, &encoded, 0o440)
    }

    pub fn compare_and_swap_active(
        &self,
        expected_release_id: Option<&str>,
        next: &StoredFunctionReleaseAuthority,
    ) -> Result<PathBuf, FsAuthorityError> {
        let current = self.read_active(&next.project_ref)?;
        if let Some(active) = &current {
            if active.mutation_id == next.mutation_id {
                if active.request_fingerprint != next.request_fingerprint {
                    return Err(FsAuthorityError::DigestMismatch(
                        "idempotent replay fingerprint mismatch on .project-release.json"
                            .to_owned(),
                    ));
                }
                return Ok(self
                    .project_dir(&next.project_ref)?
                    .join(PROJECT_FUNCTION_RELEASE_FILE));
            }
        }
        let observed = current.as_ref().map(|c| c.mutation_id.as_str());
        if observed != expected_release_id {
            return Err(FsAuthorityError::CasConflict {
                resource: format!("functions:{}", next.project_ref),
                expected: expected_release_id.unwrap_or("absent").to_owned(),
                observed: observed.unwrap_or("absent").to_owned(),
            });
        }
        self.write_generation(next)?;
        let mut encoded = serde_json::to_vec_pretty(next).map_err(|err| {
            FsAuthorityError::DigestMismatch(format!("authority serialize failed: {err}"))
        })?;
        encoded.push(b'\n');
        atomic_write_confined(
            &self.functions_root,
            Path::new(&next.project_ref),
            PROJECT_FUNCTION_RELEASE_FILE,
            &encoded,
            0o640,
        )
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct StoredFrontendActiveAuthority {
    pub schema: String,
    pub project_ref: String,
    pub deployment_id: String,
    pub release_id: String,
    pub sha256: String,
    pub tree_sha256: String,
    pub activation_id: String,
    pub activated_at: String,
    pub mutation_id: String,
}

#[derive(Debug, Clone)]
pub struct FrontendAuthorityStore {
    frontend_root: PathBuf,
}

impl FrontendAuthorityStore {
    pub fn new(frontend_root: impl Into<PathBuf>) -> Self {
        Self {
            frontend_root: frontend_root.into(),
        }
    }

    pub fn deployment_dir(
        &self,
        project_ref: &str,
        deployment_id: &str,
    ) -> Result<PathBuf, FsAuthorityError> {
        validate_safe_segment(project_ref, "project_ref")?;
        validate_safe_segment(deployment_id, "deployment_id")?;
        Ok(self.frontend_root.join(project_ref).join(deployment_id))
    }

    pub fn read_active(
        &self,
        project_ref: &str,
        deployment_id: &str,
    ) -> Result<Option<StoredFrontendActiveAuthority>, FsAuthorityError> {
        validate_safe_segment(project_ref, "project_ref")?;
        validate_safe_segment(deployment_id, "deployment_id")?;
        let rel = Path::new(project_ref).join(deployment_id);
        let Some(bytes) =
            read_confined_regular(&self.frontend_root, &rel, FRONTEND_ACTIVE_RELEASE_FILE)?
        else {
            return Ok(None);
        };
        let parsed: StoredFrontendActiveAuthority =
            serde_json::from_slice(&bytes).map_err(|err| {
                FsAuthorityError::DigestMismatch(format!("corrupt active-release.json: {err}"))
            })?;
        if parsed.schema != FRONTEND_ACTIVE_RELEASE_SCHEMA
            || parsed.project_ref != project_ref
            || parsed.deployment_id != deployment_id
        {
            return Err(FsAuthorityError::DigestMismatch(
                "frontend active authority identity mismatch".to_owned(),
            ));
        }
        Ok(Some(parsed))
    }

    pub fn compare_and_swap_active(
        &self,
        project_ref: &str,
        deployment_id: &str,
        expected_release_id: &str,
        expected_activation_id: &str,
        next: Option<&StoredFrontendActiveAuthority>,
    ) -> Result<(), FsAuthorityError> {
        let current = self.read_active(project_ref, deployment_id)?;
        if let (Some(curr), Some(desired)) = (&current, next) {
            if curr.release_id == desired.release_id && curr.activation_id == desired.activation_id
            {
                return Ok(());
            }
        }
        if current.is_none() && next.is_none() && expected_release_id == "absent" {
            return Ok(());
        }

        let obs_rel = current.as_ref().map_or("absent", |c| c.release_id.as_str());
        let obs_act = current
            .as_ref()
            .map_or("absent", |c| c.activation_id.as_str());

        if obs_rel != expected_release_id || obs_act != expected_activation_id {
            return Err(FsAuthorityError::CasConflict {
                resource: format!("frontend:{project_ref}/{deployment_id}"),
                expected: format!("{expected_release_id}@{expected_activation_id}"),
                observed: format!("{obs_rel}@{obs_act}"),
            });
        }

        let rel = Path::new(project_ref).join(deployment_id);
        match next {
            Some(record) => {
                let mut encoded = serde_json::to_vec_pretty(record).map_err(|err| {
                    FsAuthorityError::DigestMismatch(format!(
                        "frontend active authority serialize: {err}"
                    ))
                })?;
                encoded.push(b'\n');
                atomic_write_confined(
                    &self.frontend_root,
                    &rel,
                    FRONTEND_ACTIVE_RELEASE_FILE,
                    &encoded,
                    0o640,
                )?;
            }
            None => {
                atomic_remove_confined(&self.frontend_root, &rel, FRONTEND_ACTIVE_RELEASE_FILE)?;
            }
        }
        Ok(())
    }
}

#[derive(Debug, Clone)]
pub struct PostrustPointerStore {
    tenant_dir: PathBuf,
}

impl PostrustPointerStore {
    pub fn new(tenant_dir: impl Into<PathBuf>) -> Self {
        Self {
            tenant_dir: tenant_dir.into(),
        }
    }

    pub fn read_pointer_target(
        &self,
        project_ref: &str,
    ) -> Result<Option<String>, FsAuthorityError> {
        validate_safe_segment(project_ref, "project_ref")?;
        let pointer_name = format!("{project_ref}_postrust.current");
        let Some(bytes) = read_confined_regular(&self.tenant_dir, Path::new(""), &pointer_name)?
        else {
            return Ok(None);
        };
        let raw = String::from_utf8(bytes).map_err(|_| {
            FsAuthorityError::DigestMismatch("postrust pointer is not valid UTF-8".to_owned())
        })?;
        if !raw.ends_with('\n') || raw.ends_with("\n\n") {
            return Err(FsAuthorityError::DigestMismatch(
                "postrust pointer must end with a single newline".to_owned(),
            ));
        }
        let trimmed = &raw[..raw.len() - 1];
        let expected_prefix = format!("{project_ref}_postrust.d/");
        let Some(rest) = trimmed.strip_prefix(&expected_prefix) else {
            return Err(FsAuthorityError::DigestMismatch(
                "postrust pointer target escapes project generation directory".to_owned(),
            ));
        };
        let Some(digest) = rest.strip_suffix(".conf") else {
            return Err(FsAuthorityError::DigestMismatch(
                "postrust pointer target must end with .conf".to_owned(),
            ));
        };
        if !is_lower_hex_len(digest, 64) {
            return Err(FsAuthorityError::DigestMismatch(
                "postrust pointer digest is invalid".to_owned(),
            ));
        }
        Ok(Some(trimmed.to_owned()))
    }

    pub fn activate_generation(
        &self,
        project_ref: &str,
        config_content: &str,
        expected_previous: Option<&str>,
    ) -> Result<String, FsAuthorityError> {
        validate_safe_segment(project_ref, "project_ref")?;
        let observed = self.read_pointer_target(project_ref)?;
        if let Some(expected) = expected_previous {
            if observed.as_deref() != Some(expected) {
                return Err(FsAuthorityError::CasConflict {
                    resource: format!("postrust:{project_ref}"),
                    expected: expected.to_owned(),
                    observed: observed.unwrap_or_else(|| "absent".to_owned()),
                });
            }
        }
        let mut hasher = Sha256::new();
        hasher.update(project_ref.as_bytes());
        hasher.update(b":");
        hasher.update(config_content.as_bytes());
        let digest = hex::encode(hasher.finalize());

        let rel_gen = format!("{project_ref}_postrust.d");
        let gen_file = format!("{digest}.conf");
        atomic_write_confined(
            &self.tenant_dir,
            Path::new(&rel_gen),
            &gen_file,
            config_content.as_bytes(),
            0o440,
        )?;

        let pointer_target = format!("{project_ref}_postrust.d/{gen_file}");
        let pointer_name = format!("{project_ref}_postrust.current");
        atomic_write_confined(
            &self.tenant_dir,
            Path::new(""),
            &pointer_name,
            format!("{pointer_target}\n").as_bytes(),
            0o440,
        )?;
        Ok(pointer_target)
    }

    pub fn cas_activate_pointer(
        &self,
        project_ref: &str,
        expected_previous: Option<&str>,
        next_target: &str,
    ) -> Result<(), FsAuthorityError> {
        validate_safe_segment(project_ref, "project_ref")?;
        let expected_prefix = format!("{project_ref}_postrust.d/");
        let Some(rest) = next_target.strip_prefix(&expected_prefix) else {
            return Err(FsAuthorityError::DigestMismatch(
                "postrust pointer target escapes project generation directory".to_owned(),
            ));
        };
        let Some(digest) = rest.strip_suffix(".conf") else {
            return Err(FsAuthorityError::DigestMismatch(
                "postrust pointer target must end with .conf".to_owned(),
            ));
        };
        if !is_lower_hex_len(digest, 64) {
            return Err(FsAuthorityError::DigestMismatch(
                "postrust pointer digest is invalid".to_owned(),
            ));
        }
        let observed = self.read_pointer_target(project_ref)?;
        if observed.as_deref() != expected_previous {
            return Err(FsAuthorityError::CasConflict {
                resource: format!("postrust:{project_ref}"),
                expected: expected_previous.unwrap_or("absent").to_owned(),
                observed: observed.unwrap_or_else(|| "absent".to_owned()),
            });
        }
        let pointer_name = format!("{project_ref}_postrust.current");
        atomic_write_confined(
            &self.tenant_dir,
            Path::new(""),
            &pointer_name,
            format!("{next_target}\n").as_bytes(),
            0o440,
        )?;
        Ok(())
    }
}

#[derive(Debug, Clone)]
pub struct SnapshotFileStore {
    state_dir: PathBuf,
}

impl SnapshotFileStore {
    pub fn new(state_dir: impl Into<PathBuf>) -> Self {
        Self {
            state_dir: state_dir.into(),
        }
    }

    pub fn snapshot_path(&self) -> PathBuf {
        self.state_dir.join(DATA_PLANE_SNAPSHOT_FILE)
    }

    pub fn publish_signed(
        &self,
        snapshot: &mut DataPlaneSnapshot,
        signing_key: &[u8],
    ) -> Result<PathBuf, FsAuthorityError> {
        snapshot.sign(signing_key)?;
        let mut encoded = serde_json::to_vec_pretty(snapshot).map_err(|err| {
            FsAuthorityError::DigestMismatch(format!("snapshot serialize failed: {err}"))
        })?;
        encoded.push(b'\n');
        atomic_write_confined(
            &self.state_dir,
            Path::new(""),
            DATA_PLANE_SNAPSHOT_FILE,
            &encoded,
            0o640,
        )
    }

    pub fn load_verified(
        &self,
        signing_key: &[u8],
    ) -> Result<Option<DataPlaneSnapshot>, FsAuthorityError> {
        let Some(bytes) =
            read_confined_regular(&self.state_dir, Path::new(""), DATA_PLANE_SNAPSHOT_FILE)?
        else {
            return Ok(None);
        };
        let snapshot: DataPlaneSnapshot = serde_json::from_slice(&bytes).map_err(|err| {
            FsAuthorityError::DigestMismatch(format!("snapshot JSON parse failed: {err}"))
        })?;
        snapshot.verify(signing_key)?;
        Ok(Some(snapshot))
    }

    pub fn state_dir(&self) -> &Path {
        &self.state_dir
    }
}
