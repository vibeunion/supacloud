//! Native Rust Air-Gapped Offline Bundle Ed25519 Signature & Inventory Verifier
//! (`supacloud-platformd verify-offline-bundle`).
//!
//! Replaces the inline `python3` manifest + Ed25519 signature verifier in `scripts/supacloudctl.sh`.

use crate::offline_bundle::{
    canonicalize_json_value, read_flag, sha256_hex, ED25519_SPKI_PREFIX,
    OFFLINE_BUNDLE_MANIFEST_FILENAME, OFFLINE_BUNDLE_MANIFEST_SCHEMA,
    OFFLINE_BUNDLE_SIGNATURE_FILENAME, SUPPORTED_LINUX_DISTRO_FAMILIES,
};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use regex::Regex;
use ring::signature::{UnparsedPublicKey, ED25519};
use serde::Serialize;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::Path;
use std::sync::LazyLock;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct VerifiedOfflineBundleMeta {
    pub bundle_kind: String,
    pub release_version: String,
    pub addon_id: String,
    pub target_component: String,
    pub requires_backup: bool,
    pub component_paths: Vec<String>,
    pub all_64k_supported: bool,
}

fn is_semver_like(s: &str) -> bool {
    static RE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:[+-][A-Za-z0-9._-]+)?$")
            .expect("semver regex")
    });
    RE.is_match(s)
}

fn is_safe_id(s: &str) -> bool {
    static RE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^[a-z0-9][a-z0-9._-]{0,63}$").expect("safe id regex"));
    RE.is_match(s)
}

fn is_safe_relative_bundle_path(s: &str) -> bool {
    if s.is_empty() || s.len() > 256 || s.starts_with('/') {
        return false;
    }
    if s.split('/').any(|seg| seg.is_empty() || seg == "..") {
        return false;
    }
    s.chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '/' | '-'))
}

fn load_ed25519_public_key_spki_pem(pem: &str) -> Result<[u8; 32], String> {
    let lines: Vec<&str> = pem
        .trim()
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();
    if lines.len() < 3
        || lines.first().copied() != Some("-----BEGIN PUBLIC KEY-----")
        || lines.last().copied() != Some("-----END PUBLIC KEY-----")
    {
        return Err("Trusted public key must be an SPKI PEM PUBLIC KEY block".to_owned());
    }
    let body = lines[1..lines.len() - 1].join("");
    let der = BASE64
        .decode(body.as_bytes())
        .map_err(|e| format!("Invalid trusted public key base64: {e}"))?;
    if der.len() != 44 || der[..12] != ED25519_SPKI_PREFIX {
        return Err("Trusted public key is not an Ed25519 SPKI key".to_owned());
    }
    let mut out = [0u8; 32];
    out.copy_from_slice(&der[12..]);
    Ok(out)
}

fn check_no_symlinks_and_collect_files(
    root: &Path,
    cur: &Path,
    out: &mut BTreeSet<String>,
) -> Result<(), String> {
    let entries = fs::read_dir(cur).map_err(|e| e.to_string())?;
    for entry in entries {
        let entry = entry.map_err(|e| e.to_string())?;
        let path = entry.path();
        let meta = fs::symlink_metadata(&path).map_err(|e| e.to_string())?;
        let rel = path
            .strip_prefix(root)
            .map_err(|e| e.to_string())?
            .to_string_lossy()
            .replace('\\', "/");
        if meta.file_type().is_symlink() {
            return Err(format!("Bundle contains a symbolic link: {rel}"));
        }
        if meta.is_dir() {
            check_no_symlinks_and_collect_files(root, &path, out)?;
        } else if meta.is_file() {
            out.insert(rel);
        } else {
            return Err(format!("Bundle contains a non-regular entry: {rel}"));
        }
    }
    Ok(())
}

