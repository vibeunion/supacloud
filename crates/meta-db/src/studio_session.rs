use crate::crypto::sha256_hex;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use deadpool_postgres::Pool;
use parking_lot::Mutex;
use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::{Duration, SystemTime};
use subtle::ConstantTimeEq;
use supacloud_runtime_core::security::{
    format_iso8601_utc_ms, ms_to_system_time, system_time_to_ms,
};
use uuid::Uuid;

pub const STUDIO_SESSION_COOKIE: &str = "__Host-supacloud_session";
pub const CLI_TOKEN_PREFIX: &str = "sc_cli_";
pub const STUDIO_SESSION_TTL_MS: u64 = 15 * 60 * 1000;
pub const STUDIO_COOKIE_MAX_AGE_SECS: u64 = 15 * 60;
const DEFAULT_FAILURE_WINDOW_MS: u64 = 15 * 60 * 1000;
const DEFAULT_LOCKOUT_MS: u64 = 15 * 60 * 1000;
const DEFAULT_MAX_FAILURES: u32 = 5;
const DEFAULT_MAX_FAILURE_BUCKETS: usize = 10_000;
const INVALID_USERNAME_BUCKET: &str = "__invalid_username__";
const OVERFLOW_FAILURE_BUCKET: &str = "__overflow__";

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StudioSessionRecord {
    pub id: String,
    pub username: String,
    pub expires_at_ms: u64,
}

impl StudioSessionRecord {
    pub fn expires_at_iso(&self) -> String {
        format_iso8601_utc_ms(self.expires_at_ms)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CliSessionScope {
    Admin,
    Project,
}

impl CliSessionScope {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Admin => "admin",
            Self::Project => "project",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CliSessionRecord {
    pub id: String,
    pub username: String,
    pub scope: CliSessionScope,
    pub project_ref: Option<String>,
    pub label: String,
    pub expires_at_ms: u64,
}

impl CliSessionRecord {
    pub fn expires_at_iso(&self) -> String {
        format_iso8601_utc_ms(self.expires_at_ms)
    }
}

pub fn is_cli_session_token(token: &str) -> bool {
    token.starts_with(CLI_TOKEN_PREFIX) && token.len() > CLI_TOKEN_PREFIX.len() + 16
}

/// Formats the `Set-Cookie` header matching `sessionCookie()` in `routes/studio-auth.ts`.
pub fn format_studio_session_cookie(token: &str, max_age_secs: u64) -> String {
    let encoded = utf8_percent_encode(token, NON_ALPHANUMERIC).to_string();
    format!(
        "{STUDIO_SESSION_COOKIE}={encoded}; Path=/; Max-Age={max_age_secs}; HttpOnly; Secure; SameSite=Strict"
    )
}

pub trait StudioSessionStore: Send + Sync {
    fn create_studio_session<'a>(
        &'a self,
        username: &'a str,
        token_hash: &'a str,
        expires_at_ms: u64,
        ip_hash: &'a str,
        user_agent: &'a str,
    ) -> BoxFuture<'a, Result<StudioSessionRecord, String>>;

    fn find_active_studio_session<'a>(
        &'a self,
        token_hash: &'a str,
        now_ms: u64,
    ) -> BoxFuture<'a, Option<StudioSessionRecord>>;

    fn rotate_studio_session<'a>(
        &'a self,
        current_token_hash: &'a str,
        next_token_hash: &'a str,
        next_expires_at_ms: u64,
        ip_hash: &'a str,
        user_agent: &'a str,
        now_ms: u64,
    ) -> BoxFuture<'a, Option<StudioSessionRecord>>;

    fn revoke_studio_session<'a>(&'a self, token_hash: &'a str, now_ms: u64)
        -> BoxFuture<'a, bool>;

    fn find_active_cli_session<'a>(
        &'a self,
        token_hash: &'a str,
        now_ms: u64,
    ) -> BoxFuture<'a, Option<CliSessionRecord>>;

    fn revoke_cli_session<'a>(&'a self, token_hash: &'a str, now_ms: u64) -> BoxFuture<'a, bool>;

    #[allow(clippy::too_many_arguments)]
    fn create_cli_session<'a>(
        &'a self,
        username: &'a str,
        scope: CliSessionScope,
        project_ref: Option<&'a str>,
        label: &'a str,
        token_hash: &'a str,
        expires_at_ms: u64,
        ip_hash: &'a str,
        user_agent: &'a str,
    ) -> BoxFuture<'a, Result<CliSessionRecord, String>>;

    fn list_active_cli_sessions<'a>(&'a self, now_ms: u64) -> BoxFuture<'a, Vec<CliSessionRecord>>;

    fn revoke_cli_session_by_id<'a>(&'a self, id: &'a str, now_ms: u64) -> BoxFuture<'a, bool>;
}

