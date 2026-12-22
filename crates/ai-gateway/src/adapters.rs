use crate::config::AiProviderKind;
use crate::protocol::AiEndpointKind;
use dashmap::DashMap;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// Wire protocol family handled by a provider adapter.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ProviderWireFormat {
    OpenAiCompatible,
    AnthropicMessages,
}

/// Authentication header strategy for an upstream provider.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ProviderAuthScheme {
    Bearer,
    Header {
        name: String,
        #[serde(default)]
        static_headers: BTreeMap<String, String>,
    },
}

/// Capability matrix declared by a provider adapter.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProviderCapabilities {
    #[serde(default = "default_true")]
    pub chat_completions: bool,
    #[serde(default)]
    pub responses: bool,
    #[serde(default)]
    pub messages: bool,
    #[serde(default = "default_true")]
    pub embeddings: bool,
    #[serde(default = "default_true")]
    pub streaming: bool,
    #[serde(default = "default_true")]
    pub inject_stream_include_usage: bool,
}

const fn default_true() -> bool {
    true
}

impl Default for ProviderCapabilities {
    fn default() -> Self {
        Self {
            chat_completions: true,
            responses: true,
            messages: false,
            embeddings: true,
            streaming: true,
            inject_stream_include_usage: true,
        }
    }
}

/// Declarative provider adapter specification: encapsulates base URL, auth
/// headers, wire format, endpoint path mappings, and capability matrix so new
/// OpenAI/Anthropic-compatible providers can be registered without modifying
/// core dispatch branches.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProviderAdapterSpec {
    pub id: String,
    #[serde(default)]
    pub default_base_url: String,
    pub wire_format: ProviderWireFormat,
    pub auth_scheme: ProviderAuthScheme,
    #[serde(default)]
    pub endpoint_paths: BTreeMap<String, String>,
    #[serde(default)]
    pub capabilities: ProviderCapabilities,
}

impl ProviderAdapterSpec {
    pub fn endpoint_path(&self, endpoint: AiEndpointKind) -> &str {
        if let Some(custom) = self.endpoint_paths.get(endpoint.as_str()) {
            return custom.as_str();
        }
        match (self.wire_format, endpoint) {
            (ProviderWireFormat::AnthropicMessages, AiEndpointKind::ChatCompletions)
            | (ProviderWireFormat::AnthropicMessages, AiEndpointKind::Responses)
            | (_, AiEndpointKind::Messages) => "/messages",
            (_, AiEndpointKind::ChatCompletions) => "/chat/completions",
            (_, AiEndpointKind::Responses) => "/responses",
            (_, AiEndpointKind::Embeddings) => "/embeddings",
            (_, AiEndpointKind::Models) => "/models",
        }
    }

    pub fn requires_anthropic_translation(&self, endpoint: AiEndpointKind) -> bool {
        self.wire_format == ProviderWireFormat::AnthropicMessages
            && endpoint == AiEndpointKind::ChatCompletions
    }

    pub fn supports_endpoint(&self, endpoint: AiEndpointKind) -> bool {
        match endpoint {
            AiEndpointKind::ChatCompletions => self.capabilities.chat_completions,
            AiEndpointKind::Responses => self.capabilities.responses,
            AiEndpointKind::Messages => self.capabilities.messages,
            AiEndpointKind::Embeddings => self.capabilities.embeddings,
            AiEndpointKind::Models => true,
        }
    }
}

/// Thread-safe registry of built-in and dynamically registered provider adapters.
pub struct ProviderAdapterRegistry {
    adapters: DashMap<String, ProviderAdapterSpec>,
}

impl Default for ProviderAdapterRegistry {
    fn default() -> Self {
        Self::with_builtins()
    }
}

