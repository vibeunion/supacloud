//! Native zero-Node project & static frontend deployment (`supacloud deploy`) for `supacloud-cli`.
//!
//! Reads `supacloud.json` / `supacloud.jsonc` (`frontend`, `targets`, `defaultTarget`, and
//! `context.environments.<env>`), validates public `buildEnv` variables without exposing platform
//! credentials, runs `buildCommand` (unless `--skip-build`), computes the canonical ICU-collated
//! `tree_sha256`, stages missing blobs via `/releases/plan` + `PUT /releases/blobs/:sha256` +
//! `/releases/assemble`, and atomically activates the immutable release via CAS.

use crate::compiler_bridge::resolve_legacy_ts_cli;
use crate::control_plane::{outcome_to_result, require_project_ref, ControlPlaneHttp};
use crate::jsonc_context::{
    audit_public_build_env, collect_safe_config_public_vars, encode_path_segment,
    enforce_project_write_policy, find_flag_value, has_flag, parse_dotenv_file, parse_jsonc_value,
    GlobalCliFlags, LinkedProjectContext,
};
use crate::release_ops::{run_deploy_init, run_release_command};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;
use uuid::Uuid;

const PUBLIC_BUILD_ENV_PREFIXES: &[&str] = &[
    "PUBLIC_",
    "VITE_",
    "NEXT_PUBLIC_",
    "NUXT_PUBLIC_",
    "ASTRO_PUBLIC_",
];
const MAX_FRONTEND_FILES: usize = 10_000;
const MAX_FRONTEND_SOURCE_BYTES: u64 = 500 * 1024 * 1024;
const BLOB_UPLOAD_TIMEOUT: Duration = Duration::from_secs(600);

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct FrontendManifestEntry {
    pub path: String,
    pub sha256: String,
    pub size: u64,
}

#[derive(Debug, Clone)]
struct ResolvedFrontendTarget {
    name: String,
    id: Option<String>,
    site_name: Option<String>,
    root: PathBuf,
    build_command: Option<String>,
    output_directory: Option<String>,
    build_env: Option<Vec<String>>,
    runtime_config: bool,
}

#[derive(Debug, Clone)]
struct CollectedFrontendTree {
    entries: Vec<FrontendManifestEntry>,
    blob_paths: BTreeMap<String, PathBuf>,
    total_bytes: u64,
    tree_sha256: String,
}

fn is_public_build_env_key(name: &str) -> bool {
    let upper = name.to_ascii_uppercase();
    PUBLIC_BUILD_ENV_PREFIXES
        .iter()
        .any(|prefix| upper.starts_with(prefix))
}

fn is_protected_build_env_key(name: &str) -> bool {
    let upper = name.to_ascii_uppercase();
    upper.starts_with("SUPACLOUD_")
        || matches!(
            upper.as_str(),
            "SUPABASE_SERVICE_ROLE_KEY"
                | "SUPABASE_SECRET_KEY"
                | "SUPABASE_ACCESS_TOKEN"
                | "MANAGEMENT_API_TOKEN"
        )
}

fn is_sensitive_non_public_key(name: &str) -> bool {
    let upper = name.to_ascii_uppercase();
    [
        "PASSWORD",
        "PASS",
        "SECRET",
        "TOKEN",
        "KEY",
        "CREDENTIAL",
        "AUTHORIZATION",
        "COOKIE",
        "SESSION",
        "DATABASE_URL",
        "DATABASE_URI",
        "CONNECTION_STRING",
        "DSN",
        "PRIVATE_KEY",
    ]
    .iter()
    .any(|tok| upper.contains(tok))
}

