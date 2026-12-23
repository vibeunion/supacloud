//! Project state directory, deterministic secrets, JWT minting, Vibecoding Agent handoff
//! contract (strictly omitting `service_role`), and loopback control discovery.

use jsonwebtoken::{decode, encode, Algorithm, DecodingKey, EncodingKey, Header, Validation};
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};

#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;

pub const DEFAULT_STANDALONE_PORT: u16 = 54321;

#[derive(Debug, Clone)]
pub struct ProjectPaths {
    pub project_dir: PathBuf,
    pub state_dir: PathBuf,
    pub data_dir: PathBuf,
    pub storage_dir: PathBuf,
    pub functions_dir: PathBuf,
    pub migrations_dir: PathBuf,
    pub secrets_file: PathBuf,
    pub control_file: PathBuf,
    pub runtime_file: PathBuf,
    pub checkpoints_dir: PathBuf,
    pub cache_dir: PathBuf,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProjectSecrets {
    pub project_ref: String,
    pub jwt_secret: String,
    pub control_token: String,
}

/// Exact Vibecoding Agent Contract JSON handoff (`url`, `anon_key`, `next`).
/// Never carries `service_role`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AgentHandoffJson {
    pub url: String,
    pub anon_key: String,
    pub next: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LoopbackControlState {
    pub pid: u32,
    pub url: String,
    pub rpc_url: String,
    pub control_token: String,
    pub database_url: String,
    pub project_ref: String,
}

fn random_hex(num_bytes: usize) -> Result<String, String> {
    let rng = SystemRandom::new();
    let mut buf = vec![0u8; num_bytes];
    rng.fill(&mut buf)
        .map_err(|_| "cryptographic RNG unavailable".to_owned())?;
    Ok(hex::encode(buf))
}

pub fn resolve_project_paths(
    project_dir: &Path,
    explicit_state_dir: Option<&Path>,
    explicit_data_dir: Option<&Path>,
    explicit_storage_dir: Option<&Path>,
) -> ProjectPaths {
    let abs_project = fs::canonicalize(project_dir).unwrap_or_else(|_| project_dir.to_path_buf());
    let state_dir = match explicit_state_dir {
        Some(d) => d.to_path_buf(),
        None => {
            let modern = abs_project.join(".supacloud");
            let legacy = abs_project.join(".supacloud-lite");
            if modern.exists() || !legacy.exists() {
                modern
            } else {
                legacy
            }
        }
    };
    let data_dir = explicit_data_dir
        .map(Path::to_path_buf)
        .unwrap_or_else(|| state_dir.join("pgdata"));
    let storage_dir = explicit_storage_dir
        .map(Path::to_path_buf)
        .unwrap_or_else(|| state_dir.join("storage"));
    let supa_fns = abs_project.join("supabase").join("functions");
    let root_fns = abs_project.join("functions");
    let functions_dir = if supa_fns.is_dir() || !root_fns.is_dir() {
        supa_fns
    } else {
        root_fns
    };
    let supa_migs = abs_project.join("supabase").join("migrations");
    let root_migs = abs_project.join("migrations");
    let migrations_dir = if supa_migs.is_dir() || !root_migs.is_dir() {
        supa_migs
    } else {
        root_migs
    };
    let cache_dir = std::env::var("SUPACLOUD_CACHE_DIR")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var("HOME")
                .ok()
                .map(|h| PathBuf::from(h).join(".cache").join("supacloud"))
        })
        .unwrap_or_else(|| state_dir.join("cache"));

    ProjectPaths {
        project_dir: abs_project,
        secrets_file: state_dir.join("secrets.json"),
        control_file: state_dir.join("control.json"),
        runtime_file: state_dir.join("runtime.json"),
        checkpoints_dir: state_dir.join("checkpoints"),
        state_dir,
        data_dir,
        storage_dir,
        functions_dir,
        migrations_dir,
        cache_dir,
    }
}

pub fn ensure_project_secrets(paths: &ProjectPaths) -> Result<ProjectSecrets, String> {
    fs::create_dir_all(&paths.state_dir).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        let _ = fs::set_permissions(&paths.state_dir, fs::Permissions::from_mode(0o700));
    }
    if paths.secrets_file.is_file() {
        let raw = fs::read_to_string(&paths.secrets_file).map_err(|e| e.to_string())?;
        if let Ok(parsed) = serde_json::from_str::<ProjectSecrets>(&raw) {
            if parsed.jwt_secret.len() >= 32 && !parsed.control_token.is_empty() {
                return Ok(parsed);
            }
        }
        // Compatibility with legacy secrets.json layout (`jwtSecret` camelCase).
        if let Ok(val) = serde_json::from_str::<Value>(&raw) {
            if let Some(jwt) = val
                .get("jwt_secret")
                .or_else(|| val.get("jwtSecret"))
                .and_then(Value::as_str)
                .filter(|s| s.len() >= 32)
            {
                let secrets = ProjectSecrets {
                    project_ref: val
                        .get("project_ref")
                        .or_else(|| val.get("projectRef"))
                        .and_then(Value::as_str)
                        .unwrap_or("local")
                        .to_owned(),
                    jwt_secret: jwt.to_owned(),
                    control_token: val
                        .get("control_token")
                        .or_else(|| val.get("controlToken"))
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned)
                        .unwrap_or(random_hex(24)?),
                };
                write_private_json(&paths.secrets_file, &secrets)?;
                return Ok(secrets);
            }
        }
    }

    let secrets = ProjectSecrets {
        project_ref: "local".to_owned(),
        jwt_secret: random_hex(32)?,
        control_token: random_hex(24)?,
    };
    write_private_json(&paths.secrets_file, &secrets)?;
    Ok(secrets)
}

