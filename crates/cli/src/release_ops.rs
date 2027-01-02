//! Pure-Rust Release Saga v2, Edge Functions delivery, SSH-free `remote-dev`, `workspace plan`,
//! `lite` standalone forwarding, shell completions, and `ai` skill installation.

use crate::compiler_bridge::{bundle_edge_function_via_compiler, scaffold_minimal_app_native};
use crate::control_plane::{outcome_to_result, require_project_ref, ControlPlaneHttp};
use crate::jsonc_context::{
    encode_path_segment, enforce_project_write_policy, find_flag_value, has_flag, parse_csv_flag,
    parse_json_payload_arg, GlobalCliFlags, LinkedProjectContext,
};
use crate::toolchain::run_hosted_compat_preflight;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use supacloud_contracts::{
    assert_public_mutation_payload, parse_release_scope, PROJECT_RELEASE_APPLY_SCHEMA,
};

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

pub fn run_deploy_init(sub_args: &[String], cwd: &Path) -> Result<Value, (i32, String)> {
    let root = find_flag_value(sub_args, &["--root", "-r"])
        .map(|p| {
            let pb = PathBuf::from(p);
            if pb.is_absolute() {
                pb
            } else {
                cwd.join(pb)
            }
        })
        .unwrap_or_else(|| cwd.to_path_buf());
    let template = find_flag_value(sub_args, &["--template"]);
    let has_pkg = root.join("package.json").is_file();
    if matches!(template.as_deref(), Some(t) if t != "frontend") || (template.is_none() && !has_pkg)
    {
        let name = find_flag_value(sub_args, &["--name"]).unwrap_or_else(|| {
            root.file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("my-app")
                .to_owned()
        });
        return scaffold_minimal_app_native(&root, &name).map_err(|e| (1, e));
    }

    fs::create_dir_all(&root).map_err(|e| (1, e.to_string()))?;
    let cfg_path = root.join("supacloud.json");
    if !cfg_path.exists() {
        let content = serde_json::to_string_pretty(&json!({
            "schema": "supacloud.project-config.v1",
            "frontend": { "distDir": "dist" },
            "functions": { "dir": "supabase/functions" }
        }))
        .unwrap_or_default();
        fs::write(&cfg_path, format!("{content}\n")).map_err(|e| (1, e.to_string()))?;
    }
    Ok(json!({
        "schema": "supacloud.developer-experience.init.v1",
        "ok": true,
        "root": root.to_string_lossy(),
        "configPath": cfg_path.to_string_lossy(),
    }))
}

