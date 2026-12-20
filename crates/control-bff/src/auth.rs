//! Constant-time control-plane authentication, CSRF origin enforcement, Studio `__Host-supacloud_session`
//! cookies, and CLI PKCE S256 + RFC 8628 headless device-code session flows.

use axum::http::{header, HeaderMap, Method};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use jiff::{Span, Timestamp};
use parking_lot::Mutex;
use percent_encoding::{percent_decode_str, utf8_percent_encode, NON_ALPHANUMERIC};
use regex::Regex;
use ring::rand::{SecureRandom, SystemRandom};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::{Arc, LazyLock};
use subtle::ConstantTimeEq;
use url::Url;
use uuid::Uuid;

pub const STUDIO_SESSION_COOKIE: &str = "__Host-supacloud_session";
pub const STUDIO_COOKIE_MAX_AGE_SECS: u64 = 15 * 60;
pub const CLI_TOKEN_PREFIX: &str = "scli_";

static INVITATION_ACCEPT_RE_1: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^/v1/projects/[^/]+/organizations/[^/]+/invitations/[^/]+/accept$")
        .expect("invite regex 1")
});
static INVITATION_ACCEPT_RE_2: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^/v1/projects/[^/]+/collaborator-invitations/[^/]+/accept$")
        .expect("invite regex 2")
});
static DISABLED_MUTATION_RECONCILE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^/v1/projects/[^/]+/mutations/[^/]+/reconcile/?$")
        .expect("disabled mutation reconcile regex")
});
static CLI_STATE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9._~-]{16,128}$").expect("cli state regex"));
static CODE_CHALLENGE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_-]{43,128}$").expect("pkce challenge regex"));
static PROJECT_REF_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_-]{1,64}$").expect("project ref regex"));

pub fn constant_time_eq(left: &[u8], right: &[u8]) -> bool {
    if left.len() != right.len() || left.is_empty() {
        return false;
    }
    bool::from(left.ct_eq(right))
}

pub fn sha256_hex(input: &[u8]) -> String {
    hex::encode(Sha256::digest(input))
}

fn random_token(prefix: &str, bytes_len: usize) -> String {
    let rng = SystemRandom::new();
    let mut bytes = vec![0u8; bytes_len];
    rng.fill(&mut bytes).expect("system CSPRNG available");
    format!("{prefix}{}", URL_SAFE_NO_PAD.encode(&bytes))
}

pub fn format_studio_session_cookie(token: &str, max_age_secs: u64) -> String {
    let encoded = utf8_percent_encode(token, NON_ALPHANUMERIC).to_string();
    format!(
        "{STUDIO_SESSION_COOKIE}={encoded}; Path=/; Max-Age={max_age_secs}; HttpOnly; Secure; SameSite=Strict"
    )
}

pub fn read_studio_session_token(headers: &HeaderMap) -> Option<String> {
    let raw_cookie = headers.get(header::COOKIE)?.to_str().ok()?;
    for pair in raw_cookie.split(';') {
        let trimmed = pair.trim();
        let Some((name, val)) = trimmed.split_once('=') else {
            continue;
        };
        if name != STUDIO_SESSION_COOKIE || val.is_empty() {
            continue;
        }
        let decoded = percent_decode_str(val).decode_utf8().ok()?;
        return Some(decoded.into_owned());
    }
    None
}

/// Verifies browser same-origin semantics using `Origin` vs `Host` + `X-Forwarded-Proto`
/// (deliberately ignoring forgeable `X-Forwarded-Host`, matching `middleware/auth.ts`).
pub fn is_same_origin_studio_request(headers: &HeaderMap, default_scheme: &str) -> bool {
    let Some(origin_raw) = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok()) else {
        return false;
    };
    let Ok(origin_url) = Url::parse(origin_raw) else {
        return false;
    };
    let Some(expected_host) = headers
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return false;
    };
    let expected_proto = headers
        .get("x-forwarded-proto")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().trim_end_matches(':').to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| default_scheme.trim_end_matches(':').to_ascii_lowercase());

    let origin_host = match origin_url.port() {
        Some(port) => format!("{}:{port}", origin_url.host_str().unwrap_or_default()),
        None => origin_url.host_str().unwrap_or_default().to_owned(),
    };
    origin_host.eq_ignore_ascii_case(expected_host)
        && origin_url.scheme().eq_ignore_ascii_case(&expected_proto)
}