pub fn verify_offline_bundle_dir(
    root: &Path,
    trusted_public_key_pem: &str,
) -> Result<VerifiedOfflineBundleMeta, String> {
    for req in [
        OFFLINE_BUNDLE_MANIFEST_FILENAME,
        OFFLINE_BUNDLE_SIGNATURE_FILENAME,
        "SHA256SUMS",
    ] {
        let p = root.join(req);
        let meta = fs::symlink_metadata(&p)
            .map_err(|_| format!("Missing or unsafe required bundle file: {req}"))?;
        if meta.file_type().is_symlink() || !meta.is_file() {
            return Err(format!("Missing or unsafe required bundle file: {req}"));
        }
    }
    if trusted_public_key_pem.trim().is_empty() {
        return Err(
            "SUPACLOUD_OFFLINE_TRUSTED_PUBLIC_KEY_PEM is required to verify offline bundle signatures"
                .to_owned(),
        );
    }
    let pubkey_32 = load_ed25519_public_key_spki_pem(trusted_public_key_pem)?;

    let manifest_raw = fs::read_to_string(root.join(OFFLINE_BUNDLE_MANIFEST_FILENAME))
        .map_err(|e| e.to_string())?;
    let manifest_val: Value =
        serde_json::from_str(&manifest_raw).map_err(|e| format!("Invalid manifest JSON: {e}"))?;
    let obj = manifest_val
        .as_object()
        .ok_or_else(|| "Manifest must be a JSON object".to_owned())?;

    let required_keys = [
        "schema",
        "bundle_id",
        "bundle_kind",
        "release_version",
        "architecture",
        "built_at",
        "source_commit",
        "min_glibc_version",
        "supported_distro_families",
        "total_unpacked_bytes",
        "components",
    ];
    let optional_keys = ["addon_id", "target_component", "min_compatible_release"];
    for k in required_keys {
        if !obj.contains_key(k) {
            return Err("Manifest is missing required fields".to_owned());
        }
    }
    for k in obj.keys() {
        if !required_keys.contains(&k.as_str()) && !optional_keys.contains(&k.as_str()) {
            return Err("Manifest contains unexpected fields".to_owned());
        }
    }
    if obj.get("schema").and_then(Value::as_str) != Some(OFFLINE_BUNDLE_MANIFEST_SCHEMA) {
        return Err("Unsupported manifest schema".to_owned());
    }
    let _bundle_id = obj
        .get("bundle_id")
        .and_then(Value::as_str)
        .filter(|s| is_safe_id(s))
        .ok_or_else(|| "Invalid bundle_id".to_owned())?;
    let bundle_kind = obj
        .get("bundle_kind")
        .and_then(Value::as_str)
        .filter(|s| matches!(*s, "core" | "addon" | "patch"))
        .ok_or_else(|| "Invalid bundle_kind".to_owned())?;
    let release_version = obj
        .get("release_version")
        .and_then(Value::as_str)
        .filter(|s| is_semver_like(s))
        .ok_or_else(|| "Invalid release_version".to_owned())?;
    let _arch = obj
        .get("architecture")
        .and_then(Value::as_str)
        .filter(|s| matches!(*s, "amd64" | "arm64"))
        .ok_or_else(|| "Invalid architecture".to_owned())?;
    let _built_at = obj
        .get("built_at")
        .and_then(Value::as_str)
        .filter(|s| (20..=40).contains(&s.len()) && s.ends_with('Z'))
        .ok_or_else(|| "Invalid built_at timestamp".to_owned())?;
    let _source_commit = obj
        .get("source_commit")
        .and_then(Value::as_str)
        .filter(|s| {
            s.len() == 40
                && s.bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        })
        .ok_or_else(|| "Invalid source_commit".to_owned())?;
    let glibc = obj
        .get("min_glibc_version")
        .and_then(Value::as_str)
        .ok_or_else(|| "Invalid min_glibc_version".to_owned())?;
    if !glibc.split_once('.').is_some_and(|(a, b)| {
        !a.is_empty()
            && !b.is_empty()
            && a.chars().all(|c| c.is_ascii_digit())
            && b.chars().all(|c| c.is_ascii_digit())
    }) {
        return Err("Invalid min_glibc_version".to_owned());
    }
    let families = obj
        .get("supported_distro_families")
        .and_then(Value::as_array)
        .filter(|arr| (1..=6).contains(&arr.len()))
        .ok_or_else(|| "Invalid supported_distro_families".to_owned())?;
    for fam in families {
        let Some(f_str) = fam.as_str() else {
            return Err("Invalid supported_distro_families".to_owned());
        };
        if !SUPPORTED_LINUX_DISTRO_FAMILIES.contains(&f_str) {
            return Err("Invalid supported_distro_families".to_owned());
        }
    }
    let total_unpacked = obj
        .get("total_unpacked_bytes")
        .and_then(Value::as_u64)
        .filter(|&v| v >= 1)
        .ok_or_else(|| "Invalid total_unpacked_bytes".to_owned())?;
    let comps = obj
        .get("components")
        .and_then(Value::as_array)
        .filter(|arr| (1..=32).contains(&arr.len()))
        .ok_or_else(|| "Invalid components list".to_owned())?;

    let comp_req = [
        "id",
        "version",
        "category",
        "delivery_kind",
        "upgrade_class",
        "relative_path",
        "sha256",
        "size_bytes",
        "requires_db_backup",
        "supports_arm64_64k_page",
    ];
    let comp_opt = ["patch_stamp", "health_endpoint", "systemd_unit"];
    let delivery_kinds = [
        "oci-image-archive",
        "native-binary",
        "static-web-archive",
        "systemd-template",
        "addon-archive",
        "repo-archive",
        "runtime-archive",
    ];

    let mut seen_ids = BTreeSet::new();
    let mut sum_bytes = 0u64;
    let mut component_paths = Vec::with_capacity(comps.len());
    let mut component_expect = Vec::with_capacity(comps.len());
    let mut requires_backup = false;
    let mut all_64k_supported = true;

    for comp_val in comps {
        let comp = comp_val
            .as_object()
            .ok_or_else(|| "Component entries must be objects".to_owned())?;
        for k in comp_req {
            if !comp.contains_key(k) {
                return Err("Component is missing required fields".to_owned());
            }
        }
        for k in comp.keys() {
            if !comp_req.contains(&k.as_str()) && !comp_opt.contains(&k.as_str()) {
                return Err("Component contains unexpected fields".to_owned());
            }
        }
        let cid = comp
            .get("id")
            .and_then(Value::as_str)
            .filter(|s| is_safe_id(s))
            .ok_or_else(|| "Invalid component id".to_owned())?;
        if !seen_ids.insert(cid.to_owned()) {
            return Err(format!("Duplicate component id: {cid}"));
        }
        let _cver = comp
            .get("version")
            .and_then(Value::as_str)
            .filter(|s| is_semver_like(s))
            .ok_or_else(|| "Invalid component version".to_owned())?;
        let _cat = comp
            .get("category")
            .and_then(Value::as_str)
            .filter(|s| matches!(*s, "core" | "addon"))
            .ok_or_else(|| "Invalid component category".to_owned())?;
        let _dk = comp
            .get("delivery_kind")
            .and_then(Value::as_str)
            .filter(|s| delivery_kinds.contains(s))
            .ok_or_else(|| "Invalid component delivery_kind".to_owned())?;
        let uclass = comp
            .get("upgrade_class")
            .and_then(Value::as_str)
            .filter(|s| matches!(*s, "class-a" | "class-b" | "class-c"))
            .ok_or_else(|| "Invalid component upgrade_class".to_owned())?;
        let rel = comp
            .get("relative_path")
            .and_then(Value::as_str)
            .filter(|s| is_safe_relative_bundle_path(s))
            .ok_or_else(|| "Invalid component relative_path".to_owned())?;
        let sha = comp
            .get("sha256")
            .and_then(Value::as_str)
            .filter(|s| {
                s.len() == 64
                    && s.bytes()
                        .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            })
            .ok_or_else(|| "Invalid component sha256".to_owned())?;
        let sz = comp
            .get("size_bytes")
            .and_then(Value::as_u64)
            .filter(|&v| v >= 1)
            .ok_or_else(|| "Invalid component size_bytes".to_owned())?;
        let req_db = comp
            .get("requires_db_backup")
            .and_then(Value::as_bool)
            .ok_or_else(|| "Invalid component requires_db_backup".to_owned())?;
        let arm64_64k = comp
            .get("supports_arm64_64k_page")
            .and_then(Value::as_bool)
            .ok_or_else(|| "Invalid component supports_arm64_64k_page".to_owned())?;
        if uclass == "class-b" && !req_db {
            return Err("Class-B component must require database backup".to_owned());
        }
        sum_bytes = sum_bytes.saturating_add(sz);
        if req_db {
            requires_backup = true;
        }
        if !arm64_64k {
            all_64k_supported = false;
        }
        component_paths.push(rel.to_owned());
        component_expect.push((rel.to_owned(), sha.to_owned(), sz));
    }

    if sum_bytes != total_unpacked {
        return Err("total_unpacked_bytes must equal sum of component sizes".to_owned());
    }
    if bundle_kind == "core" {
        for needed in [
            "postgres",
            "postrust",
            "ferriskey",
            "gotrue",
            "realtime-gateway",
            "edge-gateway",
            "management-api",
            "edge-runtime",
            "data-gateway",
            "image-gateway",
            "jit-gateway",
            "opsd",
            "worker-supervisor",
            "victoria-logs",
            "web-console",
        ] {
            if !seen_ids.contains(needed) {
                return Err("Core manifest is missing required components".to_owned());
            }
        }
    }
    let addon_id = if let Some(v) = obj.get("addon_id") {
        let s = v
            .as_str()
            .filter(|s| is_safe_id(s))
            .ok_or_else(|| "Invalid addon_id".to_owned())?;
        s.to_owned()
    } else {
        String::new()
    };
    let target_component = if let Some(v) = obj.get("target_component") {
        let s = v
            .as_str()
            .filter(|s| is_safe_id(s))
            .ok_or_else(|| "Invalid target_component".to_owned())?;
        s.to_owned()
    } else {
        String::new()
    };
    if let Some(v) = obj.get("min_compatible_release") {
        if v.as_str().filter(|s| is_semver_like(s)).is_none() {
            return Err("Invalid min_compatible_release".to_owned());
        }
    }
    if bundle_kind == "addon" && addon_id.is_empty() {
        return Err("Addon bundle requires addon_id".to_owned());
    }
    if bundle_kind == "patch"
        && (target_component.is_empty()
            || comps.len() != 1
            || comps[0].get("id").and_then(Value::as_str) != Some(target_component.as_str()))
    {
        return Err("Patch bundle must contain exactly one matching target_component".to_owned());
    }

    let canonical = canonicalize_json_value(&manifest_val);
    let sig_text = fs::read_to_string(root.join(OFFLINE_BUNDLE_SIGNATURE_FILENAME))
        .map_err(|e| e.to_string())?;
    let sig_trimmed = sig_text.trim();
    if sig_trimmed.is_empty()
        || !sig_trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '/' | '='))
    {
        return Err("Invalid signature encoding".to_owned());
    }
    let sig_bytes = BASE64
        .decode(sig_trimmed.as_bytes())
        .map_err(|_| "Invalid signature encoding".to_owned())?;
    if sig_bytes.len() != 64 {
        return Err("Invalid Ed25519 signature length".to_owned());
    }
    UnparsedPublicKey::new(&ED25519, &pubkey_32)
        .verify(canonical.as_bytes(), &sig_bytes)
        .map_err(|_| "Ed25519 signature verification failed".to_owned())?;

    let mut allowed_files = BTreeSet::from([
        OFFLINE_BUNDLE_MANIFEST_FILENAME.to_owned(),
        OFFLINE_BUNDLE_SIGNATURE_FILENAME.to_owned(),
        "SHA256SUMS".to_owned(),
    ]);
    for rel in &component_paths {
        allowed_files.insert(rel.clone());
    }
    if bundle_kind == "core" {
        for core_extra in [
            "install.sh",
            "bin/supacloudctl",
            "addons/README.txt",
            "supacloud.install.example.yaml",
            "systemd/supacloud-postgres.service",
            "systemd/supacloud.service",
            "systemd/supacloud-postrust.service",
            "systemd/supacloud-ferriskey.service",
            "systemd/external/supacloud.service",
            "systemd/external/supacloud-postrust.service",
            "systemd/external/supacloud-ferriskey.service",
        ] {
            allowed_files.insert(core_extra.to_owned());
        }
    }

    let mut actual_files = BTreeSet::new();
    check_no_symlinks_and_collect_files(root, root, &mut actual_files)?;
    for actual in &actual_files {
        if !allowed_files.contains(actual) {
            return Err(format!("Bundle contains an unexpected member: {actual}"));
        }
    }
    for allowed in &allowed_files {
        if !actual_files.contains(allowed) {
            return Err(format!("Bundle is missing required file: {allowed}"));
        }
    }

    let checksum_raw = fs::read_to_string(root.join("SHA256SUMS")).map_err(|e| e.to_string())?;
    let mut checksum_entries = BTreeMap::new();
    for line in checksum_raw.lines() {
        if line.is_empty() {
            continue;
        }
        let bytes = line.as_bytes();
        if bytes.len() < 67
            || bytes[64] != b' '
            || !matches!(bytes[65], b' ' | b'*')
            || !line[..64]
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        {
            return Err("Invalid SHA256SUMS entry".to_owned());
        }
        let digest = &line[..64];
        let rel = &line[66..];
        if rel == "SHA256SUMS" || !allowed_files.contains(rel) {
            return Err(format!(
                "SHA256SUMS contains unsafe or unexpected path: {rel}"
            ));
        }
        if checksum_entries
            .insert(rel.to_owned(), digest.to_owned())
            .is_some()
        {
            return Err(format!("SHA256SUMS contains duplicate path: {rel}"));
        }
    }
    let mut expected_checksum_files = allowed_files;
    expected_checksum_files.remove("SHA256SUMS");
    let actual_checksum_keys: BTreeSet<String> = checksum_entries.keys().cloned().collect();
    if actual_checksum_keys != expected_checksum_files {
        return Err("SHA256SUMS inventory does not match signed bundle contents".to_owned());
    }
    for (rel, expected_digest) in &checksum_entries {
        let raw = fs::read(root.join(rel)).map_err(|e| e.to_string())?;
        let actual_digest = sha256_hex(&raw);
        if &actual_digest != expected_digest {
            return Err(format!("SHA256SUMS mismatch for {rel}"));
        }
    }
    for (rel, comp_sha, comp_size) in &component_expect {
        if checksum_entries.get(rel) != Some(comp_sha) {
            return Err(format!(
                "Component digest does not match signed manifest: {rel}"
            ));
        }
        let actual_size = fs::symlink_metadata(root.join(rel))
            .map_err(|e| e.to_string())?
            .len();
        if actual_size != *comp_size {
            return Err(format!(
                "Component size does not match signed manifest: {rel}"
            ));
        }
    }

    Ok(VerifiedOfflineBundleMeta {
        bundle_kind: bundle_kind.to_owned(),
        release_version: release_version.to_owned(),
        addon_id,
        target_component,
        requires_backup,
        component_paths,
        all_64k_supported,
    })
}