#[derive(Clone, Default)]
pub struct InMemoryStudioSessionStore {
    inner: Arc<Mutex<InMemoryState>>,
}

#[derive(Default)]
struct InMemoryState {
    studio: HashMap<String, StoredStudioSession>,
    cli: HashMap<String, StoredCliSession>,
}

#[derive(Clone)]
struct StoredStudioSession {
    record: StudioSessionRecord,
    revoked: bool,
}

#[derive(Clone)]
struct StoredCliSession {
    record: CliSessionRecord,
    revoked: bool,
}

impl InMemoryStudioSessionStore {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn insert_cli_session_for_test(&self, raw_token: &str, record: CliSessionRecord) {
        let mut guard = self.inner.lock();
        guard.cli.insert(
            sha256_hex(raw_token),
            StoredCliSession {
                record,
                revoked: false,
            },
        );
    }
}

impl StudioSessionStore for InMemoryStudioSessionStore {
    fn create_studio_session<'a>(
        &'a self,
        username: &'a str,
        token_hash: &'a str,
        expires_at_ms: u64,
        _ip_hash: &'a str,
        _user_agent: &'a str,
    ) -> BoxFuture<'a, Result<StudioSessionRecord, String>> {
        Box::pin(async move {
            let record = StudioSessionRecord {
                id: Uuid::new_v4().to_string(),
                username: username.to_owned(),
                expires_at_ms,
            };
            let mut guard = self.inner.lock();
            guard.studio.insert(
                token_hash.to_owned(),
                StoredStudioSession {
                    record: record.clone(),
                    revoked: false,
                },
            );
            Ok(record)
        })
    }

    fn find_active_studio_session<'a>(
        &'a self,
        token_hash: &'a str,
        now_ms: u64,
    ) -> BoxFuture<'a, Option<StudioSessionRecord>> {
        Box::pin(async move {
            let guard = self.inner.lock();
            guard
                .studio
                .get(token_hash)
                .filter(|s| !s.revoked && s.record.expires_at_ms > now_ms)
                .map(|s| s.record.clone())
        })
    }

    fn rotate_studio_session<'a>(
        &'a self,
        current_token_hash: &'a str,
        next_token_hash: &'a str,
        next_expires_at_ms: u64,
        _ip_hash: &'a str,
        _user_agent: &'a str,
        now_ms: u64,
    ) -> BoxFuture<'a, Option<StudioSessionRecord>> {
        Box::pin(async move {
            let mut guard = self.inner.lock();
            let existing = guard.studio.get(current_token_hash)?.clone();
            if existing.revoked || existing.record.expires_at_ms <= now_ms {
                return None;
            }
            guard.studio.remove(current_token_hash);
            let updated = StudioSessionRecord {
                id: existing.record.id,
                username: existing.record.username,
                expires_at_ms: next_expires_at_ms,
            };
            guard.studio.insert(
                next_token_hash.to_owned(),
                StoredStudioSession {
                    record: updated.clone(),
                    revoked: false,
                },
            );
            Some(updated)
        })
    }

    fn revoke_studio_session<'a>(
        &'a self,
        token_hash: &'a str,
        _now_ms: u64,
    ) -> BoxFuture<'a, bool> {
        Box::pin(async move {
            let mut guard = self.inner.lock();
            if let Some(entry) = guard.studio.get_mut(token_hash) {
                if !entry.revoked {
                    entry.revoked = true;
                    return true;
                }
            }
            false
        })
    }

    fn find_active_cli_session<'a>(
        &'a self,
        token_hash: &'a str,
        now_ms: u64,
    ) -> BoxFuture<'a, Option<CliSessionRecord>> {
        Box::pin(async move {
            let guard = self.inner.lock();
            guard
                .cli
                .get(token_hash)
                .filter(|s| !s.revoked && s.record.expires_at_ms > now_ms)
                .map(|s| s.record.clone())
        })
    }

    fn revoke_cli_session<'a>(&'a self, token_hash: &'a str, _now_ms: u64) -> BoxFuture<'a, bool> {
        Box::pin(async move {
            let mut guard = self.inner.lock();
            if let Some(entry) = guard.cli.get_mut(token_hash) {
                if !entry.revoked {
                    entry.revoked = true;
                    return true;
                }
            }
            false
        })
    }

    #[allow(clippy::too_many_arguments)]
    fn create_cli_session<'a>(
        &'a self,
        username: &'a str,
        scope: CliSessionScope,
        project_ref: Option<&'a str>,
        label: &'a str,
        token_hash: &'a str,
        expires_at_ms: u64,
        _ip_hash: &'a str,
        _user_agent: &'a str,
    ) -> BoxFuture<'a, Result<CliSessionRecord, String>> {
        Box::pin(async move {
            let record = CliSessionRecord {
                id: Uuid::new_v4().to_string(),
                username: username.to_owned(),
                scope,
                project_ref: project_ref.map(ToOwned::to_owned),
                label: label.to_owned(),
                expires_at_ms,
            };
            let mut guard = self.inner.lock();
            guard.cli.insert(
                token_hash.to_owned(),
                StoredCliSession {
                    record: record.clone(),
                    revoked: false,
                },
            );
            Ok(record)
        })
    }

    fn list_active_cli_sessions<'a>(&'a self, now_ms: u64) -> BoxFuture<'a, Vec<CliSessionRecord>> {
        Box::pin(async move {
            let guard = self.inner.lock();
            let mut out: Vec<CliSessionRecord> = guard
                .cli
                .values()
                .filter(|s| !s.revoked && s.record.expires_at_ms > now_ms)
                .map(|s| s.record.clone())
                .collect();
            out.sort_by_key(|b| std::cmp::Reverse(b.expires_at_ms));
            out
        })
    }

    fn revoke_cli_session_by_id<'a>(&'a self, id: &'a str, _now_ms: u64) -> BoxFuture<'a, bool> {
        Box::pin(async move {
            let mut guard = self.inner.lock();
            for entry in guard.cli.values_mut() {
                if entry.record.id == id && !entry.revoked {
                    entry.revoked = true;
                    return true;
                }
            }
            false
        })
    }
}

