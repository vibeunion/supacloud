use std::path::{Path, PathBuf};

pub const DEFAULT_STUDIO_HOST_BIND: &str = "0.0.0.0:8080";
pub const SUPABASE_COMPAT_API_VERSION: &str = "2024-01-01";
pub const PLATFORM_VERSION: &str = env!("CARGO_PKG_VERSION");

#[derive(Debug, Clone)]
pub struct StudioHostConfig {
    pub bind_addr: String,
    pub web_console_dir: Option<PathBuf>,
    pub acme_http_webroot: PathBuf,
    pub database_url: Option<String>,
    pub master_token: Option<String>,
    pub studio_admin_username: String,
    pub studio_admin_password: String,
    pub secrets_encryption_key: String,
    pub metrics_token: Option<String>,
    pub grafana_upstream_url: Option<String>,
    pub data_gateway_url: String,
    pub opsd_url: String,
    pub realtime_upstream_url: String,
    pub realtime_control_token: Option<String>,
    pub base_domain: String,
    pub edge_runtime_bin: String,
    pub bootstrap_setup_completed: bool,
    pub rate_limit_max: u32,
}

impl Default for StudioHostConfig {
    fn default() -> Self {
        Self {
            bind_addr: DEFAULT_STUDIO_HOST_BIND.to_owned(),
            web_console_dir: resolve_web_console_dir(None),
            acme_http_webroot: PathBuf::from("/var/lib/supacloud/acme-webroot"),
            database_url: None,
            master_token: None,
            studio_admin_username: "admin".to_owned(),
            studio_admin_password: String::new(),
            secrets_encryption_key: "supacloud-default-dev-encryption-key-change-me".to_owned(),
            metrics_token: None,
            grafana_upstream_url: None,
            data_gateway_url: "http://127.0.0.1:9112".to_owned(),
            opsd_url: "http://127.0.0.1:9110".to_owned(),
            realtime_upstream_url: "http://127.0.0.1:4000".to_owned(),
            realtime_control_token: None,
            base_domain: "supacloud.local".to_owned(),
            edge_runtime_bin: "supacloud-edge-runtime".to_owned(),
            bootstrap_setup_completed: true,
            rate_limit_max: 600,
        }
    }
}

impl StudioHostConfig {
    pub fn from_env() -> Self {
        let host = std::env::var("SUPACLOUD_API_HOST")
            .ok()
            .filter(|v| !v.trim().is_empty())
            .unwrap_or_else(|| "0.0.0.0".to_owned());
        let port = std::env::var("SUPACLOUD_API_PORT")
            .or_else(|_| std::env::var("PORT"))
            .ok()
            .and_then(|v| v.trim().parse::<u16>().ok())
            .unwrap_or(8080);
        let bind_addr = std::env::var("SUPACLOUD_API_BIND")
            .ok()
            .filter(|v| !v.trim().is_empty())
            .unwrap_or_else(|| format!("{host}:{port}"));

        let explicit_console = std::env::var("WEB_CONSOLE_DIR")
            .or_else(|_| std::env::var("SUPACLOUD_WEB_CONSOLE_DIR"))
            .ok()
            .filter(|v| !v.trim().is_empty());

        let acme_http_webroot = std::env::var("ACME_HTTP_WEBROOT")
            .ok()
            .filter(|v| !v.trim().is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("/var/lib/supacloud/acme-webroot"));

        let database_url = std::env::var("META_DB_URL")
            .or_else(|_| std::env::var("DATABASE_URL"))
            .ok()
            .filter(|v| !v.trim().is_empty());

        let master_token = std::env::var("MASTER_TOKEN")
            .or_else(|_| std::env::var("SUPACLOUD_MASTER_TOKEN"))
            .ok()
            .filter(|v| !v.trim().is_empty());

        let studio_admin_username = std::env::var("STUDIO_ADMIN_USERNAME")
            .ok()
            .filter(|v| !v.trim().is_empty())
            .unwrap_or_else(|| "admin".to_owned());
        let studio_admin_password = std::env::var("STUDIO_ADMIN_PASSWORD")
            .ok()
            .unwrap_or_default();

        let secrets_encryption_key = std::env::var("SECRETS_ENCRYPTION_KEY")
            .or_else(|_| std::env::var("SUPACLOUD_SECRETS_KEY"))
            .ok()
            .filter(|v| !v.trim().is_empty())
            .unwrap_or_else(|| {
                master_token
                    .clone()
                    .unwrap_or_else(|| "supacloud-default-dev-encryption-key-change-me".to_owned())
            });

        let metrics_token = std::env::var("SUPACLOUD_METRICS_TOKEN")
            .ok()
            .filter(|v| !v.trim().is_empty());

        let grafana_upstream_url = std::env::var("GRAFANA_UPSTREAM_URL")
            .ok()
            .filter(|v| !v.trim().is_empty());

        let data_gateway_url = std::env::var("SUPACLOUD_DATA_GATEWAY_URL")
            .ok()
            .filter(|v| !v.trim().is_empty())
            .or_else(|| {
                std::env::var("DATA_GATEWAY_INTERNAL_URL")
                    .ok()
                    .filter(|v| !v.trim().is_empty())
            })
            .unwrap_or_else(|| "http://127.0.0.1:9112".to_owned());

        let opsd_url = std::env::var("SUPACLOUD_OPSD_URL")
            .ok()
            .filter(|v| !v.trim().is_empty())
            .or_else(|| {
                std::env::var("OPSD_INTERNAL_URL")
                    .ok()
                    .filter(|v| !v.trim().is_empty())
            })
            .unwrap_or_else(|| "http://127.0.0.1:9110".to_owned());

        let realtime_upstream_url = std::env::var("REALTIME_ADMIN_URL")
            .ok()
            .filter(|v| !v.trim().is_empty())
            .or_else(|| {
                std::env::var("REALTIME_GATEWAY_URL")
                    .ok()
                    .filter(|v| !v.trim().is_empty())
            })
            .or_else(|| {
                std::env::var("REALTIME_UPSTREAM_URL")
                    .ok()
                    .filter(|v| !v.trim().is_empty())
            })
            .unwrap_or_else(|| "http://127.0.0.1:4000".to_owned());

        let realtime_control_token = std::env::var("REALTIME_CONTROL_TOKEN")
            .ok()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .or_else(|| {
                read_env_file_var(
                    "/etc/supabase/realtime-gateway.env",
                    "REALTIME_CONTROL_TOKEN",
                )
            });

        let base_domain = std::env::var("BASE_DOMAIN")
            .ok()
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty())
            .or_else(|| {
                std::env::var("SUPABASE_PUBLIC_DOMAIN")
                    .ok()
                    .map(|s| s.trim().trim_start_matches("api.").to_ascii_lowercase())
                    .filter(|s| !s.is_empty())
            })
            .unwrap_or_else(|| "supacloud.local".to_owned());

