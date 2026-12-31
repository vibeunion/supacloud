//! Native pure-Rust ACME certificate issuance (`instant-acme` + `pingap-certificate` / `rustls`)
//! for `POST /v1/projects/{ref}/domains/certificate/issue`.

use instant_acme::{
    Account, AccountCredentials, AuthorizationStatus, ChallengeType, Identifier, LetsEncrypt,
    NewAccount, NewOrder, OrderStatus, RetryPolicy,
};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::Duration;

#[cfg(unix)]
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};

const ACME_STEP_TIMEOUT: Duration = Duration::from_secs(60);

/// ACME HTTP-01 tokens are RFC 8555 base64url strings (`[A-Za-z0-9_-]+`).
/// Rejecting anything else prevents path traversal under `.well-known/acme-challenge`.
pub fn is_valid_acme_http01_token(token: &str) -> bool {
    !token.is_empty()
        && token.len() <= 256
        && token
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

struct ChallengeCleanupGuard {
    files: Vec<PathBuf>,
    tokens: Vec<String>,
}

impl ChallengeCleanupGuard {
    fn new() -> Self {
        Self {
            files: Vec::new(),
            tokens: Vec::new(),
        }
    }

    fn write_token(
        &mut self,
        challenge_dir: &Path,
        token: &str,
        key_auth: &str,
    ) -> Result<(), String> {
        if !is_valid_acme_http01_token(token) {
            return Err("ACME CA returned an invalid HTTP-01 challenge token".to_owned());
        }
        fs::create_dir_all(challenge_dir)
            .map_err(|e| format!("failed to create ACME challenge directory: {e}"))?;
        let token_path = challenge_dir.join(token);
        fs::write(&token_path, key_auth.as_bytes())
            .map_err(|e| format!("failed to write ACME HTTP-01 challenge token: {e}"))?;
        self.files.push(token_path);
        self.tokens.push(token.to_owned());
        Ok(())
    }
}

impl Drop for ChallengeCleanupGuard {
    fn drop(&mut self) {
        for path in &self.files {
            let _ = fs::remove_file(path);
        }
        if let Some(sync) = crate::cluster_sync::global_edge_cluster_sync() {
            for tok in &self.tokens {
                let _ = sync.remove_acme_challenge(tok);
            }
        }
    }
}

pub fn write_secret_file_0600(path: &Path, contents: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| {
            format!(
                "failed to create parent directory {}: {e}",
                parent.display()
            )
        })?;
    }
    #[cfg(unix)]
    {
        let mut f = fs::OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .mode(0o600)
            .open(path)
            .map_err(|e| format!("failed to open {}: {e}", path.display()))?;
        f.write_all(contents)
            .map_err(|e| format!("failed to write {}: {e}", path.display()))?;
        f.sync_data()
            .map_err(|e| format!("failed to sync {}: {e}", path.display()))?;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
    }
    #[cfg(not(unix))]
    {
        fs::write(path, contents)
            .map_err(|e| format!("failed to write {}: {e}", path.display()))?;
    }
    Ok(())
}

async fn bounded_acme<T>(
    step: &str,
    limit: Duration,
    fut: impl std::future::Future<Output = T>,
) -> Result<T, String> {
    tokio::time::timeout(limit, fut)
        .await
        .map_err(|_| format!("ACME {step} timed out after {}s", limit.as_secs()))
}