#[derive(Clone)]
pub struct PostgresStudioSessionStore {
    pool: Pool,
}

impl PostgresStudioSessionStore {
    pub fn new(pool: Pool) -> Self {
        Self { pool }
    }
}

impl StudioSessionStore for PostgresStudioSessionStore {
    fn create_studio_session<'a>(
        &'a self,
        username: &'a str,
        token_hash: &'a str,
        expires_at_ms: u64,
        ip_hash: &'a str,
        user_agent: &'a str,
    ) -> BoxFuture<'a, Result<StudioSessionRecord, String>> {
        Box::pin(async move {
            let client = self
                .pool
                .get()
                .await
                .map_err(|e| format!("meta-db pool checkout failed: {e}"))?;
            let expires_at = ms_to_system_time(expires_at_ms);
            let row = client
                .query_one(
                    "INSERT INTO studio_sessions (username, token_hash, expires_at, ip_hash, user_agent)
                     VALUES ($1, $2, $3, $4, $5)
                     RETURNING id::text AS id, username, expires_at",
                    &[&username, &token_hash, &expires_at, &ip_hash, &user_agent],
                )
                .await
                .map_err(|e| format!("studio_sessions insert failed: {e}"))?;
            let exp: SystemTime = row.get("expires_at");
            Ok(StudioSessionRecord {
                id: row.get("id"),
                username: row.get("username"),
                expires_at_ms: system_time_to_ms(exp),
            })
        })
    }

    fn find_active_studio_session<'a>(
        &'a self,
        token_hash: &'a str,
        now_ms: u64,
    ) -> BoxFuture<'a, Option<StudioSessionRecord>> {
        Box::pin(async move {
            let client = self.pool.get().await.ok()?;
            let now_ts = ms_to_system_time(now_ms);
            let row = client
                .query_opt(
                    "UPDATE studio_sessions
                     SET last_seen_at = $2
                     WHERE token_hash = $1
                       AND revoked_at IS NULL
                       AND expires_at > $2
                     RETURNING id::text AS id, username, expires_at",
                    &[&token_hash, &now_ts],
                )
                .await
                .ok()??;
            let exp: SystemTime = row.get("expires_at");
            Some(StudioSessionRecord {
                id: row.get("id"),
                username: row.get("username"),
                expires_at_ms: system_time_to_ms(exp),
            })
        })
    }

    fn rotate_studio_session<'a>(
        &'a self,
        current_token_hash: &'a str,
        next_token_hash: &'a str,
        next_expires_at_ms: u64,
        ip_hash: &'a str,
        user_agent: &'a str,
        now_ms: u64,
    ) -> BoxFuture<'a, Option<StudioSessionRecord>> {
        Box::pin(async move {
            let client = self.pool.get().await.ok()?;
            let now_ts = ms_to_system_time(now_ms);
            let next_exp = ms_to_system_time(next_expires_at_ms);
            let row = client
                .query_opt(
                    "UPDATE studio_sessions
                     SET token_hash = $2,
                         expires_at = $3,
                         ip_hash = $4,
                         user_agent = $5,
                         last_seen_at = $6
                     WHERE token_hash = $1
                       AND revoked_at IS NULL
                       AND expires_at > $6
                     RETURNING id::text AS id, username, expires_at",
                    &[
                        &current_token_hash,
                        &next_token_hash,
                        &next_exp,
                        &ip_hash,
                        &user_agent,
                        &now_ts,
                    ],
                )
                .await
                .ok()??;
            let exp: SystemTime = row.get("expires_at");
            Some(StudioSessionRecord {
                id: row.get("id"),
                username: row.get("username"),
                expires_at_ms: system_time_to_ms(exp),
            })
        })
    }

    fn revoke_studio_session<'a>(
        &'a self,
        token_hash: &'a str,
        now_ms: u64,
    ) -> BoxFuture<'a, bool> {
        Box::pin(async move {
            let Ok(client) = self.pool.get().await else {
                return false;
            };
            let now_ts = ms_to_system_time(now_ms);
            client
                .execute(
                    "UPDATE studio_sessions
                     SET revoked_at = $2
                     WHERE token_hash = $1 AND revoked_at IS NULL",
                    &[&token_hash, &now_ts],
                )
                .await
                .map(|rows| rows > 0)
                .unwrap_or(false)
        })
    }

    fn find_active_cli_session<'a>(
        &'a self,
        token_hash: &'a str,
        now_ms: u64,
    ) -> BoxFuture<'a, Option<CliSessionRecord>> {
        Box::pin(async move {
            let client = self.pool.get().await.ok()?;
            let now_ts = ms_to_system_time(now_ms);
            let row = client
                .query_opt(
                    "UPDATE cli_sessions
                     SET last_seen_at = $2
                     WHERE token_hash = $1
                       AND revoked_at IS NULL
                       AND expires_at > $2
                     RETURNING id::text AS id, username, scope, project_ref, label, expires_at",
                    &[&token_hash, &now_ts],
                )
                .await
                .ok()??;
            let scope_str: String = row.get("scope");
            let scope = match scope_str.as_str() {
                "admin" => CliSessionScope::Admin,
                "project" => CliSessionScope::Project,
                _ => return None,
            };
            let exp: SystemTime = row.get("expires_at");
            Some(CliSessionRecord {
                id: row.get("id"),
                username: row.get("username"),
                scope,
                project_ref: row.get("project_ref"),
                label: row.get("label"),
                expires_at_ms: system_time_to_ms(exp),
            })
        })
    }

    fn revoke_cli_session<'a>(&'a self, token_hash: &'a str, now_ms: u64) -> BoxFuture<'a, bool> {
        Box::pin(async move {
            let Ok(client) = self.pool.get().await else {
                return false;
            };
            let now_ts = ms_to_system_time(now_ms);
            client
                .execute(
                    "UPDATE cli_sessions
                     SET revoked_at = $2
                     WHERE token_hash = $1 AND revoked_at IS NULL",
                    &[&token_hash, &now_ts],
                )
                .await
                .map(|rows| rows > 0)
                .unwrap_or(false)
        })
    }

    #[allow(clippy::too_many_arguments)]
    fn create_cli_session<'a>(
        &'a self,
        username: &'a str,
        scope: CliSessionScope,
        project_ref: Option<&'a str>,
        label: &'a str,
        token_hash: &'a str,
        expires_at_ms: u64,
        ip_hash: &'a str,
        user_agent: &'a str,
    ) -> BoxFuture<'a, Result<CliSessionRecord, String>> {
        Box::pin(async move {
            let client = self
                .pool
                .get()
                .await
                .map_err(|e| format!("meta-db pool checkout failed: {e}"))?;
            let expires_at = ms_to_system_time(expires_at_ms);
            let scope_str = scope.as_str();
            let row = client
                .query_one(
                    "INSERT INTO cli_sessions (username, scope, project_ref, label, token_hash, expires_at, ip_hash, user_agent)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
                     RETURNING id::text AS id, username, scope, project_ref, label, expires_at",
                    &[
                        &username,
                        &scope_str,
                        &project_ref,
                        &label,
                        &token_hash,
                        &expires_at,
                        &ip_hash,
                        &user_agent,
                    ],
                )
                .await
                .map_err(|e| format!("cli_sessions insert failed: {e}"))?;
            let exp: SystemTime = row.get("expires_at");
            Ok(CliSessionRecord {
                id: row.get("id"),
                username: row.get("username"),
                scope,
                project_ref: row.get("project_ref"),
                label: row.get("label"),
                expires_at_ms: system_time_to_ms(exp),
            })
        })
    }

    fn list_active_cli_sessions<'a>(&'a self, now_ms: u64) -> BoxFuture<'a, Vec<CliSessionRecord>> {
        Box::pin(async move {
            let Ok(client) = self.pool.get().await else {
                return Vec::new();
            };
            let now_ts = ms_to_system_time(now_ms);
            let Ok(rows) = client
                .query(
                    "SELECT id::text AS id, username, scope, project_ref, label, expires_at
                     FROM cli_sessions
                     WHERE revoked_at IS NULL AND expires_at > $1
                     ORDER BY created_at DESC
                     LIMIT 200",
                    &[&now_ts],
                )
                .await
            else {
                return Vec::new();
            };
            rows.into_iter()
                .filter_map(|row| {
                    let scope_str: String = row.get("scope");
                    let scope = match scope_str.as_str() {
                        "admin" => CliSessionScope::Admin,
                        "project" => CliSessionScope::Project,
                        _ => return None,
                    };
                    let exp: SystemTime = row.get("expires_at");
                    Some(CliSessionRecord {
                        id: row.get("id"),
                        username: row.get("username"),
                        scope,
                        project_ref: row.get("project_ref"),
                        label: row.get("label"),
                        expires_at_ms: system_time_to_ms(exp),
                    })
                })
                .collect()
        })
    }

    fn revoke_cli_session_by_id<'a>(&'a self, id: &'a str, now_ms: u64) -> BoxFuture<'a, bool> {
        Box::pin(async move {
            let Ok(parsed_id) = Uuid::parse_str(id) else {
                return false;
            };
            let Ok(client) = self.pool.get().await else {
                return false;
            };
            let now_ts = ms_to_system_time(now_ms);
            client
                .execute(
                    "UPDATE cli_sessions
                     SET revoked_at = $2
                     WHERE id = $1 AND revoked_at IS NULL",
                    &[&parsed_id, &now_ts],
                )
                .await
                .map(|rows| rows > 0)
                .unwrap_or(false)
        })
    }
}

