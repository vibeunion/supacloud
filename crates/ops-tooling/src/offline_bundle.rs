//! Native Rust Air-Gapped Offline Bundle Builder (`supacloud-platformd build-offline-bundle`).
//!
//! Replaces legacy `scripts/build_offline_bundle.ts`. Builds Ed25519-signed + SHA-256
//! verified Linux offline delivery archives (`core`, `addon`, `patch`) and `.run`
//! self-extracting installers without OpenSSL (`ring` Ed25519 + PKCS#8/SPKI PEM).

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use ring::signature::{Ed25519KeyPair, KeyPair, UnparsedPublicKey, ED25519};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs;
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};

pub(crate) const OFFLINE_BUNDLE_MANIFEST_SCHEMA: &str = "supacloud.offline-bundle-manifest.v1";
pub(crate) const OFFLINE_BUNDLE_MANIFEST_FILENAME: &str = "SUPACLOUD-OFFLINE-BUNDLE.json";
pub(crate) const OFFLINE_BUNDLE_SIGNATURE_FILENAME: &str = "SUPACLOUD-OFFLINE-BUNDLE.sig";

pub(crate) const SUPPORTED_LINUX_DISTRO_FAMILIES: &[&str] = &[
    "debian",
    "ubuntu",
    "rhel",
    "openeuler",
    "anolis",
    "opencloudos",
];

const OPTIONAL_OFFLINE_ADDONS: &[&str] = &[
    "addon-doc-media",
    "addon-storage",
    "addon-pipelines-realtime-elixir",
    "addon-runtime-podman",
    "addon-pigsty-ha",
];

/// Fixed ASN.1 DER prefix for Ed25519 SubjectPublicKeyInfo (RFC 8410):
/// SEQUENCE (42 bytes) { SEQUENCE { OID 1.3.101.112 }, BIT STRING (33 bytes, 0 unused bits) }
pub(crate) const ED25519_SPKI_PREFIX: [u8; 12] = [
    0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
];

struct CoreArtifactSpec {
    id: &'static str,
    relative_path: &'static str,
    delivery_kind: &'static str,
    default_version: &'static str,
    systemd_unit: &'static str,
    follows_release_version: bool,
}

const CORE_ARTIFACT_SPECS: &[CoreArtifactSpec] = &[
    CoreArtifactSpec {
        id: "postgres",
        relative_path: "core/images/supacloud-postgres-19.oci.tar",
        delivery_kind: "oci-image-archive",
        default_version: "19.0.0",
        systemd_unit: "supacloud-postgres.service",
        follows_release_version: false,
    },
    CoreArtifactSpec {
        id: "postrust",
        relative_path: "core/bin/postrust",
        delivery_kind: "native-binary",
        default_version: "6.0.0+supacloud.1",
        systemd_unit: "supacloud-postrust.service",
        follows_release_version: false,
    },
    CoreArtifactSpec {
        id: "ferriskey",
        relative_path: "core/bin/ferriskey-api",
        delivery_kind: "native-binary",
        default_version: "0.10.2",
        systemd_unit: "supacloud-ferriskey.service",
        follows_release_version: false,
    },
    CoreArtifactSpec {
        id: "gotrue",
        relative_path: "core/bin/gotrue",
        delivery_kind: "native-binary",
        default_version: "2.200.0",
        systemd_unit: "supacloud-gotrue.service",
        follows_release_version: false,
    },
    CoreArtifactSpec {
        id: "realtime-gateway",
        relative_path: "core/bin/supacloud-realtime-gateway",
        delivery_kind: "native-binary",
        default_version: "0.159.0",
        systemd_unit: "supacloud-realtime-gateway.service",
        follows_release_version: true,
    },
    CoreArtifactSpec {
        id: "edge-gateway",
        relative_path: "core/bin/supacloud-edge-gateway",
        delivery_kind: "native-binary",
        default_version: "0.159.0",
        systemd_unit: "supacloud-edge-gateway.service",
        follows_release_version: true,
    },
    CoreArtifactSpec {
        id: "management-api",
        relative_path: "core/bin/supacloud",
        delivery_kind: "native-binary",
        default_version: "0.159.0",
        systemd_unit: "supacloud.service",
        follows_release_version: true,
    },
    CoreArtifactSpec {
        id: "edge-runtime",
        relative_path: "core/bin/supacloud-edge-runtime",
        delivery_kind: "native-binary",
        default_version: "0.45.1",
        systemd_unit: "supacloud-edge-runtime.service",
        follows_release_version: false,
    },
    CoreArtifactSpec {
        id: "pgredis-runtime",
        relative_path: "core/bin/supacloud-pgredis-runtime",
        delivery_kind: "native-binary",
        default_version: "0.17.0",
        systemd_unit: "supacloud-pgredis-runtime.service",
        follows_release_version: false,
    },
    CoreArtifactSpec {
        id: "image-gateway",
        relative_path: "core/bin/supacloud-image",
        delivery_kind: "native-binary",
        default_version: "0.159.0",
        systemd_unit: "supacloud-image.service",
        follows_release_version: true,
    },
    CoreArtifactSpec {
        id: "jit-gateway",
        relative_path: "core/bin/supacloud-jit-gateway",
        delivery_kind: "native-binary",
        default_version: "0.159.0",
        systemd_unit: "supacloud-jit-gateway.service",
        follows_release_version: true,
    },
    CoreArtifactSpec {
        id: "opsd",
        relative_path: "core/bin/supacloud-opsd",
        delivery_kind: "native-binary",
        default_version: "0.159.0",
        systemd_unit: "supacloud-opsd.service",
        follows_release_version: true,
    },
    CoreArtifactSpec {
        id: "data-gateway",
        relative_path: "core/bin/supacloud-data-gateway",
        delivery_kind: "native-binary",
        default_version: "0.159.0",
        systemd_unit: "supacloud-data-gateway.service",
        follows_release_version: true,
    },
    CoreArtifactSpec {
        id: "worker-supervisor",
        relative_path: "core/bin/supacloud-worker-supervisor",
        delivery_kind: "native-binary",
        default_version: "0.159.0",
        systemd_unit: "supacloud-worker-supervisor.service",
        follows_release_version: true,
    },
    CoreArtifactSpec {
        id: "victoria-logs",
        relative_path: "core/bin/victoria-logs-prod",
        delivery_kind: "native-binary",
        default_version: "1.52.0",
        systemd_unit: "supacloud-victorialogs.service",
        follows_release_version: false,
    },
    CoreArtifactSpec {
        id: "web-console",
        relative_path: "core/web-console/dist.tar",
        delivery_kind: "static-web-archive",
        default_version: "0.67.0",
        systemd_unit: "supacloud.service",
        follows_release_version: false,
    },
];