async fn load_or_create_acme_account(
    state_dir: &Path,
    directory_url: &str,
    ca_cert_path: Option<&str>,
    email: &str,
) -> Result<Account, String> {
    let mut hasher = Sha256::new();
    hasher.update(directory_url.as_bytes());
    hasher.update([0]);
    hasher.update(email.trim().to_ascii_lowercase().as_bytes());
    let fp = hex::encode(hasher.finalize());
    let account_file = state_dir
        .join("instant-acme-accounts")
        .join(format!("account-{}.json", &fp[..24]));

    let make_builder = || {
        let res = match ca_cert_path {
            Some(ca) => Account::builder_with_root(ca),
            None => Account::builder(),
        };
        res.map_err(|e| format!("failed to initialize ACME TLS client: {e}"))
    };

    if let Ok(raw) = fs::read_to_string(&account_file)
        && let Ok(creds) = serde_json::from_str::<AccountCredentials>(&raw)
        && let Ok(account) = bounded_acme(
            "load_account",
            ACME_STEP_TIMEOUT,
            make_builder()?.from_credentials(creds),
        )
        .await
        && let Ok(acc) = account
    {
        return Ok(acc);
    }

    let mailto = format!("mailto:{}", email.trim());
    let contact = [mailto.as_str()];
    let (account, credentials) = bounded_acme(
        "create_account",
        ACME_STEP_TIMEOUT,
        make_builder()?.create(
            &NewAccount {
                contact: &contact,
                terms_of_service_agreed: true,
                only_return_existing: false,
            },
            directory_url.to_owned(),
            None,
        ),
    )
    .await?
    .map_err(|e| format!("ACME account registration failed: {e}"))?;

    if let Ok(serialized) = serde_json::to_vec_pretty(&credentials) {
        let _ = write_secret_file_0600(&account_file, &serialized);
    }
    Ok(account)
}

/// Issues or renews a TLS certificate natively via `instant-acme` HTTP-01 without requiring an
/// external `lego` Go binary on `PATH`.
pub async fn issue_certificate_native_http01(
    state_dir: &Path,
    webroot: &Path,
    email: &str,
    domains: &[String],
) -> Result<(String, String, String), String> {
    if domains.is_empty() {
        return Err("At least one certificate domain is required".to_owned());
    }
    let acme_lease_token = if let Some(sync) = crate::cluster_sync::global_edge_cluster_sync() {
        match sync
            .try_acquire_acme_order_lease(
                &domains[0],
                crate::cluster_sync::DEFAULT_ACME_ORDER_LEASE_TTL_MS,
            )
            .await?
        {
            supacloud_runtime_core::cluster_lease::LeaseAcquireOutcome::Acquired(tok) => Some(tok),
            supacloud_runtime_core::cluster_lease::LeaseAcquireOutcome::HeldByPeer {
                holder_node_id,
                ..
            } => {
                return Err(format!(
                    "ACME_ORDER_IN_PROGRESS_ON_PEER: certificate issuance for '{}' is already in progress on node '{holder_node_id}'",
                    domains[0]
                ));
            }
        }
    } else {
        None
    };

    let res = issue_certificate_native_http01_fenced(state_dir, webroot, email, domains).await;
    if let (Some(sync), Some(tok)) = (
        crate::cluster_sync::global_edge_cluster_sync(),
        acme_lease_token.as_ref(),
    ) {
        let _ = sync.release_acme_order_lease(tok).await;
    }
    res
}