#[derive(Debug, Clone)]
pub struct StudioLoginInput {
    pub username: String,
    pub password: String,
    pub client_ip: String,
    pub user_agent: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StudioLoginOutcome {
    Succeeded {
        token: String,
        session: StudioSessionRecord,
    },
    InvalidCredentials,
    Locked {
        retry_after_seconds: u64,
    },
}

#[derive(Debug, Clone)]
struct FailureBucket {
    count: u32,
    window_ends_at_ms: u64,
    locked_until_ms: u64,
}

#[derive(Default)]
struct LockoutState {
    username_failures: HashMap<String, FailureBucket>,
    ip_failures: HashMap<String, FailureBucket>,
}

#[derive(Clone)]
pub struct StudioSessionManager {
    store: Arc<dyn StudioSessionStore>,
    expected_username: String,
    expected_password: String,
    max_failures: u32,
    failure_window_ms: u64,
    lockout_ms: u64,
    max_failure_buckets: usize,
    lockouts: Arc<Mutex<LockoutState>>,
}

fn secure_sha256_equal(actual: &str, expected: &str) -> bool {
    let d1 = Sha256::digest(actual.as_bytes());
    let d2 = Sha256::digest(expected.as_bytes());
    bool::from(d1.as_slice().ct_eq(d2.as_slice()))
}

fn generate_session_token() -> Result<String, String> {
    let rng = SystemRandom::new();
    let mut buf = [0u8; 32];
    rng.fill(&mut buf)
        .map_err(|_| "CSPRNG failure while generating Studio session token".to_owned())?;
    Ok(URL_SAFE_NO_PAD.encode(buf))
}

impl StudioSessionManager {
    pub fn new(
        store: Arc<dyn StudioSessionStore>,
        expected_username: impl Into<String>,
        expected_password: impl Into<String>,
    ) -> Self {
        Self {
            store,
            expected_username: expected_username.into(),
            expected_password: expected_password.into(),
            max_failures: DEFAULT_MAX_FAILURES,
            failure_window_ms: DEFAULT_FAILURE_WINDOW_MS,
            lockout_ms: DEFAULT_LOCKOUT_MS,
            max_failure_buckets: DEFAULT_MAX_FAILURE_BUCKETS,
            lockouts: Arc::new(Mutex::new(LockoutState::default())),
        }
    }

