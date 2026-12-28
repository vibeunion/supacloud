//! Filesystem discovery, `.project-release.json` resolution, activation fence metadata,
//! and sanitized tenant env loading for `:9005` Edge Supervisor.

use crate::egress_policy::EdgeProjectEgressPolicy;
use crate::host_plane::sanitize_tenant_env_vars;
use crate::jwt_verifier::EdgeProjectAuthSecrets;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use supacloud_fs_authority::authority::FunctionAuthorityStore;
use supacloud_fs_authority::tenant_env::read_tenant_env;

#[derive(Debug, Clone)]
pub struct ResolvedDiskFunction {
    pub project_ref: String,
    pub slug: String,
    pub project_root: PathBuf,
    pub entrypoint_path: PathBuf,
    pub expected_sha256: String,
    pub version: Option<String>,
    pub verify_jwt: bool,
    pub compat_epoch: u32,
    pub egress_policy: EdgeProjectEgressPolicy,
    pub auth_secrets: EdgeProjectAuthSecrets,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ActivationFenceState {
    pub state: String,
    pub activation_id: Option<String>,
    pub version: Option<String>,
    pub updated_at_ms: u64,
    pub expires_at_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EnvObservation {
    pub env: BTreeMap<String, String>,
    pub observed_env_keys: Vec<String>,
    pub env_digest: String,
    pub last_loaded_at_ms: u64,
    pub module_epoch: u64,
}

pub fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

pub fn is_safe_segment(seg: &str) -> bool {
    !seg.is_empty()
        && seg != "."
        && seg != ".."
        && !seg.contains('/')
        && !seg.contains('\\')
        && !seg.contains('\0')
        && seg
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

pub fn default_tenants_dir() -> PathBuf {
    std::env::var("SUPACLOUD_TENANTS_DIR")
        .or_else(|_| std::env::var("TENANTS_DIR"))
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("/etc/supabase/tenants"))
}

pub fn read_function_config(functions_root: &Path, project_ref: &str, slug: &str) -> Option<Value> {
    if !is_safe_segment(project_ref) || !is_safe_segment(slug) {
        return None;
    }
    let path = functions_root
        .join(project_ref)
        .join(format!("{slug}.config.json"));
    let raw = fs::read(&path).ok()?;
    serde_json::from_slice(&raw).ok()
}

pub fn is_activation_fenced(
    functions_root: &Path,
    project_ref: &str,
    slug: &str,
    in_memory: Option<&ActivationFenceState>,
) -> bool {
    let now = now_unix_ms();
    if let Some(fence) = in_memory {
        if fence.state == "activating" && fence.expires_at_ms > now {
            return true;
        }
    }
    if let Some(cfg) = read_function_config(functions_root, project_ref, slug) {
        if let Some(act) = cfg.get("_supacloud_activation").and_then(Value::as_object) {
            let state = act.get("state").and_then(Value::as_str).unwrap_or("");
            let expires_at = act
                .get("expires_at_ms")
                .or_else(|| act.get("expiresAtMs"))
                .and_then(Value::as_u64)
                .unwrap_or(0);
            if state == "activating" && expires_at > now {
                return true;
            }
        }
    }
    false
}

pub fn persist_activation_fence(
    functions_root: &Path,
    project_ref: &str,
    slug: &str,
    fence: Option<&ActivationFenceState>,
) {
    if !is_safe_segment(project_ref) || !is_safe_segment(slug) {
        return;
    }
    let project_dir = functions_root.join(project_ref);
    if !project_dir.is_dir() {
        return;
    }
    let cfg_path = project_dir.join(format!("{slug}.config.json"));
    let mut obj = fs::read(&cfg_path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default();
    match fence {
        Some(f) => {
            obj.insert(
                "_supacloud_activation".to_owned(),
                json!({
                    "state": f.state,
                    "activation_id": f.activation_id,
                    "version": f.version,
                    "updated_at_ms": f.updated_at_ms,
                    "expires_at_ms": f.expires_at_ms,
                }),
            );
        }
        None => {
            obj.remove("_supacloud_activation");
        }
    }
    if let Ok(bytes) = serde_json::to_vec_pretty(&Value::Object(obj)) {
        let tmp = project_dir.join(format!(".{slug}.config.json.tmp"));
        if fs::write(&tmp, bytes).is_ok() {
            let _ = fs::rename(&tmp, &cfg_path);
        }
    }
}

pub fn project_release_slugs(
    functions_root: &Path,
    project_ref: &str,
) -> (Option<String>, Vec<String>) {
    if !is_safe_segment(project_ref) {
        return (None, Vec::new());
    }
    let store = FunctionAuthorityStore::new(functions_root);
    if let Ok(Some(active)) = store.read_active(project_ref) {
        let slugs = active.members.keys().cloned().collect();
        return (Some(active.mutation_id), slugs);
    }
    let release_path = functions_root
        .join(project_ref)
        .join(".project-release.json");
    let Ok(bytes) = fs::read(release_path) else {
        return (None, Vec::new());
    };
    let Ok(doc) = serde_json::from_slice::<Value>(&bytes) else {
        return (None, Vec::new());
    };
    let release_id = doc
        .get("mutation_id")
        .or_else(|| doc.get("release_id"))
        .and_then(Value::as_str)
        .map(str::to_owned);
    let mut slugs = Vec::new();
    for field in ["members", "functions"] {
        if let Some(map) = doc.get(field).and_then(Value::as_object) {
            slugs.extend(map.keys().cloned());
            break;
        }
    }
    slugs.sort();
    (release_id, slugs)
}

pub fn resolve_function_from_disk(
    functions_root: &Path,
    project_ref: &str,
    slug: &str,
    requested_version: Option<&str>,
    tenant_env: &BTreeMap<String, String>,
) -> Result<Option<ResolvedDiskFunction>, String> {
    if !is_safe_segment(project_ref) || !is_safe_segment(slug) {
        return Err("invalid project_ref or function slug".to_owned());
    }
    let project_root = functions_root.join(project_ref);
    if !project_root.is_dir() {
        return Ok(None);
    }
    let cfg = read_function_config(functions_root, project_ref, slug);
    let verify_jwt = cfg
        .as_ref()
        .and_then(|c| c.get("verify_jwt"))
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let compat_epoch = cfg
        .as_ref()
        .and_then(|c| c.get("compat_epoch"))
        .and_then(Value::as_u64)
        .map(|v| v as u32)
        .unwrap_or(supacloud_contracts::CURRENT_EDGE_RUNTIME_COMPAT_EPOCH);
    let egress_policy = cfg
        .as_ref()
        .and_then(|c| c.get("egress_policy"))
        .and_then(|v| serde_json::from_value::<EdgeProjectEgressPolicy>(v.clone()).ok())
        .unwrap_or_default();

    let version = if let Some(req_ver) = requested_version.filter(|v| is_safe_segment(v)) {
        Some(req_ver.to_owned())
    } else {
        let store = FunctionAuthorityStore::new(functions_root);
        store
            .read_active(project_ref)
            .ok()
            .flatten()
            .and_then(|rel| rel.members.get(slug).map(|m| m.version.clone()))
            .or_else(|| {
                cfg.as_ref()
                    .and_then(|c| c.get("active_version").or_else(|| c.get("version")))
                    .and_then(Value::as_str)
                    .filter(|v| is_safe_segment(v))
                    .map(str::to_owned)
            })
    };

    let mut entrypoint: Option<PathBuf> = None;
    let mut declared_sha: Option<String> = None;

    if let Some(ref ver) = version {
        let ver_dir = project_root.join(".versions").join(slug).join(ver);
        if ver_dir.is_dir() {
            let meta_path = ver_dir.join(".supacloud-version.json");
            if let Ok(bytes) = fs::read(&meta_path) {
                if let Ok(meta) = serde_json::from_slice::<Value>(&bytes) {
                    declared_sha = meta
                        .get("artifact_sha256")
                        .or_else(|| meta.get("bundle_sha256"))
                        .and_then(Value::as_str)
                        .map(str::to_owned);
                    if let Some(ep) = meta.get("entrypoint").and_then(Value::as_str) {
                        let cand = ver_dir.join(ep);
                        if cand.is_file() {
                            entrypoint = Some(cand);
                        }
                    }
                }
            }
            if entrypoint.is_none() {
                for rel in [
                    "src/.supacloud-entry.js",
                    "src/index.js",
                    "index.js",
                    "index.mjs",
                    "index.ts",
                ] {
                    let cand = ver_dir.join(rel);
                    if cand.is_file() {
                        entrypoint = Some(cand);
                        break;
                    }
                }
            }
        }
    }

    if entrypoint.is_none() {
        for cand in [
            project_root.join(slug).join("index.ts"),
            project_root.join(slug).join("index.js"),
            project_root.join(slug).join("index.mjs"),
            project_root.join(format!("{slug}.ts")),
            project_root.join(format!("{slug}.js")),
            project_root.join(format!("{slug}.mjs")),
        ] {
            if cand.is_file() {
                entrypoint = Some(cand);
                break;
            }
        }
    }

    let Some(entry_path) = entrypoint else {
        return Ok(None);
    };
    let meta = fs::symlink_metadata(&entry_path).map_err(|e| e.to_string())?;
    if meta.file_type().is_symlink() || !meta.file_type().is_file() {
        return Err("function entrypoint must be a regular non-symlink file".to_owned());
    }
    let bytes = fs::read(&entry_path).map_err(|e| e.to_string())?;
    let actual_sha = hex::encode(Sha256::digest(&bytes));
    let expected_sha256 = declared_sha.unwrap_or_else(|| actual_sha.clone());
    if !actual_sha.eq_ignore_ascii_case(&expected_sha256) {
        return Err(format!(
            "function bundle SHA-256 mismatch (expected {expected_sha256}, got {actual_sha})"
        ));
    }

    let auth_secrets = EdgeProjectAuthSecrets {
        project_ref: project_ref.to_owned(),
        anon_key: tenant_env
            .get("ANON_KEY")
            .or_else(|| tenant_env.get("SUPABASE_ANON_KEY"))
            .cloned(),
        service_role_key: tenant_env
            .get("SERVICE_ROLE_KEY")
            .or_else(|| tenant_env.get("SUPABASE_SERVICE_ROLE_KEY"))
            .cloned(),
        jwt_secret: tenant_env
            .get("JWT_SECRET")
            .or_else(|| tenant_env.get("GOTRUE_JWT_SECRET"))
            .cloned(),
        required_issuer: tenant_env.get("GOTRUE_JWT_ISS").cloned(),
    };

    Ok(Some(ResolvedDiskFunction {
        project_ref: project_ref.to_owned(),
        slug: slug.to_owned(),
        project_root,
        entrypoint_path: entry_path,
        expected_sha256,
        version,
        verify_jwt,
        compat_epoch,
        egress_policy,
        auth_secrets,
    }))
}

pub fn load_tenant_env_observation(
    tenants_dir: &Path,
    project_ref: &str,
    module_epoch: u64,
) -> EnvObservation {
    let raw = read_tenant_env(tenants_dir, project_ref).unwrap_or_default();
    let sanitized = sanitize_tenant_env_vars(&raw).unwrap_or_default();
    let mut keys: Vec<String> = sanitized.keys().cloned().collect();
    keys.sort();
    let mut hasher = Sha256::new();
    for k in &keys {
        hasher.update(k.as_bytes());
        hasher.update(b"=");
        if let Some(v) = sanitized.get(k) {
            hasher.update(v.as_bytes());
        }
        hasher.update(b"\n");
    }
    EnvObservation {
        env: sanitized,
        observed_env_keys: keys,
        env_digest: hex::encode(hasher.finalize()),
        last_loaded_at_ms: now_unix_ms(),
        module_epoch,
    }
}