pub async fn run_release_command(
    cmd: &str,
    sub_args: &[String],
    ctx: &LinkedProjectContext,
    flags: &GlobalCliFlags,
    cwd: &Path,
) -> Result<Value, (i32, String)> {
    let action = sub_args.first().map(String::as_str).unwrap_or(match cmd {
        "mutations" => "status",
        "ship" => "preflight",
        "deploy" => "deploy",
        _ => "saga_status",
    });

    if (cmd == "deploy" && action == "init") || cmd == "init" {
        return run_deploy_init(sub_args, cwd);
    }
    if cmd == "ship" && action == "preflight" {
        let report = run_hosted_compat_preflight(&ctx.project_root);
        let val = serde_json::to_value(&report).map_err(|e| (1, e.to_string()))?;
        return if report.ready {
            Ok(val)
        } else {
            Err((1, val.to_string()))
        };
    }

    let http = ControlPlaneHttp::from_context(ctx)?;
    let r = require_project_ref(ctx, sub_args, 1)?;
    let enc_r = encode_path_segment(&r);

    match (cmd, action) {
        ("release", "contract_apply") | ("ship", "deploy") | ("deploy", _) => {
            enforce_project_write_policy(ctx, true, false, Some(&r), flags).map_err(|e| (1, e))?;
            let work_dir = find_flag_value(sub_args, &["--cwd"])
                .map(PathBuf::from)
                .unwrap_or_else(|| cwd.to_path_buf());
            let payload_file =
                find_flag_value(sub_args, &["--payload_file", "--payload-file", "--file"])
                    .unwrap_or_else(|| "supacloud.release-apply.json".to_owned());
            let full_path = if Path::new(&payload_file).is_absolute() {
                PathBuf::from(&payload_file)
            } else {
                work_dir.join(&payload_file)
            };
            let raw = fs::read_to_string(&full_path)
                .map_err(|e| (1, format!("failed to read '{}': {e}", full_path.display())))?;
            let payload: Value = serde_json::from_str(&raw)
                .map_err(|e| (2, format!("invalid release payload JSON: {e}")))?;

            if payload.get("schema").and_then(Value::as_str) != Some(PROJECT_RELEASE_APPLY_SCHEMA) {
                return Err((
                    2,
                    format!("expected schema '{PROJECT_RELEASE_APPLY_SCHEMA}'"),
                ));
            }
            if let Some(scope_val) = payload.get("scope") {
                parse_release_scope(scope_val.clone())
                    .map_err(|e| (2, format!("invalid release scope: {e}")))?;
            } else {
                return Err((2, "release apply payload missing 'scope'".to_owned()));
            }
            assert_public_mutation_payload(&payload)
                .map_err(|e| (2, format!("payload safety violation: {e}")))?;

            let mutation_id = payload
                .get("mutationId")
                .and_then(Value::as_str)
                .ok_or_else(|| (2, "release apply payload missing 'mutationId'".to_owned()))?
                .to_owned();

            let resp = http
                .post(&format!("/v1/projects/{enc_r}/releases"), Some(&payload))
                .await;
            if resp.transport_error {
                let readback = http
                    .get(&format!(
                        "/v1/projects/{enc_r}/releases/{}",
                        encode_path_segment(&mutation_id)
                    ))
                    .await;
                let observed = readback
                    .data
                    .get("mutation")
                    .cloned()
                    .unwrap_or(readback.data);
                let out = json!({
                    "ok": false,
                    "operation": "release.contract_apply",
                    "error": {
                        "code": "OUTCOME_UNKNOWN",
                        "message": resp.error_message.unwrap_or_else(|| "transport error".to_owned()),
                    },
                    "observed_mutation": observed,
                });
                return Err((1, out.to_string()));
            }
            let data = outcome_to_result(resp)?;
            Ok(json!({
                "ok": true,
                "operation": "release.contract_apply",
                "mutationId": mutation_id,
                "result": data,
            }))
        }
        ("release", "saga_status") | ("mutations", "status") => {
            let mid = find_flag_value(sub_args, &["--mutation_id", "--mutation-id", "--id"])
                .ok_or_else(|| (2, "missing --mutation_id <uuid>".to_owned()))?;
            outcome_to_result(
                http.get(&format!(
                    "/v1/projects/{enc_r}/releases/{}",
                    encode_path_segment(&mid)
                ))
                .await,
            )
        }
        ("release", "gc") => {
            enforce_project_write_policy(ctx, true, false, Some(&r), flags).map_err(|e| (1, e))?;
            let data = outcome_to_result(
                http.post(
                    &format!("/v1/projects/{enc_r}/releases/gc"),
                    Some(&json!({})),
                )
                .await,
            )?;
            let mut obj = match data {
                Value::Object(m) => m,
                other => {
                    let mut m = serde_json::Map::new();
                    m.insert("result".to_owned(), other);
                    m
                }
            };
            obj.entry("ok".to_owned()).or_insert(Value::Bool(true));
            obj.insert(
                "operation".to_owned(),
                Value::String("release.gc".to_owned()),
            );
            Ok(Value::Object(obj))
        }
        ("release", "logical_backups") => outcome_to_result(
            http.get(&format!("/v1/projects/{enc_r}/database/backups/logical"))
                .await,
        ),
        ("release", "logical_backup_get") => {
            let bid = find_flag_value(sub_args, &["--backup_id", "--backup-id"])
                .ok_or_else(|| (2, "missing --backup_id <id>".to_owned()))?;
            outcome_to_result(
                http.get(&format!(
                    "/v1/projects/{enc_r}/database/backups/logical/{}",
                    encode_path_segment(&bid)
                ))
                .await,
            )
        }
        ("release", "logical_backup_restore") => {
            enforce_project_write_policy(ctx, true, true, Some(&r), flags).map_err(|e| (1, e))?;
            let bid = find_flag_value(sub_args, &["--backup_id", "--backup-id"])
                .ok_or_else(|| (2, "missing --backup_id <id>".to_owned()))?;
            let sha = find_flag_value(sub_args, &["--expected_sha256", "--expected-sha256"])
                .ok_or_else(|| (2, "missing --expected_sha256 <64-hex>".to_owned()))?;
            let confirmation = find_flag_value(
                sub_args,
                &["--restore_confirmation", "--restore-confirmation"],
            )
            .ok_or_else(|| (2, "missing --restore_confirmation".to_owned()))?;
            let expected = format!("RESTORE_PROJECT:{r}:{bid}:{sha}");
            if confirmation != expected {
                return Err((
                    2,
                    format!("invalid restore_confirmation; expected '{expected}'"),
                ));
            }
            outcome_to_result(
                http.post(
                    &format!(
                        "/v1/projects/{enc_r}/database/backups/logical/{}/restore",
                        encode_path_segment(&bid)
                    ),
                    Some(&json!({
                        "expected_sha256": sha,
                        "restore_confirmation": confirmation,
                    })),
                )
                .await,
            )
        }
        ("release", "postrust_status") => outcome_to_result(
            http.get(&format!("/v1/projects/{enc_r}/services/postrust/status"))
                .await,
        ),
        ("release", "postrust_restart") => {
            enforce_project_write_policy(ctx, true, false, Some(&r), flags).map_err(|e| (1, e))?;
            outcome_to_result(
                http.post(
                    &format!("/v1/projects/{enc_r}/services/postrust/restart"),
                    Some(&json!({})),
                )
                .await,
            )
        }
        other => Err((2, format!("unsupported {} action '{}'", other.0, other.1))),
    }
}

