//! Project state directory, deterministic secrets, JWT & `sb_*` opaque API key minting,
//! unified credential resolution, Vibecoding Agent handoff contract (strictly omitting
//! `service_role` / `sb_secret_*`), and loopback control discovery.

use axum::http::HeaderMap;
use hmac::{Hmac, Mac};
use jsonwebtoken::{decode, encode, Algorithm, DecodingKey, EncodingKey, Header, Validation};
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::Sha256;
use std::fs;
use std::path::{Path, PathBuf};
use supacloud_dataplane_core::auth_kernel::{
    classify_opaque_key, constant_time_eq_str, OpaqueKeyKind,
};

#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;

type HmacSha256 = Hmac<Sha256>;

pub const DEFAULT_STANDALONE_PORT: u16 = 54321;
const LOCAL_KEY_EXP_UNIX: u64 = 2_050_000_000;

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
    #[serde(default)]
    pub publishable_key: String,
    #[serde(default)]
    pub secret_key: String,
    #[serde(skip, default)]
    pub jwks_store: Option<std::sync::Arc<crate::oidc_bridge::RuntimeJwksStore>>,
}

impl ProjectSecrets {
    pub fn with_derived_opaque_keys(mut self) -> Self {
        let (pub_k, sec_k) = derive_opaque_keys(&self.project_ref, &self.jwt_secret);
        if self.publishable_key.trim().is_empty() {
            self.publishable_key = pub_k;
        }
        if self.secret_key.trim().is_empty() {
            self.secret_key = sec_k;
        }
        self
    }

    pub fn with_jwks_store(
        mut self,
        store: std::sync::Arc<crate::oidc_bridge::RuntimeJwksStore>,
    ) -> Self {
        self.jwks_store = Some(store);
        self
    }
}

/// Exact Vibecoding Agent Contract JSON handoff (`url`, `anon_key`, `publishable_key`, `next`).
/// Strictly omits `service_role` and `sb_secret_*`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AgentHandoffJson {
    pub url: String,
    pub anon_key: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub publishable_key: Option<String>,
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

#[derive(Debug, Clone)]
pub struct ResolvedStandaloneCredential {
    pub role: String,
    pub sub: Option<String>,
    pub claims_json: String,
    pub translated_jwt: String,
    pub is_service_role: bool,
    pub apikey_kind: &'static str,
}

fn random_hex(num_bytes: usize) -> Result<String, String> {
    let rng = SystemRandom::new();
    let mut buf = vec![0u8; num_bytes];
    rng.fill(&mut buf)
        .map_err(|_| "cryptographic RNG unavailable".to_owned())?;
    Ok(hex::encode(buf))
}

pub fn derive_opaque_keys(project_ref: &str, jwt_secret: &str) -> (String, String) {
    let clean_ref: String = project_ref
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .collect();
    let safe_ref = if clean_ref.is_empty() {
        "local"
    } else {
        clean_ref.as_str()
    };
    let hmac_hex = |domain: &str| -> String {
        let Ok(mut mac) = HmacSha256::new_from_slice(jwt_secret.as_bytes()) else {
            return String::new();
        };
        mac.update(domain.as_bytes());
        mac.update(b":");
        mac.update(safe_ref.as_bytes());
        hex::encode(mac.finalize().into_bytes())
    };
    let pub_suffix = &hmac_hex("supacloud-publishable")[..32];
    let sec_suffix = &hmac_hex("supacloud-secret")[..40];
    (
        format!("sb_publishable_{safe_ref}_{pub_suffix}"),
        format!("sb_secret_{safe_ref}_{sec_suffix}"),
    )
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
                let needs_backfill =
                    parsed.publishable_key.trim().is_empty() || parsed.secret_key.trim().is_empty();
                let upgraded = parsed.with_derived_opaque_keys();
                if needs_backfill {
                    let _ = write_private_json(&paths.secrets_file, &upgraded);
                }
                return Ok(upgraded);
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
                    publishable_key: String::new(),
                    secret_key: String::new(),
                    jwks_store: None,
                }
                .with_derived_opaque_keys();
                write_private_json(&paths.secrets_file, &secrets)?;
                return Ok(secrets);
            }
        }
    }

    let secrets = ProjectSecrets {
        project_ref: "local".to_owned(),
        jwt_secret: random_hex(32)?,
        control_token: random_hex(24)?,
        publishable_key: String::new(),
        secret_key: String::new(),
        jwks_store: None,
    }
    .with_derived_opaque_keys();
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
    let anon = mint_role_jwt(&secrets.jwt_secret, "anon", LOCAL_KEY_EXP_UNIX)?;
    let service = mint_role_jwt(&secrets.jwt_secret, "service_role", LOCAL_KEY_EXP_UNIX)?;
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

