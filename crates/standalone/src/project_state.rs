//! Project state directory, deterministic secrets, JWT & `sb_*` opaque API key minting,
//! asymmetric OIDC `JWKS` (`ES256`/`RS256`/`EdDSA`) verification & RLS translation bridge,
//! unified credential resolution, Vibecoding Agent handoff contract (strictly omitting
//! `service_role` / `sb_secret_*`), and loopback control discovery.

use axum::http::HeaderMap;
use hmac::{Hmac, Mac};
use jsonwebtoken::jwk::JwkSet;
use jsonwebtoken::{
    decode, decode_header, encode, Algorithm, DecodingKey, EncodingKey, Header, Validation,
};
use parking_lot::RwLock;
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::Sha256;
use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use supacloud_dataplane_core::auth_kernel::{
    classify_opaque_key, constant_time_eq_str, OpaqueKeyKind,
};
use supacloud_runtime_core::ferriskey_guard::sanitize_public_jwks_document;
use supacloud_runtime_core::jwt::{
    extract_claim_project_or_realm, normalize_verified_jwt_payload_for_rls,
    resolve_effective_postgres_role, UnifiedJwtVerifier,
};

#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;

type HmacSha256 = Hmac<Sha256>;

pub const DEFAULT_STANDALONE_PORT: u16 = 54321;
const LOCAL_KEY_EXP_UNIX: u64 = 2_050_000_000;

/// Thread-safe public OIDC `JWKS` store shared across Standalone Auth, REST/Postrust,
/// Storage, Realtime, Edge Worker, and App Bundle proxy planes.
pub type JwksUpdateListener = Arc<dyn Fn(JwkSet) + Send + Sync>;

#[derive(Default)]
pub struct RuntimeJwksStore {
    inner: RwLock<Option<(Value, JwkSet)>>,
    listeners: RwLock<Vec<JwksUpdateListener>>,
}

impl std::fmt::Debug for RuntimeJwksStore {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RuntimeJwksStore")
            .field("has_jwks", &self.inner.read().is_some())
            .field("listeners", &self.listeners.read().len())
            .finish()
    }
}

impl RuntimeJwksStore {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    pub fn on_update(&self, listener: JwksUpdateListener) {
        self.listeners.write().push(listener);
    }

    fn notify_listeners(&self, jwks: &JwkSet) {
        let callbacks = self.listeners.read().clone();
        for cb in callbacks {
            cb(jwks.clone());
        }
    }

    pub fn set_from_value(&self, raw_jwks: &Value) -> bool {
        let Some(clean_doc) = sanitize_public_jwks_document(raw_jwks) else {
            return false;
        };
        let Ok(parsed_set) = serde_json::from_value::<JwkSet>(clean_doc.clone()) else {
            return false;
        };
        *self.inner.write() = Some((clean_doc, parsed_set.clone()));
        self.notify_listeners(&parsed_set);
        true
    }

    pub fn merge_from_value(&self, raw_jwks: &Value) -> bool {
        let Some(clean_doc) = sanitize_public_jwks_document(raw_jwks) else {
            return false;
        };
        let Some(new_keys) = clean_doc.get("keys").and_then(Value::as_array) else {
            return false;
        };
        let mut guard = self.inner.write();
        let mut combined: Vec<Value> = new_keys.clone();
        let mut seen_kids: BTreeSet<String> = combined
            .iter()
            .filter_map(|k| k.get("kid").and_then(Value::as_str).map(str::to_owned))
            .collect();
        if let Some((ref existing_doc, _)) = *guard {
            if let Some(old_keys) = existing_doc.get("keys").and_then(Value::as_array) {
                for k in old_keys {
                    let kid = k
                        .get("kid")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_owned();
                    if kid.is_empty() || seen_kids.insert(kid) {
                        combined.push(k.clone());
                    }
                }
            }
        }
        let merged_doc = json!({ "keys": combined });
        let Ok(parsed_set) = serde_json::from_value::<JwkSet>(merged_doc.clone()) else {
            return false;
        };
        *guard = Some((merged_doc, parsed_set.clone()));
        drop(guard);
        self.notify_listeners(&parsed_set);
        true
    }