fn parse_strict_bool_flag(raw: &str, flag_name: &str) -> Result<bool, (i32, String)> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "true" | "1" => Ok(true),
        "false" | "0" => Ok(false),
        _ => Err((
            2,
            format!("invalid boolean value '{raw}' for {flag_name}; expected true or false"),
        )),
    }
}

fn collect_function_config_patch(
    sub_args: &[String],
    target: &mut serde_json::Map<String, Value>,
) -> Result<(), (i32, String)> {
    if has_flag(sub_args, &["--no-verify-jwt", "--no_verify_jwt"]) {
        target.insert("verify_jwt".to_owned(), Value::Bool(false));
    } else if let Some(vj) = find_flag_value(sub_args, &["--verify_jwt", "--verify-jwt"]) {
        target.insert(
            "verify_jwt".to_owned(),
            Value::Bool(parse_strict_bool_flag(&vj, "--verify-jwt")?),
        );
    }
    if let Some(bc) = find_flag_value(sub_args, &["--bytecode"]) {
        target.insert("bytecode".to_owned(), Value::String(bc));
    }
    if let Some(epoch_raw) = find_flag_value(sub_args, &["--compat-epoch", "--compat_epoch"]) {
        let epoch = epoch_raw.trim().parse::<u64>().map_err(|_| {
            (
                2,
                format!("invalid integer value '{epoch_raw}' for --compat-epoch"),
            )
        })?;
        target.insert("compat_epoch".to_owned(), json!(epoch));
    }
    if let Some(cf_raw) = find_flag_value(sub_args, &["--compat-flags", "--compat_flags"]) {
        let parsed: Value = serde_json::from_str(&cf_raw)
            .map_err(|e| (2, format!("invalid JSON for --compat-flags: {e}")))?;
        target.insert("compat_flags".to_owned(), parsed);
    }
    let bg = parse_csv_flag(sub_args, &["--background_routes", "--background-routes"]);
    if !bg.is_empty() {
        target.insert("background_routes".to_owned(), json!(bg));
    }
    if let Some(fw) = find_flag_value(sub_args, &["--framework"]) {
        target.insert("framework".to_owned(), Value::String(fw));
    }
    if let Some(cap_raw) = find_flag_value(sub_args, &["--capabilities"]) {
        let parsed: Value = serde_json::from_str(&cap_raw)
            .map_err(|e| (2, format!("invalid JSON for --capabilities: {e}")))?;
        target.insert("capabilities".to_owned(), parsed);
    }
    if let Some(lim_raw) = find_flag_value(sub_args, &["--limits"]) {
        let parsed: Value = serde_json::from_str(&lim_raw)
            .map_err(|e| (2, format!("invalid JSON for --limits: {e}")))?;
        target.insert("limits".to_owned(), parsed);
    }
    Ok(())
}

