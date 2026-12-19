//! Confined durable state authority for `supacloud-edge-gateway` (`pingap.toml`,
//! `DO-NOT-EDIT.txt`, `INITIALIZED` fail-closed boot guard, operator overrides,
//! and manual TLS certificates).

use crate::world::ApplicationActivationSpec;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use supacloud_fs_authority::safe_fs::{
    atomic_write_confined, read_confined_regular, validate_safe_segment,
};

pub const INITIALIZED_MARKER_FILE: &str = "INITIALIZED";
pub const INITIALIZED_MARKER_BODY: &str = "supacloud-pingap-config-v1\n";
pub const DO_NOT_EDIT_FILE: &str = "DO-NOT-EDIT.txt";
pub const GATEWAY_OVERRIDES_FILE: &str = "gateway-overrides.json";
pub const STAGED_APPLICATIONS_FILE: &str = "staged-applications.json";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum StagedApplicationState {
    Routed { spec: ApplicationActivationSpec },
    Unrouted { activation_id: String },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BootConfigDisposition {
    ExistingDurableConfig,
    FreshBootstrap,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq, Eq)]
pub struct GatewayOperatorOverrides {
    pub studio_domain: Option<String>,
    pub studio_port: Option<u16>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct StoredManualCertMeta {
    pub id: String,
    pub project_ref: String,
    pub domains: Vec<String>,
}

pub fn generated_config_notice(config_path: &Path) -> String {
    format!(
        "SupaCloud generated Pingap edge configuration\n\n\
         Do not edit {} by hand.\n\
         SupaCloud reconciles this Pingap TOML automatically from PostgreSQL and fs-authority state.\n\
         Change via: supacloud CLI, SupaCloud management API, SupaCloud web console.\n",
        config_path.display()
    )
}

fn ensure_not_symlink(path: &Path, label: &str) -> Result<Option<std::fs::Metadata>, String> {
    match std::fs::symlink_metadata(path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                return Err(format!(
                    "refusing symbolic-link {label}: {}",
                    path.display()
                ));
            }
            Ok(Some(meta))
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(format!(
            "failed to stat {label} '{}': {err}",
            path.display()
        )),
    }
}

/// Enforces the fail-closed boot durability guard natively inside `supacloud-edge-gateway`
/// (replacing the legacy shell `entrypoint.sh` wrapper):
/// 1. Rejects symbolic links on `conf_path` or `INITIALIZED`.
/// 2. Rejects non-regular `conf_path` when a `.toml` file path is configured.
/// 3. Refuses to bootstrap with an empty 404 config if `INITIALIZED` already exists
///    while `conf_path` was lost or deleted.
pub fn enforce_boot_durability_guard(
    conf_path: &Path,
    default_bootstrap_toml: &str,
) -> Result<BootConfigDisposition, String> {
    let is_toml_file = conf_path
        .extension()
        .and_then(|s| s.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("toml"));

    let config_dir = if is_toml_file {
        conf_path
            .parent()
            .ok_or_else(|| format!("invalid config path '{}'", conf_path.display()))?
    } else {
        conf_path
    };

    let marker_path = config_dir.join(INITIALIZED_MARKER_FILE);
    let marker_meta = ensure_not_symlink(&marker_path, "initialized marker")?;
    let conf_meta = ensure_not_symlink(conf_path, "managed Pingap config")?;

    if let Some(meta) = conf_meta {
        if is_toml_file && !meta.file_type().is_file() {
            return Err(format!(
                "refusing non-regular managed Pingap config: {}",
                conf_path.display()
            ));
        }
        if !is_toml_file && !meta.file_type().is_dir() {
            return Err(format!(
                "refusing non-directory managed Pingap config root: {}",
                conf_path.display()
            ));
        }
        return Ok(BootConfigDisposition::ExistingDurableConfig);
    }

    if marker_meta.is_some() {
        return Err(format!(
            "refusing bootstrap after initialized Pingap config was lost: {}",
            conf_path.display()
        ));
    }

    std::fs::create_dir_all(config_dir).map_err(|e| {
        format!(
            "failed to create config dir '{}': {e}",
            config_dir.display()
        )
    })?;

    let target_name = if is_toml_file {
        conf_path
            .file_name()
            .and_then(|s| s.to_str())
            .ok_or_else(|| "invalid config filename".to_owned())?
    } else {
        "basic.toml"
    };

    atomic_write_confined(
        config_dir,
        Path::new(""),
        target_name,
        default_bootstrap_toml.as_bytes(),
        0o640,
    )
    .map_err(|e| format!("failed to write bootstrap Pingap config: {e}"))?;

    Ok(BootConfigDisposition::FreshBootstrap)
}

