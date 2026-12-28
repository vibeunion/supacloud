//! Private `0600` operator credential store, host inventory store, and production execution policy.
//!
//! Reads and writes unified TS-compatible `admin-credentials.json` and `admin-hosts.json` under
//! `~/.config/supacloud` while maintaining read fallbacks to legacy `admin-auth.json` and
//! legacy Rust host entries.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::fs::{self, OpenOptions};
use std::io::Write;
#[cfg(unix)]
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use uuid::Uuid;

pub fn default_supacloud_config_dir() -> PathBuf {
    if let Ok(explicit) = std::env::var("SUPACLOUD_CONFIG_DIR") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    if let Ok(xdg) = std::env::var("XDG_CONFIG_HOME") {
        let trimmed = xdg.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed).join("supacloud");
        }
    }
    if let Ok(home) = std::env::var("HOME") {
        let trimmed = home.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed).join(".config").join("supacloud");
        }
    }
    if let Ok(explicit) = std::env::var("SUPACLOUD_ADMIN_HOME") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    PathBuf::from(".config").join("supacloud")
}

pub fn is_read_only_env() -> bool {
    std::env::var("SUPACLOUD_READ_ONLY")
        .ok()
        .map(|v| {
            matches!(
                v.trim().to_ascii_lowercase().as_str(),
                "1" | "true" | "yes" | "on"
            )
        })
        .unwrap_or(false)
}

pub fn resolve_api_url_from_env() -> Option<String> {
    for key in [
        "SUPACLOUD_API_URL",
        "SUPACLOUD_MANAGEMENT_API_URL",
        "MANAGEMENT_API_URL",
    ] {
        if let Ok(val) = std::env::var(key) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.trim_end_matches('/').to_owned());
            }
        }
    }
    None
}

pub fn normalize_environment_name(raw: Option<&str>) -> Result<String, String> {
    let name = raw.unwrap_or("production").trim().to_ascii_lowercase();
    match name.as_str() {
        "prod" | "production" => Ok("production".to_owned()),
        "stage" | "staging" => Ok("staging".to_owned()),
        "dev" | "development" | "local" => Ok("development".to_owned()),
        other
            if !other.is_empty()
                && other
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_') =>
        {
            Ok(other.to_owned())
        }
        other => Err(format!("invalid environment name: '{other}'")),
    }
}

