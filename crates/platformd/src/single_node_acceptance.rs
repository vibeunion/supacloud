//! Native Rust Single-Node Platform CI Acceptance Verifier (`supacloud-platformd single-node-acceptance`).
//!
//! Replaces legacy `scripts/ci-single-node-acceptance.ts`.

use percent_encoding::{utf8_percent_encode, AsciiSet, NON_ALPHANUMERIC};
use reqwest::redirect::Policy;
use serde_json::{json, Value};
use std::time::Duration;

const PATH_SEGMENT_SET: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'_')
    .remove(b'.')
    .remove(b'~');

fn encode_segment(s: &str) -> String {
    utf8_percent_encode(s, PATH_SEGMENT_SET).to_string()
}

fn validate_deployment_evidence(ev: &Value) -> Result<(), String> {
    let obj = ev
        .as_object()
        .ok_or_else(|| "Deployment evidence must be a JSON object".to_owned())?;
    if obj.get("schema").and_then(Value::as_str) != Some("supacloud.deployment-evidence.v1") {
        return Err("Deployment evidence schema mismatch".to_owned());
    }
    for req in [
        "status",
        "recorded_at",
        "scope",
        "source",
        "database",
        "components",
        "activation",
        "health",
        "rollback",
    ] {
        if !obj.contains_key(req) {
            return Err(format!("Deployment evidence missing field '{req}'"));
        }
    }
    Ok(())
}

async fn read_json(
    client: &reqwest::Client,
    api_url: &str,
    token: Option<&str>,
    path: &str,
    post: bool,
) -> Result<(u16, Value), String> {
    let url = format!("{api_url}{path}");
    let mut req = if post {
        client.post(&url)
    } else {
        client.get(&url)
    };
    if let Some(tok) = token.filter(|t| !t.is_empty()) {
        req = req.bearer_auth(tok);
    }
    let resp = req.send().await.map_err(|e| e.to_string())?;
    let status = resp.status().as_u16();
    let text = resp.text().await.map_err(|e| e.to_string())?;
    if text.len() > 1024 * 1024 {
        return Err(format!("Acceptance response is too large: {path}"));
    }
    let value = if text.is_empty() {
        Value::Null
    } else {
        serde_json::from_str(&text)
            .unwrap_or_else(|_| json!({ "raw": text.chars().take(512).collect::<String>() }))
    };
    Ok((status, value))
}