pub fn write_private_json<T: Serialize>(path: &Path, value: &T) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let bytes = serde_json::to_vec_pretty(value).map_err(|e| e.to_string())?;
    fs::write(path, bytes).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        fs::set_permissions(path, fs::Permissions::from_mode(0o600)).map_err(|e| e.to_string())?;
    }
    Ok(())
}

pub fn mint_role_jwt(jwt_secret: &str, role: &str, exp_unix: u64) -> Result<String, String> {
    let claims = json!({
        "iss": "supacloud",
        "role": role,
        "iat": 1_700_000_000_u64,
        "exp": exp_unix,
    });
    let key = EncodingKey::from_secret(jwt_secret.as_bytes()).map_err(|e| e.to_string())?;
    encode(&Header::new(Algorithm::HS256), &claims, &key)
        .map_err(|e| format!("failed to mint {role} JWT: {e}"))
}

pub fn mint_user_jwt(
    jwt_secret: &str,
    user_id: &str,
    email: &str,
    exp_unix: u64,
    app_metadata: Value,
    user_metadata: Value,
) -> Result<String, String> {
    let now_secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(1_700_000_000);
    let claims = json!({
        "iss": "supacloud",
        "aud": "authenticated",
        "role": "authenticated",
        "sub": user_id,
        "email": email,
        "app_metadata": app_metadata,
        "user_metadata": user_metadata,
        "iat": now_secs,
        "exp": exp_unix,
    });
    let key = EncodingKey::from_secret(jwt_secret.as_bytes()).map_err(|e| e.to_string())?;
    encode(&Header::new(Algorithm::HS256), &claims, &key)
        .map_err(|e| format!("failed to mint user JWT: {e}"))
}

pub fn mint_project_keys(secrets: &ProjectSecrets) -> Result<(String, String), String> {
    // Deterministic 10-year local API keys derived from project secrets so keys survive restarts.
    let exp = 2_050_000_000_u64;
    let anon = mint_role_jwt(&secrets.jwt_secret, "anon", exp)?;
    let service = mint_role_jwt(&secrets.jwt_secret, "service_role", exp)?;
    Ok((anon, service))
}

pub fn verify_project_jwt(raw_token: &str, jwt_secret: &str) -> Result<Value, String> {
    let mut validation = Validation::new(Algorithm::HS256);
    validation.validate_exp = true;
    validation.validate_aud = false;
    let key = DecodingKey::from_secret(jwt_secret.as_bytes()).map_err(|e| e.to_string())?;
    let decoded = decode::<Value>(raw_token, &key, &validation)
        .map_err(|e| format!("JWT verification failed: {e}"))?;
    Ok(decoded.claims)
}

pub fn build_agent_handoff(
    api_url: &str,
    anon_key: &str,
    project_dir_arg: &str,
    module_file: Option<&str>,
) -> AgentHandoffJson {
    let mod_path = module_file.unwrap_or("supabase/db/modules.ts");
    AgentHandoffJson {
        url: api_url.trim_end_matches('/').to_owned(),
        anon_key: anon_key.to_owned(),
        next: vec![
            format!("supacloud migrate --project-dir {project_dir_arg}"),
            format!("supacloud complete --project-dir {project_dir_arg} --module-file {mod_path}"),
        ],
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn agent_handoff_never_contains_service_role_and_keys_are_deterministic() {
        let tmp = tempfile::tempdir().unwrap();
        let paths = resolve_project_paths(tmp.path(), None, None, None);
        let s1 = ensure_project_secrets(&paths).unwrap();
        let s2 = ensure_project_secrets(&paths).unwrap();
        assert_eq!(s1.jwt_secret, s2.jwt_secret);

        let (anon1, svc1) = mint_project_keys(&s1).unwrap();
        let (anon2, _) = mint_project_keys(&s2).unwrap();
        assert_eq!(anon1, anon2);
        assert_ne!(anon1, svc1);

        let handoff = build_agent_handoff("http://127.0.0.1:54321", &anon1, ".", None);
        let serialized = serde_json::to_string(&handoff).unwrap();
        assert!(!serialized.contains(&svc1));
        assert!(!serialized.contains("service_role"));

        let claims = verify_project_jwt(&anon1, &s1.jwt_secret).unwrap();
        assert_eq!(claims["role"], "anon");
    }
}
