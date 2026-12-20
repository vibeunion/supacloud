//! Control-plane environment configuration, non-clobbering `.env` loader, and region catalog.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use supacloud_runtime_core::uds::ServiceEndpoint;
use supacloud_studio_host::resolve_web_console_dir_from_env;

pub const DEFAULT_CONTROL_BFF_PORT: u16 = 8080;
pub const DEFAULT_SUPACLOUD_VERSION: &str = "0.170.0";
pub const SUPABASE_COMPAT_API_VERSION: &str = "2024-01-01";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RegionCatalogEntry {
    pub code: &'static str,
    pub name: &'static str,
    pub continent: &'static str,
}

pub const AVAILABLE_REGIONS: &[RegionCatalogEntry] = &[
    RegionCatalogEntry {
        code: "local",
        name: "Local",
        continent: "local",
    },
    RegionCatalogEntry {
        code: "us-east-1",
        name: "US East (N. Virginia)",
        continent: "americas",
    },
    RegionCatalogEntry {
        code: "us-west-1",
        name: "US West (N. California)",
        continent: "americas",
    },
    RegionCatalogEntry {
        code: "eu-west-1",
        name: "EU (Ireland)",
        continent: "emea",
    },
    RegionCatalogEntry {
        code: "ap-southeast-1",
        name: "Asia Pacific (Singapore)",
        continent: "apac",
    },
];

pub fn is_known_region(code: &str) -> bool {
    AVAILABLE_REGIONS.iter().any(|r| r.code == code)
}

/// Parses a `.env`-formatted file into key-value pairs without mutating global environment state.
pub fn parse_dotenv_file(path: &Path) -> BTreeMap<String, String> {
    let mut map = BTreeMap::new();
    let Ok(raw) = fs::read_to_string(path) else {
        return map;
    };
    for raw_line in raw.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let Some((k, v)) = line.split_once('=') else {
            continue;
        };
        let key = k.trim();
        if key.is_empty() {
            continue;
        }
        let mut val = v.trim();
        if ((val.starts_with('"') && val.ends_with('"'))
            || (val.starts_with('\'') && val.ends_with('\'')))
            && val.len() >= 2
        {
            val = &val[1..val.len() - 1];
        }
        map.entry(key.to_owned()).or_insert_with(|| val.to_owned());
    }
    map
}

#[derive(Debug, Clone)]
pub struct ControlBffConfig {
    pub bind_host: String,
    pub port: u16,
    pub node_env: String,
    pub version: String,
    pub database_url: String,
    pub master_token: String,
    pub jwt_secret: String,
    pub base_domain: String,
    pub dashboard_username: String,
    pub dashboard_password: String,
    pub metrics_token: Option<String>,
    pub web_console_dir: PathBuf,
    pub acme_http_webroot: PathBuf,
    pub grafana_url: String,
    pub opsd_endpoint: ServiceEndpoint,
    pub data_gateway_endpoint: ServiceEndpoint,
    pub worker_supervisor_endpoint: ServiceEndpoint,
    pub jit_gateway_control_url: String,
    pub edge_runtime_internal_url: String,
    pub realtime_admin_url: String,
}

impl ControlBffConfig {
    pub fn from_env() -> Self {
        let mgmt_env_path = std::env::var("SUPACLOUD_MANAGEMENT_ENV_FILE")
            .unwrap_or_else(|_| "/etc/supabase/management-api.env".to_owned());
        let mut file_defaults = parse_dotenv_file(Path::new(&mgmt_env_path));

        if std::env::var("SUPACLOUD_LOAD_LEGACY_CONFIG_ENV").as_deref() == Ok("true") {
            let legacy_path = std::env::var("SUPACLOUD_LEGACY_CONFIG_ENV_FILE")
                .unwrap_or_else(|_| "/opt/supacloud/config.env".to_owned());
            for (k, v) in parse_dotenv_file(Path::new(&legacy_path)) {
                file_defaults.entry(k).or_insert(v);
            }
        }

        let has_mgmt_env = Path::new(&mgmt_env_path).exists();
        let node_env = std::env::var("NODE_ENV")
            .or_else(|_| std::env::var("BUN_ENV"))
            .ok()
            .or_else(|| file_defaults.get("NODE_ENV").cloned())
            .unwrap_or_else(|| {
                if has_mgmt_env {
                    "production".to_owned()
                } else {
                    "development".to_owned()
                }
            });

        if matches!(node_env.as_str(), "development" | "test") {
            let local_env =
                std::env::var("SUPACLOUD_LOCAL_ENV_FILE").unwrap_or_else(|_| ".env".to_owned());
            for (k, v) in parse_dotenv_file(Path::new(&local_env)) {
                file_defaults.entry(k).or_insert(v);
            }
        }

        let get = |key: &str, default: &str| -> String {
            std::env::var(key)
                .ok()
                .or_else(|| file_defaults.get(key).cloned())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| default.to_owned())
        };