    pub fn with_lockout_policy(
        mut self,
        max_failures: u32,
        failure_window: Duration,
        lockout: Duration,
    ) -> Self {
        self.max_failures = max_failures.max(1);
        self.failure_window_ms = (failure_window.as_millis() as u64).max(1);
        self.lockout_ms = (lockout.as_millis() as u64).max(1);
        self
    }

    pub fn store(&self) -> &Arc<dyn StudioSessionStore> {
        &self.store
    }

    pub fn expected_username(&self) -> &str {
        &self.expected_username
    }

    fn bounded_bucket_key(
        buckets: &mut HashMap<String, FailureBucket>,
        requested: &str,
        now_ms: u64,
        max_buckets: usize,
    ) -> String {
        if buckets.contains_key(requested) {
            return requested.to_owned();
        }
        if buckets.len() >= max_buckets {
            buckets.retain(|_, b| b.window_ends_at_ms > now_ms || b.locked_until_ms > now_ms);
        }
        if buckets.len() < max_buckets {
            requested.to_owned()
        } else {
            OVERFLOW_FAILURE_BUCKET.to_owned()
        }
    }

    fn record_failure(
        buckets: &mut HashMap<String, FailureBucket>,
        key: &str,
        now_ms: u64,
        window_ms: u64,
        max_failures: u32,
        lockout_ms: u64,
    ) -> u64 {
        if let Some(prev) = buckets.get(key) {
            if prev.locked_until_ms > now_ms {
                return prev.locked_until_ms;
            }
        }
        let mut bucket = match buckets.get(key) {
            Some(prev) if prev.window_ends_at_ms > now_ms => prev.clone(),
            _ => FailureBucket {
                count: 0,
                window_ends_at_ms: now_ms.saturating_add(window_ms),
                locked_until_ms: 0,
            },
        };
        bucket.count = bucket.count.saturating_add(1);
        if bucket.count >= max_failures {
            bucket.locked_until_ms = now_ms.saturating_add(lockout_ms);
        }
        let locked_until = bucket.locked_until_ms;
        buckets.insert(key.to_owned(), bucket);
        locked_until
    }

