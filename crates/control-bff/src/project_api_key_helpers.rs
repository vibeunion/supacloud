use serde::Deserialize;
use supacloud_runtime_core::security::is_valid_project_ref;

pub(crate) const DEFAULT_PUBLISHABLE_KEY_GRACE_PERIOD_SECS: u64 = 3_600;
pub(crate) const MAX_PUBLISHABLE_KEY_GRACE_PERIOD_SECS: u64 = 7 * 86_400;

#[derive(Debug, Default, Deserialize)]
pub(crate) struct RotateProjectApiKeysRequest {
    pub(crate) grace_period_seconds: Option<u64>,
}

pub(crate) fn current_epoch_ms_u64() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

pub(crate) fn extract_active_grace_expiry(config: &serde_json::Value, now_ms: u64) -> Option<u64> {
    let obj = config.as_object()?;
    let _sha = obj
        .get("previous_publishable_key_sha256")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| s.len() == 64 && s.chars().all(|c| c.is_ascii_hexdigit()))?;
    let exp = obj
        .get("previous_publishable_key_expires_at_ms")
        .and_then(|v| {
            v.as_u64()
                .or_else(|| v.as_str().and_then(|s| s.trim().parse::<u64>().ok()))
        })?;
    (now_ms < exp).then_some(exp)
}

pub(crate) fn build_api_keys_list_payload(
    pub_key: &str,
    active_grace_expires_at_ms: Option<u64>,
) -> serde_json::Value {
    let mut pub_obj = serde_json::json!({
        "name": "publishable",
        "api_key": pub_key,
        "type": "publishable",
    });
    if let Some(exp_ms) = active_grace_expires_at_ms {
        pub_obj["previous_key_grace_expires_at_ms"] = serde_json::json!(exp_ms);
    }
    serde_json::json!([
        pub_obj,
        { "name": "secret", "api_key": "sb_secret_********", "type": "secret" }
    ])
}

pub(crate) fn sync_rotated_api_keys_to_tenant_env(
    tenants_dir: &std::path::Path,
    project_ref: &str,
    next_pub: &str,
    next_sec: &str,
    grace: Option<&(String, u64)>,
) -> Result<(), String> {
    if !is_valid_project_ref(project_ref) || project_ref.len() > 20 {
        return Ok(());
    }
    let filename = format!("{project_ref}.env");
    let env_path = tenants_dir.join(&filename);
    if !env_path.is_file() {
        return Ok(());
    }
    let existing = std::fs::read_to_string(&env_path)
        .map_err(|e| format!("failed to read tenant env '{}': {e}", env_path.display()))?;

    let mut wrote_pub = false;
    let mut wrote_sec = false;
    let mut updated_lines = Vec::new();
    for line in existing.lines() {
        let trimmed = line.trim_start();
        if !trimmed.starts_with('#') {
            if let Some((k, _)) = trimmed.split_once('=') {
                match k.trim() {
                    "SUPABASE_PUBLISHABLE_KEY" => {
                        if !wrote_pub {
                            updated_lines.push(format!("SUPABASE_PUBLISHABLE_KEY={next_pub}"));
                            wrote_pub = true;
                        }
                        continue;
                    }
                    "SUPABASE_SECRET_KEY" => {
                        if !wrote_sec {
                            updated_lines.push(format!("SUPABASE_SECRET_KEY={next_sec}"));
                            wrote_sec = true;
                        }
                        continue;
                    }
                    "SUPACLOUD_PREVIOUS_PUBLISHABLE_KEY_SHA256"
                    | "SUPACLOUD_PREVIOUS_PUBLISHABLE_KEY_EXPIRES_AT_MS" => {
                        continue;
                    }
                    _ => {}
                }
            }
        }
        updated_lines.push(line.to_owned());
    }
    if !wrote_pub {
        updated_lines.push(format!("SUPABASE_PUBLISHABLE_KEY={next_pub}"));
    }
    if !wrote_sec {
        updated_lines.push(format!("SUPABASE_SECRET_KEY={next_sec}"));
    }
    if let Some((prev_sha, exp_ms)) = grace {
        updated_lines.push(format!(
            "SUPACLOUD_PREVIOUS_PUBLISHABLE_KEY_SHA256={prev_sha}"
        ));
        updated_lines.push(format!(
            "SUPACLOUD_PREVIOUS_PUBLISHABLE_KEY_EXPIRES_AT_MS={exp_ms}"
        ));
    }
    let mut content = updated_lines.join("\n");
    content.push('\n');
    supacloud_fs_authority::atomic_write_durable(tenants_dir, &filename, content.as_bytes(), 0o600)
        .map(|_| ())
        .map_err(|e| format!("failed to atomically update tenant env: {e}"))
}

pub(crate) fn apply_grace_metadata_to_config(
    config: &mut serde_json::Value,
    grace: Option<&(String, u64)>,
) {
    if !config.is_object() {
        *config = serde_json::json!({});
    }
    if let Some(obj) = config.as_object_mut() {
        match grace {
            Some((prev_sha, exp_ms)) => {
                obj.insert(
                    "previous_publishable_key_sha256".to_owned(),
                    serde_json::Value::String(prev_sha.clone()),
                );
                obj.insert(
                    "previous_publishable_key_expires_at_ms".to_owned(),
                    serde_json::json!(exp_ms),
                );
            }
            None => {
                obj.remove("previous_publishable_key_sha256");
                obj.remove("previous_publishable_key_expires_at_ms");
            }
        }
    }
}