/// Extracts a raw bearer token, `apikey` header, or `?apikey=` query parameter.
/// Note: when both `Authorization: Bearer <user_jwt>` and `apikey: sb_publishable_...`
/// are present (standard `supabase-js` pattern), `Authorization` takes precedence!
pub fn extract_raw_token_from_headers_or_query(
    headers: &HeaderMap,
    query: Option<&str>,
) -> Option<String> {
    let bearer = headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| {
            s.strip_prefix("Bearer ")
                .or_else(|| s.strip_prefix("bearer "))
        })
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let apikey = headers
        .get("apikey")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty());

    if let Some(b) = bearer {
        // If Authorization carries a non-publishable token (e.g. user JWT or sb_secret_*), prefer it.
        if !matches!(classify_opaque_key(b), OpaqueKeyKind::Publishable) || apikey.is_none() {
            return Some(b.to_owned());
        }
        return Some(b.to_owned());
    }
    if let Some(k) = apikey {
        return Some(k.to_owned());
    }
    if let Some(q) = query {
        for (k, v) in url::form_urlencoded::parse(q.as_bytes()) {
            if k == "apikey" && !v.trim().is_empty() {
                return Some(v.trim().to_owned());
            }
        }
    }
    None
}

/// Synthesizes an explicit `anon` principal ONLY for routes that are intentionally
/// public by contract (public Storage bucket downloads, verified pre-signed download
/// tokens, or Edge Functions configured with `verify_jwt = false`).
pub fn anonymous_standalone_credential(
    secrets: &ProjectSecrets,
) -> Result<ResolvedStandaloneCredential, String> {
    let anon_jwt = mint_role_jwt(&secrets.jwt_secret, "anon", LOCAL_KEY_EXP_UNIX)?;
    Ok(ResolvedStandaloneCredential {
        role: "anon".to_owned(),
        sub: None,
        claims_json: "{\"role\":\"anon\"}".to_owned(),
        translated_jwt: anon_jwt,
        is_service_role: false,
        apikey_kind: "none",
    })
}

/// Resolves either an opaque `sb_publishable_*` / `sb_secret_*` key or an HS256 JWT
/// into a PostgreSQL RLS principal + translated JWT for upstream Postrust/GoTrue forwarding.
/// Strictly fails closed when no credential is supplied.
pub fn resolve_standalone_credential(
    raw_token: Option<&str>,
    secrets: &ProjectSecrets,
) -> Result<ResolvedStandaloneCredential, String> {
    let Some(token) = raw_token.map(str::trim).filter(|s| !s.is_empty()) else {
        return Err("Missing API key or Authorization header".to_owned());
    };

    let upgraded = secrets.clone().with_derived_opaque_keys();
    match classify_opaque_key(token) {
        OpaqueKeyKind::Publishable => {
            if !constant_time_eq_str(token, &upgraded.publishable_key) {
                return Err("Invalid publishable API key".to_owned());
            }
            let anon_jwt = mint_role_jwt(&upgraded.jwt_secret, "anon", LOCAL_KEY_EXP_UNIX)?;
            Ok(ResolvedStandaloneCredential {
                role: "anon".to_owned(),
                sub: None,
                claims_json: json!({ "iss": "supacloud", "role": "anon" }).to_string(),
                translated_jwt: anon_jwt,
                is_service_role: false,
                apikey_kind: "publishable",
            })
        }
        OpaqueKeyKind::Secret => {
            if !constant_time_eq_str(token, &upgraded.secret_key) {
                return Err("Invalid secret API key".to_owned());
            }
            let svc_jwt = mint_role_jwt(&upgraded.jwt_secret, "service_role", LOCAL_KEY_EXP_UNIX)?;
            Ok(ResolvedStandaloneCredential {
                role: "service_role".to_owned(),
                sub: None,
                claims_json: json!({ "iss": "supacloud", "role": "service_role" }).to_string(),
                translated_jwt: svc_jwt,
                is_service_role: true,
                apikey_kind: "secret",
            })
        }
        OpaqueKeyKind::UnknownOpaque => Err("Unrecognized sb_* opaque API key".to_owned()),
        OpaqueKeyKind::Legacy => {
            if crate::oidc_bridge::is_asymmetric_jwt(token) {
                if let Some(ref store) = upgraded.jwks_store {
                    return store.verify_asymmetric_sync(token, &upgraded.jwt_secret);
                }
                return Err("asymmetric OIDC JWT requires JWKS verification".to_owned());
            }
            let claims = verify_project_jwt(token, &upgraded.jwt_secret)?;
            if crate::oidc_bridge::is_refresh_token_json(&claims) {
                return Err("refresh tokens cannot authenticate data-plane requests".to_owned());
            }
            let role = claims
                .get("role")
                .and_then(Value::as_str)
                .unwrap_or("anon")
                .to_owned();
            if !matches!(role.as_str(), "anon" | "authenticated" | "service_role") {
                return Err(format!("disallowed PostgreSQL role '{role}'"));
            }
            let sub = claims
                .get("sub")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned);
            let is_service_role = role == "service_role";
            Ok(ResolvedStandaloneCredential {
                role,
                sub,
                claims_json: serde_json::to_string(&claims).unwrap_or_else(|_| "{}".to_owned()),
                translated_jwt: token.to_owned(),
                is_service_role,
                apikey_kind: "legacy",
            })
        }
    }
}