fn is_placeholder_public_value(raw: &str) -> bool {
    let lower = raw.trim().to_ascii_lowercase();
    lower == "00000000-0000-0000-0000-000000000000"
        || ["ci-placeholder", "placeholder", "todo", "changeme"]
            .iter()
            .any(|prefix| {
                lower == *prefix
                    || lower.starts_with(&format!("{prefix}-"))
                    || lower.starts_with(&format!("{prefix}_"))
            })
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

fn js_locale_primary_weight(ch: char) -> u32 {
    const PUNCTUATION: &str = " _-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~$";
    if let Some(pos) = PUNCTUATION.find(ch) {
        return pos as u32;
    }
    if ch.is_ascii_digit() {
        return 100 + u32::from(ch as u8 - b'0');
    }
    if ch.is_ascii_alphabetic() {
        return 200 + u32::from(ch.to_ascii_lowercase() as u8 - b'a');
    }
    10_000 + ch as u32
}

fn js_locale_tertiary_weight(ch: char) -> u32 {
    u32::from(ch.is_ascii_uppercase())
}

fn js_locale_compare_paths(a: &str, b: &str) -> std::cmp::Ordering {
    let a_primary: Vec<u32> = a.chars().map(js_locale_primary_weight).collect();
    let b_primary: Vec<u32> = b.chars().map(js_locale_primary_weight).collect();
    match a_primary.cmp(&b_primary) {
        std::cmp::Ordering::Equal => {}
        order => return order,
    }
    let a_tertiary: Vec<u32> = a.chars().map(js_locale_tertiary_weight).collect();
    let b_tertiary: Vec<u32> = b.chars().map(js_locale_tertiary_weight).collect();
    match a_tertiary.cmp(&b_tertiary) {
        std::cmp::Ordering::Equal => a.cmp(b),
        order => order,
    }
}

pub fn compute_frontend_tree_sha256(entries: &[FrontendManifestEntry]) -> Result<String, String> {
    let mut sorted = entries.to_vec();
    sorted.sort_by(|a, b| js_locale_compare_paths(&a.path, &b.path));
    let mut hasher = Sha256::new();
    for file in &sorted {
        let path_bytes = file.path.as_bytes();
        let path_len = u32::try_from(path_bytes.len())
            .map_err(|_| "Frontend path exceeds u32 length".to_owned())?;
        let raw_sha = hex::decode(&file.sha256)
            .map_err(|_| format!("Invalid hex SHA-256 on {}", file.path))?;
        hasher.update(path_len.to_be_bytes());
        hasher.update(file.size.to_be_bytes());
        hasher.update(path_bytes);
        hasher.update(&raw_sha);
    }
    Ok(hex::encode(hasher.finalize()))
}

fn read_project_config_file(config_root: &Path) -> Result<Option<(PathBuf, Value)>, (i32, String)> {
    for name in ["supacloud.jsonc", "supacloud.json"] {
        let candidate = config_root.join(name);
        if candidate.is_file() {
            let raw = fs::read_to_string(&candidate)
                .map_err(|e| (1, format!("failed to read '{}': {e}", candidate.display())))?;
            let parsed = parse_jsonc_value(&raw)
                .map_err(|e| (2, format!("invalid '{}': {e}", candidate.display())))?;
            return Ok(Some((candidate, parsed)));
        }
    }
    Ok(None)
}

fn read_optional_str(obj: &Value, keys: &[&str]) -> Option<String> {
    for key in keys {
        if let Some(val) = obj
            .get(*key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Some(val.to_owned());
        }
    }
    None
}

fn read_optional_string_vec(obj: &Value, key: &str) -> Result<Option<Vec<String>>, (i32, String)> {
    let Some(raw) = obj.get(key) else {
        return Ok(None);
    };
    if raw.is_null() {
        return Ok(None);
    }
    let Some(arr) = raw.as_array() else {
        return Err((
            2,
            format!("supacloud.json '{key}' must be an array of strings"),
        ));
    };
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let Some(s) = item.as_str().map(str::trim).filter(|s| !s.is_empty()) else {
            return Err((
                2,
                format!("supacloud.json '{key}' entries must be non-empty strings"),
            ));
        };
        out.push(s.to_owned());
    }
    Ok(Some(out))
}

fn resolve_bounded_subdir(
    base: &Path,
    rel: &str,
    allow_same: bool,
    label: &str,
) -> Result<PathBuf, (i32, String)> {
    let base_canon = fs::canonicalize(base).unwrap_or_else(|_| base.to_path_buf());
    let joined = base_canon.join(rel);
    let mut normalized = PathBuf::new();
    for comp in joined.components() {
        match comp {
            std::path::Component::ParentDir => {
                normalized.pop();
            }
            std::path::Component::CurDir => {}
            other => normalized.push(other.as_os_str()),
        }
    }
    if (!allow_same && normalized == base_canon) || !normalized.starts_with(&base_canon) {
        return Err((
            2,
            format!("{label} must stay inside '{}'", base_canon.display()),
        ));
    }
    Ok(normalized)
}

fn parse_frontend_target_value(
    config_root: &Path,
    name: &str,
    obj: &Value,
    env_frontend_id: Option<&Option<String>>,
    env_frontend_name: Option<&str>,
) -> Result<ResolvedFrontendTarget, (i32, String)> {
    let raw_root = read_optional_str(obj, &["root"]).unwrap_or_else(|| {
        if name == "frontend" {
            ".".to_owned()
        } else {
            name.to_owned()
        }
    });
    let root = resolve_bounded_subdir(
        config_root,
        &raw_root,
        true,
        &format!("Deploy target '{name}' root"),
    )?;
    let mut id = read_optional_str(obj, &["id"]);
    if let Some(override_id) = env_frontend_id {
        id = override_id.clone();
    }
    let mut site_name = read_optional_str(obj, &["name"]);
    if let Some(override_name) = env_frontend_name {
        site_name = Some(override_name.to_owned());
    }
    let build_command = read_optional_str(obj, &["buildCommand", "build_command"]);
    let output_directory =
        read_optional_str(obj, &["outputDirectory", "output_directory", "distDir"]);
    let build_env = read_optional_string_vec(obj, "buildEnv")?;
    let runtime_config = obj
        .get("runtimeConfig")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    Ok(ResolvedFrontendTarget {
        name: name.to_owned(),
        id,
        site_name,
        root,
        build_command,
        output_directory,
        build_env,
        runtime_config,
    })
}

