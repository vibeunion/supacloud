use crate::safe_fs::{
    atomic_remove_confined, atomic_write_confined, read_confined_regular, validate_safe_segment,
    FsAuthorityError,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use supacloud_contracts::{
    is_lower_hex_len, is_operational_project_ref, is_uuid_v4, stable_sha256, DataPlaneSnapshot,
};

pub const PROJECT_FUNCTION_RELEASE_FILE: &str = ".project-release.json";
pub const PROJECT_FUNCTION_RELEASE_SCHEMA: &str = "supacloud.project-function-release.v1";
const EDGE_FUNCTION_ACTIVATION_SCHEMA: &str = "supacloud.edge-function-activation.v1";
const EDGE_FUNCTION_ACTIVATION_FIELD: &str = "_supacloud_activation";
const FUNCTION_VERSION_METADATA_FILE: &str = ".supacloud-version.json";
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
        let document: Value = serde_json::from_slice(&bytes).map_err(|err| {
            FsAuthorityError::DigestMismatch(format!(
                "corrupt .project-release.json for '{project_ref}': {err}"
            ))
        })?;
        parse_release_document(document, project_ref).map(Some)
    }

    fn read_member_config(&self, project_ref: &str, slug: &str, version: &str) -> Option<Value> {
        validate_safe_segment(slug, "slug").ok()?;
        validate_safe_segment(version, "version").ok()?;
        let rel_dir = Path::new(project_ref)
            .join(".versions")
            .join(slug)
            .join(version);
        let bytes = read_confined_regular(
            &self.functions_root,
            &rel_dir,
            FUNCTION_VERSION_METADATA_FILE,
        )
        .ok()??;
        let metadata: Value = serde_json::from_slice(&bytes).ok()?;
        (metadata.is_object() && metadata.get("version").and_then(Value::as_str) == Some(version))
            .then_some(metadata)
    }

    fn existing_member_entries(&self, project_ref: &str) -> BTreeMap<String, ExistingMemberEntry> {
        let Ok(Some(bytes)) = read_confined_regular(
            &self.functions_root,
            Path::new(project_ref),
            PROJECT_FUNCTION_RELEASE_FILE,
        ) else {
            return BTreeMap::new();
        };
        let Ok(document) = serde_json::from_slice::<Value>(&bytes) else {
            return BTreeMap::new();
        };
        document
            .get("members")
            .and_then(Value::as_object)
            .map(|members| {
                members
                    .iter()
                    .filter_map(|(slug, candidate)| {
                        let member = candidate.as_object()?;
                        let config = member
                            .get("config")
                            .filter(|config| config.is_object())
                            .cloned();
                        let version = member
                            .get("version")
                            .and_then(Value::as_str)
                            .or_else(|| {
                                config
                                    .as_ref()
                                    .and_then(|config| config.get("version"))
                                    .and_then(Value::as_str)
                            })
                            .map(str::to_owned);
                        let authority = member.get("authority").and_then(Value::as_object).cloned();
                        Some((
                            slug.clone(),
                            ExistingMemberEntry {
                                version,
                                config,
                                authority,
                            },
                        ))
                    })
                    .collect()
            })
            .unwrap_or_default()
    }

    fn serialize_release(
        &self,
        snapshot: &StoredFunctionReleaseAuthority,
    ) -> Result<Vec<u8>, FsAuthorityError> {
        validate_safe_segment(&snapshot.project_ref, "project_ref")?;
        let activation_generation = snapshot.activation_generation.max(1);
        let existing_members = self.existing_member_entries(&snapshot.project_ref);
        let mut members = Map::new();
        for (slug, member) in &snapshot.members {
            if member.slug != *slug {
                return Err(FsAuthorityError::DigestMismatch(format!(
                    "function release member key '{slug}' does not match slug '{}'",
                    member.slug
                )));
            }
            let existing = existing_members.get(slug);
            let metadata_config =
                self.read_member_config(&snapshot.project_ref, slug, &member.version);
            let mut config = match metadata_config {
                Some(config) => config,
                None => match existing.and_then(|entry| entry.config.clone()) {
                    Some(config) => {
                        let same_version = existing.and_then(|entry| entry.version.as_deref())
                            == Some(member.version.as_str());
                        let minimal_config = config.as_object().is_some_and(|object| {
                            object.len() == 1 && object.contains_key("version")
                        });
                        if same_version || minimal_config {
                            config
                        } else {
                            return Err(FsAuthorityError::DigestMismatch(format!(
                                "missing .supacloud-version.json metadata for function '{slug}' version '{}'",
                                member.version
                            )));
                        }
                    }
                    None => json!({ "version": member.version.clone() }),
                },
            };
            if let Some(object) = config.as_object_mut() {
                if object.get("version").and_then(Value::as_str) != Some(member.version.as_str()) {
                    object.insert("version".to_owned(), Value::String(member.version.clone()));
                }
            }
            let existing_authority = existing.and_then(|entry| entry.authority.as_ref());
            let (member_generation, member_previous_activation_id) = match existing_authority {
                Some(authority)
                    if authority.get("activation_id").and_then(Value::as_str)
                        == Some(member.activation_id.as_str())
                        && authority.get("artifact_sha256").and_then(Value::as_str)
                            == Some(member.artifact_sha256.as_str()) =>
                {
                    (
                        authority
                            .get("activation_generation")
                            .and_then(Value::as_u64)
                            .unwrap_or(activation_generation)
                            .max(1),
                        authority
                            .get("previous_activation_id")
                            .cloned()
                            .unwrap_or(Value::Null),
                    )
                }
                Some(authority) => {
                    let previous_generation = authority
                        .get("activation_generation")
                        .and_then(Value::as_u64)
                        .unwrap_or(0);
                    let previous_id = authority
                        .get("activation_id")
                        .and_then(Value::as_str)
                        .filter(|id| !id.is_empty() && *id != member.activation_id);
                    (
                        previous_generation.saturating_add(1).max(1),
                        previous_id
                            .map(|id| Value::String(id.to_owned()))
                            .unwrap_or(Value::Null),
                    )
                }
                None => (activation_generation, Value::Null),
            };
            let member_authority = json!({
                "schema": EDGE_FUNCTION_ACTIVATION_SCHEMA,
                "activation_id": member.activation_id.clone(),
                "activation_generation": member_generation,
                "previous_activation_id": member_previous_activation_id,
                "target_state": "active",
                "artifact_sha256": member.artifact_sha256.clone(),
            });
            members.insert(
                slug.clone(),
                json!({
                    "slug": member.slug.clone(),
                    "version": member.version.clone(),
                    "activation_id": member.activation_id.clone(),
                    "artifact_sha256": member.artifact_sha256.clone(),
                    "config": config,
                    "authority": member_authority,
                }),
            );
        }
        let previous_release_id = snapshot
            .previous_release_id
            .clone()
            .map(Value::String)
            .unwrap_or(Value::Null);
        let mut release = Map::new();
        release.insert("schema".to_owned(), Value::String(snapshot.schema.clone()));
        release.insert(
            "project_ref".to_owned(),
            Value::String(snapshot.project_ref.clone()),
        );
        release.insert(
            "mutation_id".to_owned(),
            Value::String(snapshot.mutation_id.clone()),
        );
        release.insert(
            "previous_release_id".to_owned(),
            previous_release_id.clone(),
        );
        release.insert(
            "activation_generation".to_owned(),
            Value::from(activation_generation),
        );
        release.insert(
            "request_fingerprint".to_owned(),
            Value::String(snapshot.request_fingerprint.clone()),
        );
        release.insert(
            "manifest_sha256".to_owned(),
            Value::String(snapshot.manifest_sha256.clone()),
        );
        release.insert("members".to_owned(), Value::Object(members));
        let mut document = Value::Object(release);
        let artifact_sha256 = stable_sha256(&document)?;
        document.as_object_mut().unwrap().insert(
            EDGE_FUNCTION_ACTIVATION_FIELD.to_owned(),
            json!({
                "schema": EDGE_FUNCTION_ACTIVATION_SCHEMA,
                "activation_id": snapshot.mutation_id.clone(),
                "activation_generation": activation_generation,
                "previous_activation_id": previous_release_id,
                "target_state": "active",
                "artifact_sha256": artifact_sha256,
            }),
        );
        let mut encoded = serde_json::to_vec_pretty(&document).map_err(|err| {
            FsAuthorityError::DigestMismatch(format!("release serialize failed: {err}"))
        })?;
        encoded.push(b'\n');
        Ok(encoded)
    }

    pub fn write_generation(
        &self,
        snapshot: &StoredFunctionReleaseAuthority,
    ) -> Result<PathBuf, FsAuthorityError> {
        validate_safe_segment(&snapshot.project_ref, "project_ref")?;
        let rel_gen = Path::new(&snapshot.project_ref).join(".generations");
        let filename = format!("{}.json", snapshot.mutation_id);
        let encoded = self.serialize_release(snapshot)?;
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
        let encoded = self.serialize_release(next)?;
        atomic_write_confined(
            &self.functions_root,
            Path::new(&next.project_ref),
            PROJECT_FUNCTION_RELEASE_FILE,
            &encoded,
            0o640,
        )
    }
}