impl ProviderAdapterRegistry {
    pub fn with_builtins() -> Self {
        let reg = Self {
            adapters: DashMap::new(),
        };
        let openai_caps = ProviderCapabilities::default();

        reg.register(ProviderAdapterSpec {
            id: "openai".to_owned(),
            default_base_url: "https://api.openai.com/v1".to_owned(),
            wire_format: ProviderWireFormat::OpenAiCompatible,
            auth_scheme: ProviderAuthScheme::Bearer,
            endpoint_paths: BTreeMap::new(),
            capabilities: openai_caps.clone(),
        });

        let mut anthropic_headers = BTreeMap::new();
        anthropic_headers.insert("anthropic-version".to_owned(), "2023-06-01".to_owned());
        reg.register(ProviderAdapterSpec {
            id: "anthropic".to_owned(),
            default_base_url: "https://api.anthropic.com/v1".to_owned(),
            wire_format: ProviderWireFormat::AnthropicMessages,
            auth_scheme: ProviderAuthScheme::Header {
                name: "x-api-key".to_owned(),
                static_headers: anthropic_headers,
            },
            endpoint_paths: BTreeMap::new(),
            capabilities: ProviderCapabilities {
                chat_completions: true,
                responses: true,
                messages: true,
                embeddings: false,
                streaming: true,
                inject_stream_include_usage: false,
            },
        });

        reg.register(ProviderAdapterSpec {
            id: "gemini".to_owned(),
            default_base_url: "https://generativelanguage.googleapis.com/v1beta/openai".to_owned(),
            wire_format: ProviderWireFormat::OpenAiCompatible,
            auth_scheme: ProviderAuthScheme::Bearer,
            endpoint_paths: BTreeMap::new(),
            capabilities: openai_caps.clone(),
        });

        reg.register(ProviderAdapterSpec {
            id: "deepseek".to_owned(),
            default_base_url: "https://api.deepseek.com/v1".to_owned(),
            wire_format: ProviderWireFormat::OpenAiCompatible,
            auth_scheme: ProviderAuthScheme::Bearer,
            endpoint_paths: BTreeMap::new(),
            capabilities: ProviderCapabilities {
                responses: false,
                ..openai_caps.clone()
            },
        });

        reg.register(ProviderAdapterSpec {
            id: "openrouter".to_owned(),
            default_base_url: "https://openrouter.ai/api/v1".to_owned(),
            wire_format: ProviderWireFormat::OpenAiCompatible,
            auth_scheme: ProviderAuthScheme::Bearer,
            endpoint_paths: BTreeMap::new(),
            capabilities: openai_caps.clone(),
        });

        reg.register(ProviderAdapterSpec {
            id: "azure".to_owned(),
            default_base_url: String::new(),
            wire_format: ProviderWireFormat::OpenAiCompatible,
            auth_scheme: ProviderAuthScheme::Header {
                name: "api-key".to_owned(),
                static_headers: BTreeMap::new(),
            },
            endpoint_paths: BTreeMap::new(),
            capabilities: openai_caps.clone(),
        });

        reg.register(ProviderAdapterSpec {
            id: "bedrock".to_owned(),
            default_base_url: String::new(),
            wire_format: ProviderWireFormat::OpenAiCompatible,
            auth_scheme: ProviderAuthScheme::Bearer,
            endpoint_paths: BTreeMap::new(),
            capabilities: openai_caps.clone(),
        });

        reg.register(ProviderAdapterSpec {
            id: "custom".to_owned(),
            default_base_url: String::new(),
            wire_format: ProviderWireFormat::OpenAiCompatible,
            auth_scheme: ProviderAuthScheme::Bearer,
            endpoint_paths: BTreeMap::new(),
            capabilities: openai_caps,
        });

        reg
    }

    pub fn register(&self, mut spec: ProviderAdapterSpec) {
        spec.id = spec.id.trim().to_ascii_lowercase();
        self.adapters.insert(spec.id.clone(), spec);
    }

    pub fn get(&self, id: &str) -> Option<ProviderAdapterSpec> {
        self.adapters
            .get(&id.trim().to_ascii_lowercase())
            .map(|entry| entry.value().clone())
    }

    pub fn resolve_for(
        &self,
        adapter_id: Option<&str>,
        kind: AiProviderKind,
    ) -> ProviderAdapterSpec {
        if let Some(id) = adapter_id.map(str::trim).filter(|s| !s.is_empty()) {
            if let Some(spec) = self.get(id) {
                return spec;
            }
        }
        self.get(kind.as_str()).unwrap_or(ProviderAdapterSpec {
            id: kind.as_str().to_owned(),
            default_base_url: kind.default_base_url().to_owned(),
            wire_format: ProviderWireFormat::OpenAiCompatible,
            auth_scheme: ProviderAuthScheme::Bearer,
            endpoint_paths: BTreeMap::new(),
            capabilities: ProviderCapabilities::default(),
        })
    }

    pub fn list_ids(&self) -> Vec<String> {
        let mut ids: Vec<String> = self.adapters.iter().map(|e| e.key().clone()).collect();
        ids.sort();
        ids
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builtin_and_custom_adapters_resolve_paths_and_capabilities() {
        let reg = ProviderAdapterRegistry::with_builtins();
        let anth = reg.resolve_for(None, AiProviderKind::Anthropic);
        assert!(anth.requires_anthropic_translation(AiEndpointKind::ChatCompletions));
        assert_eq!(
            anth.endpoint_path(AiEndpointKind::ChatCompletions),
            "/messages"
        );
        assert!(!anth.supports_endpoint(AiEndpointKind::Embeddings));

        let mut custom_paths = BTreeMap::new();
        custom_paths.insert("chat.completions".to_owned(), "/v2/infer".to_owned());
        reg.register(ProviderAdapterSpec {
            id: "vllm-internal".to_owned(),
            default_base_url: "https://vllm.example.com".to_owned(),
            wire_format: ProviderWireFormat::OpenAiCompatible,
            auth_scheme: ProviderAuthScheme::Header {
                name: "x-vllm-token".to_owned(),
                static_headers: BTreeMap::new(),
            },
            endpoint_paths: custom_paths,
            capabilities: ProviderCapabilities::default(),
        });

        let vllm = reg.resolve_for(Some("vllm-internal"), AiProviderKind::Custom);
        assert_eq!(
            vllm.endpoint_path(AiEndpointKind::ChatCompletions),
            "/v2/infer"
        );
        assert_eq!(vllm.default_base_url, "https://vllm.example.com");
    }
}