async fn issue_certificate_native_http01_fenced(
    state_dir: &Path,
    webroot: &Path,
    email: &str,
    domains: &[String],
) -> Result<(String, String, String), String> {
    pingap_certificate::install_default_crypto_provider();

    let directory_url = std::env::var("ACME_DIRECTORY_URL")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| LetsEncrypt::Production.url().to_owned());
    let ca_cert_path = std::env::var("ACME_CA_CERT_PATH")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());

    let account =
        load_or_create_acme_account(state_dir, &directory_url, ca_cert_path.as_deref(), email)
            .await?;

    let identifiers: Vec<Identifier> = domains.iter().map(|d| Identifier::Dns(d.clone())).collect();
    let mut order = bounded_acme(
        "new_order",
        ACME_STEP_TIMEOUT,
        account.new_order(&NewOrder::new(&identifiers)),
    )
    .await?
    .map_err(|e| format!("ACME order creation failed: {e}"))?;

    let initial_status = order.state().status;
    if !matches!(initial_status, OrderStatus::Pending | OrderStatus::Ready) {
        return Err(format!(
            "ACME order entered unexpected initial status: {initial_status:?}"
        ));
    }

    let challenge_dir = webroot.join(".well-known").join("acme-challenge");
    let mut cleanup = ChallengeCleanupGuard::new();

    {
        let mut authorizations = order.authorizations();
        while let Some(authz_res) = bounded_acme(
            "next_authorization",
            ACME_STEP_TIMEOUT,
            authorizations.next(),
        )
        .await?
        {
            let mut authz =
                authz_res.map_err(|e| format!("ACME authorization fetch failed: {e}"))?;
            match authz.status {
                AuthorizationStatus::Valid => continue,
                AuthorizationStatus::Pending => {}
                other => {
                    return Err(format!("ACME authorization status invalid: {other:?}"));
                }
            }
            let mut challenge = authz
                .challenge(ChallengeType::Http01)
                .ok_or_else(|| "ACME CA did not offer an HTTP-01 challenge".to_owned())?;
            let key_auth = challenge.key_authorization();
            cleanup.write_token(&challenge_dir, &challenge.token, key_auth.as_str())?;
            if let Some(sync) = crate::cluster_sync::global_edge_cluster_sync() {
                let _ = sync
                    .publish_acme_challenge(
                        &challenge.token,
                        key_auth.as_str(),
                        crate::cluster_sync::DEFAULT_ACME_CHALLENGE_TTL_MS,
                    )
                    .await;
            }
            bounded_acme(
                "set_challenge_ready",
                ACME_STEP_TIMEOUT,
                challenge.set_ready(),
            )
            .await?
            .map_err(|e| format!("ACME HTTP-01 challenge notification failed: {e}"))?;
        }
    }

    let ready_status = bounded_acme(
        "poll_ready",
        Duration::from_secs(95),
        order.poll_ready(&RetryPolicy::default().timeout(Duration::from_secs(90))),
    )
    .await?
    .map_err(|e| format!("ACME challenge validation failed: {e}"))?;
    if ready_status != OrderStatus::Ready {
        return Err(format!(
            "ACME order failed to become ready (status: {ready_status:?})"
        ));
    }

    let key_pem = bounded_acme("finalize", ACME_STEP_TIMEOUT, order.finalize())
        .await?
        .map_err(|e| format!("ACME CSR finalization failed: {e}"))?;
    let cert_pem = bounded_acme(
        "poll_certificate",
        Duration::from_secs(95),
        order.poll_certificate(&RetryPolicy::default().timeout(Duration::from_secs(90))),
    )
    .await?
    .map_err(|e| format!("ACME certificate download failed: {e}"))?;

    // Persist standard on-disk PEM pair under `<state_dir>/certificates/` for operational parity.
    let cert_dir = state_dir.join("certificates");
    let primary_stem = domains[0].replace('*', "_");
    let _ = write_secret_file_0600(
        &cert_dir.join(format!("{primary_stem}.crt")),
        cert_pem.as_bytes(),
    );
    let _ = write_secret_file_0600(
        &cert_dir.join(format!("{primary_stem}.key")),
        key_pem.as_bytes(),
    );

    let log_output = format!(
        "Issued ACME certificate natively via instant-acme ({directory_url}) for {}",
        domains.join(", ")
    );
    Ok((cert_pem, key_pem, log_output))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_acme_tokens_and_cleans_up_challenge_files_with_0600_secrets() {
        assert!(is_valid_acme_http01_token("abcDEF012-_xyz"));
        assert!(!is_valid_acme_http01_token(""));
        assert!(!is_valid_acme_http01_token("../escape"));
        assert!(!is_valid_acme_http01_token("bad/slash"));

        let dir = tempfile::tempdir().unwrap();
        let challenge_dir = dir.path().join(".well-known").join("acme-challenge");
        let token_file = challenge_dir.join("valid_token_123");
        {
            let mut guard = ChallengeCleanupGuard::new();
            assert!(
                guard
                    .write_token(&challenge_dir, "../escape", "auth")
                    .is_err()
            );
            guard
                .write_token(&challenge_dir, "valid_token_123", "key-auth-payload")
                .unwrap();
            assert_eq!(fs::read_to_string(&token_file).unwrap(), "key-auth-payload");
        }
        assert!(
            !token_file.exists(),
            "challenge token must be cleaned up on drop"
        );

        let secret_path = dir.path().join("accounts").join("account.json");
        write_secret_file_0600(&secret_path, b"{}").unwrap();
        #[cfg(unix)]
        {
            let mode = fs::metadata(&secret_path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
    }
}