#[derive(Debug, Clone, Default)]
struct ExistingMemberEntry {
    version: Option<String>,
    config: Option<Value>,
    authority: Option<Map<String, Value>>,
}

fn release_string(
    object: &serde_json::Map<String, Value>,
    field: &str,
    context: &str,
) -> Result<String, FsAuthorityError> {
    object
        .get(field)
        .and_then(Value::as_str)
        .map(str::to_owned)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| {
            FsAuthorityError::DigestMismatch(format!("{context} is missing required '{field}'"))
        })
}

fn parse_release_document(
    document: Value,
    expected_project_ref: &str,
) -> Result<StoredFunctionReleaseAuthority, FsAuthorityError> {
    let object = document.as_object().ok_or_else(|| {
        FsAuthorityError::DigestMismatch("project release document must be an object".to_owned())
    })?;
    let schema = release_string(object, "schema", "project release")?;
    let project_ref = release_string(object, "project_ref", "project release")?;
    if schema != PROJECT_FUNCTION_RELEASE_SCHEMA || project_ref != expected_project_ref {
        return Err(FsAuthorityError::DigestMismatch(format!(
            "function release authority identity mismatch for '{expected_project_ref}'"
        )));
    }
    let mutation_id = release_string(object, "mutation_id", "project release")?;
    let request_fingerprint = release_string(object, "request_fingerprint", "project release")?;
    let authority = match object.get(EDGE_FUNCTION_ACTIVATION_FIELD) {
        Some(Value::Object(authority)) => Some(authority),
        Some(_) => {
            return Err(FsAuthorityError::DigestMismatch(
                "project release activation authority must be an object".to_owned(),
            ))
        }
        None => None,
    };
    if let Some(authority) = authority {
        validate_activation_authority_shape(authority, "project release")?;
        if authority.get("schema").and_then(Value::as_str) != Some(EDGE_FUNCTION_ACTIVATION_SCHEMA)
        {
            return Err(FsAuthorityError::DigestMismatch(
                "project release activation schema is invalid".to_owned(),
            ));
        }
        if authority.get("activation_id").and_then(Value::as_str) != Some(mutation_id.as_str()) {
            return Err(FsAuthorityError::DigestMismatch(
                "project release activation id does not match mutation_id".to_owned(),
            ));
        }
        if authority.get("target_state").and_then(Value::as_str) != Some("active") {
            return Err(FsAuthorityError::DigestMismatch(
                "project release activation target_state must be active".to_owned(),
            ));
        }
        let expected = authority
            .get("artifact_sha256")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| {
                FsAuthorityError::DigestMismatch(
                    "project release activation artifact_sha256 is missing".to_owned(),
                )
            })?;
        let mut release = document.clone();
        if let Some(release_object) = release.as_object_mut() {
            release_object.remove(EDGE_FUNCTION_ACTIVATION_FIELD);
        }
        if stable_sha256(&release)? != expected {
            return Err(FsAuthorityError::DigestMismatch(format!(
                "project release artifact digest mismatch for '{expected_project_ref}'"
            )));
        }
        if let Some(top_generation) = object.get("activation_generation").and_then(Value::as_u64) {
            if authority
                .get("activation_generation")
                .and_then(Value::as_u64)
                != Some(top_generation)
            {
                return Err(FsAuthorityError::DigestMismatch(
                    "project release activation generation mismatch".to_owned(),
                ));
            }
        }
        if let Some(top_previous) = object.get("previous_release_id").and_then(Value::as_str) {
            if authority
                .get("previous_activation_id")
                .and_then(Value::as_str)
                != Some(top_previous)
            {
                return Err(FsAuthorityError::DigestMismatch(
                    "project release previous activation id mismatch".to_owned(),
                ));
            }
        }
    }
    let member_values = object
        .get("members")
        .and_then(Value::as_object)
        .ok_or_else(|| {
            FsAuthorityError::DigestMismatch("project release members must be an object".to_owned())
        })?;
    let mut members = BTreeMap::new();
    for (slug, candidate) in member_values {
        let member = candidate.as_object().ok_or_else(|| {
            FsAuthorityError::DigestMismatch(format!(
                "project release member '{slug}' must be an object"
            ))
        })?;
        if let Some(flat_slug) = member.get("slug").and_then(Value::as_str) {
            if flat_slug != slug {
                return Err(FsAuthorityError::DigestMismatch(format!(
                    "project release member '{slug}' has mismatched slug '{flat_slug}'"
                )));
            }
        }
        let config = match member.get("config") {
            Some(Value::Object(config)) => Some(config),
            Some(_) => {
                return Err(FsAuthorityError::DigestMismatch(format!(
                    "project release member '{slug}' config must be an object"
                )))
            }
            None => None,
        };
        let member_authority = match member.get("authority") {
            Some(Value::Object(authority)) => Some(authority),
            Some(_) => {
                return Err(FsAuthorityError::DigestMismatch(format!(
                    "project release member '{slug}' authority must be an object"
                )))
            }
            None => None,
        };
        let version = member
            .get("version")
            .and_then(Value::as_str)
            .or_else(|| {
                config
                    .and_then(|config| config.get("version"))
                    .and_then(Value::as_str)
            })
            .filter(|value| !value.is_empty())
            .ok_or_else(|| {
                FsAuthorityError::DigestMismatch(format!(
                    "project release member '{slug}' is missing version"
                ))
            })?
            .to_owned();
        let activation_id = member
            .get("activation_id")
            .and_then(Value::as_str)
            .or_else(|| {
                member_authority
                    .and_then(|authority| authority.get("activation_id"))
                    .and_then(Value::as_str)
            })
            .filter(|value| !value.is_empty())
            .ok_or_else(|| {
                FsAuthorityError::DigestMismatch(format!(
                    "project release member '{slug}' is missing activation_id"
                ))
            })?
            .to_owned();
        let artifact_sha256 = member
            .get("artifact_sha256")
            .and_then(Value::as_str)
            .or_else(|| {
                member_authority
                    .and_then(|authority| authority.get("artifact_sha256"))
                    .and_then(Value::as_str)
            })
            .filter(|value| !value.is_empty())
            .ok_or_else(|| {
                FsAuthorityError::DigestMismatch(format!(
                    "project release member '{slug}' is missing artifact_sha256"
                ))
            })?
            .to_owned();
        if let Some(member_authority) = member_authority {
            validate_activation_authority_shape(
                member_authority,
                &format!("project release member '{slug}'"),
            )?;
            if member_authority.get("schema").and_then(Value::as_str)
                != Some(EDGE_FUNCTION_ACTIVATION_SCHEMA)
                || member_authority.get("target_state").and_then(Value::as_str) != Some("active")
            {
                return Err(FsAuthorityError::DigestMismatch(format!(
                    "project release member '{slug}' activation authority is invalid"
                )));
            }
            if let Some(authority_id) = member_authority
                .get("activation_id")
                .and_then(Value::as_str)
            {
                if authority_id != activation_id {
                    return Err(FsAuthorityError::DigestMismatch(format!(
                        "project release member '{slug}' activation id mismatch"
                    )));
                }
            }
            let authority_sha = member_authority
                .get("artifact_sha256")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    FsAuthorityError::DigestMismatch(format!(
                        "project release member '{slug}' artifact digest is missing"
                    ))
                })?;
            if authority_sha != artifact_sha256 {
                return Err(FsAuthorityError::DigestMismatch(format!(
                    "project release member '{slug}' artifact digest mismatch"
                )));
            }
        }
        members.insert(
            slug.clone(),
            StoredFunctionMemberEntry {
                slug: slug.clone(),
                version,
                activation_id,
                artifact_sha256,
            },
        );
    }
    let activation_generation = object
        .get("activation_generation")
        .and_then(Value::as_u64)
        .or_else(|| {
            authority
                .and_then(|authority| authority.get("activation_generation"))
                .and_then(Value::as_u64)
        })
        .unwrap_or(1);
    let previous_release_id = object
        .get("previous_release_id")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .or_else(|| {
            authority
                .and_then(|authority| authority.get("previous_activation_id"))
                .and_then(Value::as_str)
                .map(str::to_owned)
        });
    let manifest_sha256 = match object.get("manifest_sha256").and_then(Value::as_str) {
        Some(value) if !value.is_empty() => value.to_owned(),
        _ => {
            let members_value = serde_json::to_value(&members).map_err(|err| {
                FsAuthorityError::DigestMismatch(format!("members serialize failed: {err}"))
            })?;
            stable_sha256(&members_value)?
        }
    };
    Ok(StoredFunctionReleaseAuthority {
        schema,
        project_ref,
        mutation_id,
        previous_release_id,
        activation_generation,
        request_fingerprint,
        manifest_sha256,
        members,
    })
}

// Mirrors packages/edge-runtime/src/shared/edge-function-activation-manifest.ts:
// the activation authority has exactly six keys and generation >= 1.
fn validate_activation_authority_shape(
    authority: &Map<String, Value>,
    context: &str,
) -> Result<(), FsAuthorityError> {
    const KEYS: [&str; 6] = [
        "schema",
        "activation_id",
        "activation_generation",
        "previous_activation_id",
        "target_state",
        "artifact_sha256",
    ];
    if authority.len() != KEYS.len() || KEYS.iter().any(|key| !authority.contains_key(*key)) {
        return Err(FsAuthorityError::DigestMismatch(format!(
            "{context} activation authority has an invalid shape"
        )));
    }
    if !authority
        .get("activation_generation")
        .and_then(Value::as_u64)
        .is_some_and(|generation| generation >= 1)
    {
        return Err(FsAuthorityError::DigestMismatch(format!(
            "{context} activation generation is invalid"
        )));
    }
    let previous = authority.get("previous_activation_id");
    if !previous.is_some_and(|value| value.is_null() || value.is_string()) {
        return Err(FsAuthorityError::DigestMismatch(format!(
            "{context} previous activation id is invalid"
        )));
    }
    Ok(())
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