        let port = get("PORT", &get("API_PORT", "8080"))
            .parse::<u16>()
            .unwrap_or(DEFAULT_CONTROL_BFF_PORT);

        let metrics_token = std::env::var("SUPACLOUD_METRICS_TOKEN")
            .ok()
            .or_else(|| file_defaults.get("SUPACLOUD_METRICS_TOKEN").cloned())
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty());

        let resolve_ep = |uds_key: &str,
                          default_uds: &str,
                          url_key: &str,
                          default_url: &str|
         -> ServiceEndpoint {
            if let Some(uds) = std::env::var(uds_key)
                .ok()
                .or_else(|| file_defaults.get(uds_key).cloned())
                .filter(|s| !s.trim().is_empty())
            {
                if let Ok(ep) = ServiceEndpoint::parse(&uds) {
                    return ep;
                }
            }
            if Path::new(default_uds).exists() {
                if let Ok(ep) = ServiceEndpoint::parse(default_uds) {
                    return ep;
                }
            }
            let raw_url = get(url_key, default_url);
            ServiceEndpoint::parse(&raw_url).unwrap_or_else(|_| {
                ServiceEndpoint::parse(default_url).expect("valid default endpoint")
            })
        };
        let opsd_endpoint = resolve_ep(
            "SUPACLOUD_OPSD_UDS_PATH",
            "/run/supacloud/opsd.sock",
            "SUPACLOUD_OPSD_INTERNAL",
            "http://127.0.0.1:9094",
        );
        let data_gateway_endpoint = resolve_ep(
            "SUPACLOUD_DATA_GATEWAY_UDS_PATH",
            "/run/supacloud/data-gateway.sock",
            "SUPACLOUD_DATA_GATEWAY_INTERNAL",
            "http://127.0.0.1:9093",
        );
        let worker_supervisor_endpoint = resolve_ep(
            "WORKER_SUPERVISOR_UDS_PATH",
            "/run/supacloud/worker-supervisor.sock",
            "SUPACLOUD_WORKER_SUPERVISOR_INTERNAL",
            "http://127.0.0.1:9095",
        );

        let web_console_dir = file_defaults
            .get("WEB_CONSOLE_DIR")
            .filter(|_| std::env::var_os("WEB_CONSOLE_DIR").is_none())
            .map(PathBuf::from)
            .unwrap_or_else(|| resolve_web_console_dir_from_env());

        Self {
            bind_host: get("HOST", "0.0.0.0"),
            port,
            node_env,
            version: get("SUPACLOUD_VERSION", DEFAULT_SUPACLOUD_VERSION),
            database_url: get(
                "DATABASE_URL",
                "postgresql://postgres:postgres@127.0.0.1:5432/supacloud",
            ),
            master_token: get("MASTER_TOKEN", ""),
            jwt_secret: get(
                "JWT_SECRET",
                "super-secret-jwt-token-with-at-least-32-characters-long",
            ),
            base_domain: get("BASE_DOMAIN", "localhost"),
            dashboard_username: get("DASHBOARD_USERNAME", "admin"),
            dashboard_password: get("DASHBOARD_PASSWORD", "supacloud"),
            metrics_token,
            web_console_dir,
            acme_http_webroot: PathBuf::from(get(
                "ACME_HTTP_WEBROOT",
                "/var/lib/supacloud/acme-webroot",
            )),
            grafana_url: get("GRAFANA_URL", "http://127.0.0.1:3002"),
            opsd_endpoint,
            data_gateway_endpoint,
            worker_supervisor_endpoint,
            jit_gateway_control_url: get(
                "JIT_DATABASE_GATEWAY_CONTROL_URL",
                "http://127.0.0.1:9096",
            ),
            edge_runtime_internal_url: get("EDGE_RUNTIME_INTERNAL", "http://127.0.0.1:9005"),
            realtime_admin_url: get("REALTIME_ADMIN_URL", "http://127.0.0.1:4000"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_dotenv_quotes_and_comments_and_validates_regions() {
        let tmp = tempfile::tempdir().unwrap();
        let env_file = tmp.path().join("management-api.env");
        fs::write(
            &env_file,
            "# comment\nPORT=8088\nDASHBOARD_USERNAME=\"ops_admin\"\nSINGLE='val1'\n",
        )
        .unwrap();
        let parsed = parse_dotenv_file(&env_file);
        assert_eq!(parsed.get("PORT").map(String::as_str), Some("8088"));
        assert_eq!(
            parsed.get("DASHBOARD_USERNAME").map(String::as_str),
            Some("ops_admin")
        );
        assert_eq!(parsed.get("SINGLE").map(String::as_str), Some("val1"));

        assert!(is_known_region("local"));
        assert!(is_known_region("ap-southeast-1"));
        assert!(!is_known_region("mars-north-9"));
    }
}
