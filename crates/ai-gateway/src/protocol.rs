use crate::config::{AiProviderKind, ProjectAiGatewayConfig};
use serde_json::{json, Value};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AiEndpointKind {
    ChatCompletions,
    Responses,
    Messages,
    Embeddings,
    Models,
}

impl AiEndpointKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::ChatCompletions => "chat.completions",
            Self::Responses => "responses",
            Self::Messages => "messages",
            Self::Embeddings => "embeddings",
            Self::Models => "models",
        }
    }

    pub fn upstream_path(self, provider: AiProviderKind) -> &'static str {
        match (self, provider) {
            (Self::ChatCompletions, AiProviderKind::Anthropic) => "/messages",
            (Self::ChatCompletions, _) => "/chat/completions",
            (Self::Responses, AiProviderKind::Anthropic) => "/messages",
            (Self::Responses, _) => "/responses",
            (Self::Messages, _) => "/messages",
            (Self::Embeddings, _) => "/embeddings",
            (Self::Models, _) => "/models",
        }
    }
}

pub fn synthesize_models_response(cfg: &ProjectAiGatewayConfig) -> Value {
    let mut data = Vec::new();
    let mut seen = std::collections::BTreeSet::new();
    for u in cfg.upstreams.iter().filter(|u| u.enabled) {
        if let Some(ref dm) = u.default_model {
            if !dm.trim().is_empty() && seen.insert(dm.clone()) {
                data.push(json!({
                    "id": dm,
                    "object": "model",
                    "owned_by": u.provider.as_str(),
                }));
            }
        }
        for m in &u.models {
            if !m.trim().is_empty() && !m.contains('*') && seen.insert(m.clone()) {
                data.push(json!({
                    "id": m,
                    "object": "model",
                    "owned_by": u.provider.as_str(),
                }));
            }
        }
    }
    json!({
        "object": "list",
        "data": data,
    })
}

fn convert_openai_content_to_anthropic(content: &Value) -> Value {
    match content {
        Value::String(s) => Value::String(s.clone()),
        Value::Array(parts) => {
            let mut blocks = Vec::with_capacity(parts.len());
            for part in parts {
                match part.get("type").and_then(Value::as_str) {
                    Some("text") => {
                        let mut blk = json!({
                            "type": "text",
                            "text": part.get("text").and_then(Value::as_str).unwrap_or(""),
                        });
                        if let Some(cc) = part.get("cache_control") {
                            blk["cache_control"] = cc.clone();
                        }
                        blocks.push(blk);
                    }
                    Some("image_url") => {
                        let url = part
                            .pointer("/image_url/url")
                            .and_then(Value::as_str)
                            .unwrap_or("");
                        if let Some(rest) = url.strip_prefix("data:") {
                            if let Some((meta, b64)) = rest.split_once(";base64,") {
                                blocks.push(json!({
                                    "type": "image",
                                    "source": {
                                        "type": "base64",
                                        "media_type": meta,
                                        "data": b64,
                                    }
                                }));
                                continue;
                            }
                        }
                        if !url.is_empty() {
                            blocks.push(json!({
                                "type": "image",
                                "source": {
                                    "type": "url",
                                    "url": url,
                                }
                            }));
                        }
                    }
                    _ => {}
                }
            }
            Value::Array(blocks)
        }
        other => Value::String(other.to_string()),
    }
}

