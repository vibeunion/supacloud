//! `ConfigBuilder` helpers that accumulate upstreams, plugins, locations and
//! certificates while compiling a `GatewayWorldState`.

use crate::compiler::short_sha256;
use crate::world::{
    DEFAULT_CORS_EXPOSED, DEFAULT_CORS_HEADERS, RateLimitWindowSpec, normalize_host,
    sanitize_pingap_key,
};
use pingap_config::{CertificateConf, LocationConf, PluginConf, UpstreamConf};
use std::collections::{BTreeSet, HashMap};
use std::time::Duration;
use toml::Value as TomlValue;

pub(super) struct ConfigBuilder {
    pub(super) upstreams: HashMap<String, UpstreamConf>,
    pub(super) plugins: HashMap<String, PluginConf>,
    pub(super) locations: HashMap<String, LocationConf>,
    pub(super) certificates: HashMap<String, CertificateConf>,
    pub(super) http_locations: Vec<String>,
    pub(super) https_locations: Vec<String>,
    pub(super) all_hosts: BTreeSet<String>,
}

impl ConfigBuilder {
    pub(super) fn new() -> Self {
        Self {
            upstreams: HashMap::new(),
            plugins: HashMap::new(),
            locations: HashMap::new(),
            certificates: HashMap::new(),
            http_locations: Vec::new(),
            https_locations: Vec::new(),
            all_hosts: BTreeSet::new(),
        }
    }

    pub(super) fn record_hosts<'a, I>(&mut self, hosts: I) -> Vec<String>
    where
        I: IntoIterator<Item = &'a String>,
    {
        let mut out = Vec::new();
        let mut seen = BTreeSet::new();
        for raw in hosts {
            let nh = normalize_host(raw);
            if !nh.is_empty() && seen.insert(nh.clone()) {
                self.all_hosts.insert(nh.clone());
                out.push(nh);
            }
        }
        out
    }

    pub(super) fn register_upstream(
        &mut self,
        dial: &str,
        tls: bool,
        insecure_skip_verify: bool,
        sni_override: Option<&str>,
        read_timeout_sec: u64,
    ) -> String {
        let clean = dial
            .trim()
            .trim_start_matches("https://")
            .trim_start_matches("http://")
            .split('/')
            .next()
            .unwrap_or(dial)
            .trim();
        let read_sec = read_timeout_sec.max(1);
        let sni = if tls {
            Some(
                sni_override
                    .filter(|s| !s.is_empty() && !s.starts_with('$'))
                    .unwrap_or_else(|| clean.split(':').next().unwrap_or("localhost"))
                    .to_owned(),
            )
        } else {
            None
        };
        let verify_cert = if tls {
            Some(!insecure_skip_verify)
        } else {
            None
        };
        let key_mat = format!("{clean}|{sni:?}|{verify_cert:?}|{read_sec}");
        let name = sanitize_pingap_key(&format!(
            "up_{}_{}",
            clean.replace([':', '.'], "_"),
            short_sha256(&key_mat)
        ));
        self.upstreams
            .entry(name.clone())
            .or_insert_with(|| UpstreamConf {
                addrs: vec![clean.to_owned()],
                sni,
                verify_cert,
                connection_timeout: Some(Duration::from_secs(10)),
                read_timeout: Some(Duration::from_secs(read_sec)),
                write_timeout: Some(Duration::from_secs(500)),
                ..Default::default()
            });
        name
    }

    pub(super) fn ensure_compression_plugin(&mut self, migrations_only: bool) -> String {
        let name = if migrations_only {
            "plug_compress_migrations"
        } else {
            "plug_compress_default"
        };
        if !self.plugins.contains_key(name) {
            let mut tbl = PluginConf::new();
            tbl.insert(
                "category".to_owned(),
                TomlValue::String("compression".to_owned()),
            );
            tbl.insert("zstd_level".to_owned(), TomlValue::Integer(3));
            tbl.insert("gzip_level".to_owned(), TomlValue::Integer(6));
            tbl.insert("min_length".to_owned(), TomlValue::Integer(1024));
            if migrations_only {
                tbl.insert(
                    "skip".to_owned(),
                    TomlValue::String(
                        "^(?!/v1/projects/[^/]+/database/migrations/?(?:\\?|$))".to_owned(),
                    ),
                );
            }
            self.plugins.insert(name.to_owned(), tbl);
        }
        name.to_owned()
    }