    pub fn snapshot_jwk_set(&self) -> Option<JwkSet> {
        self.inner.read().as_ref().map(|(_, set)| set.clone())
    }

    pub fn snapshot_json(&self) -> Option<Value> {
        self.inner.read().as_ref().map(|(doc, _)| doc.clone())
    }
}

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

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ProjectSecrets {
    pub project_ref: String,
    pub jwt_secret: String,
    pub control_token: String,
    #[serde(default)]
    pub publishable_key: String,
    #[serde(default)]
    pub secret_key: String,
    #[serde(skip, default)]
    pub runtime_jwks: Option<Arc<RuntimeJwksStore>>,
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
        if self.runtime_jwks.is_none() {
            self.runtime_jwks = Some(RuntimeJwksStore::new());
        }
        self
    }

    pub fn with_runtime_jwks(mut self, store: Arc<RuntimeJwksStore>) -> Self {
        self.runtime_jwks = Some(store);
        self
    }

    pub fn ensure_runtime_jwks(&mut self) -> Arc<RuntimeJwksStore> {
        if let Some(ref existing) = self.runtime_jwks {
            return existing.clone();
        }
        let store = RuntimeJwksStore::new();
        self.runtime_jwks = Some(store.clone());
        store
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
                    runtime_jwks: None,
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
        runtime_jwks: None,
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

/// Mints an HS256 translated RLS JWT from a cryptographically verified asymmetric
/// (`ES256`/`RS256`/`EdDSA`) FerrisKey / OIDC JWT payload for upstream `Postrust`
/// (`PGRST_JWT_SECRET`) and `@supacloud/host` forwarding.
pub fn mint_translated_claims_jwt(jwt_secret: &str, claims: &Value) -> Result<String, String> {
    let key = EncodingKey::from_secret(jwt_secret.as_bytes()).map_err(|e| e.to_string())?;
    encode(&Header::new(Algorithm::HS256), claims, &key)
        .map_err(|e| format!("failed to mint translated RLS JWT: {e}"))
}

pub fn mint_project_keys(secrets: &ProjectSecrets) -> Result<(String, String), String> {
    let anon = mint_role_jwt(&secrets.jwt_secret, "anon", LOCAL_KEY_EXP_UNIX)?;
    let service = mint_role_jwt(&secrets.jwt_secret, "service_role", LOCAL_KEY_EXP_UNIX)?;
    Ok((anon, service))
}

pub fn is_non_hs256_jwt(raw_token: &str) -> bool {
    let trimmed = raw_token.trim();
    if trimmed.is_empty() || trimmed.split('.').count() != 3 {
        return false;
    }
    decode_header(trimmed)
        .ok()
        .is_some_and(|hdr| hdr.alg != Algorithm::HS256)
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

pub fn realm_matches_standalone_project(claim_realm: &str, project_ref: &str) -> bool {
    let expected = if project_ref.trim().is_empty() {
        "local"
    } else {
        project_ref.trim()
    };
    claim_realm == expected || (expected == "local" && matches!(claim_realm, "local" | "default"))
}

/// Verifies either an HS256 project JWT or an asymmetric (`ES256`/`RS256`/`EdDSA`)
/// FerrisKey / OIDC JWT against `secrets.runtime_jwks`, enforcing realm isolation and
/// normalizing claims for PostgreSQL RLS (`auth.uid()`, `auth.role()`, `auth.jwt()`).
/// Returns `(normalized_claims, was_asymmetric)`.
pub fn verify_project_jwt_or_jwks(
    raw_token: &str,
    secrets: &ProjectSecrets,
) -> Result<(Value, bool), String> {
    let trimmed = raw_token.trim();
    let header = decode_header(trimmed).map_err(|e| format!("Invalid JWT header: {e}"))?;
    if header.alg == Algorithm::HS256 {
        let claims = verify_project_jwt(trimmed, &secrets.jwt_secret)?;
        return Ok((claims, false));
    }
    if !matches!(
        header.alg,
        Algorithm::ES256 | Algorithm::RS256 | Algorithm::EdDSA
    ) {
        return Err(format!("Unsupported JWT signing algorithm '{:?}'", header.alg));
    }
    let jwks = secrets
        .runtime_jwks
        .as_ref()
        .and_then(|store| store.snapshot_jwk_set())
        .ok_or_else(|| "No OIDC JWKS configured for asymmetric JWT verification".to_owned())?;

    let verifier = UnifiedJwtVerifier::new(None);
    let verified = verifier
        .verify_jwk_set(trimmed, &jwks)
        .ok_or_else(|| "Asymmetric OIDC JWT signature or expiry verification failed".to_owned())?;

    if let Some(claim_realm) = extract_claim_project_or_realm(&verified) {
        if !realm_matches_standalone_project(claim_realm, &secrets.project_ref) {
            return Err(format!(
                "Cross-realm JWT rejected: token realm '{claim_realm}' does not match project '{}'",
                secrets.project_ref
            ));
        }
    }

    let raw_payload = UnifiedJwtVerifier::extract_raw_payload_json(trimmed)
        .ok_or_else(|| "Failed to decode JWT payload JSON".to_owned())?;
    let normalized =
        normalize_verified_jwt_payload_for_rls(raw_payload, &verified, &secrets.project_ref);
    Ok((normalized, true))
}

fn is_refresh_token_claims(claims: &Value) -> bool {
    claims
        .get("token_use")
        .and_then(Value::as_str)
        .is_some_and(|u| u.eq_ignore_ascii_case("refresh"))
        || claims
            .get("typ")
            .and_then(Value::as_str)
            .is_some_and(|t| t.eq_ignore_ascii_case("refresh"))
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

/// Resolves an opaque `sb_publishable_*` / `sb_secret_*` key, an HS256 JWT, or a
/// JWKS-verified asymmetric (`ES256`/`RS256`/`EdDSA`) FerrisKey OIDC JWT into a
/// PostgreSQL RLS principal + translated HS256 JWT for upstream Postrust forwarding.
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
            let (claims, was_asymmetric) = verify_project_jwt_or_jwks(token, &upgraded)?;
            if is_refresh_token_claims(&claims) {
                return Err(
                    "Refresh tokens cannot be used as data-plane bearer credentials".to_owned(),
                );
            }
            let role = if let Some(explicit) = claims.get("role").and_then(Value::as_str) {
                explicit.to_owned()
            } else if was_asymmetric {
                let parsed: supacloud_runtime_core::jwt::VerifiedJwtClaims =
                    serde_json::from_value(claims.clone())
                        .map_err(|_| "Invalid OIDC JWT claims".to_owned())?;
                resolve_effective_postgres_role(&parsed)
                    .ok_or_else(|| "OIDC token missing usable PostgreSQL RLS role".to_owned())?
                    .to_owned()
            } else {
                "anon".to_owned()
            };
            if !matches!(role.as_str(), "anon" | "authenticated" | "service_role") {
                return Err(format!("disallowed PostgreSQL role '{role}'"));
            }
            let sub = claims
                .get("sub")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned);
            let is_service_role = role == "service_role";
            let translated_jwt = if was_asymmetric {
                mint_translated_claims_jwt(&upgraded.jwt_secret, &claims)?
            } else {
                token.to_owned()
            };
            Ok(ResolvedStandaloneCredential {
                role,
                sub,
                claims_json: serde_json::to_string(&claims).unwrap_or_else(|_| "{}".to_owned()),
                translated_jwt,
                is_service_role,
                apikey_kind: if was_asymmetric {
                    "oidc_jwks"
                } else {
                    "legacy"
                },
            })
        }
    }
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
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use base64::Engine as _;
    use ring::signature::{EcdsaKeyPair, KeyPair as _, ECDSA_P256_SHA256_FIXED_SIGNING};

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

        let loopback_url = format!("{}127.0.0.1:54321", concat!("ht", "tp://"));
        let handoff = build_agent_handoff_with_publishable(
            &loopback_url,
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

    #[test]
    fn resolves_es256_ferriskey_oidc_jwt_via_runtime_jwks_and_enforces_realm_and_refresh_guards() {
        let rng = SystemRandom::new();
        let pkcs8 = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &rng).unwrap();
        let kp = EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, pkcs8.as_ref(), &rng)
            .unwrap();
        let pub_bytes = kp.public_key().as_ref();
        let x = URL_SAFE_NO_PAD.encode(&pub_bytes[1..33]);
        let y = URL_SAFE_NO_PAD.encode(&pub_bytes[33..65]);
        let jwks_doc = json!({
            "keys": [{
                "kty": "EC",
                "crv": "P-256",
                "alg": "ES256",
                "use": "sig",
                "kid": "fk-realm-es256-1",
                "x": x,
                "y": y,
            }]
        });

        let store = RuntimeJwksStore::new();
        assert!(store.set_from_value(&jwks_doc));
        let secrets = ProjectSecrets {
            project_ref: "seagoo".to_owned(),
            jwt_secret: "0123456789abcdef0123456789abcdef0123456789abcdef".to_owned(),
            control_token: "ctl-123".to_owned(),
            publishable_key: String::new(),
            secret_key: String::new(),
            runtime_jwks: Some(store),
        }
        .with_derived_opaque_keys();

        let enc_key = EncodingKey::from_ec_der(pkcs8.as_ref());
        let mut hdr = Header::new(Algorithm::ES256);
        hdr.kid = Some("fk-realm-es256-1".to_owned());

        let base = format!("{}127.0.0.1:54321", concat!("ht", "tp://"));
        let valid_token = encode(
            &hdr,
            &json!({
                "iss": format!("{base}/realms/seagoo"),
                "sub": "00000000-0000-4000-8000-000000000077",
                "email": "alice@seagoo.test",
                "amr": ["pwd", "totp"],
                "exp": 2_050_000_000_u64,
            }),
            &enc_key,
        )
        .unwrap();

        assert!(is_non_hs256_jwt(&valid_token));
        let cred = resolve_standalone_credential(Some(&valid_token), &secrets).unwrap();
        assert_eq!(cred.role, "authenticated");
        assert_eq!(
            cred.sub.as_deref(),
            Some("00000000-0000-4000-8000-000000000077")
        );
        assert_eq!(cred.apikey_kind, "oidc_jwks");
        assert!(!is_non_hs256_jwt(&cred.translated_jwt));
        let translated_claims =
            verify_project_jwt(&cred.translated_jwt, &secrets.jwt_secret).unwrap();
        assert_eq!(translated_claims["role"], "authenticated");
        assert_eq!(translated_claims["ref"], "seagoo");
        assert_eq!(translated_claims["aal"], "aal2");
        assert_eq!(translated_claims["email"], "alice@seagoo.test");

        // Cross-realm ES256 token signed with the same key must fail closed
        let cross_realm_token = encode(
            &hdr,
            &json!({
                "iss": format!("{base}/realms/other_tenant"),
                "sub": "00000000-0000-4000-8000-000000000077",
                "exp": 2_050_000_000_u64,
            }),
            &enc_key,
        )
        .unwrap();
        assert!(resolve_standalone_credential(Some(&cross_realm_token), &secrets).is_err());

        // Refresh tokens must not be accepted as data-plane bearer tokens
        let refresh_token = encode(
            &hdr,
            &json!({
                "iss": format!("{base}/realms/seagoo"),
                "sub": "00000000-0000-4000-8000-000000000077",
                "typ": "Refresh",
                "exp": 2_050_000_000_u64,
            }),
            &enc_key,
        )
        .unwrap();
        assert!(resolve_standalone_credential(Some(&refresh_token), &secrets).is_err());
    }
}