/// Atomically persists canonical `pingap.toml`, `DO-NOT-EDIT.txt`, and (when `mark_initialized`)
/// `INITIALIZED` inside `config_dir` using `cap-std` confined writes + parent `fsync`.
pub fn persist_canonical_pingap_toml(
    conf_path: &Path,
    toml_text: &str,
    mark_initialized: bool,
) -> Result<(), String> {
    let is_toml_file = conf_path
        .extension()
        .and_then(|s| s.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("toml"));

    let (config_dir, filename) = if is_toml_file {
        let dir = conf_path
            .parent()
            .ok_or_else(|| format!("invalid config path '{}'", conf_path.display()))?;
        let name = conf_path
            .file_name()
            .and_then(|s| s.to_str())
            .ok_or_else(|| "invalid config filename".to_owned())?;
        (dir, name)
    } else {
        (conf_path, "pingap.toml")
    };

    std::fs::create_dir_all(config_dir).map_err(|e| {
        format!(
            "failed to create config dir '{}': {e}",
            config_dir.display()
        )
    })?;

    ensure_not_symlink(conf_path, "managed Pingap config")?;
    ensure_not_symlink(
        &config_dir.join(INITIALIZED_MARKER_FILE),
        "initialized marker",
    )?;

    atomic_write_confined(
        config_dir,
        Path::new(""),
        filename,
        toml_text.as_bytes(),
        0o640,
    )
    .map_err(|e| format!("failed to persist '{}': {e}", conf_path.display()))?;

    let notice = generated_config_notice(conf_path);
    atomic_write_confined(
        config_dir,
        Path::new(""),
        DO_NOT_EDIT_FILE,
        notice.as_bytes(),
        0o644,
    )
    .map_err(|e| format!("failed to persist {DO_NOT_EDIT_FILE}: {e}"))?;

    if mark_initialized {
        atomic_write_confined(
            config_dir,
            Path::new(""),
            INITIALIZED_MARKER_FILE,
            INITIALIZED_MARKER_BODY.as_bytes(),
            0o644,
        )
        .map_err(|e| format!("failed to persist {INITIALIZED_MARKER_FILE}: {e}"))?;
    }

    Ok(())
}

pub fn read_operator_overrides(state_dir: &Path) -> GatewayOperatorOverrides {
    let Ok(Some(bytes)) = read_confined_regular(state_dir, Path::new(""), GATEWAY_OVERRIDES_FILE)
    else {
        return GatewayOperatorOverrides::default();
    };
    serde_json::from_slice::<GatewayOperatorOverrides>(&bytes).unwrap_or_default()
}

pub fn write_operator_overrides(
    state_dir: &Path,
    overrides: &GatewayOperatorOverrides,
) -> Result<(), String> {
    std::fs::create_dir_all(state_dir)
        .map_err(|e| format!("failed to create state dir '{}': {e}", state_dir.display()))?;
    let mut encoded = serde_json::to_vec_pretty(overrides).map_err(|e| e.to_string())?;
    encoded.push(b'\n');
    atomic_write_confined(
        state_dir,
        Path::new(""),
        GATEWAY_OVERRIDES_FILE,
        &encoded,
        0o640,
    )
    .map_err(|e| format!("failed to persist operator overrides: {e}"))?;
    Ok(())
}