/// Converts OpenAI Chat Completions payload (including tools, multimodal content,
/// prompt caching, and reasoning/thinking effort) to Anthropic Messages API format.
pub fn build_anthropic_messages_payload(openai_body: &Value, model: &str, stream: bool) -> Value {
    let mut system_blocks: Vec<Value> = Vec::new();
    let mut messages: Vec<Value> = Vec::new();

    if let Some(arr) = openai_body.get("messages").and_then(Value::as_array) {
        for msg in arr {
            let role = msg.get("role").and_then(Value::as_str).unwrap_or("user");
            match role {
                "system" | "developer" => match msg.get("content") {
                    Some(Value::String(s)) if !s.is_empty() => {
                        let mut blk = json!({ "type": "text", "text": s });
                        if let Some(cc) = msg.get("cache_control") {
                            blk["cache_control"] = cc.clone();
                        }
                        system_blocks.push(blk);
                    }
                    Some(Value::Array(parts)) => {
                        for p in parts {
                            if let Some(t) = p.get("text").and_then(Value::as_str) {
                                let mut blk = json!({ "type": "text", "text": t });
                                if let Some(cc) = p.get("cache_control") {
                                    blk["cache_control"] = cc.clone();
                                }
                                system_blocks.push(blk);
                            }
                        }
                    }
                    _ => {}
                },
                "tool" => {
                    let tool_use_id = msg
                        .get("tool_call_id")
                        .and_then(Value::as_str)
                        .unwrap_or("tool_call");
                    let content_str = match msg.get("content") {
                        Some(Value::String(s)) => s.clone(),
                        Some(v) => v.to_string(),
                        None => String::new(),
                    };
                    messages.push(json!({
                        "role": "user",
                        "content": [{
                            "type": "tool_result",
                            "tool_use_id": tool_use_id,
                            "content": content_str,
                        }]
                    }));
                }
                "assistant" => {
                    let mut blocks: Vec<Value> = Vec::new();
                    if let Some(content) = msg.get("content") {
                        match content {
                            Value::String(s) if !s.is_empty() => {
                                blocks.push(json!({ "type": "text", "text": s }));
                            }
                            Value::Array(_) => {
                                if let Value::Array(arr) =
                                    convert_openai_content_to_anthropic(content)
                                {
                                    blocks.extend(arr);
                                }
                            }
                            _ => {}
                        }
                    }
                    if let Some(tcs) = msg.get("tool_calls").and_then(Value::as_array) {
                        for tc in tcs {
                            let id = tc.get("id").and_then(Value::as_str).unwrap_or("call_0");
                            let name = tc
                                .pointer("/function/name")
                                .and_then(Value::as_str)
                                .unwrap_or("tool");
                            let args_raw = tc
                                .pointer("/function/arguments")
                                .and_then(Value::as_str)
                                .unwrap_or("{}");
                            let input_val: Value =
                                serde_json::from_str(args_raw).unwrap_or_else(|_| json!({}));
                            blocks.push(json!({
                                "type": "tool_use",
                                "id": id,
                                "name": name,
                                "input": input_val,
                            }));
                        }
                    }
                    if !blocks.is_empty() {
                        messages.push(json!({
                            "role": "assistant",
                            "content": blocks,
                        }));
                    }
                }
                _ => {
                    let content_val = msg
                        .get("content")
                        .map(convert_openai_content_to_anthropic)
                        .unwrap_or_else(|| Value::String(String::new()));
                    messages.push(json!({
                        "role": "user",
                        "content": content_val,
                    }));
                }
            }
        }
    }

    let max_tokens = openai_body
        .get("max_completion_tokens")
        .or_else(|| openai_body.get("max_tokens"))
        .and_then(Value::as_u64)
        .unwrap_or(4096);

    let mut out = json!({
        "model": model,
        "max_tokens": max_tokens,
        "messages": messages,
        "stream": stream,
    });

    if !system_blocks.is_empty() {
        out["system"] = Value::Array(system_blocks);
    }
    if let Some(temp) = openai_body.get("temperature").and_then(Value::as_f64) {
        out["temperature"] = json!(temp);
    }
    if let Some(top_p) = openai_body.get("top_p").and_then(Value::as_f64) {
        out["top_p"] = json!(top_p);
    }
    if let Some(stop) = openai_body.get("stop") {
        match stop {
            Value::String(s) => out["stop_sequences"] = json!([s]),
            Value::Array(arr) => out["stop_sequences"] = Value::Array(arr.clone()),
            _ => {}
        }
    }
    if let Some(tools) = openai_body.get("tools").and_then(Value::as_array) {
        let mut ant_tools = Vec::new();
        for tool in tools {
            if tool.get("type").and_then(Value::as_str) == Some("function") {
                if let Some(func) = tool.get("function") {
                    let mut t = json!({
                        "name": func.get("name").and_then(Value::as_str).unwrap_or("tool"),
                        "input_schema": func.get("parameters").cloned().unwrap_or_else(|| json!({"type": "object"})),
                    });
                    if let Some(desc) = func.get("description").and_then(Value::as_str) {
                        t["description"] = Value::String(desc.to_owned());
                    }
                    ant_tools.push(t);
                }
            }
        }
        if !ant_tools.is_empty() {
            out["tools"] = Value::Array(ant_tools);
        }
    }
    if let Some(effort) = openai_body.get("reasoning_effort").and_then(Value::as_str) {
        let budget = match effort {
            "low" => 1024,
            "high" => 16_384,
            _ => 4096,
        };
        out["thinking"] = json!({
            "type": "enabled",
            "budget_tokens": budget.min(max_tokens.saturating_sub(256).max(1024)),
        });
    }
    out
}

fn map_anthropic_stop_reason(reason: Option<&str>) -> &'static str {
    match reason {
        Some("max_tokens") => "length",
        Some("tool_use") => "tool_calls",
        Some("stop_sequence") | Some("end_turn") | None => "stop",
        _ => "stop",
    }
}