fn resolve_frontend_target(
    config_root: &Path,
    config: Option<&Value>,
    env_name: Option<&str>,
    requested_target: Option<&str>,
) -> Result<Option<ResolvedFrontendTarget>, (i32, String)> {
    let Some(cfg) = config else {
        return Ok(None);
    };
    let selected_env_obj = env_name.and_then(|en| {
        cfg.get("context")
            .and_then(|c| c.get("environments"))
            .and_then(Value::as_object)
            .and_then(|m| {
                m.get(en).or_else(|| {
                    let lower = en.to_ascii_lowercase();
                    m.iter()
                        .find(|(k, _)| k.to_ascii_lowercase() == lower)
                        .map(|(_, v)| v)
                })
            })
    });
    let env_frontend_id: Option<Option<String>> = selected_env_obj.and_then(|e| {
        let raw = e.get("frontend_id")?;
        if raw.is_null() {
            Some(None)
        } else {
            raw.as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| Some(s.to_owned()))
        }
    });
    let env_frontend_name = selected_env_obj.and_then(|e| read_optional_str(e, &["frontend_name"]));

    if let Some(targets_obj) = cfg.get("targets").and_then(Value::as_object) {
        let mut fe_targets = Vec::new();
        for (t_name, t_val) in targets_obj {
            let t_type = read_optional_str(t_val, &["type"]).unwrap_or_default();
            if t_type == "frontend" {
                fe_targets.push((
                    t_name.clone(),
                    parse_frontend_target_value(
                        config_root,
                        t_name,
                        t_val,
                        env_frontend_id.as_ref(),
                        env_frontend_name.as_deref(),
                    )?,
                ));
            }
        }
        if let Some(req_name) = requested_target {
            if let Some((_, found)) = fe_targets.into_iter().find(|(n, _)| n == req_name) {
                return Ok(Some(found));
            }
            return Err((
                2,
                format!("Frontend deploy target '{req_name}' not found in supacloud.json"),
            ));
        }
        if fe_targets.is_empty() {
            return Ok(None);
        }
        if let Some(def_target) = read_optional_str(cfg, &["defaultTarget", "default_target"]) {
            if let Some((_, found)) = fe_targets.iter().find(|(n, _)| n == &def_target) {
                return Ok(Some(found.clone()));
            }
        }
        if let Some((_, web)) = fe_targets.iter().find(|(n, _)| n == "web") {
            return Ok(Some(web.clone()));
        }
        if fe_targets.len() == 1 {
            return Ok(Some(fe_targets.remove(0).1));
        }
        let mut names: Vec<String> = fe_targets.into_iter().map(|(n, _)| n).collect();
        names.sort();
        return Err((
            2,
            format!(
                "Multiple frontend deploy targets found ({}). Set defaultTarget or pass --target <name>",
                names.join(", ")
            ),
        ));
    }

    if let Some(fe_obj) = cfg.get("frontend") {
        if !fe_obj.is_object() {
            return Err((2, "supacloud.json 'frontend' must be an object".to_owned()));
        }
        if let Some(req_name) = requested_target {
            if req_name != "frontend" && req_name != "web" {
                return Err((2, format!("Unknown deploy target '{req_name}'")));
            }
        }
        return Ok(Some(parse_frontend_target_value(
            config_root,
            "frontend",
            fe_obj,
            env_frontend_id.as_ref(),
            env_frontend_name.as_deref(),
        )?));
    }

    Ok(None)
}

fn read_public_local_vars(dir: &Path) -> BTreeMap<String, String> {
    let mut raw = BTreeMap::new();
    for file in [".env.local", ".dev.vars"] {
        let p = dir.join(file);
        if p.is_file() {
            raw.extend(parse_dotenv_file(&p));
        }
    }
    collect_safe_config_public_vars(Some(&serde_json::to_value(raw).unwrap_or(Value::Null)))
}

struct PreparedBuildEnv {
    build_env: BTreeMap<String, String>,
    public_selected: BTreeMap<String, String>,
}