        let edge_runtime_bin = std::env::var("SUPACLOUD_EDGE_RUNTIME_BIN")
            .ok()
            .filter(|v| !v.trim().is_empty())
            .unwrap_or_else(|| "supacloud-edge-runtime".to_owned());

        let bootstrap_setup_completed = std::env::var("SUPACLOUD_SETUP_COMPLETED")
            .map(|v| !matches!(v.trim(), "0" | "false" | "FALSE"))
            .unwrap_or_else(|_| master_token.is_some() || !studio_admin_password.is_empty());

        Self {
            bind_addr,
            web_console_dir: resolve_web_console_dir(explicit_console.as_deref()),
            acme_http_webroot,
            database_url,
            master_token,
            studio_admin_username,
            studio_admin_password,
            secrets_encryption_key,
            metrics_token,
            grafana_upstream_url,
            data_gateway_url,
            opsd_url,
            realtime_upstream_url,
            realtime_control_token,
            base_domain,
            edge_runtime_bin,
            bootstrap_setup_completed,
            rate_limit_max: 600,
        }
    }
}

fn read_env_file_var(path: &str, key: &str) -> Option<String> {
    let content = std::fs::read_to_string(path).ok()?;
    for line in content.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        if let Some((k, v)) = trimmed.split_once('=') {
            if k.trim() == key {
                let val = v.trim().trim_matches('"').trim_matches('\'').to_owned();
                if !val.is_empty() {
                    return Some(val);
                }
            }
        }
    }
    None
}

/// Resolves the Studio `web-console` build directory in priority order:
/// 1. Explicit directory argument / `WEB_CONSOLE_DIR`
/// 2. `/opt/supacloud/web-console` or `/usr/share/supacloud/web-console`
/// 3. Monorepo `packages/web-console/build` relative to `current_dir()`
pub fn resolve_web_console_dir(explicit: Option<&str>) -> Option<PathBuf> {
    if let Some(raw) = explicit {
        let p = Path::new(raw);
        if p.is_dir() {
            return p.canonicalize().ok().or_else(|| Some(p.to_path_buf()));
        }
    }

    let mut candidates = vec![
        PathBuf::from("/opt/supacloud/web-console"),
        PathBuf::from("/usr/share/supacloud/web-console"),
    ];
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.join("packages/web-console/build"));
        if let Some(parent) = cwd.parent() {
            candidates.push(parent.join("packages/web-console/build"));
        }
    }

    for candidate in candidates {
        if candidate.join("index.html").is_file() {
            return candidate.canonicalize().ok().or(Some(candidate));
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_upstream_ports_match_opsd_and_data_gateway_daemons() {
        let cfg = StudioHostConfig::default();
        assert_eq!(cfg.opsd_url, "http://127.0.0.1:9110");
        assert_eq!(cfg.data_gateway_url, "http://127.0.0.1:9112");
        assert!(!cfg.opsd_url.ends_with(":9090"));
    }
}
