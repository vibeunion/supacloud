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
        #[serde(default, skip_serializing_if = "Option::is_none")]
        payload: Option<Value>,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            rename = "overrideModel",
            alias = "override_model"
        )]
        override_model: Option<String>,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            rename = "overrideUpstreamId",
            alias = "override_upstream_id"
        )]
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

const HOOK_TOKEN_HEADER: &str = "x-supacloud-hook-token";

fn allow_private_hook_targets() -> bool {
    std::env::var("AI_GATEWAY_ALLOW_PRIVATE_HOOKS")
        .or_else(|_| std::env::var("AI_GATEWAY_ALLOW_PRIVATE_UPSTREAM"))
        .ok()
        .is_some_and(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes"))
}

pub(crate) async fn build_pinned_hook_client(
    fallback_http: &reqwest::Client,
    url: &str,
    allow_private: bool,
    timeout: Duration,
) -> Result<reqwest::Client, String> {
    let pinned = supacloud_runtime_core::ssrf::resolve_and_pin_outbound_url(
        url,
        allow_private,
        allow_private,
    )
    .await?;
    if pinned.host.parse::<std::net::IpAddr>().is_ok() || pinned.resolved_addrs.is_empty() {
        return Ok(fallback_http.clone());
    }
    let mut builder = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(timeout);
    builder = builder.resolve_to_addrs(&pinned.host, &pinned.resolved_addrs);
    builder
        .build()
        .map_err(|e| format!("failed to build pinned hook client: {e}"))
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
    let timeout = Duration::from_millis(cfg.timeout_ms.clamp(100, 30_000));
    let allow_private = cfg.allow_private_hooks || allow_private_hook_targets();
    let client = match build_pinned_hook_client(http, url, allow_private, timeout).await {
        Ok(c) => c,
        Err(ssrf_err) => {
            metrics::counter!(
                "supacloud_ai_gateway_pre_hook_errors_total",
                "fail_open" => "false"
            )
            .increment(1);
            return Err(format!(
                "pre_request hook URL blocked by SSRF policy: {ssrf_err}"
            ));
        }
    };
    let mut req = client.post(url).timeout(timeout).json(input);
    if let Some(token) = resolved_token.filter(|s| !s.trim().is_empty()) {
        req = req.header(HOOK_TOKEN_HEADER, token).bearer_auth(token);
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
    let allow_private = cfg.allow_private_hooks || allow_private_hook_targets();
    executor.try_spawn(async move {
        let Ok(client) = build_pinned_hook_client(&http, &url, allow_private, timeout).await else {
            return;
        };
        let mut req = client.post(&url).timeout(timeout).json(&input);
        if let Some(ref t) = token {
            req = req.header(HOOK_TOKEN_HEADER, t).bearer_auth(t);
        }
        let _ = req.send().await;
    })
}

pub fn spawn_shadow_report(
    executor: &BoundedAsyncExecutor,
    http: reqwest::Client,
    report_url: Option<String>,
    resolved_token: Option<String>,
    allow_private_hooks: bool,
    report: AiShadowReport,
) -> bool {
    let Some(url) = report_url.filter(|s| !s.trim().is_empty()) else {
        return false;
    };
    let allow_private = allow_private_hooks || allow_private_hook_targets();
    executor.try_spawn(async move {
        let timeout = Duration::from_secs(5);
        let Ok(client) = build_pinned_hook_client(&http, &url, allow_private, timeout).await else {
            return;
        };
        let mut req = client.post(&url).timeout(timeout).json(&report);
        if let Some(ref t) = resolved_token.filter(|s| !s.trim().is_empty()) {
            req = req.header(HOOK_TOKEN_HEADER, t).bearer_auth(t);
        }
        let _ = req.send().await;
    })
}

#[cfg(test)]
mod contract_tests {
    use super::*;
    use crate::usage::AiUsageEvent;

    fn required_keys(schema: &Value, def_name: &str) -> Vec<String> {
        schema["$defs"][def_name]["required"]
            .as_array()
            .expect("required array")
            .iter()
            .map(|v| v.as_str().unwrap().to_owned())
            .collect()
    }

    #[test]
    fn rust_hook_and_usage_payloads_conform_to_canonical_json_schema() {
        let schema_str = include_str!("../schema/ai-gateway-hooks.schema.json");
        let schema: Value = serde_json::from_str(schema_str).expect("valid schema json");

        let pre = serde_json::to_value(AiPreRequestHookInput {
            request_id: "req_1".to_owned(),
            project_ref: "proj_1".to_owned(),
            virtual_key_id: Some("vk_1".to_owned()),
            endpoint: "chat.completions".to_owned(),
            model: "gpt-4o-mini".to_owned(),
            stream: true,
            payload: serde_json::json!({ "model": "gpt-4o-mini" }),
        })
        .unwrap();
        for key in required_keys(&schema, "AiPreRequestHookInput") {
            assert!(
                pre.get(&key).is_some(),
                "missing AiPreRequestHookInput.{key}"
            );
        }

        let post = serde_json::to_value(AiPostResponseHookInput {
            request_id: "req_1".to_owned(),
            project_ref: "proj_1".to_owned(),
            virtual_key_id: None,
            provider_id: "openai".to_owned(),
            model: "gpt-4o-mini".to_owned(),
            status: 200,
            duration_ms: 42,
            prompt_tokens: 10,
            completion_tokens: 20,
            response_preview: None,
        })
        .unwrap();
        for key in required_keys(&schema, "AiPostResponseHookInput") {
            assert!(
                post.get(&key).is_some(),
                "missing AiPostResponseHookInput.{key}"
            );
        }

        let usage = serde_json::to_value(AiUsageEvent {
            request_id: "req_1".to_owned(),
            project_ref: "proj_1".to_owned(),
            virtual_key_id: None,
            provider_id: "openai".to_owned(),
            provider_kind: "openai".to_owned(),
            endpoint: "chat.completions".to_owned(),
            model: "gpt-4o-mini".to_owned(),
            prompt_tokens: 10,
            completion_tokens: 20,
            cached_tokens: 0,
            total_tokens: 30,
            ttft_ms: Some(12),
            duration_ms: 42,
            status: 200,
            stream: false,
            aborted: false,
            shadow: false,
            timestamp_ms: 1_700_000_000_000,
        })
        .unwrap();
        for key in required_keys(&schema, "AiUsageEvent") {
            assert!(usage.get(&key).is_some(), "missing AiUsageEvent.{key}");
        }

        let shadow = serde_json::to_value(AiShadowReport {
            request_id: "req_1".to_owned(),
            project_ref: "proj_1".to_owned(),
            primary_upstream_id: "u1".to_owned(),
            shadow_upstream_id: "u2".to_owned(),
            model: "gpt-4o-mini".to_owned(),
            primary_status: 200,
            shadow_status: 200,
            primary_latency_ms: 40,
            shadow_latency_ms: 55,
            error: None,
        })
        .unwrap();
        for key in required_keys(&schema, "AiShadowReport") {
            assert!(shadow.get(&key).is_some(), "missing AiShadowReport.{key}");
        }
    }

    #[tokio::test]
    async fn pre_request_hook_blocks_ssrf_metadata_url_even_when_fail_open() {
        let http = reqwest::Client::new();
        let cfg = AiHookConfig {
            enabled: true,
            pre_request_url: Some(format!("{}://169.254.169.254/latest/meta-data", "http")),
            fail_open: true,
            timeout_ms: 500,
            ..AiHookConfig::default()
        };
        let input = AiPreRequestHookInput {
            request_id: "req_ssrf".to_owned(),
            project_ref: "proj_1".to_owned(),
            virtual_key_id: None,
            endpoint: "chat.completions".to_owned(),
            model: "gpt-4o-mini".to_owned(),
            stream: false,
            payload: serde_json::json!({ "model": "gpt-4o-mini" }),
        };
        let err = invoke_pre_request_hook(&http, &cfg, Some("tok_secret"), &input)
            .await
            .expect_err("SSRF hook target must fail closed");
        assert!(err.contains("SSRF"));
    }
}