fn write_private_json_value(path: &Path, value: &Value) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| format!("invalid store path {}", path.display()))?;
    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));

    let payload = serde_json::to_vec_pretty(value).map_err(|e| e.to_string())?;
    let temp = parent.join(format!(
        ".{}.tmp-{}",
        path.file_name().and_then(|s| s.to_str()).unwrap_or("store"),
        Uuid::new_v4()
    ));

    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    opts.mode(0o600);
    let mut f = opts.open(&temp).map_err(|e| e.to_string())?;
    if let Err(err) = f.write_all(&payload).and_then(|()| f.sync_all()) {
        let _ = fs::remove_file(&temp);
        return Err(err.to_string());
    }
    drop(f);
    #[cfg(unix)]
    let _ = fs::set_permissions(&temp, fs::Permissions::from_mode(0o600));
    fs::rename(&temp, path).map_err(|e| {
        let _ = fs::remove_file(&temp);
        e.to_string()
    })
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AdminAuthProfile {
    pub api_url: String,
    pub api_token: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct AdminAuthStoreData {
    pub active_env: Option<String>,
    pub profiles: BTreeMap<String, AdminAuthProfile>,
}

fn parse_admin_auth_doc(val: &Value) -> Option<AdminAuthStoreData> {
    let obj = val.as_object()?;
    let active_env = obj
        .get("defaultProfile")
        .or_else(|| obj.get("active_env"))
        .or_else(|| obj.get("activeEnv"))
        .and_then(Value::as_str)
        .map(str::to_owned);
    let raw_profiles = obj.get("profiles")?.as_object()?;
    let mut profiles = BTreeMap::new();
    for (k, v) in raw_profiles {
        let api_url = v
            .get("apiUrl")
            .or_else(|| v.get("api_url"))
            .and_then(Value::as_str)?
            .trim_end_matches('/')
            .to_owned();
        let api_token = v
            .get("apiToken")
            .or_else(|| v.get("api_token"))
            .or_else(|| v.get("token"))
            .and_then(Value::as_str)?
            .trim()
            .to_owned();
        if api_url.is_empty() || api_token.is_empty() {
            continue;
        }
        let updated_at = v
            .get("updatedAt")
            .or_else(|| v.get("updated_at"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        profiles.insert(
            k.clone(),
            AdminAuthProfile {
                api_url,
                api_token,
                updated_at,
            },
        );
    }
    Some(AdminAuthStoreData {
        active_env,
        profiles,
    })
}

pub struct AdminAuthStore {
    path: PathBuf,
    legacy_path: PathBuf,
}

impl AdminAuthStore {
    pub fn new(config_dir: &Path) -> Self {
        Self {
            path: config_dir.join("admin-credentials.json"),
            legacy_path: config_dir.join("admin-auth.json"),
        }
    }

    pub fn load(&self) -> Result<AdminAuthStoreData, String> {
        let mut candidates = vec![self.path.clone(), self.legacy_path.clone()];
        if let Ok(legacy_home) = std::env::var("SUPACLOUD_ADMIN_HOME") {
            let lh = PathBuf::from(legacy_home.trim());
            if lh != self.path.parent().unwrap_or(Path::new("")) {
                candidates.push(lh.join("admin-auth.json"));
            }
        }
        for cand in candidates {
            if !cand.exists() {
                continue;
            }
            let raw = fs::read_to_string(&cand).map_err(|e| e.to_string())?;
            let val: Value =
                serde_json::from_str(&raw).map_err(|e| format!("corrupt admin auth store: {e}"))?;
            if let Some(parsed) = parse_admin_auth_doc(&val) {
                return Ok(parsed);
            }
        }
        Ok(AdminAuthStoreData::default())
    }

    fn persist(&self, data: &AdminAuthStoreData) -> Result<(), String> {
        let mut profiles_obj = serde_json::Map::new();
        for (env_name, prof) in &data.profiles {
            profiles_obj.insert(
                env_name.clone(),
                json!({
                    "apiUrl": prof.api_url,
                    "apiToken": prof.api_token,
                    "scope": "admin",
                    "environment": env_name,
                    "updatedAt": prof.updated_at,
                }),
            );
        }
        let mut root = serde_json::Map::new();
        root.insert("version".to_owned(), Value::from(1));
        if let Some(ref active) = data.active_env {
            root.insert("defaultProfile".to_owned(), Value::String(active.clone()));
        }
        root.insert("profiles".to_owned(), Value::Object(profiles_obj));
        write_private_json_value(&self.path, &Value::Object(root))
    }

    pub fn save_profile(&self, env_name: &str, api_url: &str, token: &str) -> Result<(), String> {
        let env_norm = normalize_environment_name(Some(env_name))?;
        let parsed = url::Url::parse(api_url).map_err(|e| format!("invalid API URL: {e}"))?;
        if !matches!(parsed.scheme(), "http" | "https") {
            return Err("API URL must use http:// or https://".to_owned());
        }
        if token.trim().is_empty() {
            return Err("API token must not be empty".to_owned());
        }
        let mut data = self.load()?;
        data.active_env = Some(env_norm.clone());
        data.profiles.insert(
            env_norm,
            AdminAuthProfile {
                api_url: api_url.trim_end_matches('/').to_owned(),
                api_token: token.trim().to_owned(),
                updated_at: jiff::Timestamp::now().to_string(),
            },
        );
        self.persist(&data)
    }

    pub fn remove_profile(&self, env_name: &str) -> Result<bool, String> {
        let env_norm = normalize_environment_name(Some(env_name))?;
        let mut data = self.load()?;
        let existed = data.profiles.remove(&env_norm).is_some();
        if data.active_env.as_deref() == Some(env_norm.as_str()) {
            data.active_env = data.profiles.keys().next().cloned();
        }
        self.persist(&data)?;
        Ok(existed)
    }

    pub fn clear_all(&self) -> Result<bool, String> {
        let data = self.load()?;
        let had_any = !data.profiles.is_empty();
        self.persist(&AdminAuthStoreData::default())?;
        Ok(had_any)
    }

    pub fn resolve_credentials(
        &self,
        requested_env: Option<&str>,
    ) -> Result<Option<(String, AdminAuthProfile)>, String> {
        // Explicitly reject SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY for platform admin operations.
        if let (Some(url), Ok(tok)) = (
            resolve_api_url_from_env(),
            std::env::var("SUPACLOUD_API_TOKEN"),
        ) {
            if !tok.trim().is_empty() {
                let env_from_var = std::env::var("SUPACLOUD_ENV").ok();
                let env_norm =
                    normalize_environment_name(requested_env.or(env_from_var.as_deref()))?;
                return Ok(Some((
                    env_norm,
                    AdminAuthProfile {
                        api_url: url,
                        api_token: tok.trim().to_owned(),
                        updated_at: "env".to_owned(),
                    },
                )));
            }
        }
        let data = self.load()?;
        let target_env = match requested_env {
            Some(e) => normalize_environment_name(Some(e))?,
            None => data
                .active_env
                .clone()
                .unwrap_or_else(|| "production".to_owned()),
        };
        Ok(data
            .profiles
            .get(&target_env)
            .cloned()
            .map(|p| (target_env, p)))
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AdminHostEntry {
    pub alias: String,
    pub hostname: String,
    pub port: u16,
    pub user: String,
    pub ssh_host_fingerprint: String,
    pub identity_file: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct AdminHostStoreData {
    pub active_host: Option<String>,
    pub hosts: BTreeMap<String, AdminHostEntry>,
}

fn parse_admin_hosts_doc(val: &Value) -> Option<AdminHostStoreData> {
    let obj = val.as_object()?;
    let active_host = obj
        .get("defaultHost")
        .or_else(|| obj.get("active_host"))
        .and_then(Value::as_str)
        .map(str::to_owned);
    let raw_hosts = obj.get("hosts")?.as_object()?;
    let mut hosts = BTreeMap::new();
    for (alias, entry) in raw_hosts {
        let hostname = entry
            .get("host")
            .or_else(|| entry.get("hostname"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)?;
        let user = entry
            .get("sshUser")
            .or_else(|| entry.get("user"))
            .and_then(Value::as_str)
            .unwrap_or("root")
            .to_owned();
        let port = entry
            .get("sshPort")
            .or_else(|| entry.get("port"))
            .and_then(Value::as_u64)
            .and_then(|p| u16::try_from(p).ok())
            .unwrap_or(22);
        let ssh_host_fingerprint = entry
            .get("sshHostFingerprint")
            .or_else(|| entry.get("ssh_host_fingerprint"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        let identity_file = entry
            .get("sshKey")
            .or_else(|| entry.get("identity_file"))
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .map(str::to_owned);
        hosts.insert(
            alias.clone(),
            AdminHostEntry {
                alias: alias.clone(),
                hostname,
                port,
                user,
                ssh_host_fingerprint,
                identity_file,
            },
        );
    }
    Some(AdminHostStoreData { active_host, hosts })
}

pub struct AdminHostStore {
    path: PathBuf,
}

impl AdminHostStore {
    pub fn new(config_dir: &Path) -> Self {
        Self {
            path: config_dir.join("admin-hosts.json"),
        }
    }

    pub fn load(&self) -> Result<AdminHostStoreData, String> {
        let mut candidates = vec![self.path.clone()];
        if let Ok(legacy_home) = std::env::var("SUPACLOUD_ADMIN_HOME") {
            let p = PathBuf::from(legacy_home.trim()).join("admin-hosts.json");
            if p != self.path {
                candidates.push(p);
            }
        }
        for cand in candidates {
            if !cand.exists() {
                continue;
            }
            let raw = fs::read_to_string(&cand).map_err(|e| e.to_string())?;
            let val: Value =
                serde_json::from_str(&raw).map_err(|e| format!("corrupt admin host store: {e}"))?;
            if let Some(parsed) = parse_admin_hosts_doc(&val) {
                return Ok(parsed);
            }
        }
        Ok(AdminHostStoreData::default())
    }

    fn persist(&self, data: &AdminHostStoreData) -> Result<(), String> {
        let mut hosts_obj = serde_json::Map::new();
        for (alias, entry) in &data.hosts {
            let mut h = serde_json::Map::new();
            h.insert("host".to_owned(), Value::String(entry.hostname.clone()));
            h.insert("sshUser".to_owned(), Value::String(entry.user.clone()));
            h.insert("sshPort".to_owned(), Value::from(entry.port));
            if let Some(ref key) = entry.identity_file {
                h.insert("sshKey".to_owned(), Value::String(key.clone()));
            }
            h.insert(
                "sshHostFingerprint".to_owned(),
                Value::String(entry.ssh_host_fingerprint.clone()),
            );
            h.insert(
                "updatedAt".to_owned(),
                Value::String(jiff::Timestamp::now().to_string()),
            );
            hosts_obj.insert(alias.clone(), Value::Object(h));
        }
        let mut root = serde_json::Map::new();
        root.insert("version".to_owned(), Value::from(1));
        if let Some(ref active) = data.active_host {
            root.insert("defaultHost".to_owned(), Value::String(active.clone()));
        }
        root.insert("hosts".to_owned(), Value::Object(hosts_obj));
        write_private_json_value(&self.path, &Value::Object(root))
    }

    pub fn upsert_host(&self, entry: AdminHostEntry) -> Result<(), String> {
        crate::ssh_transport::validate_ssh_fingerprint(&entry.ssh_host_fingerprint)?;
        let mut data = self.load()?;
        if data.active_host.is_none() {
            data.active_host = Some(entry.alias.clone());
        }
        data.hosts.insert(entry.alias.clone(), entry);
        self.persist(&data)
    }

    pub fn set_active(&self, alias: &str) -> Result<(), String> {
        let mut data = self.load()?;
        if !data.hosts.contains_key(alias) {
            return Err(format!("unknown host alias '{alias}'"));
        }
        data.active_host = Some(alias.to_owned());
        self.persist(&data)
    }

    pub fn remove_host(&self, alias: &str) -> Result<bool, String> {
        let mut data = self.load()?;
        let removed = data.hosts.remove(alias).is_some();
        if data.active_host.as_deref() == Some(alias) {
            data.active_host = data.hosts.keys().next().cloned();
        }
        self.persist(&data)?;
        Ok(removed)
    }

    pub fn resolve_active_or_env(
        &self,
        requested_alias: Option<&str>,
    ) -> Result<AdminHostEntry, String> {
        let data = self.load()?;
        if let Some(alias) = requested_alias.or(data.active_host.as_deref()) {
            if let Some(entry) = data.hosts.get(alias) {
                return Ok(entry.clone());
            }
            if requested_alias.is_some() {
                return Err(format!("host '{alias}' not found"));
            }
        }
        if let Ok(hostname) = std::env::var("SUPACLOUD_HOST") {
            let trimmed = hostname.trim();
            if !trimmed.is_empty() {
                let fp = std::env::var("SUPACLOUD_SSH_HOST_FINGERPRINT")
                    .ok()
                    .filter(|s| !s.trim().is_empty())
                    .ok_or_else(|| {
                        "SSH host fingerprint is not configured; set SUPACLOUD_SSH_HOST_FINGERPRINT"
                            .to_owned()
                    })?;
                crate::ssh_transport::validate_ssh_fingerprint(&fp)?;
                let port = std::env::var("SUPACLOUD_SSH_PORT")
                    .ok()
                    .and_then(|p| p.trim().parse::<u16>().ok())
                    .unwrap_or(22);
                let user = std::env::var("SUPACLOUD_SSH_USER")
                    .ok()
                    .filter(|u| !u.trim().is_empty())
                    .unwrap_or_else(|| "root".to_owned());
                let identity_file = std::env::var("SUPACLOUD_SSH_KEY")
                    .ok()
                    .filter(|k| !k.trim().is_empty());
                return Ok(AdminHostEntry {
                    alias: trimmed.to_owned(),
                    hostname: trimmed.to_owned(),
                    port,
                    user,
                    ssh_host_fingerprint: fp,
                    identity_file,
                });
            }
        }
        Err(
            "no active SSH host configured; run `supacloud-admin host add` or set SUPACLOUD_HOST"
                .to_owned(),
        )
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AdminMutationTier {
    ReadOnly,
    Mutating,
    Destructive,
}

/// Enforces `SUPACLOUD_READ_ONLY` and production safety confirmation rules
/// (`--yes` + matching `--confirm-target` / `--confirm-production`).
pub fn authorize_admin_execution_with_read_only(
    environment: &str,
    tier: AdminMutationTier,
    expected_target: Option<&str>,
    yes_flag: bool,
    confirmed_target: Option<&str>,
    read_only: bool,
) -> Result<(), String> {
    if read_only && tier != AdminMutationTier::ReadOnly {
        return Err("mutation blocked because SUPACLOUD_READ_ONLY is enabled".to_owned());
    }
    match tier {
        AdminMutationTier::ReadOnly => Ok(()),
        AdminMutationTier::Mutating => {
            if environment == "production" && !yes_flag {
                return Err("production mutation requires explicit --yes confirmation".to_owned());
            }
            Ok(())
        }
        AdminMutationTier::Destructive => {
            if !yes_flag {
                return Err("destructive operation requires --yes".to_owned());
            }
            if environment == "production" {
                let Some(expected) = expected_target else {
                    return Err(
                        "destructive production operation missing target identifier".to_owned()
                    );
                };
                let matched = confirmed_target.is_some_and(|c| {
                    c == expected
                        || c == format!("platform:{expected}")
                        || c == format!("host:{expected}")
                });
                if !matched {
                    return Err(format!(
                        "destructive production operation requires --confirm-target {expected}"
                    ));
                }
            }
            Ok(())
        }
    }
}

pub fn authorize_admin_execution(
    environment: &str,
    tier: AdminMutationTier,
    expected_target: Option<&str>,
    yes_flag: bool,
    confirmed_target: Option<&str>,
) -> Result<(), String> {
    authorize_admin_execution_with_read_only(
        environment,
        tier,
        expected_target,
        yes_flag,
        confirmed_target,
        is_read_only_env(),
    )
}