    pub async fn login_at(
        &self,
        input: StudioLoginInput,
        now_ms: u64,
    ) -> Result<StudioLoginOutcome, String> {
        let norm_input = input.username.trim().to_ascii_lowercase();
        let norm_expected = self.expected_username.trim().to_ascii_lowercase();
        let user_matches = secure_sha256_equal(&norm_input, &norm_expected);
        let pass_matches = !self.expected_password.is_empty()
            && secure_sha256_equal(&input.password, &self.expected_password);

        let username_key = if user_matches {
            norm_expected
        } else {
            INVALID_USERNAME_BUCKET.to_owned()
        };
        let raw_ip = if input.client_ip.trim().is_empty() {
            "unknown"
        } else {
            input.client_ip.trim()
        };

        {
            let mut guard = self.lockouts.lock();
            let ip_key = Self::bounded_bucket_key(
                &mut guard.ip_failures,
                raw_ip,
                now_ms,
                self.max_failure_buckets,
            );
            let active_user_lock = guard
                .username_failures
                .get(&username_key)
                .map(|b| b.locked_until_ms)
                .unwrap_or(0);
            let active_ip_lock = guard
                .ip_failures
                .get(&ip_key)
                .map(|b| b.locked_until_ms)
                .unwrap_or(0);
            let existing_lock = active_user_lock.max(active_ip_lock);
            if existing_lock > now_ms {
                let retry_after_seconds =
                    existing_lock.saturating_sub(now_ms).div_ceil(1_000).max(1);
                return Ok(StudioLoginOutcome::Locked {
                    retry_after_seconds,
                });
            }

            if !user_matches || !pass_matches {
                let u_lock = Self::record_failure(
                    &mut guard.username_failures,
                    &username_key,
                    now_ms,
                    self.failure_window_ms,
                    self.max_failures,
                    self.lockout_ms,
                );
                let i_lock = Self::record_failure(
                    &mut guard.ip_failures,
                    &ip_key,
                    now_ms,
                    self.failure_window_ms,
                    self.max_failures,
                    self.lockout_ms,
                );
                let locked_until = u_lock.max(i_lock);
                if locked_until > now_ms {
                    let retry_after_seconds =
                        locked_until.saturating_sub(now_ms).div_ceil(1_000).max(1);
                    return Ok(StudioLoginOutcome::Locked {
                        retry_after_seconds,
                    });
                }
                return Ok(StudioLoginOutcome::InvalidCredentials);
            }

            guard.username_failures.remove(&username_key);
            guard.ip_failures.remove(&ip_key);
        }

        let token = generate_session_token()?;
        let token_hash = sha256_hex(&token);
        let expires_at_ms = now_ms.saturating_add(STUDIO_SESSION_TTL_MS);
        let ip_hash = sha256_hex(raw_ip);
        let truncated_ua: String = input.user_agent.chars().take(512).collect();
        let session = self
            .store
            .create_studio_session(
                &self.expected_username,
                &token_hash,
                expires_at_ms,
                &ip_hash,
                &truncated_ua,
            )
            .await?;
        Ok(StudioLoginOutcome::Succeeded { token, session })
    }