fn prepare_frontend_build_env(
    ctx: &LinkedProjectContext,
    target: &ResolvedFrontendTarget,
    skip_build: bool,
) -> Result<PreparedBuildEnv, (i32, String)> {
    let mut candidate_vars = read_public_local_vars(&ctx.project_root);
    if target.root != ctx.project_root {
        candidate_vars.extend(read_public_local_vars(&target.root));
    }
    for (k, v) in &ctx.resolved_env_vars {
        if !is_protected_build_env_key(k)
            && (!is_sensitive_non_public_key(k) || is_public_build_env_key(k))
        {
            candidate_vars.insert(k.clone(), v.clone());
        }
    }
    for (k, v) in std::env::vars() {
        if !is_protected_build_env_key(&k)
            && (!is_sensitive_non_public_key(&k) || is_public_build_env_key(&k))
        {
            candidate_vars.insert(k, v);
        }
    }

    let selected_names: BTreeSet<String> = if let Some(ref explicit) = target.build_env {
        explicit.iter().cloned().collect()
    } else {
        candidate_vars
            .keys()
            .filter(|k| is_public_build_env_key(k))
            .cloned()
            .collect()
    };

    let mut build_env = BTreeMap::new();
    for (k, v) in std::env::vars() {
        if !is_protected_build_env_key(&k)
            && (!is_public_build_env_key(&k) || selected_names.contains(&k))
            && (!is_sensitive_non_public_key(&k) || is_public_build_env_key(&k))
        {
            build_env.insert(k, v);
        }
    }
    let mut public_selected = BTreeMap::new();
    for name in &selected_names {
        if is_protected_build_env_key(name) {
            return Err((
                2,
                format!(
                    "Protected platform variable '{name}' cannot be exposed in frontend buildEnv"
                ),
            ));
        }
        if let Some(val) = candidate_vars.get(name) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                if !skip_build
                    && is_public_build_env_key(name)
                    && is_placeholder_public_value(trimmed)
                {
                    return Err((
                        2,
                        format!("Public build environment variable '{name}' contains a placeholder value"),
                    ));
                }
                build_env.insert(name.clone(), val.clone());
                if is_public_build_env_key(name) {
                    public_selected.insert(name.clone(), val.clone());
                }
            }
        }
    }

    let leaks = audit_public_build_env(&public_selected);
    if !leaks.is_empty() {
        let details: Vec<String> = leaks
            .into_iter()
            .map(|f| format!("{} ({})", f.variable, f.reason))
            .collect();
        return Err((
            2,
            format!(
                "Refusing frontend build due to secret leak in public buildEnv: {}",
                details.join("; ")
            ),
        ));
    }

    if !skip_build {
        if let Some(ref required) = target.build_env {
            let mut missing: Vec<String> = required
                .iter()
                .filter(|name| {
                    build_env
                        .get(*name)
                        .map(|v| v.trim().is_empty())
                        .unwrap_or(true)
                })
                .cloned()
                .collect();
            missing.sort();
            missing.dedup();
            if !missing.is_empty() {
                return Err((
                    1,
                    format!(
                        "Missing build environment variables: {}",
                        missing.join(", ")
                    ),
                ));
            }
        }
    }

    Ok(PreparedBuildEnv {
        build_env,
        public_selected,
    })
}

fn run_shell_build(
    command: &str,
    cwd: &Path,
    env_map: &BTreeMap<String, String>,
    json_output: bool,
) -> Result<(), (i32, String)> {
    #[cfg(windows)]
    let mut cmd = {
        let mut c = Command::new("cmd");
        c.args(["/C", command]);
        c
    };
    #[cfg(not(windows))]
    let mut cmd = {
        let mut c = Command::new("sh");
        c.args(["-c", command]);
        c
    };

    cmd.current_dir(cwd)
        .env_clear()
        .envs(env_map)
        .stdin(Stdio::inherit())
        .stderr(Stdio::inherit())
        .stdout(if json_output {
            Stdio::piped()
        } else {
            Stdio::inherit()
        });

    let status = cmd.status().map_err(|e| {
        (
            1,
            format!("failed to launch build command '{command}': {e}"),
        )
    })?;
    if !status.success() {
        return Err((
            status.code().unwrap_or(1),
            format!(
                "Build command failed (exit {}): {command}",
                status.code().unwrap_or(1)
            ),
        ));
    }
    Ok(())
}