pub fn is_cross_origin_browser_request(headers: &HeaderMap, default_scheme: &str) -> bool {
    if headers.contains_key(header::ORIGIN)
        && !is_same_origin_studio_request(headers, default_scheme)
    {
        return true;
    }
    if let Some(site) = headers
        .get("sec-fetch-site")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().to_ascii_lowercase())
    {
        if !site.is_empty() && site != "same-origin" && site != "none" {
            return true;
        }
    }
    false
}

pub fn is_invitation_acceptance_request(
    method: &Method,
    pathname: &str,
    headers: &HeaderMap,
) -> bool {
    if method != Method::POST {
        return false;
    }
    if headers
        .keys()
        .any(|k| k.as_str().starts_with("x-supaoauth-"))
    {
        return false;
    }
    INVITATION_ACCEPT_RE_1.is_match(pathname) || INVITATION_ACCEPT_RE_2.is_match(pathname)
}

pub fn is_disabled_mutation_reconciliation(method: &Method, pathname: &str) -> bool {
    method == Method::POST && DISABLED_MUTATION_RECONCILE_RE.is_match(pathname)
}

pub fn is_valid_cli_state(state: &str) -> bool {
    CLI_STATE_RE.is_match(state)
}

pub fn is_valid_code_challenge(challenge: &str) -> bool {
    CODE_CHALLENGE_RE.is_match(challenge)
}

pub fn is_valid_project_ref(project_ref: &str) -> bool {
    PROJECT_REF_RE.is_match(project_ref)
}

pub fn is_valid_loopback_redirect_uri(uri: &str) -> bool {
    let Ok(parsed) = Url::parse(uri) else {
        return false;
    };
    if parsed.scheme() != "http" {
        return false;
    }
    if !parsed.username().is_empty() || parsed.password().is_some() || parsed.fragment().is_some() {
        return false;
    }
    if parsed.port().is_none() {
        return false;
    }
    matches!(parsed.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"))
}

pub fn verify_pkce_s256(code_verifier: &str, expected_challenge: &str) -> bool {
    if !(32..=128).contains(&code_verifier.len()) {
        return false;
    }
    let digest = Sha256::digest(code_verifier.as_bytes());
    let computed = URL_SAFE_NO_PAD.encode(digest);
    constant_time_eq(computed.as_bytes(), expected_challenge.as_bytes())
}

pub fn normalize_device_user_code(raw: &str) -> Option<String> {
    let cleaned: String = raw
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| c.to_ascii_uppercase())
        .collect();
    if cleaned.len() != 8 {
        return None;
    }
    Some(format!("{}-{}", &cleaned[..4], &cleaned[4..]))
}

