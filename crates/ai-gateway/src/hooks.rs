use crate::config::AiHookConfig;
use crate::ports::BoundedAsyncExecutor;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::time::Duration;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiPreRequestHookInput {
    pub request_id: String,
    pub project_ref: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub virtual_key_id: Option<String>,
    pub endpoint: String,
    pub model: String,
    pub stream: bool,
    pub payload: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum AiPreRequestDecision {
    Allow,
    Deny {
        #[serde(default = "default_deny_status")]
        status: u16,
        #[serde(default = "default_deny_code")]
        code: String,
        message: String,
    },
    Mutate {
        #[serde(default)]
        payload: Option<Value>,
        #[serde(default, rename = "overrideModel", alias = "override_model")]
        override_model: Option<String>,
        #[serde(default, rename = "overrideUpstreamId", alias = "override_upstream_id")]
        override_upstream_id: Option<String>,
    },
}

const fn default_deny_status() -> u16 {
    403
}

fn default_deny_code() -> String {
    "AI_GATEWAY_POLICY_DENIED".to_owned()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiPostResponseHookInput {
    pub request_id: String,
    pub project_ref: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub virtual_key_id: Option<String>,
    pub provider_id: String,
    pub model: String,
    pub status: u16,
    pub duration_ms: u64,
    pub prompt_tokens: u64,
    pub completion_tokens: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub response_preview: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiShadowReport {
    pub request_id: String,
    pub project_ref: String,
    pub primary_upstream_id: String,
    pub shadow_upstream_id: String,
    pub model: String,
    pub primary_status: u16,
    pub shadow_status: u16,
    pub primary_latency_ms: u64,
    pub shadow_latency_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

pub async fn invoke_pre_request_hook(
    http: &reqwest::Client,
    cfg: &AiHookConfig,
    resolved_token: Option<&str>,
    input: &AiPreRequestHookInput,
) -> Result<AiPreRequestDecision, String> {
    let Some(url) = cfg
        .pre_request_url
        .as_deref()
        .filter(|s| !s.trim().is_empty())
    else {
        return Ok(AiPreRequestDecision::Allow);
    };
    let mut req = http
        .post(url)
        .timeout(Duration::from_millis(cfg.timeout_ms.clamp(100, 30_000)))
        .json(input);
    if let Some(token) = resolved_token.filter(|s| !s.trim().is_empty()) {
        req = req.header("x-supacloud-internal-auth", token);
    }
    let resp = match req.send().await {
        Ok(r) => r,
        Err(err) => {
            metrics::counter!(
                "supacloud_ai_gateway_pre_hook_errors_total",
                "fail_open" => cfg.fail_open.to_string()
            )
            .increment(1);
            return if cfg.fail_open {
                Ok(AiPreRequestDecision::Allow)
            } else {
                Err(format!("pre_request hook transport failed: {err}"))
            };
        }
    };
    if !resp.status().is_success() {
        metrics::counter!(
            "supacloud_ai_gateway_pre_hook_errors_total",
            "fail_open" => cfg.fail_open.to_string()
        )
        .increment(1);
        return if cfg.fail_open {
            Ok(AiPreRequestDecision::Allow)
        } else {
            Err(format!(
                "pre_request hook returned HTTP {}",
                resp.status().as_u16()
            ))
        };
    }
    match resp.json::<AiPreRequestDecision>().await {
        Ok(dec) => Ok(dec),
        Err(err) => {
            metrics::counter!(
                "supacloud_ai_gateway_pre_hook_errors_total",
                "fail_open" => cfg.fail_open.to_string()
            )
            .increment(1);
            if cfg.fail_open {
                Ok(AiPreRequestDecision::Allow)
            } else {
                Err(format!("pre_request hook invalid JSON decision: {err}"))
            }
        }
    }
}

pub fn spawn_post_response_hook(
    executor: &BoundedAsyncExecutor,
    http: reqwest::Client,
    cfg: AiHookConfig,
    resolved_token: Option<String>,
    input: AiPostResponseHookInput,
) -> bool {
    let Some(url) = cfg.post_response_url.filter(|s| !s.trim().is_empty()) else {
        return false;
    };
    let timeout = Duration::from_millis(cfg.timeout_ms.clamp(100, 30_000));
    let token = resolved_token.filter(|s| !s.trim().is_empty());
    executor.try_spawn(async move {
        let mut req = http.post(&url).timeout(timeout).json(&input);
        if let Some(ref t) = token {
            req = req.header("x-supacloud-internal-auth", t);
        }
        let _ = req.send().await;
    })
}

pub fn spawn_shadow_report(
    executor: &BoundedAsyncExecutor,
    http: reqwest::Client,
    report_url: Option<String>,
    resolved_token: Option<String>,
    report: AiShadowReport,
) -> bool {
    let Some(url) = report_url.filter(|s| !s.trim().is_empty()) else {
        return false;
    };
    executor.try_spawn(async move {
        let mut req = http
            .post(&url)
            .timeout(Duration::from_secs(5))
            .json(&report);
        if let Some(ref t) = resolved_token {
            req = req.header("x-supacloud-internal-auth", t);
        }
        let _ = req.send().await;
    })
}