    pub(super) fn ensure_cors_plugin(&mut self, scope_key: &str, origins: &[String]) -> String {
        let wildcard = origins.iter().any(|o| o.trim() == "*");
        let sig = if wildcard {
            "*".to_owned()
        } else {
            origins.join(",")
        };
        let name = sanitize_pingap_key(&format!("plug_cors_{scope_key}_{}", short_sha256(&sig)));
        if !self.plugins.contains_key(&name) {
            let mut tbl = PluginConf::new();
            tbl.insert("category".to_owned(), TomlValue::String("cors".to_owned()));
            if wildcard {
                tbl.insert("allow_origin".to_owned(), TomlValue::String("*".to_owned()));
                tbl.insert("allow_credentials".to_owned(), TomlValue::Boolean(false));
            } else {
                let list: Vec<TomlValue> = if origins.is_empty() {
                    vec![TomlValue::String("http://localhost".to_owned())]
                } else {
                    origins
                        .iter()
                        .map(|s| TomlValue::String(s.clone()))
                        .collect()
                };
                tbl.insert("allow_origins".to_owned(), TomlValue::Array(list));
                tbl.insert("allow_credentials".to_owned(), TomlValue::Boolean(true));
            }
            tbl.insert(
                "allow_methods".to_owned(),
                TomlValue::String("GET, POST, PUT, PATCH, DELETE, OPTIONS, HEAD".to_owned()),
            );
            tbl.insert(
                "allow_headers".to_owned(),
                TomlValue::String(DEFAULT_CORS_HEADERS.join(", ")),
            );
            tbl.insert(
                "expose_headers".to_owned(),
                TomlValue::String(DEFAULT_CORS_EXPOSED.join(", ")),
            );
            tbl.insert("max_age".to_owned(), TomlValue::String("86400s".to_owned()));
            self.plugins.insert(name.clone(), tbl);
        }
        name
    }

    pub(super) fn ensure_ip_restriction_plugin(
        &mut self,
        scope_key: &str,
        allowed_ips: &[String],
    ) -> Option<String> {
        let cleaned: Vec<String> = allowed_ips
            .iter()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .collect();
        if cleaned.is_empty() {
            return None;
        }
        let sig = cleaned.join(",");
        let name = sanitize_pingap_key(&format!("plug_ip_{scope_key}_{}", short_sha256(&sig)));
        if !self.plugins.contains_key(&name) {
            let mut tbl = PluginConf::new();
            tbl.insert(
                "category".to_owned(),
                TomlValue::String("ip_restriction".to_owned()),
            );
            tbl.insert("type".to_owned(), TomlValue::String("allow".to_owned()));
            tbl.insert(
                "ip_list".to_owned(),
                TomlValue::Array(cleaned.into_iter().map(TomlValue::String).collect()),
            );
            self.plugins.insert(name.clone(), tbl);
        }
        Some(name)
    }

    pub(super) fn register_multi_upstream(
        &mut self,
        dials: &[String],
        read_timeout_sec: u64,
    ) -> String {
        if dials.len() <= 1 {
            return self.register_upstream(
                dials.first().map_or("127.0.0.1:3000", String::as_str),
                false,
                false,
                None,
                read_timeout_sec,
            );
        }
        let read_sec = read_timeout_sec.max(1);
        let key_mat = format!("{}|{read_sec}", dials.join(","));
        let name = sanitize_pingap_key(&format!(
            "up_pool_{}_{}",
            dials[0].replace([':', '.'], "_"),
            short_sha256(&key_mat)
        ));
        self.upstreams
            .entry(name.clone())
            .or_insert_with(|| UpstreamConf {
                addrs: dials.to_vec(),
                connection_timeout: Some(Duration::from_secs(10)),
                read_timeout: Some(Duration::from_secs(read_sec)),
                write_timeout: Some(Duration::from_secs(500)),
                ..Default::default()
            });
        name
    }

    pub(super) fn ensure_rate_limit_plugins(
        &mut self,
        scope_key: &str,
        limits: RateLimitWindowSpec,
    ) -> Vec<String> {
        let mut out = Vec::new();
        for (interval, max) in [
            ("1s", limits.second),
            ("1m", limits.minute),
            ("1h", limits.hour),
        ] {
            if max == 0 {
                continue;
            }
            let name = sanitize_pingap_key(&format!("plug_rl_{scope_key}_{interval}_{max}"));
            if !self.plugins.contains_key(&name) {
                let mut tbl = PluginConf::new();
                tbl.insert("category".to_owned(), TomlValue::String("limit".to_owned()));
                tbl.insert("type".to_owned(), TomlValue::String("rate".to_owned()));
                tbl.insert("tag".to_owned(), TomlValue::String("ip".to_owned()));
                tbl.insert("max".to_owned(), TomlValue::Integer(i64::from(max)));
                tbl.insert(
                    "interval".to_owned(),
                    TomlValue::String(interval.to_owned()),
                );
                tbl.insert("status".to_owned(), TomlValue::Integer(429));
                self.plugins.insert(name.clone(), tbl);
            }
            out.push(name);
        }
        out
    }

    pub(super) fn emit_location(&mut self, name: String, protocol: &str, conf: LocationConf) {
        self.locations.insert(name.clone(), conf);
        match protocol {
            "http" => self.http_locations.push(name),
            "https" => self.https_locations.push(name),
            _ => {
                self.http_locations.push(name.clone());
                self.https_locations.push(name);
            }
        }
    }
}
