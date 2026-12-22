//! L2 declarative provider mapping and L3 long-tail fallback sidecar driver.
//!
//! Built-in wire adapters cover the mainstream OpenAI/Anthropic-compatible
//! providers. Declarative provider specs map arbitrary upstreams (self-hosted
//! vLLM/SGLang/Ollama, regional gateways, or proprietary protocols) without
//! adding core dispatch branches. When a provider protocol is not built in, or
//! when the spec explicitly requests it, requests are transparently routed
//! through a long-tail fallback sidecar (for example Elygate Go) that carries
//! the rendered upstream target in forwarding headers.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::fmt;

/// Declarative description of a long-tail or custom upstream provider.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DeclarativeProviderSpec {
    pub id: String,
    /// Base URL template. Supports `{api_key}`, `{project_ref}`, and `{model}`
    /// placeholders (for example `https://{region}.example.com/v1`).
    #[serde(default)]
    pub base_url_template: String,
    /// Authentication header name. Defaults to `Authorization`.
    #[serde(default = "default_auth_header_name")]
    pub auth_header: String,
    /// Authentication value prefix (for example `Bearer `). Defaults to
    /// `Bearer `; set to an empty string for raw token headers.
    #[serde(default = "default_auth_prefix")]
    pub auth_prefix: String,
    /// Maps requested model identifiers to provider-native model names.
    #[serde(default)]
    pub model_aliases: BTreeMap<String, String>,
    /// Headers injected into every upstream request unless overridden by
    /// request-level extra headers or authentication.
    #[serde(default)]
    pub default_headers: BTreeMap<String, String>,
    /// Top-level JSON body parameters merged only when the request body does
    /// not already define them.
    #[serde(default)]
    pub default_body_params: BTreeMap<String, Value>,
    /// Optional L3 fallback sidecar endpoint (for example Elygate Go). When
    /// activated the request target is rewritten to this sidecar and the
    /// original rendered upstream URL is forwarded in headers.
    #[serde(default)]
    pub fallback_sidecar_url: Option<String>,
}

fn default_auth_prefix() -> String {
    "Bearer ".to_owned()
}

fn default_auth_header_name() -> String {
    "Authorization".to_owned()
}

impl Default for DeclarativeProviderSpec {
    fn default() -> Self {
        Self {
            id: String::new(),
            base_url_template: String::new(),
            auth_header: default_auth_header_name(),
            auth_prefix: default_auth_prefix(),
            model_aliases: BTreeMap::new(),
            default_headers: BTreeMap::new(),
            default_body_params: BTreeMap::new(),
            fallback_sidecar_url: None,
        }
    }
}

impl DeclarativeProviderSpec {
    pub fn new(id: impl Into<String>, base_url_template: impl Into<String>) -> Self {
        Self {
            id: id.into(),
            base_url_template: base_url_template.into(),
            ..Self::default()
        }
    }

    pub fn with_auth(mut self, header: impl Into<String>, prefix: impl Into<String>) -> Self {
        self.auth_header = header.into();
        self.auth_prefix = prefix.into();
        self
    }

    pub fn with_model_alias(
        mut self,
        requested: impl Into<String>,
        upstream: impl Into<String>,
    ) -> Self {
        self.model_aliases.insert(requested.into(), upstream.into());
        self
    }

    pub fn with_default_header(
        mut self,
        name: impl Into<String>,
        value: impl Into<String>,
    ) -> Self {
        self.default_headers.insert(name.into(), value.into());
        self
    }

    pub fn with_default_body_param(mut self, name: impl Into<String>, value: Value) -> Self {
        self.default_body_params.insert(name.into(), value);
        self
    }

    pub fn with_fallback_sidecar(mut self, url: impl Into<String>) -> Self {
        self.fallback_sidecar_url = Some(url.into());
        self
    }

    /// Resolves a requested model through `model_aliases`, returning the
    /// provider-native name and whether a rewrite occurred.
    pub fn resolve_model(&self, requested: &str) -> (String, bool) {
        match self.model_aliases.get(requested) {
            Some(mapped) => (mapped.clone(), true),
            None => (requested.to_owned(), false),
        }
    }

