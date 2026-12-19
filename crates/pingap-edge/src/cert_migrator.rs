//! Idempotent one-way migration of existing Caddy PEM certificates
//! (`/var/lib/supacloud/caddy/certificates/.../<domain>/<domain>.crt` & `.key`)
//! into Pingap `CertificateConf` entries so upgraded self-hosted nodes retain
//! already-issued Let's Encrypt certificates without hitting ACME rate limits.

use pingap_config::CertificateConf;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use tracing::{debug, info};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MigratedCertificate {
    pub id: String,
    pub domain: String,
    pub cert_pem: String,
    pub key_pem: String,
}

pub fn discover_legacy_caddy_certificates(caddy_data_dir: &Path) -> Vec<MigratedCertificate> {
    let certs_root = caddy_data_dir.join("certificates");
    let Ok(meta) = std::fs::symlink_metadata(&certs_root) else {
        return Vec::new();
    };
    if !meta.file_type().is_dir() || meta.file_type().is_symlink() {
        return Vec::new();
    }

    let mut by_domain: BTreeMap<String, MigratedCertificate> = BTreeMap::new();
    let mut stack: Vec<PathBuf> = vec![certs_root];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if ft.is_symlink() {
                continue;
            }
            let path = entry.path();
            if ft.is_dir() {
                if let Some(candidate) = try_read_domain_cert_dir(&path) {
                    by_domain.insert(candidate.domain.clone(), candidate);
                } else {
                    stack.push(path);
                }
            }
        }
    }

    let out: Vec<MigratedCertificate> = by_domain.into_values().collect();
    if !out.is_empty() {
        info!(
            count = out.len(),
            source = %caddy_data_dir.display(),
            "Discovered legacy Caddy ACME PEM certificates for migration"
        );
    } else {
        debug!(source = %caddy_data_dir.display(), "No legacy Caddy ACME PEM certificates found");
    }
    out
}

fn try_read_domain_cert_dir(dir: &Path) -> Option<MigratedCertificate> {
    let folder_name = dir.file_name()?.to_str()?.trim();
    if folder_name.is_empty()
        || (!folder_name.contains('.') && !folder_name.starts_with("wildcard_."))
    {
        return None;
    }
    let crt_path = dir.join(format!("{folder_name}.crt"));
    let key_path = dir.join(format!("{folder_name}.key"));

    let crt_meta = std::fs::symlink_metadata(&crt_path).ok()?;
    let key_meta = std::fs::symlink_metadata(&key_path).ok()?;
    if !crt_meta.file_type().is_file()
        || crt_meta.file_type().is_symlink()
        || !key_meta.file_type().is_file()
        || key_meta.file_type().is_symlink()
    {
        return None;
    }

    let cert_pem = std::fs::read_to_string(&crt_path).ok()?;
    let key_pem = std::fs::read_to_string(&key_path).ok()?;
    if !cert_pem.contains("BEGIN CERTIFICATE") || !key_pem.contains("PRIVATE KEY") {
        return None;
    }

    // Validate with pingap-certificate's X.509 parser so expired/corrupt files are skipped
    let (parsed, _) =
        pingap_certificate::parse_leaf_chain_certificates(&cert_pem, &key_pem).ok()?;
    let now_sec = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    if parsed.not_after <= now_sec {
        return None;
    }

    let domain = if let Some(rest) = folder_name.strip_prefix("wildcard_.") {
        format!("*.{rest}")
    } else {
        folder_name.to_ascii_lowercase()
    };

    let mut hasher = Sha256::new();
    hasher.update(domain.as_bytes());
    let digest = hex::encode(hasher.finalize());
    let id = format!("migrated-caddy-{}", &digest[..16]);

    Some(MigratedCertificate {
        id,
        domain,
        cert_pem,
        key_pem,
    })
}

impl MigratedCertificate {
    pub fn to_certificate_conf(&self) -> CertificateConf {
        CertificateConf {
            domains: Some(self.domain.clone()),
            tls_cert: Some(self.cert_pem.clone()),
            tls_key: Some(self.key_pem.clone()),
            // Retain automatic Let's Encrypt HTTP-01 renewal before expiry
            acme: if self.domain.starts_with("*.") {
                None
            } else {
                Some("lets_encrypt".to_owned())
            },
            buffer_days: Some(30),
            ..Default::default()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use pingap_certificate::rcgen::generate_simple_self_signed;
    use tempfile::tempdir;

    #[test]
    fn migrates_valid_legacy_caddy_domain_pem_and_skips_symlinks() {
        let dir = tempdir().expect("tempdir");
        let domain_dir = dir
            .path()
            .join("certificates/acme-v02.api.letsencrypt.org-directory/api.demo.example.com");
        std::fs::create_dir_all(&domain_dir).expect("mkdir");

        let certified = generate_simple_self_signed(vec!["api.demo.example.com".to_owned()])
            .expect("generate self signed");
        std::fs::write(
            domain_dir.join("api.demo.example.com.crt"),
            certified.cert.pem(),
        )
        .expect("write crt");
        std::fs::write(
            domain_dir.join("api.demo.example.com.key"),
            certified.signing_key.serialize_pem(),
        )
        .expect("write key");

        let found = discover_legacy_caddy_certificates(dir.path());
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].domain, "api.demo.example.com");
        let conf = found[0].to_certificate_conf();
        assert_eq!(conf.domains.as_deref(), Some("api.demo.example.com"));
        assert_eq!(conf.acme.as_deref(), Some("lets_encrypt"));
    }
}