pub fn is_cli_session_token(token: &str) -> bool {
    token.starts_with(CLI_TOKEN_PREFIX) && token.len() >= 24
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AuthRole {
    Master,
    Admin,
    Project,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AuthPrincipal {
    pub role: AuthRole,
    pub principal_id: String,
    pub project_ref: Option<String>,
}

#[derive(Debug, Clone)]
pub struct StudioSessionRecord {
    pub id: String,
    pub username: String,
    pub expires_at: Timestamp,
    pub revoked: bool,
}

#[derive(Default)]
struct LoginAttemptTracker {
    failures_by_ip: HashMap<String, (u32, Timestamp)>,
}

pub struct StudioSessionStore {
    expected_username: String,
    expected_password: String,
    sessions_by_hash: Mutex<HashMap<String, StudioSessionRecord>>,
    attempts: Mutex<LoginAttemptTracker>,
}

pub enum LoginOutcome {
    Success {
        token: String,
        username: String,
        expires_at: Timestamp,
    },
    InvalidCredentials,
    Locked {
        retry_after_secs: u64,
    },
}

impl StudioSessionStore {
    pub fn new(expected_username: String, expected_password: String) -> Arc<Self> {
        Arc::new(Self {
            expected_username,
            expected_password,
            sessions_by_hash: Mutex::new(HashMap::new()),
            attempts: Mutex::new(LoginAttemptTracker::default()),
        })
    }

    pub fn login(&self, username: &str, password: &str, client_ip: &str) -> LoginOutcome {
        let now = Timestamp::now();
        {
            let mut tracker = self.attempts.lock();
            if let Some((count, locked_until)) = tracker.failures_by_ip.get(client_ip).cloned() {
                if count >= 5 && locked_until > now {
                    let rem = locked_until
                        .since(now)
                        .ok()
                        .map_or(60, |s| s.get_seconds().max(1) as u64);
                    return LoginOutcome::Locked {
                        retry_after_secs: rem,
                    };
                }
                if locked_until <= now && count >= 5 {
                    tracker.failures_by_ip.remove(client_ip);
                }
            }
        }

        let user_ok = constant_time_eq(
            username.trim().as_bytes(),
            self.expected_username.as_bytes(),
        );
        let pass_ok = constant_time_eq(password.as_bytes(), self.expected_password.as_bytes());
        if !(user_ok && pass_ok) {
            let mut tracker = self.attempts.lock();
            let entry = tracker
                .failures_by_ip
                .entry(client_ip.to_owned())
                .or_insert((0, now));
            entry.0 += 1;
            if entry.0 >= 5 {
                entry.1 = now.checked_add(Span::new().minutes(5)).unwrap_or(now);
            }
            return LoginOutcome::InvalidCredentials;
        }

        self.attempts.lock().failures_by_ip.remove(client_ip);
        let token = random_token("ssess_", 32);
        let expires_at = now
            .checked_add(Span::new().seconds(STUDIO_COOKIE_MAX_AGE_SECS as i64))
            .unwrap_or(now);
        let record = StudioSessionRecord {
            id: Uuid::new_v4().to_string(),
            username: self.expected_username.clone(),
            expires_at,
            revoked: false,
        };
        self.sessions_by_hash
            .lock()
            .insert(sha256_hex(token.as_bytes()), record);
        LoginOutcome::Success {
            token,
            username: self.expected_username.clone(),
            expires_at,
        }
    }

    pub fn verify(&self, raw_token: &str) -> Option<StudioSessionRecord> {
        let now = Timestamp::now();
        let hash = sha256_hex(raw_token.as_bytes());
        let sessions = self.sessions_by_hash.lock();
        let rec = sessions.get(&hash)?;
        if rec.revoked || rec.expires_at <= now {
            return None;
        }
        Some(rec.clone())
    }

    pub fn refresh(&self, raw_token: &str) -> Option<(String, StudioSessionRecord)> {
        let existing = self.verify(raw_token)?;
        self.revoke(raw_token);
        let now = Timestamp::now();
        let next_token = random_token("ssess_", 32);
        let expires_at = now
            .checked_add(Span::new().seconds(STUDIO_COOKIE_MAX_AGE_SECS as i64))
            .unwrap_or(now);
        let record = StudioSessionRecord {
            id: Uuid::new_v4().to_string(),
            username: existing.username,
            expires_at,
            revoked: false,
        };
        self.sessions_by_hash
            .lock()
            .insert(sha256_hex(next_token.as_bytes()), record.clone());
        Some((next_token, record))
    }

    pub fn revoke(&self, raw_token: &str) -> bool {
        let hash = sha256_hex(raw_token.as_bytes());
        if let Some(rec) = self.sessions_by_hash.lock().get_mut(&hash) {
            rec.revoked = true;
            return true;
        }
        false
    }
}

#[derive(Debug, Clone)]
pub struct CliSessionRecord {
    pub id: String,
    pub username: String,
    pub scope: String,
    pub project_ref: Option<String>,
    pub label: String,
    pub created_at: Timestamp,
    pub last_seen_at: Timestamp,
    pub expires_at: Timestamp,
    pub revoked_at: Option<Timestamp>,
}

#[derive(Debug, Clone)]
struct PendingPkceCode {
    username: String,
    scope: String,
    project_ref: Option<String>,
    label: String,
    code_challenge: String,
    redirect_uri: String,
    expires_at: Timestamp,
    consumed: bool,
}

#[derive(Debug, Clone)]
struct PendingDeviceCode {
    user_code: String,
    status: String, // pending | approved | denied | consumed
    username: Option<String>,
    scope: Option<String>,
    project_ref: Option<String>,
    label: String,
    expires_at: Timestamp,
}

#[derive(Default)]
pub struct CliSessionStore {
    pkce_codes: Mutex<HashMap<String, PendingPkceCode>>,
    device_by_hash: Mutex<HashMap<String, PendingDeviceCode>>,
    sessions_by_hash: Mutex<HashMap<String, CliSessionRecord>>,
}

impl CliSessionStore {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    pub fn authorize_pkce(
        &self,
        username: &str,
        scope: &str,
        project_ref: Option<String>,
        label: Option<String>,
        code_challenge: &str,
        redirect_uri: &str,
    ) -> (String, Timestamp) {
        let code = random_token("sauth_", 24);
        let now = Timestamp::now();
        let expires_at = now.checked_add(Span::new().minutes(5)).unwrap_or(now);
        self.pkce_codes.lock().insert(
            sha256_hex(code.as_bytes()),
            PendingPkceCode {
                username: username.to_owned(),
                scope: scope.to_owned(),
                project_ref,
                label: label.unwrap_or_default(),
                code_challenge: code_challenge.to_owned(),
                redirect_uri: redirect_uri.to_owned(),
                expires_at,
                consumed: false,
            },
        );
        (code, expires_at)
    }

    pub fn complete_pkce(
        &self,
        code: &str,
        code_verifier: &str,
        redirect_uri: &str,
    ) -> Result<(String, CliSessionRecord), &'static str> {
        let now = Timestamp::now();
        let hash = sha256_hex(code.as_bytes());
        let pending = {
            let mut map = self.pkce_codes.lock();
            let Some(entry) = map.get_mut(&hash) else {
                return Err("code_not_found");
            };
            if entry.consumed || entry.expires_at <= now {
                return Err("code_expired");
            }
            if entry.redirect_uri != redirect_uri
                || !verify_pkce_s256(code_verifier, &entry.code_challenge)
            {
                return Err("pkce_verification_failed");
            }
            entry.consumed = true;
            entry.clone()
        };

        let access_token = random_token(CLI_TOKEN_PREFIX, 32);
        let expires_at = now.checked_add(Span::new().hours(24 * 30)).unwrap_or(now);
        let session = CliSessionRecord {
            id: Uuid::new_v4().to_string(),
            username: pending.username,
            scope: pending.scope,
            project_ref: pending.project_ref,
            label: pending.label,
            created_at: now,
            last_seen_at: now,
            expires_at,
            revoked_at: None,
        };
        self.sessions_by_hash
            .lock()
            .insert(sha256_hex(access_token.as_bytes()), session.clone());
        Ok((access_token, session))
    }

    pub fn verify_token(&self, token: &str) -> Option<CliSessionRecord> {
        if !is_cli_session_token(token) {
            return None;
        }
        let now = Timestamp::now();
        let hash = sha256_hex(token.as_bytes());
        let mut sessions = self.sessions_by_hash.lock();
        let rec = sessions.get_mut(&hash)?;
        if rec.revoked_at.is_some() || rec.expires_at <= now {
            return None;
        }
        rec.last_seen_at = now;
        Some(rec.clone())
    }

    pub fn revoke_token(&self, token: &str) -> bool {
        let hash = sha256_hex(token.as_bytes());
        if let Some(rec) = self.sessions_by_hash.lock().get_mut(&hash) {
            if rec.revoked_at.is_none() {
                rec.revoked_at = Some(Timestamp::now());
                return true;
            }
        }
        false
    }

    pub fn revoke_by_id(&self, id: &str) -> bool {
        let mut sessions = self.sessions_by_hash.lock();
        for rec in sessions.values_mut() {
            if rec.id == id && rec.revoked_at.is_none() {
                rec.revoked_at = Some(Timestamp::now());
                return true;
            }
        }
        false
    }

    pub fn list_sessions(&self) -> Vec<CliSessionRecord> {
        self.sessions_by_hash.lock().values().cloned().collect()
    }

    pub fn start_device_flow(
        &self,
        label: Option<String>,
        project_ref: Option<String>,
    ) -> (String, String, u64, u64) {
        let device_code = random_token("sdev_", 24);
        let alphabet = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
        let rng = SystemRandom::new();
        let mut idx = [0u8; 8];
        rng.fill(&mut idx).expect("CSPRNG");
        let raw_user: String = idx
            .iter()
            .map(|b| alphabet[(*b as usize) % alphabet.len()] as char)
            .collect();
        let user_code = format!("{}-{}", &raw_user[..4], &raw_user[4..]);
        let now = Timestamp::now();
        let expires_at = now.checked_add(Span::new().minutes(10)).unwrap_or(now);

        self.device_by_hash.lock().insert(
            sha256_hex(device_code.as_bytes()),
            PendingDeviceCode {
                user_code: user_code.clone(),
                status: "pending".to_owned(),
                username: None,
                scope: None,
                project_ref,
                label: label.unwrap_or_default(),
                expires_at,
            },
        );
        (device_code, user_code, 600, 5)
    }

    pub fn decide_device_flow(
        &self,
        normalized_user_code: &str,
        approve: bool,
        username: &str,
        scope: Option<String>,
        project_ref: Option<String>,
    ) -> Option<String> {
        let now = Timestamp::now();
        let mut devices = self.device_by_hash.lock();
        let entry = devices.values_mut().find(|d| {
            d.user_code == normalized_user_code && d.status == "pending" && d.expires_at > now
        })?;
        if approve {
            entry.status = "approved".to_owned();
            entry.username = Some(username.to_owned());
            entry.scope = Some(scope.unwrap_or_else(|| "admin".to_owned()));
            entry.project_ref = project_ref;
        } else {
            entry.status = "denied".to_owned();
        }
        Some(entry.status.clone())
    }

    pub fn poll_device_flow(
        &self,
        device_code: &str,
    ) -> Result<Option<(String, CliSessionRecord)>, &'static str> {
        let now = Timestamp::now();
        let hash = sha256_hex(device_code.as_bytes());
        let approved = {
            let mut devices = self.device_by_hash.lock();
            let Some(entry) = devices.get_mut(&hash) else {
                return Err("expired");
            };
            if entry.expires_at <= now || entry.status == "consumed" {
                return Err("expired");
            }
            if entry.status == "denied" {
                return Err("denied");
            }
            if entry.status == "pending" {
                return Ok(None);
            }
            entry.status = "consumed".to_owned();
            entry.clone()
        };

        let access_token = random_token(CLI_TOKEN_PREFIX, 32);
        let expires_at = now.checked_add(Span::new().hours(24 * 30)).unwrap_or(now);
        let session = CliSessionRecord {
            id: Uuid::new_v4().to_string(),
            username: approved.username.unwrap_or_else(|| "admin".to_owned()),
            scope: approved.scope.unwrap_or_else(|| "admin".to_owned()),
            project_ref: approved.project_ref,
            label: approved.label,
            created_at: now,
            last_seen_at: now,
            expires_at,
            revoked_at: None,
        };
        self.sessions_by_hash
            .lock()
            .insert(sha256_hex(access_token.as_bytes()), session.clone());
        Ok(Some((access_token, session)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn enforces_csrf_same_origin_and_pkce_s256() {
        let mut headers = HeaderMap::new();
        headers.insert(header::HOST, "studio.supacloud.dev".parse().unwrap());
        headers.insert("x-forwarded-proto", "https".parse().unwrap());
        headers.insert(
            header::ORIGIN,
            "https://studio.supacloud.dev".parse().unwrap(),
        );
        // Even if an attacker injects x-forwarded-host, Host must remain authoritative
        headers.insert("x-forwarded-host", "evil.attacker.tld".parse().unwrap());
        assert!(is_same_origin_studio_request(&headers, "http"));

        headers.insert(header::ORIGIN, "https://evil.attacker.tld".parse().unwrap());
        assert!(!is_same_origin_studio_request(&headers, "http"));
        assert!(is_cross_origin_browser_request(&headers, "http"));

        // PKCE S256 verification
        let verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
        let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
        assert!(verify_pkce_s256(verifier, &challenge));
        assert!(!verify_pkce_s256(
            "wrong_verifier_with_at_least_32_chars_long",
            &challenge
        ));

        assert!(is_valid_loopback_redirect_uri(
            "http://127.0.0.1:54321/callback"
        ));
        assert!(!is_valid_loopback_redirect_uri(
            "https://evil.com:8443/callback"
        ));
    }
}