fn collect_frontend_tree(output_dir: &Path) -> Result<CollectedFrontendTree, (i32, String)> {
    let root_meta = fs::symlink_metadata(output_dir).map_err(|_| {
        (
            1,
            format!(
                "Frontend output directory does not exist: {}",
                output_dir.display()
            ),
        )
    })?;
    if root_meta.file_type().is_symlink() || !root_meta.is_dir() {
        return Err((
            1,
            format!(
                "Frontend output directory is not a regular directory: {}",
                output_dir.display()
            ),
        ));
    }

    let mut files = Vec::new();
    let mut stack = vec![output_dir.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let mut dir_entries = Vec::new();
        let rd = fs::read_dir(&dir)
            .map_err(|e| (1, format!("failed to read '{}': {e}", dir.display())))?;
        for item in rd {
            let entry = item.map_err(|e| (1, e.to_string()))?;
            dir_entries.push(entry);
        }
        dir_entries.sort_by_key(|a| a.file_name());
        for entry in dir_entries {
            let path = entry.path();
            let meta = fs::symlink_metadata(&path)
                .map_err(|e| (1, format!("failed to stat '{}': {e}", path.display())))?;
            if meta.file_type().is_symlink() {
                return Err((
                    2,
                    format!(
                        "Frontend output cannot contain symbolic links: {}",
                        path.display()
                    ),
                ));
            }
            if meta.is_dir() {
                stack.push(path);
            } else if meta.is_file() {
                files.push(path);
            } else {
                return Err((
                    2,
                    format!(
                        "Frontend output contains an unsupported file type: {}",
                        path.display()
                    ),
                ));
            }
        }
    }

    if files.is_empty() {
        return Err((
            1,
            format!(
                "Frontend output directory is empty: {}",
                output_dir.display()
            ),
        ));
    }
    if files.len() > MAX_FRONTEND_FILES {
        return Err((
            2,
            format!("Frontend output exceeds {MAX_FRONTEND_FILES} files"),
        ));
    }

    let mut entries = Vec::with_capacity(files.len());
    let mut blob_paths = BTreeMap::new();
    let mut total_bytes: u64 = 0;
    let mut has_index_html = false;

    for full_path in files {
        let rel = full_path
            .strip_prefix(output_dir)
            .map_err(|e| (1, e.to_string()))?;
        let rel_str = rel
            .components()
            .map(|c| c.as_os_str().to_string_lossy().into_owned())
            .collect::<Vec<_>>()
            .join("/");
        if rel_str == "index.html" {
            has_index_html = true;
        }
        let bytes = fs::read(&full_path)
            .map_err(|e| (1, format!("failed to read '{}': {e}", full_path.display())))?;
        let size = bytes.len() as u64;
        total_bytes = total_bytes
            .checked_add(size)
            .ok_or_else(|| (2, "Frontend output exceeds byte limit".to_owned()))?;
        if total_bytes > MAX_FRONTEND_SOURCE_BYTES {
            return Err((
                2,
                format!("Frontend output exceeds {MAX_FRONTEND_SOURCE_BYTES} bytes"),
            ));
        }
        let digest = sha256_hex(&bytes);
        blob_paths.entry(digest.clone()).or_insert(full_path);
        entries.push(FrontendManifestEntry {
            path: rel_str,
            sha256: digest,
            size,
        });
    }

    if !has_index_html {
        return Err((
            2,
            format!(
                "Frontend output directory must contain index.html: {}",
                output_dir.display()
            ),
        ));
    }

    entries.sort_by(|a, b| a.path.cmp(&b.path));
    let tree_sha256 = compute_frontend_tree_sha256(&entries).map_err(|e| (2, e))?;

    Ok(CollectedFrontendTree {
        entries,
        blob_paths,
        total_bytes,
        tree_sha256,
    })
}

fn extract_deployments_array(data: &Value) -> Vec<Value> {
    if let Some(arr) = data.as_array() {
        return arr.clone();
    }
    if let Some(arr) = data.get("deployments").and_then(Value::as_array) {
        return arr.clone();
    }
    if let Some(arr) = data.get("data").and_then(Value::as_array) {
        return arr.clone();
    }
    Vec::new()
}