    pub async fn verify_at(&self, raw_token: &str, now_ms: u64) -> Option<StudioSessionRecord> {
        if raw_token.is_empty() {
            return None;
        }
        let hash = sha256_hex(raw_token);
        self.store.find_active_studio_session(&hash, now_ms).await
    }

    pub async fn refresh_at(
        &self,
        raw_token: &str,
        client_ip: &str,
        user_agent: &str,
        now_ms: u64,
    ) -> Option<(String, StudioSessionRecord)> {
        if raw_token.is_empty() {
            return None;
        }
        let next_token = generate_session_token().ok()?;
        let current_hash = sha256_hex(raw_token);
        let next_hash = sha256_hex(&next_token);
        let next_expires_ms = now_ms.saturating_add(STUDIO_SESSION_TTL_MS);
        let ip_hash = sha256_hex(client_ip);
        let truncated_ua: String = user_agent.chars().take(512).collect();
        let rotated = self
            .store
            .rotate_studio_session(
                &current_hash,
                &next_hash,
                next_expires_ms,
                &ip_hash,
                &truncated_ua,
                now_ms,
            )
            .await?;
        Some((next_token, rotated))
    }

    pub async fn revoke_at(&self, raw_token: &str, now_ms: u64) -> bool {
        if raw_token.is_empty() {
            return false;
        }
        let hash = sha256_hex(raw_token);
        self.store.revoke_studio_session(&hash, now_ms).await
    }

    pub async fn verify_cli_at(&self, raw_token: &str, now_ms: u64) -> Option<CliSessionRecord> {
        if !is_cli_session_token(raw_token) {
            return None;
        }
        let hash = sha256_hex(raw_token);
        self.store.find_active_cli_session(&hash, now_ms).await
    }