pub fn normalize_anthropic_json_to_openai(
    anth: &Value,
    fallback_model: &str,
    req_id: &str,
) -> Value {
    let mut text_parts = Vec::new();
    let mut reasoning_parts = Vec::new();
    let mut tool_calls = Vec::new();

    if let Some(blocks) = anth.get("content").and_then(Value::as_array) {
        for block in blocks {
            match block.get("type").and_then(Value::as_str) {
                Some("text") => {
                    if let Some(t) = block.get("text").and_then(Value::as_str) {
                        text_parts.push(t);
                    }
                }
                Some("thinking") => {
                    if let Some(t) = block.get("thinking").and_then(Value::as_str) {
                        reasoning_parts.push(t);
                    }
                }
                Some("tool_use") => {
                    let id = block.get("id").and_then(Value::as_str).unwrap_or("call_0");
                    let name = block.get("name").and_then(Value::as_str).unwrap_or("tool");
                    let args = block
                        .get("input")
                        .map(Value::to_string)
                        .unwrap_or_else(|| "{}".to_owned());
                    tool_calls.push(json!({
                        "id": id,
                        "type": "function",
                        "function": {
                            "name": name,
                            "arguments": args,
                        }
                    }));
                }
                _ => {}
            }
        }
    }

    let prompt_tokens = anth
        .pointer("/usage/input_tokens")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let completion_tokens = anth
        .pointer("/usage/output_tokens")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let cached_tokens = anth
        .pointer("/usage/cache_read_input_tokens")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let model = anth
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or(fallback_model);
    let id = anth.get("id").and_then(Value::as_str).unwrap_or(req_id);
    let finish_reason = map_anthropic_stop_reason(anth.get("stop_reason").and_then(Value::as_str));

    let mut message = json!({
        "role": "assistant",
        "content": text_parts.join(""),
    });
    if !reasoning_parts.is_empty() {
        message["reasoning_content"] = Value::String(reasoning_parts.join(""));
    }
    if !tool_calls.is_empty() {
        message["tool_calls"] = Value::Array(tool_calls);
    }

    json!({
        "id": id,
        "object": "chat.completion",
        "model": model,
        "choices": [{
            "index": 0,
            "message": message,
            "finish_reason": finish_reason,
        }],
        "usage": {
            "prompt_tokens": prompt_tokens,
            "completion_tokens": completion_tokens,
            "total_tokens": prompt_tokens + completion_tokens,
            "prompt_tokens_details": {
                "cached_tokens": cached_tokens,
            }
        }
    })
}

/// Stateful Anthropic SSE -> OpenAI `chat.completion.chunk` SSE translator
/// supporting text deltas, thinking deltas, tool_use streaming, stop_reason, and usage emission.
pub struct AnthropicSseTranslator {
    model: String,
    req_id: String,
    pub prompt_tokens: u64,
    pub completion_tokens: u64,
    pub cached_tokens: u64,
    stop_reason: Option<String>,
    tool_index: usize,
}

impl AnthropicSseTranslator {
    pub fn new(model: String, req_id: String) -> Self {
        Self {
            model,
            req_id,
            prompt_tokens: 0,
            completion_tokens: 0,
            cached_tokens: 0,
            stop_reason: None,
            tool_index: 0,
        }
    }