async fn resolve_remote_deployment_id(
    http: &ControlPlaneHttp,
    project_ref: &str,
    target: &ResolvedFrontendTarget,
    cli_id: Option<String>,
    cli_name: Option<String>,
    create_site: bool,
) -> Result<(String, String), (i32, String)> {
    let enc_r = encode_path_segment(project_ref);
    let base = format!("/v1/projects/{enc_r}/frontend/deployments");
    let desired_id = cli_id.or_else(|| target.id.clone());
    let desired_name = cli_name
        .or_else(|| target.site_name.clone())
        .unwrap_or_else(|| "web".to_owned());
    let default_out_dir = target
        .output_directory
        .clone()
        .unwrap_or_else(|| "dist".to_owned());

    if let Some(id) = desired_id {
        let get_out = http
            .get(&format!("{base}/{}", encode_path_segment(&id)))
            .await;
        if get_out.ok {
            let framework = get_out
                .data
                .get("framework")
                .and_then(Value::as_str)
                .unwrap_or("static")
                .to_owned();
            return Ok((id, framework));
        }
        if get_out.status == 404 && create_site {
            let created = outcome_to_result(
                http.post(
                    &base,
                    Some(&json!({
                        "id": id,
                        "name": desired_name,
                        "framework": "static",
                        "build_command": target.build_command.clone().unwrap_or_default(),
                        "output_dir": default_out_dir,
                    })),
                )
                .await,
            )?;
            let actual_id = created
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or(&id)
                .to_owned();
            return Ok((actual_id, "static".to_owned()));
        }
        let _ = outcome_to_result(get_out)?;
    }

    let list_data = outcome_to_result(http.get(&base).await)?;
    let deployments = extract_deployments_array(&list_data);

    if let Some(explicit_name) = target.site_name.as_deref() {
        if let Some(matched) = deployments
            .iter()
            .find(|d| d.get("name").and_then(Value::as_str) == Some(explicit_name))
        {
            if let Some(id) = matched.get("id").and_then(Value::as_str) {
                let fw = matched
                    .get("framework")
                    .and_then(Value::as_str)
                    .unwrap_or("static")
                    .to_owned();
                return Ok((id.to_owned(), fw));
            }
        }
    }

    if deployments.len() == 1 {
        if let Some(id) = deployments[0].get("id").and_then(Value::as_str) {
            let fw = deployments[0]
                .get("framework")
                .and_then(Value::as_str)
                .unwrap_or("static")
                .to_owned();
            return Ok((id.to_owned(), fw));
        }
    }

    if deployments.is_empty() && create_site {
        let created = outcome_to_result(
            http.post(
                &base,
                Some(&json!({
                    "name": desired_name,
                    "framework": "static",
                    "build_command": target.build_command.clone().unwrap_or_default(),
                    "output_dir": default_out_dir,
                })),
            )
            .await,
        )?;
        let id = created.get("id").and_then(Value::as_str).ok_or_else(|| {
            (
                1,
                "Created frontend deployment response missing 'id'".to_owned(),
            )
        })?;
        return Ok((id.to_owned(), "static".to_owned()));
    }

    if deployments.is_empty() {
        Err((
            1,
            "No frontend deployments exist for this project. Re-run with --create-site (or set frontend.id in supacloud.json)."
                .to_owned(),
        ))
    } else {
        let ids: Vec<&str> = deployments
            .iter()
            .filter_map(|d| d.get("id").and_then(Value::as_str))
            .collect();
        Err((
            1,
            format!(
                "Multiple frontend deployments found ({}). Set frontend.id in supacloud.json or pass --id <id>",
                ids.join(", ")
            ),
        ))
    }
}

fn default_framework_output_dir(framework: &str) -> &'static str {
    match framework {
        "sveltekit-static" => "build",
        "nextjs" => "out",
        _ => "dist",
    }
}

fn delegate_deploy_to_ts_cli(
    ts_cli: &crate::compiler_bridge::ResolvedCompiler,
    sub_args: &[String],
    flags: &GlobalCliFlags,
    cwd: &Path,
) -> Result<Value, (i32, String)> {
    let mut forwarded = Vec::new();
    if let Some(ref env_name) = flags.env {
        forwarded.push("--env".to_owned());
        forwarded.push(env_name.clone());
    }
    if let Some(ref env_file) = flags.env_file {
        forwarded.push("--env-file".to_owned());
        forwarded.push(env_file.to_string_lossy().into_owned());
    }
    if let Some(ref pref) = flags.project_ref {
        forwarded.push("--ref".to_owned());
        forwarded.push(pref.clone());
    }
    if let Some(ref confirm) = flags.confirm_production {
        forwarded.push("--confirm-production".to_owned());
        forwarded.push(confirm.clone());
    }
    if flags.json {
        forwarded.push("--json".to_owned());
    }
    if flags.yes {
        forwarded.push("--yes".to_owned());
    }
    forwarded.push("deploy".to_owned());
    forwarded.extend(sub_args.iter().cloned());

    let output = Command::new(&ts_cli.program)
        .args(&ts_cli.prefix_args)
        .args(&forwarded)
        .current_dir(cwd)
        .env("SUPACLOUD_FORCE_LEGACY", "true")
        .env("SUPACLOUD_PREFER_NATIVE_CLI", "false")
        .stdin(Stdio::inherit())
        .stderr(Stdio::inherit())
        .output()
        .map_err(|e| (1, format!("failed to invoke @supacloud/cli deploy: {e}")))?;

    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    if !output.status.success() {
        return Err((
            output.status.code().unwrap_or(1),
            if stdout.is_empty() {
                "supacloud deploy failed".to_owned()
            } else {
                stdout
            },
        ));
    }
    if let Ok(parsed) = serde_json::from_str::<Value>(&stdout) {
        Ok(parsed)
    } else {
        Ok(json!({ "ok": true, "message": stdout }))
    }
}