const EXTRA_CANDLE_SPEC: CoreArtifactSpec = CoreArtifactSpec {
    id: "image-gateway-candle",
    relative_path: "core/bin/supacloud-image-candle",
    delivery_kind: "native-binary",
    default_version: "0.159.0",
    systemd_unit: "supacloud-image.service",
    follows_release_version: true,
};

const EXTRA_RUNTIME_LIB_SPEC: CoreArtifactSpec = CoreArtifactSpec {
    id: "glibc-runtime",
    relative_path: "core/runtime-lib/glibc-runtime.tar",
    delivery_kind: "runtime-archive",
    default_version: "2.36.0",
    systemd_unit: "supacloud.target",
    follows_release_version: false,
};

fn classify_upgrade_risk(component_id: &str) -> &'static str {
    match component_id {
        "postgres" | "management-api" | "opsd" | "edge-runtime" | "ferriskey" | "gotrue"
        | "realtime-elixir" | "storage" => "class-b",
        _ => "class-a",
    }
}

pub(crate) fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

fn decode_pem_block(pem: &str, expected_label: &str) -> Result<Vec<u8>, String> {
    let begin = format!("-----BEGIN {expected_label}-----");
    let end = format!("-----END {expected_label}-----");
    let start = pem
        .find(&begin)
        .ok_or_else(|| format!("missing PEM header {begin}"))?
        + begin.len();
    let rest = &pem[start..];
    let finish = rest
        .find(&end)
        .ok_or_else(|| format!("missing PEM footer {end}"))?;
    let body: String = rest[..finish]
        .chars()
        .filter(|c| !c.is_whitespace())
        .collect();
    BASE64
        .decode(body.as_bytes())
        .map_err(|e| format!("invalid PEM base64: {e}"))
}

fn encode_ed25519_spki_pem(pubkey_32: &[u8]) -> Result<String, String> {
    if pubkey_32.len() != 32 {
        return Err(format!(
            "expected 32-byte Ed25519 public key, got {}",
            pubkey_32.len()
        ));
    }
    let mut der = Vec::with_capacity(44);
    der.extend_from_slice(&ED25519_SPKI_PREFIX);
    der.extend_from_slice(pubkey_32);
    let b64 = BASE64.encode(&der);
    Ok(format!(
        "-----BEGIN PUBLIC KEY-----\n{b64}\n-----END PUBLIC KEY-----\n"
    ))
}

pub(crate) fn canonicalize_json_value(value: &Value) -> String {
    match value {
        Value::Null | Value::Bool(_) | Value::Number(_) | Value::String(_) => {
            serde_json::to_string(value).expect("primitive json")
        }
        Value::Array(items) => {
            let inner: Vec<String> = items.iter().map(canonicalize_json_value).collect();
            format!("[{}]", inner.join(","))
        }
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            let mut parts = Vec::with_capacity(keys.len());
            for k in keys {
                let v = &map[k];
                let key_json = serde_json::to_string(k).expect("key json");
                parts.push(format!("{key_json}:{}", canonicalize_json_value(v)));
            }
            format!("{{{}}}", parts.join(","))
        }
    }
}