pub async fn run_single_node_acceptance_cli(args: &[String]) -> Result<(), String> {
    let api_url = std::env::var("SUPACLOUD_ACCEPTANCE_API_URL")
        .unwrap_or_default()
        .trim_end_matches('/')
        .to_owned();
    let token = std::env::var("SUPACLOUD_ACCEPTANCE_TOKEN").ok();
    let project_ref = std::env::var("SUPACLOUD_ACCEPTANCE_PROJECT_REF").unwrap_or_default();
    let application_id = std::env::var("SUPACLOUD_ACCEPTANCE_APPLICATION_ID").unwrap_or_default();
    let environment_id = std::env::var("SUPACLOUD_ACCEPTANCE_ENVIRONMENT_ID").unwrap_or_default();
    let refresh = args.iter().any(|a| a == "--refresh-evidence");

    if api_url.is_empty()
        || project_ref.is_empty()
        || application_id.is_empty()
        || environment_id.is_empty()
    {
        return Err(
            "SUPACLOUD_ACCEPTANCE_API_URL, project, application and environment are required"
                .to_owned(),
        );
    }

    let client = reqwest::Client::builder()
        .redirect(Policy::none())
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(|e| e.to_string())?;

    let scope_path = format!(
        "/v1/projects/{}/applications/{}/environments/{}",
        encode_segment(&project_ref),
        encode_segment(&application_id),
        encode_segment(&environment_id)
    );

    let (health_status, health_val) =
        read_json(&client, &api_url, token.as_deref(), "/health", false).await?;
    let (runtime_status, runtime_val) = read_json(
        &client,
        &api_url,
        token.as_deref(),
        &format!("{scope_path}/runtime"),
        false,
    )
    .await?;
    let (_, mut ev_val) = read_json(
        &client,
        &api_url,
        token.as_deref(),
        &format!("{scope_path}/deployment-evidence"),
        false,
    )
    .await?;
    let mut ev_status = 200u16;
    if refresh {
        let (st, refreshed) = read_json(
            &client,
            &api_url,
            token.as_deref(),
            &format!("{scope_path}/deployment-evidence/refresh"),
            true,
        )
        .await?;
        ev_status = st;
        ev_val = refreshed;
    } else if ev_val.is_null() {
        ev_status = 0;
    }
    let (backups_status, backups_val) = read_json(
        &client,
        &api_url,
        token.as_deref(),
        &format!(
            "/v1/projects/{}/database/backups",
            encode_segment(&project_ref)
        ),
        false,
    )
    .await?;

    let evidence: Option<Value> = if ev_status == 200 {
        if let Some(ev_inner) = ev_val
            .as_object()
            .and_then(|o| o.get("evidence"))
            .filter(|v| !v.is_null())
        {
            validate_deployment_evidence(ev_inner)?;
            Some(ev_inner.clone())
        } else {
            None
        }
    } else {
        None
    };

    let management_health = health_status == 200
        && health_val
            .as_object()
            .and_then(|o| o.get("status"))
            .and_then(Value::as_str)
            == Some("ok");
    let runtime_http = runtime_status == 200;
    let runtime_ready = runtime_val
        .as_object()
        .and_then(|o| o.get("readiness"))
        .and_then(Value::as_object)
        .and_then(|r| r.get("ready"))
        .and_then(Value::as_bool)
        == Some(true);
    let deployment_evidence = evidence.is_some();
    let deployment_confirmed = evidence
        .as_ref()
        .and_then(|e| e.get("status"))
        .and_then(Value::as_str)
        == Some("confirmed");
    let backup_inventory = backups_status == 200 && backups_val.is_array();
    let backup_freshness = evidence
        .as_ref()
        .and_then(|e| e.pointer("/database/backup/status"))
        .and_then(Value::as_str)
        == Some("confirmed");
    let recovery_drill = evidence
        .as_ref()
        .and_then(|e| e.pointer("/database/recovery/status"))
        .and_then(Value::as_str)
        == Some("confirmed");
    let authenticated_smoke = evidence
        .as_ref()
        .and_then(|e| e.pointer("/health/authenticated_smoke"))
        .and_then(Value::as_str)
        == Some("confirmed");
    let rollback_ready = evidence
        .as_ref()
        .and_then(|e| e.pointer("/rollback/status"))
        .and_then(Value::as_str)
        == Some("ready");

    let passed = management_health
        && runtime_http
        && runtime_ready
        && deployment_evidence
        && deployment_confirmed
        && backup_inventory
        && backup_freshness
        && recovery_drill
        && authenticated_smoke
        && rollback_ready;

    let result = json!({
        "schema": "supacloud.single-node-acceptance.v1",
        "status": if passed { "confirmed" } else { "incomplete" },
        "recorded_at": jiff::Timestamp::now().to_string(),
        "scope": {
            "project_ref": project_ref,
            "application_id": application_id,
            "environment_id": environment_id,
        },
        "checks": {
            "management_health": management_health,
            "runtime_http": runtime_http,
            "runtime_ready": runtime_ready,
            "deployment_evidence": deployment_evidence,
            "deployment_confirmed": deployment_confirmed,
            "backup_inventory": backup_inventory,
            "backup_freshness": backup_freshness,
            "recovery_drill": recovery_drill,
            "authenticated_smoke": authenticated_smoke,
            "rollback_ready": rollback_ready,
        },
        "evidence_status": evidence
            .as_ref()
            .and_then(|e| e.get("status"))
            .and_then(Value::as_str)
            .unwrap_or("unknown"),
        "evidence_recorded_at": evidence
            .as_ref()
            .and_then(|e| e.get("recorded_at"))
            .cloned()
            .unwrap_or(Value::Null),
        "backup_http_status": backups_status,
        "refresh_requested": refresh,
    });
    println!("{}", serde_json::to_string_pretty(&result).unwrap());
    if !passed {
        std::process::exit(1);
    }
    Ok(())
}