    pub async fn revoke_cli_at(&self, raw_token: &str, now_ms: u64) -> bool {
        if !is_cli_session_token(raw_token) {
            return false;
        }
        let hash = sha256_hex(raw_token);
        self.store.revoke_cli_session(&hash, now_ms).await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn issue_cli_session_at(
        &self,
        username: &str,
        scope: CliSessionScope,
        project_ref: Option<&str>,
        label: &str,
        client_ip: &str,
        user_agent: &str,
        ttl_ms: u64,
        now_ms: u64,
    ) -> Result<(String, CliSessionRecord), String> {
        let normalized_project_ref = match scope {
            CliSessionScope::Admin => None,
            CliSessionScope::Project => {
                let Some(r) = project_ref.map(str::trim).filter(|s| !s.is_empty()) else {
                    return Err(
                        "project_ref is required for project-scoped CLI sessions".to_owned()
                    );
                };
                Some(r)
            }
        };
        let suffix = generate_session_token()?;
        let raw_token = format!("{CLI_TOKEN_PREFIX}{suffix}");
        let token_hash = sha256_hex(&raw_token);
        let ip_hash = sha256_hex(if client_ip.trim().is_empty() {
            "unknown"
        } else {
            client_ip.trim()
        });
        let truncated_label: String = label.trim().chars().take(128).collect();
        let truncated_ua: String = user_agent.chars().take(512).collect();
        let expires_at_ms = now_ms.saturating_add(ttl_ms.max(60_000));
        let record = self
            .store
            .create_cli_session(
                username,
                scope,
                normalized_project_ref,
                &truncated_label,
                &token_hash,
                expires_at_ms,
                &ip_hash,
                &truncated_ua,
            )
            .await?;
        Ok((raw_token, record))
    }

    pub async fn list_cli_sessions_at(&self, now_ms: u64) -> Vec<CliSessionRecord> {
        self.store.list_active_cli_sessions(now_ms).await
    }

    pub async fn revoke_cli_session_id_at(&self, id: &str, now_ms: u64) -> bool {
        if id.trim().is_empty() {
            return false;
        }
        self.store.revoke_cli_session_by_id(id.trim(), now_ms).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn studio_session_login_rotate_revoke_and_lockout_work() {
        let store = Arc::new(InMemoryStudioSessionStore::new());
        let mgr = StudioSessionManager::new(store, "admin", "s3cr3t-studio-pw")
            .with_lockout_policy(3, Duration::from_secs(60), Duration::from_secs(120));

        let t0 = 1_750_000_000_000u64;
        // 2 failures -> InvalidCredentials; 3rd failure -> Locked
        for attempt in 1..=3 {
            let outcome = mgr
                .login_at(
                    StudioLoginInput {
                        username: "ADMIN".into(),
                        password: "wrong".into(),
                        client_ip: "10.0.0.8".into(),
                        user_agent: "Mozilla/5.0".into(),
                    },
                    t0 + attempt * 100,
                )
                .await
                .unwrap();
            if attempt < 3 {
                assert_eq!(outcome, StudioLoginOutcome::InvalidCredentials);
            } else {
                assert!(matches!(
                    outcome,
                    StudioLoginOutcome::Locked {
                        retry_after_seconds: 120
                    }
                ));
            }
        }

        // After lockout expires, valid login succeeds
        let t_after = t0 + 200_000;
        let outcome = mgr
            .login_at(
                StudioLoginInput {
                    username: " Admin ".into(),
                    password: "s3cr3t-studio-pw".into(),
                    client_ip: "10.0.0.8".into(),
                    user_agent: "Mozilla/5.0".into(),
                },
                t_after,
            )
            .await
            .unwrap();
        let StudioLoginOutcome::Succeeded { token, session } = outcome else {
            panic!("expected login success");
        };
        assert_eq!(session.username, "admin");
        assert!(mgr.verify_at(&token, t_after + 1_000).await.is_some());

        // Rotate invalidates old token and activates new token
        let (next_token, rotated) = mgr
            .refresh_at(&token, "10.0.0.8", "Mozilla/5.0", t_after + 5_000)
            .await
            .expect("refresh succeeds");
        assert_ne!(next_token, token);
        assert_eq!(rotated.id, session.id);
        assert!(mgr.verify_at(&token, t_after + 6_000).await.is_none());
        assert!(mgr.verify_at(&next_token, t_after + 6_000).await.is_some());

        // Revoke invalidates rotated token
        assert!(mgr.revoke_at(&next_token, t_after + 7_000).await);
        assert!(mgr.verify_at(&next_token, t_after + 8_000).await.is_none());
    }
}