pub fn parse_ed25519_signing_keypair(
    private_key_pem: &str,
    configured_public_pem: Option<&str>,
) -> Result<(Ed25519KeyPair, String), String> {
    if private_key_pem.trim().is_empty() {
        return Err(
            "Offline bundle signing requires an Ed25519 private key via signingPrivateKeyPem or SUPACLOUD_OFFLINE_SIGNING_PRIVATE_KEY_PEM; refusing to generate an undisclosed ephemeral key".to_owned(),
        );
    }
    let der = decode_pem_block(private_key_pem, "PRIVATE KEY")
        .map_err(|e| format!("Invalid offline bundle Ed25519 signing private key: {e}"))?;
    let kp = Ed25519KeyPair::from_pkcs8_maybe_unchecked(&der).map_err(|_| {
        "Invalid offline bundle Ed25519 signing private key: PKCS#8 parse failed".to_owned()
    })?;
    let derived_pub_pem = encode_ed25519_spki_pem(kp.public_key().as_ref())?;
    if let Some(cfg_pub) = configured_public_pem.filter(|s| !s.trim().is_empty()) {
        let cfg_der = decode_pem_block(cfg_pub, "PUBLIC KEY")
            .map_err(|e| format!("Invalid configured public key PEM: {e}"))?;
        let derived_der = decode_pem_block(&derived_pub_pem, "PUBLIC KEY")?;
        if cfg_der != derived_der {
            return Err(
                "Configured offline bundle signing public key does not match the private key"
                    .to_owned(),
            );
        }
    }
    Ok((kp, derived_pub_pem))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OfflineComponentEntry {
    pub id: String,
    pub version: String,
    pub category: String,
    pub delivery_kind: String,
    pub upgrade_class: String,
    pub relative_path: String,
    pub sha256: String,
    pub size_bytes: u64,
    pub requires_db_backup: bool,
    pub supports_arm64_64k_page: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub patch_stamp: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub health_endpoint: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub systemd_unit: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OfflineBundleManifest {
    pub schema: String,
    pub bundle_id: String,
    pub bundle_kind: String,
    pub release_version: String,
    pub architecture: String,
    pub built_at: String,
    pub source_commit: String,
    pub min_glibc_version: String,
    pub supported_distro_families: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub addon_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_component: Option<String>,
    pub total_unpacked_bytes: u64,
    pub components: Vec<OfflineComponentEntry>,
}

#[derive(Debug, Clone, Default)]
pub struct BuildOfflineBundleOptions {
    pub kind: String,
    pub release_version: String,
    pub architecture: String,
    pub output_dir: PathBuf,
    pub source_commit: Option<String>,
    pub min_glibc_version: Option<String>,
    pub artifacts_source_dir: Option<PathBuf>,
    pub synthetic_smoke: bool,
    pub arm64_64k_page_verified: bool,
    pub addon_id: Option<String>,
    pub target_component: Option<String>,
    pub compression: Option<String>,
    pub unxz_path: Option<PathBuf>,
    pub signing_private_key_pem: Option<String>,
    pub signing_public_key_pem: Option<String>,
    pub repo_root: Option<PathBuf>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BuiltOfflineBundleArtifact {
    pub bundle_id: String,
    pub bundle_kind: String,
    pub archive_file_name: String,
    pub archive_path: String,
    pub archive_sha256: String,
    pub archive_size_bytes: u64,
    pub manifest: OfflineBundleManifest,
    pub signature_base64: String,
    pub public_key_pem: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub self_extracting_file_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub self_extracting_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub self_extracting_sha256: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub self_extracting_size_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub self_extracting_metadata_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unxz_sha256: Option<String>,
}

fn detect_xz_available() -> bool {
    Command::new("xz")
        .arg("--version")
        .output()
        .is_ok_and(|o| o.status.success())
}

fn resolve_git_head_commit(repo_root: &Path) -> String {
    if let Ok(out) = Command::new("git")
        .args(["-C", &repo_root.display().to_string(), "rev-parse", "HEAD"])
        .output()
    {
        if out.status.success() {
            let s = String::from_utf8_lossy(&out.stdout).trim().to_owned();
            if s.len() == 40 && s.chars().all(|c| c.is_ascii_hexdigit()) {
                return s.to_ascii_lowercase();
            }
        }
    }
    "0000000000000000000000000000000000000000".to_owned()
}

fn collect_relative_files(root: &Path, cur: &Path, out: &mut Vec<String>) -> Result<(), String> {
    let entries = fs::read_dir(cur).map_err(|e| e.to_string())?;
    for entry in entries {
        let entry = entry.map_err(|e| e.to_string())?;
        let path = entry.path();
        let ft = entry.file_type().map_err(|e| e.to_string())?;
        if ft.is_dir() {
            collect_relative_files(root, &path, out)?;
        } else if ft.is_file() {
            let rel = path
                .strip_prefix(root)
                .map_err(|e| e.to_string())?
                .to_string_lossy()
                .replace('\\', "/");
            out.push(rel);
        }
    }
    Ok(())
}

fn set_mode(path: &Path, mode: u32) -> Result<(), String> {
    #[cfg(unix)]
    {
        fs::set_permissions(path, fs::Permissions::from_mode(mode)).map_err(|e| e.to_string())?;
    }
    #[cfg(not(unix))]
    let _ = (path, mode);
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn materialize_component_file(
    staging_dir: &Path,
    relative_path: &str,
    artifacts_source_dir: Option<&Path>,
    synthetic_smoke: bool,
    component_id: &str,
    version: &str,
    architecture: &str,
    dedup_bin: Option<&mut BTreeMap<String, PathBuf>>,
) -> Result<(String, u64), String> {
    let target_path = staging_dir.join(relative_path);
    if let Some(parent) = target_path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let is_bin = relative_path.contains("/bin/");
    if let Some(src_root) = artifacts_source_dir {
        let primary_candidate = src_root.join(relative_path);
        let candidate = if fs::symlink_metadata(&primary_candidate).is_ok_and(|m| m.is_file()) {
            primary_candidate
        } else if relative_path == "core/bin/supacloud" {
            let platformd_cand = src_root.join("core/bin/supacloud-platformd");
            if fs::symlink_metadata(&platformd_cand).is_ok_and(|m| m.is_file()) {
                platformd_cand
            } else {
                src_root.join("core/bin/supacloud-opsd")
            }
        } else {
            primary_candidate
        };
        if fs::symlink_metadata(&candidate).is_ok_and(|m| m.is_file()) {
            let raw = fs::read(&candidate).map_err(|e| e.to_string())?;
            let sha = sha256_hex(&raw);
            let size = raw.len() as u64;
            let key = format!("{sha}:{size}");
            let existing = if is_bin {
                dedup_bin.as_deref().and_then(|m| m.get(&key).cloned())
            } else {
                None
            };
            if let Some(existing_path) = existing.filter(|p| p != &target_path) {
                let _ = fs::remove_file(&target_path);
                if fs::hard_link(&existing_path, &target_path).is_err() {
                    fs::copy(&candidate, &target_path).map_err(|e| e.to_string())?;
                    set_mode(&target_path, 0o755)?;
                }
            } else {
                fs::copy(&candidate, &target_path).map_err(|e| e.to_string())?;
                if is_bin {
                    set_mode(&target_path, 0o755)?;
                    if let Some(map) = dedup_bin {
                        map.insert(key, target_path);
                    }
                }
            }
            return Ok((sha, size));
        }
        if !synthetic_smoke {
            return Err(format!(
                "Missing required build artifact '{relative_path}' in {} (pass --synthetic-smoke only for CI dry-run verification)",
                src_root.display()
            ));
        }
    } else if !synthetic_smoke {
        return Err(format!(
            "Either artifactsSourceDir or syntheticSmoke=true is required to materialize '{component_id}'"
        ));
    }

    let stub = format!(
        "#!/usr/bin/env sh\n# SupaCloud CI Smoke Artifact: {component_id} v{version} ({architecture})\necho \"{component_id} {version} ({architecture})\"\n"
    );
    fs::write(&target_path, stub.as_bytes()).map_err(|e| e.to_string())?;
    set_mode(&target_path, if is_bin { 0o755 } else { 0o644 })?;
    Ok((sha256_hex(stub.as_bytes()), stub.len() as u64))
}

fn render_portable_binary_unit(
    description: &str,
    executable_path: &str,
    working_dir: Option<&str>,
    env_file: &str,
    bundled_pg: bool,
    memory_max: Option<&str>,
) -> String {
    let after_list = if bundled_pg {
        "network-online.target supacloud-postgres.service"
    } else {
        "network-online.target"
    };
    let mut lines = vec![
        "[Unit]".to_owned(),
        format!("Description={description}"),
        format!("After={after_list}"),
        format!("Wants={after_list}"),
        "PartOf=supacloud.target".to_owned(),
        String::new(),
        "[Service]".to_owned(),
        "Type=simple".to_owned(),
        "User=root".to_owned(),
        "Group=root".to_owned(),
    ];
    if let Some(wd) = working_dir {
        lines.push(format!("WorkingDirectory={wd}"));
    }
    lines.push(format!("EnvironmentFile=-{env_file}"));
    lines.push(format!("ExecStart={executable_path}"));
    if let Some(mem) = memory_max {
        lines.push(format!("MemoryMax={mem}"));
    }
    lines.extend([
        "Restart=always".to_owned(),
        "RestartSec=5s".to_owned(),
        "LimitNOFILE=65536".to_owned(),
        String::new(),
        "[Install]".to_owned(),
        "WantedBy=supacloud.target multi-user.target".to_owned(),
        String::new(),
    ]);
    lines.join("\n")
}

fn write_portable_systemd_templates(
    staging_dir: &Path,
    release_version: &str,
) -> Result<(), String> {
    let sys_dir = staging_dir.join("systemd");
    let ext_dir = sys_dir.join("external");
    fs::create_dir_all(&ext_dir).map_err(|e| e.to_string())?;

    let pg_unit = [
        "[Unit]",
        &format!("Description=SupaCloud PostgreSQL 19 Container Service (v{release_version})"),
        "After=network-online.target",
        "Wants=network-online.target",
        "PartOf=supacloud.target",
        "",
        "[Service]",
        "Type=notify",
        "NotifyAccess=all",
        "Restart=always",
        "RestartSec=5s",
        "TimeoutStopSec=30s",
        "ExecStartPre=-/usr/bin/podman rm -f supacloud-db",
        "ExecStart=/usr/bin/podman run --rm --replace --sdnotify=conmon --name supacloud-db --network supacloud --env-file /etc/supabase/install.env -p 127.0.0.1:5432:5432 -v /var/lib/supacloud/pgdata:/var/lib/postgresql/data:Z localhost/supacloud-postgres:19",
        "ExecStop=-/usr/bin/podman stop -t 15 supacloud-db",
        "",
        "[Install]",
        "WantedBy=supacloud.target multi-user.target",
        "",
    ]
    .join("\n");

    let api_unit = render_portable_binary_unit(
        &format!("SupaCloud Management API Control Plane (v{release_version})"),
        "/opt/supacloud/current/core/bin/supacloud",
        Some("/opt/supacloud/current"),
        "/etc/supabase/config.env",
        true,
        Some("512M"),
    );
    let postrust_unit = render_portable_binary_unit(
        "SupaCloud Postrust Data API Gateway",
        "/opt/supacloud/current/core/bin/postrust",
        None,
        "/etc/supabase/postrust.env",
        true,
        None,
    );
    let ferriskey_unit = render_portable_binary_unit(
        "SupaCloud FerrisKey Multi-Realm OIDC Identity Engine",
        "/opt/supacloud/current/core/bin/ferriskey-api",
        None,
        "/etc/supabase/ferriskey.env",
        true,
        Some("512M"),
    );
    let ext_api_unit = render_portable_binary_unit(
        &format!(
            "SupaCloud Management API Control Plane (v{release_version}, External PostgreSQL)"
        ),
        "/opt/supacloud/current/core/bin/supacloud",
        Some("/opt/supacloud/current"),
        "/etc/supabase/config.env",
        false,
        Some("512M"),
    );
    let ext_postrust_unit = render_portable_binary_unit(
        "SupaCloud Postrust Data API Gateway (External PostgreSQL)",
        "/opt/supacloud/current/core/bin/postrust",
        None,
        "/etc/supabase/postrust.env",
        false,
        None,
    );
    let ext_ferriskey_unit = render_portable_binary_unit(
        "SupaCloud FerrisKey Multi-Realm OIDC Identity Engine (External PostgreSQL)",
        "/opt/supacloud/current/core/bin/ferriskey-api",
        None,
        "/etc/supabase/ferriskey.env",
        false,
        Some("512M"),
    );

    fs::write(sys_dir.join("supacloud-postgres.service"), pg_unit).map_err(|e| e.to_string())?;
    fs::write(sys_dir.join("supacloud.service"), api_unit).map_err(|e| e.to_string())?;
    fs::write(sys_dir.join("supacloud-postrust.service"), postrust_unit)
        .map_err(|e| e.to_string())?;
    fs::write(sys_dir.join("supacloud-ferriskey.service"), ferriskey_unit)
        .map_err(|e| e.to_string())?;
    fs::write(ext_dir.join("supacloud.service"), ext_api_unit).map_err(|e| e.to_string())?;
    fs::write(
        ext_dir.join("supacloud-postrust.service"),
        ext_postrust_unit,
    )
    .map_err(|e| e.to_string())?;
    fs::write(
        ext_dir.join("supacloud-ferriskey.service"),
        ext_ferriskey_unit,
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

struct SelfExtractingInfo {
    run_file_name: String,
    run_path: String,
    run_sha256: String,
    run_size_bytes: u64,
    metadata_path: String,
    unxz_sha256: String,
}

fn write_self_extracting_bundle(
    repo_root: &Path,
    bundle_id: &str,
    archive_path: &Path,
    archive_sha256: &str,
    unxz_path: &Path,
    output_dir: &Path,
) -> Result<SelfExtractingInfo, String> {
    let helper_raw = fs::read(unxz_path).map_err(|e| format!("read unxz failed: {e}"))?;
    if helper_raw.is_empty() {
        return Err(format!(
            "Embedded unxz helper is empty: {}",
            unxz_path.display()
        ));
    }
    let archive_raw = fs::read(archive_path).map_err(|e| format!("read archive failed: {e}"))?;
    if archive_raw.is_empty() {
        return Err(format!(
            "Offline bundle archive is empty: {}",
            archive_path.display()
        ));
    }
    if bundle_id.is_empty()
        || !bundle_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '+' | '-'))
    {
        return Err(format!(
            "Unsafe bundle id for self-extracting stub: {bundle_id}"
        ));
    }
    let helper_sha256 = sha256_hex(&helper_raw);
    let template_path = repo_root.join("scripts/offline_bundle_self_extract.sh.in");
    let template = fs::read_to_string(&template_path)
        .map_err(|e| format!("failed to read {}: {e}", template_path.display()))?;
    let mut stub_text = template
        .replace("@BUNDLE_ID@", bundle_id)
        .replace("@UNXZ_SHA256@", &helper_sha256);
    for name in ["UNXZ_OFFSET", "UNXZ_SIZE", "ARCHIVE_OFFSET"] {
        stub_text = stub_text.replace(&format!("@{name}@"), "00000000000000000000");
    }
    let stub_len = stub_text.len();
    let helper_offset = stub_len;
    let archive_offset = helper_offset + helper_raw.len();
    for (name, val) in [
        ("UNXZ_OFFSET", helper_offset + 1),
        ("UNXZ_SIZE", helper_raw.len()),
        ("ARCHIVE_OFFSET", archive_offset + 1),
    ] {
        let pinned = val.to_string();
        if pinned.len() > 20 {
            return Err(format!("Self-extracting {name} exceeds 20 digits"));
        }
        let target = format!("{name}=00000000000000000000");
        if !stub_text.contains(&target) {
            return Err(format!(
                "Self-extracting stub is missing placeholder {name}"
            ));
        }
        stub_text = stub_text.replacen(&target, &format!("{name}={pinned:0>20}"), 1);
    }
    if stub_text.len() != stub_len {
        return Err("Self-extracting stub length changed after offset substitution".to_owned());
    }
    let run_file_name = format!("{bundle_id}.run");
    let run_path = output_dir.join(&run_file_name);
    let mut run_raw = Vec::with_capacity(stub_len + helper_raw.len() + archive_raw.len());
    run_raw.extend_from_slice(stub_text.as_bytes());
    run_raw.extend_from_slice(&helper_raw);
    run_raw.extend_from_slice(&archive_raw);
    fs::write(&run_path, &run_raw).map_err(|e| e.to_string())?;
    set_mode(&run_path, 0o755)?;
    let run_sha256 = sha256_hex(&run_raw);
    fs::write(
        output_dir.join(format!("{run_file_name}.sha256")),
        format!("{run_sha256}  {run_file_name}\n"),
    )
    .map_err(|e| e.to_string())?;
    let metadata_path = output_dir.join(format!("{run_file_name}.json"));
    let archive_name = archive_path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("");
    let metadata = json!({
        "schema": "supacloud.offline-self-extracting.v1",
        "bundle_id": bundle_id,
        "file_name": run_file_name,
        "sha256": run_sha256,
        "size_bytes": run_raw.len(),
        "archive": {
            "file_name": archive_name,
            "sha256": archive_sha256,
            "size_bytes": archive_raw.len(),
        },
        "helper": {
            "file_name": "unxz",
            "sha256": helper_sha256,
            "size_bytes": helper_raw.len(),
            "source": "xz-utils 5.8.4 (static musl build)",
            "license": "0BSD",
        }
    });
    fs::write(
        &metadata_path,
        format!("{}\n", serde_json::to_string_pretty(&metadata).unwrap()),
    )
    .map_err(|e| e.to_string())?;
    Ok(SelfExtractingInfo {
        run_file_name,
        run_path: run_path.display().to_string(),
        run_sha256,
        run_size_bytes: run_raw.len() as u64,
        metadata_path: metadata_path.display().to_string(),
        unxz_sha256: helper_sha256,
    })
}

pub fn build_offline_bundle(
    options: &BuildOfflineBundleOptions,
) -> Result<BuiltOfflineBundleArtifact, String> {
    let repo_root = options
        .repo_root
        .clone()
        .unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")));
    let output_dir = if options.output_dir.is_absolute() {
        options.output_dir.clone()
    } else {
        std::env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join(&options.output_dir)
    };
    fs::create_dir_all(&output_dir).map_err(|e| e.to_string())?;

    if !matches!(options.architecture.as_str(), "amd64" | "arm64") {
        return Err(format!(
            "Unsupported architecture '{}'",
            options.architecture
        ));
    }
    let source_commit = options
        .source_commit
        .clone()
        .unwrap_or_else(|| resolve_git_head_commit(&repo_root));
    let min_glibc = options
        .min_glibc_version
        .clone()
        .unwrap_or_else(|| "2.28".to_owned());
    let compression = match options.compression.as_deref() {
        Some("xz") => "xz",
        Some("gzip") => "gzip",
        Some(other) => return Err(format!("Unsupported compression '{other}'")),
        None => {
            if detect_xz_available() {
                "xz"
            } else {
                "gzip"
            }
        }
    };

    let priv_pem = options
        .signing_private_key_pem
        .clone()
        .or_else(|| std::env::var("SUPACLOUD_OFFLINE_SIGNING_PRIVATE_KEY_PEM").ok())
        .unwrap_or_default();
    let cfg_pub_pem = options
        .signing_public_key_pem
        .clone()
        .or_else(|| std::env::var("SUPACLOUD_OFFLINE_SIGNING_PUBLIC_KEY_PEM").ok());
    let (key_pair, public_key_pem) =
        parse_ed25519_signing_keypair(&priv_pem, cfg_pub_pem.as_deref())?;

    let safe_ver: String = options
        .release_version
        .to_ascii_lowercase()
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') {
                c
            } else {
                '-'
            }
        })
        .collect();

    let bundle_id = match options.kind.as_str() {
        "core" => format!(
            "supacloud-offline-v{safe_ver}-linux-{}",
            options.architecture
        ),
        "addon" => {
            let addon = options.addon_id.as_deref().unwrap_or("");
            if !OPTIONAL_OFFLINE_ADDONS.contains(&addon) {
                return Err(format!(
                    "Addon build requires valid addonId ({})",
                    OPTIONAL_OFFLINE_ADDONS.join(", ")
                ));
            }
            format!("{addon}-v{safe_ver}-linux-{}", options.architecture)
        }
        "patch" => {
            let target = options
                .target_component
                .as_deref()
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "Patch build requires targetComponent".to_owned())?;
            format!("patch-{target}-v{safe_ver}-linux-{}", options.architecture)
        }
        other => return Err(format!("Unsupported bundle kind '{other}'")),
    };

    let ts_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis());
    let staging_root = output_dir.join(format!(".staging-{bundle_id}-{ts_ms}"));
    let _ = fs::remove_dir_all(&staging_root);
    fs::create_dir_all(&staging_root).map_err(|e| e.to_string())?;

    let result = (|| -> Result<BuiltOfflineBundleArtifact, String> {
        let mut components = Vec::new();
        let mut total_unpacked_bytes = 0u64;

        if options.kind == "core" {
            let mut dedup_bin = BTreeMap::new();
            let include_private_runtime = options.synthetic_smoke
                || options
                    .artifacts_source_dir
                    .as_deref()
                    .is_some_and(|dir| dir.join(EXTRA_RUNTIME_LIB_SPEC.relative_path).is_file());
            let mut core_specs: Vec<&CoreArtifactSpec> = CORE_ARTIFACT_SPECS
                .iter()
                .chain(std::iter::once(&EXTRA_CANDLE_SPEC))
                .collect();
            if include_private_runtime {
                core_specs.push(&EXTRA_RUNTIME_LIB_SPEC);
            }
            for spec in core_specs {
                let comp_ver = if spec.follows_release_version {
                    options.release_version.as_str()
                } else {
                    spec.default_version
                };
                let risk =
                    if spec.id == EXTRA_CANDLE_SPEC.id || spec.id == EXTRA_RUNTIME_LIB_SPEC.id {
                        "class-a"
                    } else {
                        classify_upgrade_risk(spec.id)
                    };
                let (sha256, size_bytes) = materialize_component_file(
                    &staging_root,
                    spec.relative_path,
                    options.artifacts_source_dir.as_deref(),
                    options.synthetic_smoke,
                    spec.id,
                    comp_ver,
                    &options.architecture,
                    Some(&mut dedup_bin),
                )?;
                total_unpacked_bytes += size_bytes;
                components.push(OfflineComponentEntry {
                    id: spec.id.to_owned(),
                    version: comp_ver.to_owned(),
                    category: "core".to_owned(),
                    delivery_kind: spec.delivery_kind.to_owned(),
                    upgrade_class: risk.to_owned(),
                    relative_path: spec.relative_path.to_owned(),
                    sha256,
                    size_bytes,
                    requires_db_backup: risk == "class-b",
                    supports_arm64_64k_page: options.arm64_64k_page_verified,
                    patch_stamp: None,
                    health_endpoint: None,
                    systemd_unit: Some(spec.systemd_unit.to_owned()),
                });
            }

            fs::create_dir_all(staging_root.join("bin")).map_err(|e| e.to_string())?;
            fs::create_dir_all(staging_root.join("addons")).map_err(|e| e.to_string())?;
            let ctl_src = repo_root.join("scripts/supacloudctl.sh");
            let ctl_dst = staging_root.join("bin/supacloudctl");
            fs::copy(&ctl_src, &ctl_dst)
                .map_err(|e| format!("failed to copy {}: {e}", ctl_src.display()))?;
            set_mode(&ctl_dst, 0o755)?;

            let install_entry = "#!/usr/bin/env bash\nset -euo pipefail\nDIR=\"$(cd -P \"$(dirname \"${BASH_SOURCE[0]}\")\" && pwd)\"\nexec \"$DIR/bin/supacloudctl\" install --offline \"$@\"\n";
            let install_path = staging_root.join("install.sh");
            fs::write(&install_path, install_entry).map_err(|e| e.to_string())?;
            set_mode(&install_path, 0o755)?;

            fs::write(
                staging_root.join("addons/README.txt"),
                "Drop optional addon-*.tar.xz or addon-*.tar.gz packages into this directory before running ./install.sh to auto-install them.\n",
            )
            .map_err(|e| e.to_string())?;

            let example_yaml = [
                "# Reproducible SupaCloud Air-Gapped Offline Install Plan",
                "schema: supacloud.offline-install-plan.v1",
                "# Default: \"podman\" (bundled PostgreSQL). Set to \"external\" to connect an existing PostgreSQL cluster.",
                "profile: \"podman\"",
                "sizing_tier: \"department\"",
                "database:",
                "  mode: \"bundled\" # bundled (default) | external",
                "  local_service: \"supacloud-postgres.service\"",
                "  # When mode: \"external\", local supacloud-postgres.service is skipped and SUPACLOUD_DATABASE_URL is persisted in /etc/supabase/install.env:",
                "  # host: \"127.0.0.1\"",
                "  # port: 5432",
                "  # database: \"postgres\"",
                "  # username: \"postgres\"",
                "  # sslmode: \"prefer\"",
                "network:",
                "  internal_ip: \"127.0.0.1\"",
                "  api_domain: \"api.localhost\"",
                "  studio_domain: \"studio.localhost\"",
                "addons: []",
                "",
            ]
            .join("\n");
            fs::write(
                staging_root.join("supacloud.install.example.yaml"),
                example_yaml,
            )
            .map_err(|e| e.to_string())?;
            write_portable_systemd_templates(&staging_root, &options.release_version)?;
        } else if options.kind == "addon" {
            let addon = options.addon_id.as_ref().expect("validated addon");
            let rel_path = format!("addons/{addon}/payload.tar");
            let (sha256, size_bytes) = materialize_component_file(
                &staging_root,
                &rel_path,
                options.artifacts_source_dir.as_deref(),
                options.synthetic_smoke,
                addon,
                &options.release_version,
                &options.architecture,
                None,
            )?;
            total_unpacked_bytes += size_bytes;
            components.push(OfflineComponentEntry {
                id: addon.clone(),
                version: options.release_version.clone(),
                category: "addon".to_owned(),
                delivery_kind: "addon-archive".to_owned(),
                upgrade_class: "class-a".to_owned(),
                relative_path: rel_path,
                sha256,
                size_bytes,
                requires_db_backup: false,
                supports_arm64_64k_page: options.arm64_64k_page_verified,
                patch_stamp: None,
                health_endpoint: None,
                systemd_unit: None,
            });
        } else if options.kind == "patch" {
            let target = options.target_component.as_ref().expect("validated target");
            let spec = CORE_ARTIFACT_SPECS
                .iter()
                .chain(std::iter::once(&EXTRA_CANDLE_SPEC))
                .chain(std::iter::once(&EXTRA_RUNTIME_LIB_SPEC))
                .find(|s| s.id == target);
            let rel_path = spec.map_or_else(
                || format!("core/bin/{target}"),
                |s| s.relative_path.to_owned(),
            );
            let risk = classify_upgrade_risk(target);
            let (sha256, size_bytes) = materialize_component_file(
                &staging_root,
                &rel_path,
                options.artifacts_source_dir.as_deref(),
                options.synthetic_smoke,
                target,
                &options.release_version,
                &options.architecture,
                None,
            )?;
            total_unpacked_bytes += size_bytes;
            components.push(OfflineComponentEntry {
                id: target.clone(),
                version: options.release_version.clone(),
                category: "core".to_owned(),
                delivery_kind: spec.map_or("native-binary", |s| s.delivery_kind).to_owned(),
                upgrade_class: risk.to_owned(),
                relative_path: rel_path,
                sha256,
                size_bytes,
                requires_db_backup: risk == "class-b",
                supports_arm64_64k_page: options.arm64_64k_page_verified,
                patch_stamp: None,
                health_endpoint: None,
                systemd_unit: spec.map(|s| s.systemd_unit.to_owned()),
            });
        }

        let manifest = OfflineBundleManifest {
            schema: OFFLINE_BUNDLE_MANIFEST_SCHEMA.to_owned(),
            bundle_id: bundle_id.clone(),
            bundle_kind: options.kind.clone(),
            release_version: options.release_version.clone(),
            architecture: options.architecture.clone(),
            built_at: jiff::Timestamp::now().to_string(),
            source_commit,
            min_glibc_version: min_glibc,
            supported_distro_families: SUPPORTED_LINUX_DISTRO_FAMILIES
                .iter()
                .map(|s| (*s).to_owned())
                .collect(),
            addon_id: options.addon_id.clone(),
            target_component: options.target_component.clone(),
            total_unpacked_bytes,
            components,
        };

        let manifest_val = serde_json::to_value(&manifest).map_err(|e| e.to_string())?;
        let canonical = canonicalize_json_value(&manifest_val);
        let sig = key_pair.sign(canonical.as_bytes());
        UnparsedPublicKey::new(&ED25519, key_pair.public_key().as_ref())
            .verify(canonical.as_bytes(), sig.as_ref())
            .map_err(|_| {
                "Self-check failed: generated Ed25519 signature did not verify against public key"
                    .to_owned()
            })?;
        let signature_base64 = BASE64.encode(sig.as_ref());

        fs::write(
            staging_root.join(OFFLINE_BUNDLE_MANIFEST_FILENAME),
            format!("{}\n", serde_json::to_string_pretty(&manifest).unwrap()),
        )
        .map_err(|e| e.to_string())?;
        fs::write(
            staging_root.join(OFFLINE_BUNDLE_SIGNATURE_FILENAME),
            format!("{signature_base64}\n"),
        )
        .map_err(|e| e.to_string())?;

        let mut all_files = Vec::new();
        collect_relative_files(&staging_root, &staging_root, &mut all_files)?;
        all_files.sort();
        let mut checksum_lines = Vec::with_capacity(all_files.len());
        for rel in &all_files {
            if rel == "SHA256SUMS" {
                continue;
            }
            let raw = fs::read(staging_root.join(rel)).map_err(|e| e.to_string())?;
            checksum_lines.push(format!("{}  {rel}", sha256_hex(&raw)));
        }
        fs::write(
            staging_root.join("SHA256SUMS"),
            format!("{}\n", checksum_lines.join("\n")),
        )
        .map_err(|e| e.to_string())?;

        let ext = if compression == "xz" {
            "tar.xz"
        } else {
            "tar.gz"
        };
        let archive_file_name = format!("{bundle_id}.{ext}");
        let archive_path = output_dir.join(&archive_file_name);
        let mut tar_cmd = Command::new("tar");
        if compression == "xz" {
            tar_cmd.args(["--xz", "-cf"]);
        } else {
            tar_cmd.arg("-czf");
        }
        tar_cmd
            .arg(&archive_path)
            .arg("-C")
            .arg(&staging_root)
            .args(&all_files)
            .arg("SHA256SUMS");
        let tar_out = tar_cmd.output().map_err(|e| e.to_string())?;
        if !tar_out.status.success() {
            return Err(format!(
                "Failed to pack offline bundle ({archive_file_name}): {}",
                String::from_utf8_lossy(&tar_out.stderr)
            ));
        }

        let archive_raw = fs::read(&archive_path).map_err(|e| e.to_string())?;
        let archive_sha256 = sha256_hex(&archive_raw);
        fs::write(
            output_dir.join(format!("{archive_file_name}.sha256")),
            format!("{archive_sha256}  {archive_file_name}\n"),
        )
        .map_err(|e| e.to_string())?;

        let self_ext = if compression == "xz" && options.kind == "core" {
            if let Some(ref unxz) = options.unxz_path {
                Some(write_self_extracting_bundle(
                    &repo_root,
                    &bundle_id,
                    &archive_path,
                    &archive_sha256,
                    unxz,
                    &output_dir,
                )?)
            } else {
                None
            }
        } else {
            None
        };

        Ok(BuiltOfflineBundleArtifact {
            bundle_id,
            bundle_kind: options.kind.clone(),
            archive_file_name,
            archive_path: archive_path.display().to_string(),
            archive_sha256,
            archive_size_bytes: archive_raw.len() as u64,
            manifest,
            signature_base64,
            public_key_pem,
            self_extracting_file_name: self_ext.as_ref().map(|s| s.run_file_name.clone()),
            self_extracting_path: self_ext.as_ref().map(|s| s.run_path.clone()),
            self_extracting_sha256: self_ext.as_ref().map(|s| s.run_sha256.clone()),
            self_extracting_size_bytes: self_ext.as_ref().map(|s| s.run_size_bytes),
            self_extracting_metadata_path: self_ext.as_ref().map(|s| s.metadata_path.clone()),
            unxz_sha256: self_ext.as_ref().map(|s| s.unxz_sha256.clone()),
        })
    })();

    let _ = fs::remove_dir_all(&staging_root);
    result
}