pub async fn run_project_deploy_command(
    sub_args: &[String],
    ctx: &LinkedProjectContext,
    flags: &GlobalCliFlags,
    cwd: &Path,
) -> Result<Value, (i32, String)> {
    if sub_args.first().map(String::as_str) == Some("init") {
        return run_deploy_init(&sub_args[1..], cwd);
    }
    if find_flag_value(sub_args, &["--payload_file", "--payload-file", "--file"]).is_some() {
        return run_release_command("release", sub_args, ctx, flags, cwd).await;
    }

    let work_dir = find_flag_value(sub_args, &["--cwd"])
        .map(|p| {
            let pb = PathBuf::from(p);
            if pb.is_absolute() {
                pb
            } else {
                cwd.join(pb)
            }
        })
        .unwrap_or_else(|| ctx.project_root.clone());

    let project_cfg = read_project_config_file(&work_dir)?.map(|(_, v)| v);
    let requested_target = find_flag_value(sub_args, &["--target"]);

    // If `application` deployment is configured without an explicit frontend target override,
    // delegate to the local TypeScript project deployment orchestrator when available.
    let has_application = project_cfg
        .as_ref()
        .and_then(|c| c.get("application"))
        .is_some_and(Value::is_object);
    let frontend_target = resolve_frontend_target(
        &work_dir,
        project_cfg.as_ref(),
        ctx.environment.as_deref(),
        requested_target.as_deref(),
    )?;

    if has_application && (requested_target.is_none() || frontend_target.is_none()) {
        if let Some(ts_cli) = resolve_legacy_ts_cli(&work_dir) {
            return delegate_deploy_to_ts_cli(&ts_cli, sub_args, flags, cwd);
        }
        return Err((
            1,
            "Application deployment configured in supacloud.json requires local @supacloud/cli or `supacloud app deploy`"
                .to_owned(),
        ));
    }

    let target = frontend_target.unwrap_or_else(|| ResolvedFrontendTarget {
        name: "frontend".to_owned(),
        id: None,
        site_name: None,
        root: work_dir.clone(),
        build_command: None,
        output_directory: None,
        build_env: None,
        runtime_config: false,
    });

    let project_ref = require_project_ref(ctx, sub_args, 0)?;
    enforce_project_write_policy(ctx, true, false, Some(&project_ref), flags)
        .map_err(|e| (1, e))?;
    let http = ControlPlaneHttp::from_context(ctx)?;

    let skip_build = has_flag(sub_args, &["--skip-build", "--skip_build"]);
    let create_site = has_flag(sub_args, &["--create-site", "--create_site"]);
    let cli_id = find_flag_value(sub_args, &["--id"]);
    let cli_name = find_flag_value(sub_args, &["--name"]);

    let (deployment_id, remote_framework) =
        resolve_remote_deployment_id(&http, &project_ref, &target, cli_id, cli_name, create_site)
            .await?;

    let prepared_env = prepare_frontend_build_env(ctx, &target, skip_build)?;
    if !skip_build {
        if let Some(ref cmd) = target.build_command {
            run_shell_build(cmd, &target.root, &prepared_env.build_env, flags.json)?;
        }
    }

    let out_rel = target
        .output_directory
        .as_deref()
        .unwrap_or_else(|| default_framework_output_dir(&remote_framework));
    let output_dir =
        resolve_bounded_subdir(&target.root, out_rel, false, "Frontend output directory")?;

    if target.runtime_config {
        let rt_cfg = json!({
            "schema": "supacloud.frontend-runtime-config.v1",
            "public": prepared_env.public_selected,
        });
        let bytes = serde_json::to_vec_pretty(&rt_cfg).map_err(|e| (1, e.to_string()))?;
        fs::write(output_dir.join("supacloud-config.json"), bytes)
            .map_err(|e| (1, format!("failed to write supacloud-config.json: {e}")))?;
    }

    let tree = collect_frontend_tree(&output_dir)?;

    let enc_r = encode_path_segment(&project_ref);
    let enc_d = encode_path_segment(&deployment_id);
    let dep_base = format!("/v1/projects/{enc_r}/frontend/deployments/{enc_d}");

    // Read active release authority for CAS & unchanged short-circuit
    let active_out = http.get(&format!("{dep_base}/active-release")).await;
    let (expected_active_release_id, expected_activation_id, active_tree_sha) =
        if active_out.status == 404 {
            ("absent".to_owned(), "absent".to_owned(), None)
        } else {
            let snap = outcome_to_result(active_out)?;
            let rel_id = snap
                .get("active_release_id")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .unwrap_or("absent")
                .to_owned();
            let act_id = snap
                .get("active_activation_id")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .unwrap_or("absent")
                .to_owned();
            let cur_tree = snap
                .get("releases")
                .and_then(Value::as_array)
                .and_then(|arr| arr.first())
                .or_else(|| snap.get("release"))
                .and_then(|r| r.get("tree_sha256"))
                .and_then(Value::as_str)
                .map(str::to_owned);
            (rel_id, act_id, cur_tree)
        };

    if expected_active_release_id != "absent"
        && active_tree_sha.as_deref() == Some(tree.tree_sha256.as_str())
    {
        return Ok(json!({
            "ok": true,
            "operation": "frontend.deploy",
            "project_ref": project_ref,
            "deployment_id": deployment_id,
            "target": target.name,
            "active_release_id": expected_active_release_id,
            "activation_id": expected_activation_id,
            "tree_sha256": tree.tree_sha256,
            "file_count": tree.entries.len(),
            "total_bytes": tree.total_bytes,
            "unchanged": true,
        }));
    }

    let plan_resp = outcome_to_result(
        http.post_with_timeout(
            &format!("{dep_base}/releases/plan"),
            Some(&json!({ "files": tree.entries })),
            BLOB_UPLOAD_TIMEOUT,
        )
        .await,
    )?;

    if let Some(plan_tree) = plan_resp.get("tree_sha256").and_then(Value::as_str) {
        if plan_tree != tree.tree_sha256 {
            return Err((
                1,
                format!(
                    "Frontend release plan tree_sha256 mismatch: expected {}, got {plan_tree}",
                    tree.tree_sha256
                ),
            ));
        }
    }

    let mut uploaded_blobs = 0usize;
    if let Some(missing) = plan_resp.get("missing_blobs").and_then(Value::as_array) {
        for item in missing {
            let Some(blob_sha) = item.get("sha256").and_then(Value::as_str) else {
                return Err((1, "Invalid missing_blobs entry in release plan".to_owned()));
            };
            let Some(local_path) = tree.blob_paths.get(blob_sha) else {
                return Err((1, format!("Missing local file for planned blob {blob_sha}")));
            };
            let bytes = fs::read(local_path)
                .map_err(|e| (1, format!("failed to read '{}': {e}", local_path.display())))?;
            let actual_sha = sha256_hex(&bytes);
            if actual_sha != blob_sha {
                return Err((
                    1,
                    format!(
                        "Frontend output file changed during upload: {}",
                        local_path.display()
                    ),
                ));
            }
            let _ = outcome_to_result(
                http.put_bytes(
                    &format!(
                        "{dep_base}/releases/blobs/{}",
                        encode_path_segment(blob_sha)
                    ),
                    bytes,
                    "application/octet-stream",
                    &[("x-supacloud-content-sha256", blob_sha)],
                    BLOB_UPLOAD_TIMEOUT,
                )
                .await,
            )?;
            uploaded_blobs += 1;
        }
    }

    let assembled = outcome_to_result(
        http.post_with_timeout(
            &format!("{dep_base}/releases/assemble"),
            Some(&json!({ "files": tree.entries })),
            BLOB_UPLOAD_TIMEOUT,
        )
        .await,
    )?;

    let release_obj = assembled.get("release").unwrap_or(&assembled);
    let release_id = release_obj
        .get("release_id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            (
                1,
                "Assembled frontend release response missing 'release_id'".to_owned(),
            )
        })?
        .to_owned();
    if let Some(assembled_tree) = release_obj.get("tree_sha256").and_then(Value::as_str) {
        if assembled_tree != tree.tree_sha256 {
            return Err((
                1,
                format!(
                    "Assembled frontend release tree_sha256 mismatch: expected {}, got {assembled_tree}",
                    tree.tree_sha256
                ),
            ));
        }
    }

    let mutation_id = Uuid::new_v4().to_string();
    let activation_resp = outcome_to_result(
        http.post_with_timeout(
            &format!(
                "{dep_base}/releases/{}/activate",
                encode_path_segment(&release_id)
            ),
            Some(&json!({
                "mutation_id": mutation_id,
                "expected_active_release_id": expected_active_release_id,
                "expected_activation_id": expected_activation_id,
            })),
            ControlPlaneHttp::deploy_timeout(),
        )
        .await,
    )?;

    Ok(json!({
        "ok": true,
        "operation": "frontend.deploy",
        "project_ref": project_ref,
        "deployment_id": deployment_id,
        "target": target.name,
        "mutation_id": mutation_id,
        "target_release_id": release_id,
        "previous_release_id": if expected_active_release_id == "absent" { Value::Null } else { Value::String(expected_active_release_id) },
        "previous_activation_id": if expected_activation_id == "absent" { Value::Null } else { Value::String(expected_activation_id) },
        "tree_sha256": tree.tree_sha256,
        "file_count": tree.entries.len(),
        "total_bytes": tree.total_bytes,
        "uploaded_blobs": uploaded_blobs,
        "activation": activation_resp,
    }))
}

#[cfg(test)]
#[path = "frontend_deploy_tests.rs"]
mod tests;
