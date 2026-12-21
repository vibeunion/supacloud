//! Native HTTP + path-boundary bridge for `supacloud-model pull` (`crates/cli`).
//!
//! Architectural invariant (`AGENTS.md`): `@supacloud/db-zenstack` + `@supacloud/model-tooling`
//! remain the **sole** ZenStack ZModel/policy compiler adapter (`generate` and `check` stay in
//! `@zenstackhq/language` + `@zenstackhq/sdk`). This module implements ONLY the stateless
//! remote candidate HTTP client, lexical path-boundary validator, and candidate file writer for
//! `pull` against `GET /v1/projects/{ref}/pg-meta/model-candidate`.

use reqwest::Client;
use serde::Deserialize;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::time::Duration;

#[derive(Debug, Deserialize)]
struct RemoteCandidateResponse {
    candidate: Option<String>,
    warnings: Option<Vec<String>>,
    error: Option<String>,
}

fn normalize_lexical(base: &Path, rel: &str) -> PathBuf {
    let raw = Path::new(rel);
    let combined = if raw.is_absolute() {
        raw.to_path_buf()
    } else {
        base.join(raw)
    };
    let mut out = PathBuf::new();
    for comp in combined.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

fn parse_option(args: &[String], name: &str) -> Result<Option<String>, String> {
    let Some(idx) = args.iter().position(|a| a == name) else {
        return Ok(None);
    };
    let Some(val) = args.get(idx + 1) else {
        return Err(format!("{name} requires a value"));
    };
    if val.is_empty() || val.starts_with("--") {
        return Err(format!("{name} requires a value"));
    }
    Ok(Some(val.clone()))
}

pub fn validate_pg_schemas_csv(raw: Option<&str>) -> Result<String, String> {
    let selected: Vec<&str> = raw
        .unwrap_or("public")
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    let is_valid_pg_ident = |ident: &str| -> bool {
        let mut chars = ident.chars();
        let Some(first) = chars.next() else {
            return false;
        };
        if !(first.is_ascii_alphabetic() || first == '_') {
            return false;
        }
        chars.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '$')
    };
    if selected.is_empty() || selected.iter().any(|entry| !is_valid_pg_ident(entry)) {
        return Err("--schema must contain PostgreSQL identifiers separated by commas".to_owned());
    }
    Ok(selected.join(","))
}

/// Validates that `--candidate` ends with `.zmodel`, stays strictly outside
/// `zenstack/schema.zmodel` and `zenstack/generated/**`, and does not overwrite an existing file.
pub fn resolve_review_candidate(
    candidate_arg: &str,
    project_root: &Path,
) -> Result<PathBuf, String> {
    if candidate_arg.is_empty() || !candidate_arg.ends_with(".zmodel") {
        return Err("Remote model pull requires a fresh --candidate <file.zmodel>".to_owned());
    }
    let root_norm = normalize_lexical(Path::new("/"), &project_root.to_string_lossy());
    let candidate = normalize_lexical(&root_norm, candidate_arg);
    let maintained_schema = normalize_lexical(&root_norm, "zenstack/schema.zmodel");
    let generated_root = normalize_lexical(&root_norm, "zenstack/generated");
    if candidate == maintained_schema || candidate.starts_with(&generated_root) {
        return Err(
            "Candidate must be outside the maintained model and generated contracts".to_owned(),
        );
    }
    if candidate.exists() {
        return Err(format!(
            "Refusing to overwrite model candidate: {candidate_arg}"
        ));
    }
    Ok(candidate)
}