pub(crate) fn read_flag(args: &[String], flag: &str) -> Option<String> {
    args.windows(2).find(|w| w[0] == flag).map(|w| w[1].clone())
}

pub fn run_build_offline_bundle_cli(args: &[String]) -> Result<(), String> {
    let kind = read_flag(args, "--kind").unwrap_or_else(|| "core".to_owned());
    let release_version = read_flag(args, "--version").unwrap_or_else(|| "0.159.0".to_owned());
    let architecture = read_flag(args, "--arch").unwrap_or_else(|| "amd64".to_owned());
    let output_dir = read_flag(args, "--output-dir").map_or_else(
        || {
            std::env::current_dir()
                .unwrap_or_else(|_| PathBuf::from("."))
                .join("dist/offline-bundles")
        },
        PathBuf::from,
    );
    let artifacts_source_dir = read_flag(args, "--artifacts-dir").map(PathBuf::from);
    let addon_id = read_flag(args, "--addon-id");
    let target_component = read_flag(args, "--target-component");
    let compression = read_flag(args, "--compression");
    let unxz_path = read_flag(args, "--unxz")
        .or_else(|| std::env::var("SUPACLOUD_OFFLINE_UNXZ_PATH").ok())
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from);
    let repo_root = read_flag(args, "--repo-root").map(PathBuf::from);
    let source_commit = read_flag(args, "--source-commit");
    let min_glibc_version = read_flag(args, "--min-glibc-version");
    let signing_private_key_pem = read_flag(args, "--signing-private-key-pem");
    let signing_public_key_pem = read_flag(args, "--signing-public-key-pem");
    let synthetic_smoke = args.iter().any(|a| a == "--synthetic-smoke");
    let arm64_64k_page_verified = args.iter().any(|a| a == "--arm64-64k-page-verified");
    let json_full = args.iter().any(|a| a == "--json-full");

    let built = build_offline_bundle(&BuildOfflineBundleOptions {
        kind,
        release_version,
        architecture,
        output_dir,
        source_commit,
        min_glibc_version,
        artifacts_source_dir,
        synthetic_smoke,
        arm64_64k_page_verified,
        addon_id,
        target_component,
        compression,
        unxz_path,
        signing_private_key_pem,
        signing_public_key_pem,
        repo_root,
    })?;

    if json_full {
        println!("{}", serde_json::to_string_pretty(&built).unwrap());
    } else {
        let mut summary = Map::new();
        summary.insert("bundleId".to_owned(), json!(built.bundle_id));
        summary.insert("bundleKind".to_owned(), json!(built.bundle_kind));
        summary.insert("archivePath".to_owned(), json!(built.archive_path));
        summary.insert("archiveSha256".to_owned(), json!(built.archive_sha256));
        summary.insert(
            "archiveSizeBytes".to_owned(),
            json!(built.archive_size_bytes),
        );
        if let Some(ref f) = built.self_extracting_file_name {
            summary.insert("selfExtractingFileName".to_owned(), json!(f));
            summary.insert(
                "selfExtractingPath".to_owned(),
                json!(built.self_extracting_path),
            );
            summary.insert(
                "selfExtractingSha256".to_owned(),
                json!(built.self_extracting_sha256),
            );
            summary.insert(
                "selfExtractingSizeBytes".to_owned(),
                json!(built.self_extracting_size_bytes),
            );
            summary.insert(
                "selfExtractingMetadataPath".to_owned(),
                json!(built.self_extracting_metadata_path),
            );
            summary.insert("unxzSha256".to_owned(), json!(built.unxz_sha256));
        }
        summary.insert(
            "componentCount".to_owned(),
            json!(built.manifest.components.len()),
        );
        println!(
            "{}",
            serde_json::to_string_pretty(&Value::Object(summary)).unwrap()
        );
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use ring::rand::SystemRandom;

    fn test_ed25519_pems() -> (String, String) {
        let rng = SystemRandom::new();
        let doc = Ed25519KeyPair::generate_pkcs8(&rng).unwrap();
        let priv_pem = format!(
            "-----BEGIN PRIVATE KEY-----\n{}\n-----END PRIVATE KEY-----\n",
            BASE64.encode(doc.as_ref())
        );
        let (_, pub_pem) = parse_ed25519_signing_keypair(&priv_pem, None).unwrap();
        (priv_pem, pub_pem)
    }

    #[test]
    fn builds_signed_core_addon_and_patch_bundles_and_fails_closed_without_key() {
        let tmp = tempfile::tempdir().unwrap();
        let repo_root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap()
            .parent()
            .unwrap()
            .to_path_buf();

        let err = build_offline_bundle(&BuildOfflineBundleOptions {
            kind: "addon".to_owned(),
            addon_id: Some("addon-doc-media".to_owned()),
            release_version: "0.159.0".to_owned(),
            architecture: "amd64".to_owned(),
            output_dir: tmp.path().join("unsigned"),
            compression: Some("gzip".to_owned()),
            synthetic_smoke: true,
            repo_root: Some(repo_root.clone()),
            ..Default::default()
        })
        .unwrap_err();
        assert!(err.contains("refusing to generate an undisclosed ephemeral key"));

        let (priv_pem, pub_pem) = test_ed25519_pems();
        let core = build_offline_bundle(&BuildOfflineBundleOptions {
            kind: "core".to_owned(),
            release_version: "0.159.0".to_owned(),
            architecture: "amd64".to_owned(),
            output_dir: tmp.path().join("dist"),
            compression: Some("gzip".to_owned()),
            synthetic_smoke: true,
            signing_private_key_pem: Some(priv_pem),
            signing_public_key_pem: Some(pub_pem),
            repo_root: Some(repo_root),
            ..Default::default()
        })
        .unwrap();
        assert_eq!(core.manifest.components.len(), 18);
        assert!(core.manifest.components.iter().any(|c| {
            c.id == "ferriskey"
                && c.delivery_kind == "native-binary"
                && c.relative_path == "core/bin/ferriskey-api"
                && c.requires_db_backup
        }));
        assert!(core.manifest.components.iter().any(|c| {
            c.id == "glibc-runtime"
                && c.delivery_kind == "runtime-archive"
                && c.relative_path == "core/runtime-lib/glibc-runtime.tar"
        }));
        assert!(Path::new(&core.archive_path).is_file());
    }
}