/// Resolves credentials supporting opaque `sb_*` keys, HS256 JWTs, and cached asymmetric OIDC JWTs.
pub fn resolve_standalone_credential_with_jwks(
    raw_token: Option<&str>,
    secrets: &ProjectSecrets,
    jwks: Option<&crate::oidc_bridge::RuntimeJwksStore>,
) -> Result<ResolvedStandaloneCredential, String> {
    if let (Some(tok), Some(store)) = (raw_token.map(str::trim).filter(|s| !s.is_empty()), jwks) {
        if !matches!(
            classify_opaque_key(tok),
            OpaqueKeyKind::Publishable | OpaqueKeyKind::Secret | OpaqueKeyKind::UnknownOpaque
        ) && crate::oidc_bridge::is_asymmetric_jwt(tok)
        {
            return store.verify_asymmetric_sync(tok, &secrets.jwt_secret);
        }
    }
    resolve_standalone_credential(raw_token, secrets)
}

/// Async credential resolver supporting on-demand JWKS refresh for asymmetric OIDC tokens.
pub async fn resolve_standalone_credential_async(
    raw_token: Option<&str>,
    secrets: &ProjectSecrets,
    jwks: Option<&crate::oidc_bridge::RuntimeJwksStore>,
) -> Result<ResolvedStandaloneCredential, String> {
    if let (Some(tok), Some(store)) = (raw_token.map(str::trim).filter(|s| !s.is_empty()), jwks) {
        if !matches!(
            classify_opaque_key(tok),
            OpaqueKeyKind::Publishable | OpaqueKeyKind::Secret | OpaqueKeyKind::UnknownOpaque
        ) && crate::oidc_bridge::is_asymmetric_jwt(tok)
        {
            return store
                .verify_asymmetric_with_refresh(tok, &secrets.jwt_secret)
                .await;
        }
    }
    resolve_standalone_credential(raw_token, secrets)
}

pub fn build_agent_handoff(
    api_url: &str,
    anon_key: &str,
    project_dir_arg: &str,
    module_file: Option<&str>,
) -> AgentHandoffJson {
    build_agent_handoff_with_publishable(api_url, anon_key, None, project_dir_arg, module_file)
}

pub fn build_agent_handoff_with_publishable(
    api_url: &str,
    anon_key: &str,
    publishable_key: Option<&str>,
    project_dir_arg: &str,
    module_file: Option<&str>,
) -> AgentHandoffJson {
    let mod_path = module_file.unwrap_or("supabase/db/modules.ts");
    AgentHandoffJson {
        url: api_url.trim_end_matches('/').to_owned(),
        anon_key: anon_key.to_owned(),
        publishable_key: publishable_key
            .filter(|s| !s.trim().is_empty())
            .map(ToOwned::to_owned),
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
    fn agent_handoff_never_contains_service_role_and_opaque_keys_resolve_cleanly() {
        let tmp = tempfile::tempdir().unwrap();
        let paths = resolve_project_paths(tmp.path(), None, None, None);
        let s1 = ensure_project_secrets(&paths).unwrap();
        let s2 = ensure_project_secrets(&paths).unwrap();
        assert_eq!(s1.jwt_secret, s2.jwt_secret);
        assert!(s1.publishable_key.starts_with("sb_publishable_"));
        assert!(s1.secret_key.starts_with("sb_secret_"));
        assert_eq!(s1.publishable_key, s2.publishable_key);
        assert_eq!(s1.secret_key, s2.secret_key);

        let (anon1, svc1) = mint_project_keys(&s1).unwrap();
        let (anon2, _) = mint_project_keys(&s2).unwrap();
        assert_eq!(anon1, anon2);
        assert_ne!(anon1, svc1);

        let pub_cred = resolve_standalone_credential(Some(&s1.publishable_key), &s1).unwrap();
        assert_eq!(pub_cred.role, "anon");
        assert!(!pub_cred.is_service_role);
        assert_eq!(pub_cred.apikey_kind, "publishable");

        let sec_cred = resolve_standalone_credential(Some(&s1.secret_key), &s1).unwrap();
        assert_eq!(sec_cred.role, "service_role");
        assert!(sec_cred.is_service_role);
        assert_eq!(sec_cred.apikey_kind, "secret");

        assert!(resolve_standalone_credential(Some("sb_secret_local_tampered"), &s1).is_err());

        let handoff = build_agent_handoff_with_publishable(
            "http://127.0.0.1:54321",
            &anon1,
            Some(&s1.publishable_key),
            ".",
            None,
        );
        let serialized = serde_json::to_string(&handoff).unwrap();
        assert!(!serialized.contains(&svc1));
        assert!(!serialized.contains(&s1.secret_key));
        assert!(!serialized.contains("service_role"));
        assert!(!serialized.contains("sb_secret_"));
    }
}