pub fn read_staged_applications(state_dir: &Path) -> BTreeMap<String, StagedApplicationState> {
    let Ok(Some(bytes)) = read_confined_regular(state_dir, Path::new(""), STAGED_APPLICATIONS_FILE)
    else {
        return BTreeMap::new();
    };
    serde_json::from_slice::<BTreeMap<String, StagedApplicationState>>(&bytes).unwrap_or_default()
}

pub fn write_staged_applications(
    state_dir: &Path,
    staged: &BTreeMap<String, StagedApplicationState>,
) -> Result<(), String> {
    std::fs::create_dir_all(state_dir)
        .map_err(|e| format!("failed to create state dir '{}': {e}", state_dir.display()))?;
    let mut encoded = serde_json::to_vec_pretty(staged).map_err(|e| e.to_string())?;
    encoded.push(b'\n');
    atomic_write_confined(
        state_dir,
        Path::new(""),
        STAGED_APPLICATIONS_FILE,
        &encoded,
        0o640,
    )
    .map_err(|e| format!("failed to persist staged applications: {e}"))?;
    Ok(())
}

pub fn store_manual_certificate(
    state_dir: &Path,
    project_ref: &str,
    domains: &[String],
    cert_pem: &str,
    key_pem: &str,
    existing_id: Option<&str>,
) -> Result<(String, PathBuf, PathBuf), String> {
    validate_safe_segment(project_ref, "project_ref").map_err(|e| e.to_string())?;
    if domains.is_empty() {
        return Err("at least one certificate SNI domain is required".to_owned());
    }
    if !cert_pem.contains("BEGIN CERTIFICATE") || !key_pem.contains("PRIVATE KEY") {
        return Err("certificate and private key must be valid PEM blocks".to_owned());
    }
    // Verify X.509 certificate + private key pair parses cleanly via rustls/pingap-certificate
    pingap_certificate::parse_leaf_chain_certificates(cert_pem, key_pem)
        .map_err(|e| format!("invalid TLS certificate or private key: {e}"))?;

    let cert_id = match existing_id.filter(|s| !s.trim().is_empty()) {
        Some(id) => {
            validate_safe_segment(id, "certificate_id").map_err(|e| e.to_string())?;
            id.to_owned()
        }
        None => {
            let mut hasher = Sha256::new();
            hasher.update(project_ref.as_bytes());
            hasher.update(b":");
            hasher.update(domains.join(",").as_bytes());
            let digest = hex::encode(hasher.finalize());
            format!("cert-{project_ref}-{}", &digest[..12])
        }
    };

    let certs_root = state_dir.join("manual-certs");
    std::fs::create_dir_all(&certs_root)
        .map_err(|e| format!("failed to create manual-certs dir: {e}"))?;
    let rel = Path::new(project_ref);

    let crt_name = format!("{cert_id}.crt");
    let key_name = format!("{cert_id}.key");
    let meta_name = format!("{cert_id}.json");

    let crt_path = atomic_write_confined(&certs_root, rel, &crt_name, cert_pem.as_bytes(), 0o640)
        .map_err(|e| format!("failed to write certificate PEM: {e}"))?;
    let key_path = atomic_write_confined(&certs_root, rel, &key_name, key_pem.as_bytes(), 0o600)
        .map_err(|e| format!("failed to write certificate private key: {e}"))?;

    let meta = StoredManualCertMeta {
        id: cert_id.clone(),
        project_ref: project_ref.to_owned(),
        domains: domains.to_vec(),
    };
    let mut meta_bytes = serde_json::to_vec_pretty(&meta).map_err(|e| e.to_string())?;
    meta_bytes.push(b'\n');
    atomic_write_confined(&certs_root, rel, &meta_name, &meta_bytes, 0o640)
        .map_err(|e| format!("failed to write certificate metadata: {e}"))?;

    Ok((cert_id, crt_path, key_path))
}