    pub fn sidecar_url(&self) -> Option<&str> {
        self.fallback_sidecar_url
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DeclarativeError {
    EmptyProviderId,
    MissingBaseUrl,
    InvalidBaseUrlScheme(String),
    InvalidSidecarUrlScheme(String),
    InvalidBody(String),
}

impl fmt::Display for DeclarativeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::EmptyProviderId => write!(f, "declarative provider id must not be empty"),
            Self::MissingBaseUrl => write!(
                f,
                "declarative provider has no base_url_template and no fallback sidecar"
            ),
            Self::InvalidBaseUrlScheme(url) => {
                write!(
                    f,
                    "declarative base_url_template must start with http:// or https://: {url}"
                )
            }
            Self::InvalidSidecarUrlScheme(url) => {
                write!(
                    f,
                    "fallback sidecar URL must start with http:// or https://: {url}"
                )
            }
            Self::InvalidBody(msg) => write!(f, "invalid upstream JSON body: {msg}"),
        }
    }
}

impl std::error::Error for DeclarativeError {}

/// Request context supplied to [`resolve_upstream_request`].
#[derive(Debug, Clone)]
pub struct UpstreamResolveContext<'a> {
    pub project_ref: &'a str,
    /// Endpoint path relative to the upstream base (for example
    /// `/chat/completions`). May be empty for root requests.
    pub endpoint_path: &'a str,
    pub api_key: &'a str,
    pub model: Option<&'a str>,
    pub extra_headers: BTreeMap<String, String>,
    pub body: Option<Value>,
    /// Marks the provider protocol as built in to core dispatch. When `false`,
    /// the fallback sidecar is used if the spec configures one.
    pub protocol_builtin_supported: bool,
    /// Forces the fallback sidecar even when the protocol is built in (for
    /// example during a staged long-tail migration).
    pub force_fallback_sidecar: bool,
}

impl<'a> UpstreamResolveContext<'a> {
    pub fn new(project_ref: &'a str, endpoint_path: &'a str, api_key: &'a str) -> Self {
        Self {
            project_ref,
            endpoint_path,
            api_key,
            model: None,
            extra_headers: BTreeMap::new(),
            body: None,
            protocol_builtin_supported: true,
            force_fallback_sidecar: false,
        }
    }

    pub fn with_model(mut self, model: &'a str) -> Self {
        self.model = Some(model);
        self
    }

    pub fn with_extra_headers(mut self, headers: BTreeMap<String, String>) -> Self {
        self.extra_headers = headers;
        self
    }

    pub fn with_body(mut self, body: Value) -> Self {
        self.body = Some(body);
        self
    }

    pub fn with_protocol_builtin_supported(mut self, supported: bool) -> Self {
        self.protocol_builtin_supported = supported;
        self
    }

    pub fn with_force_fallback_sidecar(mut self, force: bool) -> Self {
        self.force_fallback_sidecar = force;
        self
    }
}

/// Forwarding header carrying the fully rendered original upstream URL when a
/// request is proxied through the fallback sidecar.
pub const HEADER_SIDECAR_UPSTREAM_URL: &str = "x-supacloud-upstream-url";
/// Forwarding header carrying the rendered upstream base URL.
pub const HEADER_SIDECAR_UPSTREAM_BASE: &str = "x-supacloud-upstream-base-url";
/// Forwarding header carrying the declarative provider id.
pub const HEADER_SIDECAR_PROVIDER_ID: &str = "x-supacloud-provider-id";

/// Output of declarative upstream resolution.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedUpstreamRequest {
    pub url: String,
    pub headers: BTreeMap<String, String>,
    pub body: Option<Value>,
    /// Provider-native model name after alias rewriting.
    pub model: Option<String>,
    /// True when the alias map changed the requested model name.
    pub model_rewritten: bool,
    /// True when the request is being proxied through the fallback sidecar.
    pub used_fallback_sidecar: bool,
    /// The rendered upstream base URL (before sidecar redirection).
    pub upstream_base_url: String,
}