pub async fn remote_model_pull(
    args: &[String],
    project_root: &Path,
) -> Result<Vec<String>, String> {
    let candidate_arg = parse_option(args, "--candidate")?.unwrap_or_default();
    let candidate = resolve_review_candidate(&candidate_arg, project_root)?;
    let base_url = std::env::var("SUPACLOUD_API_URL")
        .ok()
        .map(|u| u.trim_end_matches('/').to_owned())
        .filter(|u| !u.is_empty());
    let token = std::env::var("SUPACLOUD_API_TOKEN")
        .ok()
        .filter(|t| !t.is_empty());
    let project_ref = std::env::var("SUPACLOUD_PROJECT_REF")
        .ok()
        .filter(|r| !r.is_empty());
    let (Some(base_url), Some(token), Some(project_ref)) = (base_url, token, project_ref) else {
        return Err(
            "Remote model pull requires SUPACLOUD_API_URL, SUPACLOUD_API_TOKEN and SUPACLOUD_PROJECT_REF"
                .to_owned(),
        );
    };
    let schema = validate_pg_schemas_csv(parse_option(args, "--schema")?.as_deref())?;

    let mut endpoint = url::Url::parse(&format!("{base_url}/v1/projects/"))
        .and_then(|u| {
            u.join(&format!(
                "{}/pg-meta/model-candidate",
                urlencoding_segment(&project_ref)
            ))
        })
        .map_err(|e| format!("Invalid SUPACLOUD_API_URL: {e}"))?;
    endpoint.query_pairs_mut().append_pair("schema", &schema);

    let client = Client::builder()
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(|e| format!("HTTP client initialization failed: {e}"))?;
    let resp = client
        .get(endpoint)
        .bearer_auth(&token)
        .header("Accept", "application/json")
        .send()
        .await
        .map_err(|e| format!("Remote model pull request failed: {e}"))?;
    let status = resp.status().as_u16();
    let parsed: Option<RemoteCandidateResponse> = resp.json().await.ok();
    let Some(body) = parsed else {
        return Err(format!(
            "Remote model pull failed ({status}): invalid response"
        ));
    };
    if status >= 400 || body.candidate.is_none() {
        let detail = body.error.unwrap_or_else(|| "invalid response".to_owned());
        return Err(format!("Remote model pull failed ({status}): {detail}"));
    }
    let zmodel = body.candidate.unwrap_or_default();
    if let Some(parent) = candidate.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("Failed creating candidate parent directory: {e}"))?;
    }
    fs::write(&candidate, zmodel.as_bytes())
        .map_err(|e| format!("Failed writing model candidate: {e}"))?;
    println!(
        "Wrote a remote model candidate to {candidate_arg}; the database connection remained in the Management API."
    );
    let warnings = body.warnings.unwrap_or_default();
    for w in &warnings {
        eprintln!("Warning: {w}");
    }
    Ok(warnings)
}

fn urlencoding_segment(raw: &str) -> String {
    url::form_urlencoded::byte_serialize(raw.as_bytes()).collect()
}

pub async fn run_model_subcommand(args: &[String], project_root: &Path) -> i32 {
    let sub = args.first().map(String::as_str).unwrap_or("");
    match sub {
        "pull" => match remote_model_pull(&args[1..], project_root).await {
            Ok(_) => 0,
            Err(err) => {
                eprintln!("{err}");
                1
            }
        },
        "generate" | "check" => {
            eprintln!(
                "supacloud-model {sub} is owned exclusively by @supacloud/model-tooling + @supacloud/db-zenstack (ZenStack SDK); native CLI bridges `pull` only"
            );
            1
        }
        _ => {
            eprintln!(
                "Usage: supacloud-model generate|check|pull [--schema file] [--output dir] [--candidate file]"
            );
            1
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn enforces_candidate_boundaries_pg_identifiers_and_rejects_deprecated_diff() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();

        assert!(resolve_review_candidate("zenstack/schema.zmodel", root)
            .unwrap_err()
            .contains("outside the maintained model"));
        assert!(
            resolve_review_candidate("zenstack/generated/schema.zmodel", root)
                .unwrap_err()
                .contains("outside the maintained model")
        );
        assert!(
            resolve_review_candidate("output/../zenstack/generated/leak.zmodel", root)
                .unwrap_err()
                .contains("outside the maintained model")
        );
        assert_eq!(
            resolve_review_candidate("output/database-audit/model.zmodel", root).unwrap(),
            root.join("output/database-audit/model.zmodel")
        );

        assert_eq!(
            validate_pg_schemas_csv(Some("public, app_v2")).unwrap(),
            "public,app_v2"
        );
        assert!(validate_pg_schemas_csv(Some("public;DROP")).is_err());

        // Deprecated `diff` is removed and rejected with Usage; `generate` stays in ZenStack SDK.
        assert_eq!(run_model_subcommand(&["diff".to_owned()], root).await, 1);
        assert_eq!(
            run_model_subcommand(&["generate".to_owned()], root).await,
            1
        );
    }
}