pub fn run_verify_offline_bundle_cli(args: &[String]) -> Result<(), String> {
    let mut dir_arg: Option<String> = read_flag(args, "--bundle-dir");
    let pub_pem = read_flag(args, "--public-key-pem")
        .or_else(|| std::env::var("OFFLINE_TRUSTED_PUBLIC_KEY_PEM").ok())
        .or_else(|| std::env::var("SUPACLOUD_OFFLINE_TRUSTED_PUBLIC_KEY_PEM").ok())
        .unwrap_or_default();
    let json_mode = args.iter().any(|a| a == "--json");
    if dir_arg.is_none() {
        let mut idx = 0usize;
        while idx < args.len() {
            let arg = &args[idx];
            if matches!(arg.as_str(), "--bundle-dir" | "--public-key-pem") {
                idx += 2;
                continue;
            }
            if arg.starts_with("--") {
                idx += 1;
                continue;
            }
            dir_arg = Some(arg.clone());
            break;
        }
    }
    let dir = dir_arg
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| "usage: supacloud-platformd verify-offline-bundle <dir>".to_owned())?;
    let meta = verify_offline_bundle_dir(Path::new(&dir), &pub_pem)?;
    if json_mode {
        println!("{}", serde_json::to_string_pretty(&meta).unwrap());
    } else {
        println!(
            "{}\t{}\t{}\t{}\t{}\t{}\t{}",
            meta.bundle_kind,
            meta.release_version,
            meta.addon_id,
            meta.target_component,
            if meta.requires_backup {
                "true"
            } else {
                "false"
            },
            meta.component_paths.join(";"),
            if meta.all_64k_supported {
                "true"
            } else {
                "false"
            }
        );
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::offline_bundle::{
        build_offline_bundle, parse_ed25519_signing_keypair, BuildOfflineBundleOptions,
    };
    use ring::rand::SystemRandom;
    use ring::signature::Ed25519KeyPair;
    use std::path::PathBuf;
    use std::process::Command;

    #[test]
    fn verifies_signed_core_bundle_and_rejects_tampered_binary() {
        let tmp = tempfile::tempdir().unwrap();
        let repo_root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap()
            .parent()
            .unwrap()
            .to_path_buf();

        let rng = SystemRandom::new();
        let doc = Ed25519KeyPair::generate_pkcs8(&rng).unwrap();
        let priv_pem = format!(
            "-----BEGIN PRIVATE KEY-----\n{}\n-----END PRIVATE KEY-----\n",
            BASE64.encode(doc.as_ref())
        );
        let (_, pub_pem) = parse_ed25519_signing_keypair(&priv_pem, None).unwrap();

        let core = build_offline_bundle(&BuildOfflineBundleOptions {
            kind: "core".to_owned(),
            release_version: "0.159.0".to_owned(),
            architecture: "amd64".to_owned(),
            output_dir: tmp.path().join("dist"),
            compression: Some("gzip".to_owned()),
            synthetic_smoke: true,
            signing_private_key_pem: Some(priv_pem),
            signing_public_key_pem: Some(pub_pem.clone()),
            repo_root: Some(repo_root),
            ..Default::default()
        })
        .unwrap();

        let unpack_dir = tmp.path().join("unpacked");
        fs::create_dir_all(&unpack_dir).unwrap();
        let status = Command::new("tar")
            .args(["-xzf", &core.archive_path, "-C"])
            .arg(&unpack_dir)
            .status()
            .unwrap();
        assert!(status.success());

        let verified = verify_offline_bundle_dir(&unpack_dir, &pub_pem).unwrap();
        assert_eq!(verified.bundle_kind, "core");
        assert_eq!(verified.release_version, "0.159.0");
        assert!(verified.requires_backup);
        assert_eq!(verified.component_paths.len(), 17);
        assert!(verified
            .component_paths
            .iter()
            .any(|p| p == "core/bin/ferriskey-api"));
        assert!(verified
            .component_paths
            .iter()
            .any(|p| p == "core/runtime-lib/glibc-runtime.tar"));

        fs::write(unpack_dir.join("core/bin/postrust"), b"tampered").unwrap();
        let err = verify_offline_bundle_dir(&unpack_dir, &pub_pem).unwrap_err();
        assert!(err.contains("SHA256SUMS mismatch"));
    }
}