/// Renders `template` by substituting supported `{placeholder}` tokens.
fn render_template(
    template: &str,
    ctx: &UpstreamResolveContext<'_>,
    model: Option<&str>,
) -> String {
    template
        .replace("{api_key}", ctx.api_key)
        .replace("{project_ref}", ctx.project_ref)
        .replace("{model}", model.unwrap_or(""))
}

fn join_url(base: &str, path: &str) -> String {
    let base_trimmed = base.trim().trim_end_matches('/');
    let path_trimmed = path.trim();
    if path_trimmed.is_empty() {
        return base_trimmed.to_owned();
    }
    let normalized_path = if path_trimmed.starts_with('/') {
        path_trimmed.to_owned()
    } else {
        format!("/{path_trimmed}")
    };
    if base_trimmed.is_empty() {
        normalized_path
    } else {
        format!("{base_trimmed}{normalized_path}")
    }
}

fn validate_http_url(url: &str, sidecar: bool) -> Result<(), DeclarativeError> {
    let lower = url.trim().to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") {
        Ok(())
    } else if sidecar {
        Err(DeclarativeError::InvalidSidecarUrlScheme(url.to_owned()))
    } else {
        Err(DeclarativeError::InvalidBaseUrlScheme(url.to_owned()))
    }
}

/// Resolves a declarative provider request into a concrete upstream URL,
/// headers, and rewritten body. When the protocol is not built in or the
/// fallback sidecar is explicitly forced, and the spec configures a sidecar
/// URL, the request is transparently redirected through the sidecar with the
/// original upstream target forwarded in headers.
pub fn resolve_upstream_request(
    spec: &DeclarativeProviderSpec,
    ctx: &UpstreamResolveContext<'_>,
) -> Result<ResolvedUpstreamRequest, DeclarativeError> {
    if spec.id.trim().is_empty() {
        return Err(DeclarativeError::EmptyProviderId);
    }

    // 1. Model alias rewriting.
    let (resolved_model, model_rewritten) = match ctx.model {
        Some(model) if !model.trim().is_empty() => spec.resolve_model(model),
        _ => (String::new(), false),
    };
    let model_opt = if resolved_model.is_empty() {
        None
    } else {
        Some(resolved_model.clone())
    };

    // 2. Render the declarative upstream target.
    let base_template = spec.base_url_template.trim();
    let sidecar = spec.sidecar_url();
    if base_template.is_empty() && sidecar.is_none() {
        return Err(DeclarativeError::MissingBaseUrl);
    }
    let rendered_base = if base_template.is_empty() {
        String::new()
    } else {
        let rendered = render_template(base_template, ctx, model_opt.as_deref());
        validate_http_url(&rendered, false)?;
        rendered
    };
    let rendered_upstream_url = join_url(&rendered_base, ctx.endpoint_path);

    // 3. Decide whether to proxy through the long-tail fallback sidecar.
    let wants_sidecar = ctx.force_fallback_sidecar || !ctx.protocol_builtin_supported;
    let use_sidecar = wants_sidecar && sidecar.is_some();
    let url = if use_sidecar {
        let sidecar_url = sidecar.expect("checked is_some");
        validate_http_url(sidecar_url, true)?;
        join_url(sidecar_url, ctx.endpoint_path)
    } else {
        rendered_upstream_url.clone()
    };

    // 4. Compose headers: defaults, then request extras, then auth.
    let mut headers = BTreeMap::new();
    for (k, v) in &spec.default_headers {
        headers.insert(k.clone(), v.clone());
    }
    for (k, v) in &ctx.extra_headers {
        headers.insert(k.clone(), v.clone());
    }
    let auth_header = spec.auth_header.trim();
    let auth_header = if auth_header.is_empty() {
        "Authorization"
    } else {
        auth_header
    };
    if !ctx.api_key.trim().is_empty() {
        headers.insert(
            auth_header.to_owned(),
            format!("{}{}", spec.auth_prefix, ctx.api_key),
        );
    }
    if use_sidecar {
        headers.insert(
            HEADER_SIDECAR_UPSTREAM_URL.to_owned(),
            rendered_upstream_url,
        );
        headers.insert(
            HEADER_SIDECAR_UPSTREAM_BASE.to_owned(),
            rendered_base.clone(),
        );
        headers.insert(HEADER_SIDECAR_PROVIDER_ID.to_owned(), spec.id.clone());
    }

    // 5. Rewrite body model + merge default body params.
    let body = match ctx.body.clone() {
        Some(Value::Object(mut map)) => {
            if let Some(ref model) = model_opt {
                if map.contains_key("model") {
                    map.insert("model".to_owned(), Value::String(model.clone()));
                }
            }
            for (k, v) in &spec.default_body_params {
                map.entry(k.clone()).or_insert_with(|| v.clone());
            }
            Some(Value::Object(map))
        }
        Some(other) => {
            if !spec.default_body_params.is_empty() {
                return Err(DeclarativeError::InvalidBody(
                    "default_body_params require a JSON object body".to_owned(),
                ));
            }
            Some(other)
        }
        None => {
            if !spec.default_body_params.is_empty() {
                let mut map = serde_json::Map::new();
                for (k, v) in &spec.default_body_params {
                    map.insert(k.clone(), v.clone());
                }
                Some(Value::Object(map))
            } else {
                None
            }
        }
    };

    Ok(ResolvedUpstreamRequest {
        url,
        headers,
        body,
        model: model_opt,
        model_rewritten,
        used_fallback_sidecar: use_sidecar,
        upstream_base_url: rendered_base,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn sample_spec() -> DeclarativeProviderSpec {
        DeclarativeProviderSpec::new("vllm-regional", "https://{project_ref}.vllm.example.com/v1")
            .with_auth("x-api-key", "")
            .with_model_alias("gpt-4o-mini", "Qwen/Qwen2.5-7B-Instruct")
            .with_default_header("x-tenant", "supacloud")
            .with_default_body_param("temperature", json!(0.2))
    }

    #[test]
    fn resolves_url_headers_alias_and_default_body() {
        let spec = sample_spec();
        let body = json!({"model": "gpt-4o-mini", "messages": [{"role": "user", "content": "hi"}], "temperature": 0.9});
        let ctx = UpstreamResolveContext::new("proj_a", "/chat/completions", "sk-live")
            .with_model("gpt-4o-mini")
            .with_body(body)
            .with_extra_headers(BTreeMap::from([(
                "x-request-id".to_owned(),
                "req_123".to_owned(),
            )]));
        let resolved = resolve_upstream_request(&spec, &ctx).expect("resolve");
        assert_eq!(
            resolved.url,
            "https://proj_a.vllm.example.com/v1/chat/completions"
        );
        assert_eq!(
            resolved.upstream_base_url,
            "https://proj_a.vllm.example.com/v1"
        );
        assert_eq!(
            resolved.headers.get("x-api-key").map(String::as_str),
            Some("sk-live")
        );
        assert_eq!(
            resolved.headers.get("x-tenant").map(String::as_str),
            Some("supacloud")
        );
        assert_eq!(
            resolved.headers.get("x-request-id").map(String::as_str),
            Some("req_123")
        );
        assert_eq!(resolved.model.as_deref(), Some("Qwen/Qwen2.5-7B-Instruct"));
        assert!(resolved.model_rewritten);
        assert!(!resolved.used_fallback_sidecar);
        let body = resolved.body.expect("body");
        assert_eq!(body["model"], "Qwen/Qwen2.5-7B-Instruct");
        // Explicit request body params win over declarative defaults.
        assert_eq!(body["temperature"], 0.9);
    }

    #[test]
    fn injects_default_body_params_when_absent_and_merges_headers() {
        let spec = sample_spec();
        let ctx = UpstreamResolveContext::new("proj_b", "chat/completions", "sk-raw")
            .with_body(json!({"model": "gpt-4o-mini"}));
        let resolved = resolve_upstream_request(&spec, &ctx).expect("resolve");
        assert_eq!(
            resolved.headers.get("x-api-key").map(String::as_str),
            Some("sk-raw")
        );
        assert!(!resolved.headers.contains_key("Authorization"));
        let body = resolved.body.expect("body");
        assert_eq!(body["temperature"], 0.2);
        assert_eq!(
            resolved.url,
            "https://proj_b.vllm.example.com/v1/chat/completions"
        );
    }

    #[test]
    fn unknown_protocol_routes_through_fallback_sidecar_with_forwarded_target() {
        let spec = sample_spec().with_fallback_sidecar("https://elygate-go.internal:8080/proxy");
        let ctx = UpstreamResolveContext::new("proj_c", "/messages", "sk-secret")
            .with_model("claude-proprietary")
            .with_body(json!({"model": "claude-proprietary"}))
            .with_protocol_builtin_supported(false);
        let resolved = resolve_upstream_request(&spec, &ctx).expect("resolve");
        assert!(resolved.used_fallback_sidecar);
        assert_eq!(
            resolved.url,
            "https://elygate-go.internal:8080/proxy/messages"
        );
        assert_eq!(
            resolved
                .headers
                .get(HEADER_SIDECAR_UPSTREAM_URL)
                .map(String::as_str),
            Some("https://proj_c.vllm.example.com/v1/messages")
        );
        assert_eq!(
            resolved
                .headers
                .get(HEADER_SIDECAR_UPSTREAM_BASE)
                .map(String::as_str),
            Some("https://proj_c.vllm.example.com/v1")
        );
        assert_eq!(
            resolved
                .headers
                .get(HEADER_SIDECAR_PROVIDER_ID)
                .map(String::as_str),
            Some("vllm-regional")
        );
        assert_eq!(
            resolved.headers.get("x-api-key").map(String::as_str),
            Some("sk-secret")
        );
    }

    #[test]
    fn explicit_force_uses_sidecar_even_for_builtin_protocol() {
        let spec = sample_spec().with_fallback_sidecar("https://sidecar.example.com");
        let ctx = UpstreamResolveContext::new("proj_d", "/embeddings", "sk-1")
            .with_force_fallback_sidecar(true);
        let resolved = resolve_upstream_request(&spec, &ctx).expect("resolve");
        assert!(resolved.used_fallback_sidecar);
        assert_eq!(resolved.url, "https://sidecar.example.com/embeddings");
    }

    #[test]
    fn rejects_invalid_specs_and_bodies() {
        let no_id = DeclarativeProviderSpec::new("  ", "https://api.example.com/v1");
        let ctx = UpstreamResolveContext::new("p", "/models", "k");
        assert_eq!(
            resolve_upstream_request(&no_id, &ctx),
            Err(DeclarativeError::EmptyProviderId)
        );

        let no_url = DeclarativeProviderSpec::default();
        let spec = DeclarativeProviderSpec {
            id: "x".to_owned(),
            ..DeclarativeProviderSpec::default()
        };
        // id empty in default -> EmptyProviderId first; build a named empty-url spec.
        assert_eq!(
            resolve_upstream_request(&no_url, &ctx),
            Err(DeclarativeError::EmptyProviderId)
        );
        assert_eq!(
            resolve_upstream_request(&spec, &ctx),
            Err(DeclarativeError::MissingBaseUrl)
        );

        let bad_scheme = DeclarativeProviderSpec::new("bad", "ftp://upstream.example.com");
        assert!(matches!(
            resolve_upstream_request(&bad_scheme, &ctx),
            Err(DeclarativeError::InvalidBaseUrlScheme(_))
        ));

        let with_defaults = DeclarativeProviderSpec::new("d", "https://api.example.com")
            .with_default_body_param("foo", json!("bar"));
        let bad_body_ctx =
            UpstreamResolveContext::new("p", "/chat", "k").with_body(json!(["not-an-object"]));
        assert!(matches!(
            resolve_upstream_request(&with_defaults, &bad_body_ctx),
            Err(DeclarativeError::InvalidBody(_))
        ));
    }
}