    pub fn process_line(&mut self, line: &str) -> Option<String> {
        let raw = line.trim().strip_prefix("data:")?.trim();
        if raw.is_empty() || raw == "[DONE]" {
            return None;
        }
        let val: Value = serde_json::from_str(raw).ok()?;
        match val.get("type").and_then(Value::as_str) {
            Some("message_start") => {
                if let Some(in_tok) = val
                    .pointer("/message/usage/input_tokens")
                    .and_then(Value::as_u64)
                {
                    self.prompt_tokens = in_tok;
                }
                if let Some(cached) = val
                    .pointer("/message/usage/cache_read_input_tokens")
                    .and_then(Value::as_u64)
                {
                    self.cached_tokens = cached;
                }
                None
            }
            Some("content_block_start") => {
                let block = val.get("content_block")?;
                if block.get("type").and_then(Value::as_str) == Some("tool_use") {
                    let id = block.get("id").and_then(Value::as_str).unwrap_or("call_0");
                    let name = block.get("name").and_then(Value::as_str).unwrap_or("tool");
                    let idx = self.tool_index;
                    self.tool_index += 1;
                    let chunk = json!({
                        "id": self.req_id,
                        "object": "chat.completion.chunk",
                        "model": self.model,
                        "choices": [{
                            "index": 0,
                            "delta": {
                                "tool_calls": [{
                                    "index": idx,
                                    "id": id,
                                    "type": "function",
                                    "function": { "name": name, "arguments": "" }
                                }]
                            },
                            "finish_reason": Value::Null,
                        }]
                    });
                    return Some(format!("data: {chunk}\n\n"));
                }
                None
            }
            Some("content_block_delta") => {
                let delta = val.get("delta")?;
                match delta.get("type").and_then(Value::as_str) {
                    Some("text_delta") => {
                        let text = delta.get("text").and_then(Value::as_str)?;
                        let chunk = json!({
                            "id": self.req_id,
                            "object": "chat.completion.chunk",
                            "model": self.model,
                            "choices": [{
                                "index": 0,
                                "delta": { "content": text },
                                "finish_reason": Value::Null,
                            }]
                        });
                        Some(format!("data: {chunk}\n\n"))
                    }
                    Some("thinking_delta") => {
                        let thinking = delta.get("thinking").and_then(Value::as_str)?;
                        let chunk = json!({
                            "id": self.req_id,
                            "object": "chat.completion.chunk",
                            "model": self.model,
                            "choices": [{
                                "index": 0,
                                "delta": { "reasoning_content": thinking },
                                "finish_reason": Value::Null,
                            }]
                        });
                        Some(format!("data: {chunk}\n\n"))
                    }
                    Some("input_json_delta") => {
                        let partial = delta.get("partial_json").and_then(Value::as_str)?;
                        let idx = self.tool_index.saturating_sub(1);
                        let chunk = json!({
                            "id": self.req_id,
                            "object": "chat.completion.chunk",
                            "model": self.model,
                            "choices": [{
                                "index": 0,
                                "delta": {
                                    "tool_calls": [{
                                        "index": idx,
                                        "function": { "arguments": partial }
                                    }]
                                },
                                "finish_reason": Value::Null,
                            }]
                        });
                        Some(format!("data: {chunk}\n\n"))
                    }
                    _ => None,
                }
            }
            Some("message_delta") => {
                if let Some(out_tok) = val.pointer("/usage/output_tokens").and_then(Value::as_u64) {
                    self.completion_tokens = out_tok;
                }
                if let Some(sr) = val.pointer("/delta/stop_reason").and_then(Value::as_str) {
                    self.stop_reason = Some(sr.to_owned());
                }
                None
            }
            Some("message_stop") => {
                let finish = map_anthropic_stop_reason(self.stop_reason.as_deref());
                let final_chunk = json!({
                    "id": self.req_id,
                    "object": "chat.completion.chunk",
                    "model": self.model,
                    "choices": [{
                        "index": 0,
                        "delta": {},
                        "finish_reason": finish,
                    }],
                    "usage": {
                        "prompt_tokens": self.prompt_tokens,
                        "completion_tokens": self.completion_tokens,
                        "total_tokens": self.prompt_tokens + self.completion_tokens,
                    }
                });
                Some(format!("data: {final_chunk}\n\ndata: [DONE]\n\n"))
            }
            _ => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn anthropic_translation_preserves_tools_reasoning_and_usage() {
        let req = json!({
            "model": "claude-sonnet-4",
            "reasoning_effort": "low",
            "messages": [
                { "role": "system", "content": "Be concise." },
                { "role": "user", "content": [{ "type": "text", "text": "What is the weather?" }] }
            ],
            "tools": [{
                "type": "function",
                "function": {
                    "name": "get_weather",
                    "description": "Lookup weather",
                    "parameters": { "type": "object", "properties": { "city": { "type": "string" } } }
                }
            }]
        });
        let ant = build_anthropic_messages_payload(&req, "claude-sonnet-4", false);
        assert_eq!(ant["tools"][0]["name"], "get_weather");
        assert_eq!(ant["thinking"]["type"], "enabled");
        assert_eq!(ant["system"][0]["text"], "Be concise.");

        let mut tr = AnthropicSseTranslator::new("claude-sonnet-4".to_owned(), "req_1".to_owned());
        assert!(tr.process_line(r#"data: {"type":"message_start","message":{"usage":{"input_tokens":42,"cache_read_input_tokens":10}}}"#).is_none());
        let tc = tr.process_line(r#"data: {"type":"content_block_start","content_block":{"type":"tool_use","id":"tu_1","name":"get_weather"}}"#).unwrap();
        assert!(tc.contains("get_weather"));
        let arg = tr.process_line(r#"data: {"type":"content_block_delta","delta":{"type":"input_json_delta","partial_json":"{\"city\":\"SG\"}"}}"#).unwrap();
        assert!(arg.contains("SG"));
        assert!(tr.process_line(r#"data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":18}}"#).is_none());
        let done = tr.process_line(r#"data: {"type":"message_stop"}"#).unwrap();
        assert!(done.contains("tool_calls"));
        assert!(done.contains("\"total_tokens\":60"));
        assert!(done.contains("data: [DONE]"));
    }
}