async fn resolve_auto_cas_function_identity(
    http: &ControlPlaneHttp,
    base: &str,
    slug: &str,
) -> Result<(String, String), (i32, String)> {
    let out = http
        .get(&format!("{base}/{}", encode_path_segment(slug)))
        .await;
    if out.status == 404 {
        return Ok(("absent".to_owned(), "legacy".to_owned()));
    }
    let info = outcome_to_result(out)?;
    let version = if let Some(n) = info.get("version").and_then(Value::as_u64) {
        n.to_string()
    } else if let Some(s) = info.get("version").and_then(Value::as_str) {
        let trimmed = s.trim();
        if trimmed == "absent"
            || (!trimmed.is_empty() && trimmed.bytes().all(|b| b.is_ascii_digit()))
        {
            trimmed.to_owned()
        } else {
            return Err((
                1,
                format!("invalid active function version '{trimmed}' for '{slug}'; refusing --auto-cas deployment"),
            ));
        }
    } else {
        return Err((
            1,
            format!("missing active function version for '{slug}'; refusing --auto-cas deployment"),
        ));
    };
    let activation_id = info
        .get("activation_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("legacy")
        .to_owned();
    Ok((version, activation_id))
}

pub async fn run_edge_functions_command(
    sub_args: &[String],
    ctx: &LinkedProjectContext,
    flags: &GlobalCliFlags,
    cwd: &Path,
) -> Result<Value, (i32, String)> {
    let action = sub_args.first().map(String::as_str).unwrap_or("list");
    let http = ControlPlaneHttp::from_context(ctx)?;
    let r = require_project_ref(ctx, sub_args, 1)?;
    let enc_r = encode_path_segment(&r);
    let base = format!("/v1/projects/{enc_r}/functions");

    match action {
        "list" => outcome_to_result(http.get(&base).await),
        "get_config" => {
            let slug = find_flag_value(sub_args, &["--slug"])
                .ok_or_else(|| (2, "missing --slug <slug>".to_owned()))?;
            outcome_to_result(
                http.get(&format!("{base}/{}/config", encode_path_segment(&slug)))
                    .await,
            )
        }
        "config" => {
            enforce_project_write_policy(ctx, true, false, Some(&r), flags).map_err(|e| (1, e))?;
            let slug = find_flag_value(sub_args, &["--slug"])
                .ok_or_else(|| (2, "missing --slug <slug>".to_owned()))?;
            let auto_cas = has_flag(sub_args, &["--auto-cas", "--auto_cas"]);
            let explicit_act = find_flag_value(
                sub_args,
                &["--expected_activation_id", "--expected-activation-id"],
            );
            if auto_cas && explicit_act.is_some() {
                return Err((
                    2,
                    "'--auto-cas' cannot be combined with explicit CAS expectations".to_owned(),
                ));
            }
            let resolved_act = if auto_cas {
                let (_, act) = resolve_auto_cas_function_identity(&http, &base, &slug).await?;
                Some(act)
            } else {
                explicit_act
            };

            let mut body = parse_json_payload_arg(sub_args).map_err(|e| (2, e))?;
            if let Some(obj) = body.as_object_mut() {
                collect_function_config_patch(sub_args, obj)?;
                if let Some(exp) = resolved_act {
                    obj.insert("expected_activation_id".to_owned(), Value::String(exp));
                }
            }
            outcome_to_result(
                http.patch(
                    &format!("{base}/{}/config", encode_path_segment(&slug)),
                    Some(&body),
                )
                .await,
            )
        }
        "activate" => {
            enforce_project_write_policy(ctx, true, false, Some(&r), flags).map_err(|e| (1, e))?;
            let slug = find_flag_value(sub_args, &["--slug"])
                .ok_or_else(|| (2, "missing --slug <slug>".to_owned()))?;
            let auto_cas = has_flag(sub_args, &["--auto-cas", "--auto_cas"]);
            let explicit_ver = find_flag_value(
                sub_args,
                &["--expected_active_version", "--expected-active-version"],
            );
            let explicit_act = find_flag_value(
                sub_args,
                &["--expected_activation_id", "--expected-activation-id"],
            );
            if auto_cas && (explicit_ver.is_some() || explicit_act.is_some()) {
                return Err((
                    2,
                    "'--auto-cas' cannot be combined with explicit CAS expectations".to_owned(),
                ));
            }
            let (exp_ver, exp_act) = if auto_cas {
                let (v, a) = resolve_auto_cas_function_identity(&http, &base, &slug).await?;
                (Some(v), Some(a))
            } else {
                (explicit_ver, explicit_act)
            };
            let body = json!({
                "version": find_flag_value(sub_args, &["--version"]),
                "expected_active_version": exp_ver,
                "expected_activation_id": exp_act,
            });
            outcome_to_result(
                http.post(
                    &format!("{base}/{}/activate", encode_path_segment(&slug)),
                    Some(&body),
                )
                .await,
            )
        }
        "delete" => {
            enforce_project_write_policy(ctx, true, true, Some(&r), flags).map_err(|e| (1, e))?;
            let slug = find_flag_value(sub_args, &["--slug"])
                .ok_or_else(|| (2, "missing --slug <slug>".to_owned()))?;
            let auto_cas = has_flag(sub_args, &["--auto-cas", "--auto_cas"]);
            let explicit_act = find_flag_value(
                sub_args,
                &["--expected_activation_id", "--expected-activation-id"],
            );
            if auto_cas && explicit_act.is_some() {
                return Err((
                    2,
                    "'--auto-cas' cannot be combined with explicit CAS expectations".to_owned(),
                ));
            }
            let resolved_act = if auto_cas {
                let (_, act) = resolve_auto_cas_function_identity(&http, &base, &slug).await?;
                Some(act)
            } else {
                explicit_act
            };
            let qs = resolved_act
                .map(|id| format!("?expected_activation_id={}", encode_path_segment(&id)))
                .unwrap_or_default();
            outcome_to_result(
                http.delete(&format!("{base}/{}{qs}", encode_path_segment(&slug)))
                    .await,
            )
        }
        "deploy" => {
            enforce_project_write_policy(ctx, true, false, Some(&r), flags).map_err(|e| (1, e))?;
            let slug = find_flag_value(sub_args, &["--slug"])
                .ok_or_else(|| (2, "missing --slug <slug>".to_owned()))?;

            let prebundled_arg =
                find_flag_value(sub_args, &["--prebundled-path", "--prebundled_path"]);
            let path_arg = find_flag_value(sub_args, &["--path"]);
            let code_arg = find_flag_value(sub_args, &["--code"]);
            let expected_sha_arg =
                find_flag_value(sub_args, &["--expected-sha256", "--expected_sha256"]);
            let minify_arg = find_flag_value(sub_args, &["--minify"])
                .map(|raw| parse_strict_bool_flag(&raw, "--minify"))
                .transpose()?;

            let source_count = [
                prebundled_arg.is_some(),
                path_arg.is_some(),
                code_arg.is_some(),
            ]
            .into_iter()
            .filter(|present| *present)
            .count();
            if source_count != 1 {
                return Err((
                    2,
                    "Exactly one of '--code', '--path', or '--prebundled-path' is required for 'deploy'"
                        .to_owned(),
                ));
            }

            let (code, prebundled, expected_sha256) = if let Some(prebundled_rel) = prebundled_arg {
                if minify_arg.is_some() {
                    return Err((
                        2,
                        "'--minify' cannot be combined with '--prebundled-path'".to_owned(),
                    ));
                }
                let Some(exp_raw) = expected_sha_arg else {
                    return Err((
                        2,
                        "'--expected-sha256' required with '--prebundled-path'".to_owned(),
                    ));
                };
                let exp = exp_raw.trim().to_ascii_lowercase();
                if exp.len() != 64 || !exp.bytes().all(|b| b.is_ascii_hexdigit()) {
                    return Err((
                        2,
                        "invalid '--expected-sha256'; expected 64 lowercase hex characters"
                            .to_owned(),
                    ));
                }
                let p = if Path::new(&prebundled_rel).is_absolute() {
                    PathBuf::from(&prebundled_rel)
                } else {
                    cwd.join(&prebundled_rel)
                };
                let meta = fs::metadata(&p)
                    .map_err(|e| (1, format!("failed to read '{}': {e}", p.display())))?;
                if !meta.is_file() {
                    return Err((
                        2,
                        format!(
                            "'--prebundled-path' must be a regular file: {}",
                            p.display()
                        ),
                    ));
                }
                let bytes = fs::read(&p)
                    .map_err(|e| (1, format!("failed to read '{}': {e}", p.display())))?;
                let actual = sha256_hex(&bytes);
                if actual != exp {
                    return Err((
                        1,
                        format!("bundle sha256 mismatch: expected {exp}, got {actual}"),
                    ));
                }
                let code_str = String::from_utf8(bytes).map_err(|_| {
                    (
                        2,
                        format!("'--prebundled-path' is not valid UTF-8 JS: {}", p.display()),
                    )
                })?;
                (code_str, true, Some(actual))
            } else if let Some(raw_path) = path_arg {
                if expected_sha_arg.is_some() {
                    return Err((
                        2,
                        "'--expected-sha256' requires '--prebundled-path'".to_owned(),
                    ));
                }
                let entry_cand = if Path::new(&raw_path).is_absolute() {
                    PathBuf::from(&raw_path)
                } else {
                    cwd.join(&raw_path)
                };
                let entrypoint = if entry_cand.is_dir() {
                    entry_cand.join("index.ts")
                } else {
                    entry_cand
                };
                let temp_out = std::env::temp_dir().join(format!(
                    "supacloud-edge-{}-{}.js",
                    slug,
                    uuid::Uuid::new_v4()
                ));
                bundle_edge_function_via_compiler(&ctx.project_root, &entrypoint, &temp_out)
                    .map_err(|e| (1, e))?;
                let bytes = fs::read(&temp_out).map_err(|e| (1, e.to_string()))?;
                let _ = fs::remove_file(&temp_out);
                let actual = sha256_hex(&bytes);
                (
                    String::from_utf8_lossy(&bytes).into_owned(),
                    true,
                    Some(actual),
                )
            } else {
                if expected_sha_arg.is_some() {
                    return Err((
                        2,
                        "'--expected-sha256' requires '--prebundled-path'".to_owned(),
                    ));
                }
                (code_arg.unwrap_or_default(), false, None)
            };

            let auto_cas = has_flag(sub_args, &["--auto-cas", "--auto_cas"]);
            let explicit_ver = find_flag_value(
                sub_args,
                &["--expected_active_version", "--expected-active-version"],
            );
            let explicit_act = find_flag_value(
                sub_args,
                &["--expected_activation_id", "--expected-activation-id"],
            );
            if auto_cas && (explicit_ver.is_some() || explicit_act.is_some()) {
                return Err((
                    2,
                    "'--auto-cas' cannot be combined with explicit CAS expectations".to_owned(),
                ));
            }
            let (exp_ver, exp_act) = if auto_cas {
                let (v, a) = resolve_auto_cas_function_identity(&http, &base, &slug).await?;
                (Some(v), Some(a))
            } else {
                (explicit_ver, explicit_act)
            };

            let mut body_map = serde_json::Map::new();
            body_map.insert("code".to_owned(), Value::String(code));
            body_map.insert("prebundled".to_owned(), Value::Bool(prebundled));
            if let Some(sha) = expected_sha256 {
                body_map.insert("expected_sha256".to_owned(), Value::String(sha));
            }
            if !prebundled {
                if let Some(minify) = minify_arg {
                    body_map.insert("minify".to_owned(), Value::Bool(minify));
                }
            }
            if let Some(v) = exp_ver {
                body_map.insert("expected_active_version".to_owned(), Value::String(v));
            }
            if let Some(a) = exp_act {
                body_map.insert("expected_activation_id".to_owned(), Value::String(a));
            }
            collect_function_config_patch(sub_args, &mut body_map)?;

            let body = Value::Object(body_map);
            outcome_to_result(
                http.post_with_timeout(
                    &format!("{base}/{}", encode_path_segment(&slug)),
                    Some(&body),
                    ControlPlaneHttp::deploy_timeout(),
                )
                .await,
            )
        }
        "deploy_manifest" => {
            enforce_project_write_policy(ctx, true, false, Some(&r), flags).map_err(|e| (1, e))?;
            let manifest_file = find_flag_value(sub_args, &["--manifest"])
                .unwrap_or_else(|| "supacloud.functions.json".to_owned());
            let raw = fs::read_to_string(cwd.join(&manifest_file))
                .map_err(|e| (1, format!("failed to read '{manifest_file}': {e}")))?;
            let manifest: Value = serde_json::from_str(&raw)
                .map_err(|e| (2, format!("invalid manifest JSON: {e}")))?;
            let atomic = sub_args.iter().any(|a| a == "--atomic");
            let mut body = manifest;
            if let Some(obj) = body.as_object_mut() {
                obj.insert("atomic".to_owned(), Value::Bool(atomic));
            }
            outcome_to_result(http.post(&format!("{base}/manifest"), Some(&body)).await)
        }
        other => Err((2, format!("unsupported edge_functions action '{other}'"))),
    }
}

pub async fn run_remote_dev_command(
    sub_args: &[String],
    ctx: &LinkedProjectContext,
    flags: &GlobalCliFlags,
) -> Result<Value, (i32, String)> {
    let env_name = flags
        .env
        .as_deref()
        .or(ctx.environment.as_deref())
        .unwrap_or("staging");
    if matches!(
        env_name.trim().to_ascii_lowercase().as_str(),
        "production" | "prod"
    ) {
        return Err((
            1,
            "remote-dev ephemeral sessions are forbidden for production environments".to_owned(),
        ));
    }
    let http = ControlPlaneHttp::from_context(ctx)?;
    let r = require_project_ref(ctx, sub_args, 1)?;
    let base = format!("/v1/projects/{}/dev-sessions", encode_path_segment(&r));
    let action = sub_args.first().map(String::as_str).unwrap_or("start");

    match action {
        "start" | "session_start" => {
            let upstream = find_flag_value(sub_args, &["--upstream_origin", "--upstream-origin"])
                .ok_or_else(|| (2, "missing --upstream_origin <url>".to_owned()))?;
            let ttl = find_flag_value(sub_args, &["--ttl_seconds", "--ttl-seconds"])
                .and_then(|s| s.parse::<u64>().ok())
                .unwrap_or(600);
            let mut body = json!({
                "upstream_origin": upstream,
                "ttl_seconds": ttl,
            });
            if let Some(func) = find_flag_value(sub_args, &["--function", "--slug"]) {
                if let Some(obj) = body.as_object_mut() {
                    obj.insert("function".to_owned(), Value::String(func));
                }
            }
            let out = http.post(&base, Some(&body)).await;
            let status = out.status;
            let data = outcome_to_result(out)?;
            Ok(json!({
                "ok": true,
                "transport": "http-ephemeral-session",
                "action": "session_start",
                "status": status,
                "session": data,
            }))
        }
        "heartbeat" | "session_heartbeat" => {
            let sid = find_flag_value(sub_args, &["--session_id", "--session-id"])
                .ok_or_else(|| (2, "missing --session_id <uuid>".to_owned()))?;
            let data = outcome_to_result(
                http.post(
                    &format!("{base}/{}/heartbeat", encode_path_segment(&sid)),
                    Some(&json!({})),
                )
                .await,
            )?;
            Ok(json!({
                "ok": true,
                "transport": "http-ephemeral-session",
                "action": "session_heartbeat",
                "session": data,
            }))
        }
        "stop" | "session_stop" => {
            let sid = find_flag_value(sub_args, &["--session_id", "--session-id"])
                .ok_or_else(|| (2, "missing --session_id <uuid>".to_owned()))?;
            let data = outcome_to_result(
                http.delete(&format!("{base}/{}", encode_path_segment(&sid)))
                    .await,
            )?;
            Ok(json!({
                "ok": true,
                "transport": "http-ephemeral-session",
                "action": "session_stop",
                "session": data,
            }))
        }
        other => Err((2, format!("unsupported remote-dev action '{other}'"))),
    }
}

pub fn run_workspace_command(
    sub_args: &[String],
    flags: &GlobalCliFlags,
    cwd: &Path,
) -> Result<Value, (i32, String)> {
    let action = sub_args.first().map(String::as_str).unwrap_or("plan");
    if action != "plan" {
        return Err((2, format!("unsupported workspace action '{action}'")));
    }
    let map_path = find_flag_value(sub_args, &["--file", "--workspace"])
        .map(|p| cwd.join(p))
        .unwrap_or_else(|| cwd.join("supacloud.workspace.json"));
    let raw = fs::read_to_string(&map_path)
        .map_err(|e| (1, format!("failed to read '{}': {e}", map_path.display())))?;
    let val: Value =
        serde_json::from_str(&raw).map_err(|e| (2, format!("invalid workspace JSON: {e}")))?;
    if val.get("schema").and_then(Value::as_str) != Some("supacloud.workspace.v1") {
        return Err((
            2,
            "workspace manifest must declare schema 'supacloud.workspace.v1'".to_owned(),
        ));
    }
    let env_filter = flags.env.as_deref();
    let apps = val
        .get("applications")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut planned = Vec::new();
    for app in apps {
        let id = app.get("id").and_then(Value::as_str).unwrap_or("");
        let path = app.get("path").and_then(Value::as_str).unwrap_or("");
        let target_ref = env_filter.and_then(|env| {
            app.pointer(&format!("/environments/{env}/project_ref"))
                .and_then(Value::as_str)
        });
        if env_filter.is_some() && target_ref.is_none() {
            continue;
        }
        planned.push(json!({
            "id": id,
            "path": path,
            "project_ref": target_ref,
        }));
    }
    Ok(json!({
        "schema": "supacloud.workspace-plan.v1",
        "ok": true,
        "environment": env_filter,
        "shared_paths": val.get("shared_paths").cloned().unwrap_or_else(|| json!([])),
        "applications": planned,
    }))
}

fn push_env_bin_candidate(
    candidates: &mut Vec<(PathBuf, Vec<&'static str>)>,
    raw_val: Option<&str>,
) {
    let Some(raw) = raw_val else {
        return;
    };
    if raw.contains('\0') {
        return;
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return;
    }
    candidates.push((PathBuf::from(trimmed), vec![]));
}

pub fn resolve_lite_forwarding_candidates(
    standalone_env: Option<&str>,
    lite_cli_env: Option<&str>,
    current_exe: Option<&Path>,
    path_env: Option<&std::ffi::OsStr>,
) -> Vec<(PathBuf, Vec<&'static str>)> {
    let mut candidates: Vec<(PathBuf, Vec<&'static str>)> = Vec::new();
    push_env_bin_candidate(&mut candidates, standalone_env);
    push_env_bin_candidate(&mut candidates, lite_cli_env);
    if let Some(dir) = current_exe.and_then(Path::parent) {
        candidates.push((dir.join("supacloud-standalone"), vec![]));
        candidates.push((dir.join("supacloud-platformd"), vec!["standalone"]));
    }
    if let Some(path_var) = path_env {
        for dir in std::env::split_paths(path_var) {
            if dir.as_os_str().is_empty() {
                continue;
            }
            let cand = dir.join(if cfg!(windows) {
                "supacloud-standalone.exe"
            } else {
                "supacloud-standalone"
            });
            candidates.push((cand, vec![]));
        }
    }
    for (p, prefix) in [
        ("crates/target/release/supacloud-standalone", vec![]),
        ("crates/target/debug/supacloud-standalone", vec![]),
        ("/usr/local/bin/supacloud-standalone", vec![]),
        (
            "/opt/supacloud/current/core/bin/supacloud-standalone",
            vec![],
        ),
        ("/usr/local/bin/supacloud-platformd", vec!["standalone"]),
    ] {
        candidates.push((PathBuf::from(p), prefix));
    }
    candidates
}

pub fn run_lite_forwarding(sub_args: &[String]) -> i32 {
    let standalone_env = std::env::var("SUPACLOUD_STANDALONE_BIN").ok();
    let lite_cli_env = std::env::var("SUPACLOUD_LITE_CLI_BIN").ok();
    let current_exe = std::env::current_exe().ok();
    let path_env = std::env::var_os("PATH");
    let candidates = resolve_lite_forwarding_candidates(
        standalone_env.as_deref(),
        lite_cli_env.as_deref(),
        current_exe.as_deref(),
        path_env.as_deref(),
    );
    for (bin, prefix) in candidates {
        if bin.is_file() {
            let status = Command::new(&bin)
                .args(&prefix)
                .args(sub_args)
                .stdin(Stdio::inherit())
                .stdout(Stdio::inherit())
                .stderr(Stdio::inherit())
                .status();
            return match status {
                Ok(s) => s.code().unwrap_or(1),
                Err(e) => {
                    eprintln!("failed to launch {}: {e}", bin.display());
                    1
                }
            };
        }
    }
    eprintln!(
        "supacloud-standalone binary not found; set SUPACLOUD_STANDALONE_BIN or install supacloud-standalone"
    );
    1
}

pub fn render_cli_completion(shell: &str) -> Result<String, (i32, String)> {
    const COMMANDS: &str = "status login logout link project projects logs tail secrets gateway storage edge_functions scheduled_functions schedules frontend release mutations ship deploy remote-dev database db supabase auth oauth_clients queue branch task_events workspace lite app model slice job-slice preflight graduate env-audit ai completion mcp";
    match shell {
        "bash" => Ok(format!(
            "_supacloud() {{\n  local cur=\"${{COMP_WORDS[COMP_CWORD]}}\"\n  if [[ ${{COMP_CWORD}} -eq 1 ]]; then\n    COMPREPLY=( $(compgen -W \"{COMMANDS}\" -- \"${{cur}}\") )\n  fi\n}}\ncomplete -F _supacloud supacloud\n"
        )),
        "zsh" => Ok(format!(
            "#compdef supacloud\n_arguments '1:command:({COMMANDS})'\n"
        )),
        "fish" => Ok(format!(
            "complete -c supacloud -f -a \"{COMMANDS}\"\n"
        )),
        other => Err((2, format!("unsupported shell '{other}'; expected bash, zsh, or fish"))),
    }
}

pub fn run_ai_command(sub_args: &[String], cwd: &Path) -> Result<Value, (i32, String)> {
    let action = sub_args.first().map(String::as_str).unwrap_or("show_skill");
    let skill_src = [
        cwd.join("packages/cli/skills/supacloud/SKILL.md"),
        PathBuf::from("packages/cli/skills/supacloud/SKILL.md"),
    ]
    .into_iter()
    .find(|p| p.is_file());

    let content = match skill_src {
        Some(p) => fs::read_to_string(&p).map_err(|e| (1, e.to_string()))?,
        None => "# SupaCloud Skill\n\nUse `supacloud app context`, `supacloud app verify`, and `supacloud app doctor`.\n".to_owned(),
    };

    match action {
        "show_skill" => Ok(json!({ "ok": true, "skill": content })),
        "install_skill" => {
            let target =
                find_flag_value(sub_args, &["--target"]).unwrap_or_else(|| "agents".to_owned());
            let dir = match target.as_str() {
                "claude" => cwd.join(".claude/skills/supacloud"),
                "codex" => cwd.join(".codex/skills/supacloud"),
                _ => cwd.join(".agents/skills/supacloud"),
            };
            fs::create_dir_all(&dir).map_err(|e| (1, e.to_string()))?;
            let dest = dir.join("SKILL.md");
            fs::write(&dest, content).map_err(|e| (1, e.to_string()))?;
            Ok(json!({
                "ok": true,
                "target": target,
                "installedPath": dest.to_string_lossy(),
            }))
        }
        other => Err((2, format!("unsupported ai action '{other}'"))),
    }
}

#[cfg(test)]
mod tests {
    use super::resolve_lite_forwarding_candidates;
    use std::ffi::OsStr;
    use std::path::Path;

    #[test]
    fn standalone_bin_takes_precedence_over_lite_cli_bin_and_path_and_rejects_nul() {
        let cands = resolve_lite_forwarding_candidates(
            Some("/opt/primary/supacloud-standalone"),
            Some("/opt/secondary/supacloud-standalone"),
            Some(Path::new("/usr/bin/supacloud")),
            Some(OsStr::new("/custom/bin:/another/bin")),
        );
        let paths: Vec<String> = cands
            .iter()
            .map(|(p, _)| p.to_string_lossy().into_owned())
            .collect();
        assert_eq!(paths[0], "/opt/primary/supacloud-standalone");
        assert_eq!(paths[1], "/opt/secondary/supacloud-standalone");
        assert_eq!(paths[2], "/usr/bin/supacloud-standalone");
        assert_eq!(paths[3], "/usr/bin/supacloud-platformd");
        let custom_idx = paths
            .iter()
            .position(|p| p == "/custom/bin/supacloud-standalone")
            .expect("PATH candidate included");
        let repo_idx = paths
            .iter()
            .position(|p| p == "crates/target/release/supacloud-standalone")
            .expect("repo fallback included");
        assert!(custom_idx < repo_idx);

        let rejected = resolve_lite_forwarding_candidates(
            Some("/bad\0path/supacloud-standalone"),
            Some("/good/supacloud-standalone"),
            None,
            None,
        );
        assert_eq!(
            rejected[0].0.to_string_lossy(),
            "/good/supacloud-standalone"
        );
        assert!(rejected
            .iter()
            .all(|(p, _)| !p.to_string_lossy().contains('\0')));
    }
}
