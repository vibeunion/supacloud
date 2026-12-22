//! Verifies that Rust hook/usage types serialize to the single canonical JSON
//! Schema shared with `@supacloud/host` (`packages/host/src/ai-gateway-hooks.ts`).

use serde_json::{json, Value};
use supacloud_ai_gateway::{
    AiPostResponseHookInput, AiPreRequestDecision, AiPreRequestHookInput, AiShadowReport,
    AiUsageEvent,
};

fn matches_type(value: &Value, ty: &str) -> bool {
    match ty {
        "object" => value.is_object(),
        "array" => value.is_array(),
        "string" => value.is_string(),
        "boolean" => value.is_boolean(),
        "integer" => value.is_i64() || value.is_u64(),
        "number" => value.is_number(),
        "null" => value.is_null(),
        _ => false,
    }
}

fn validate(value: &Value, schema: &Value, root: &Value) -> Result<(), String> {
    if let Some(reference) = schema.get("$ref").and_then(Value::as_str) {
        let name = reference
            .strip_prefix("#/$defs/")
            .ok_or_else(|| format!("unsupported $ref {reference}"))?;
        let target = root
            .get("$defs")
            .and_then(|defs| defs.get(name))
            .ok_or_else(|| format!("missing $defs target {name}"))?;
        return validate(value, target, root);
    }

    if let Some(variants) = schema.get("oneOf").and_then(Value::as_array) {
        let matches = variants
            .iter()
            .filter(|variant| validate(value, variant, root).is_ok())
            .count();
        return if matches == 1 {
            Ok(())
        } else {
            Err(format!("expected exactly one oneOf match, got {matches}"))
        };
    }

    if let Some(expected) = schema.get("const") {
        if value != expected {
            return Err(format!("expected const {expected}, got {value}"));
        }
    }

    if let Some(expected_type) = schema.get("type") {
        let matched = match expected_type {
            Value::String(ty) => matches_type(value, ty),
            Value::Array(types) => types
                .iter()
                .filter_map(Value::as_str)
                .any(|ty| matches_type(value, ty)),
            _ => false,
        };
        if !matched {
            return Err(format!(
                "type mismatch for {value}: expected {expected_type}"
            ));
        }
    }

    if let Some(object) = value.as_object() {
        let properties = schema.get("properties").and_then(Value::as_object);
        if let Some(required) = schema.get("required").and_then(Value::as_array) {
            for key in required.iter().filter_map(Value::as_str) {
                if !object.contains_key(key) {
                    return Err(format!("missing required property {key}"));
                }
            }
        }
        if schema.get("additionalProperties") == Some(&Value::Bool(false)) {
            if let Some(properties) = properties {
                for key in object.keys() {
                    if !properties.contains_key(key) {
                        return Err(format!("unexpected additional property {key}"));
                    }
                }
            }
        }
        if let (Some(properties), Some(object)) = (properties, value.as_object()) {
            for (key, property_schema) in properties {
                if let Some(property_value) = object.get(key) {
                    validate(property_value, property_schema, root)
                        .map_err(|err| format!("{key}: {err}"))?;
                }
            }
        }
    }

    if let (Some(items), Some(array)) = (schema.get("items"), value.as_array()) {
        for (index, item) in array.iter().enumerate() {
            validate(item, items, root).map_err(|err| format!("[{index}]: {err}"))?;
        }
    }

    Ok(())
}

fn assert_conforms(schema: &Value, def_name: &str, value: &Value) {
    let def_schema = schema
        .get("$defs")
        .and_then(|defs| defs.get(def_name))
        .unwrap_or_else(|| panic!("schema missing $defs.{def_name}"));
    validate(value, def_schema, schema)
        .unwrap_or_else(|err| panic!("{def_name} sample violates schema: {err}\n{value}"));
}

#[test]
fn canonical_hook_schema_covers_all_contracts() {
    let schema: Value =
        serde_json::from_str(include_str!("../schema/ai-gateway-hooks.schema.json"))
            .expect("valid schema JSON");
    let mut names: Vec<&str> = schema["$defs"]
        .as_object()
        .expect("$defs object")
        .keys()
        .map(String::as_str)
        .collect();
    names.sort_unstable();
    assert_eq!(
        names,
        vec![
            "AiPostResponseHookInput",
            "AiPreRequestDecision",
            "AiPreRequestHookInput",
            "AiShadowReport",
            "AiUsageEvent",
        ]
    );
}

#[test]
fn rust_hook_and_usage_payloads_conform_to_canonical_json_schema() {
    let schema: Value =
        serde_json::from_str(include_str!("../schema/ai-gateway-hooks.schema.json"))
            .expect("valid schema JSON");

    let pre = serde_json::to_value(AiPreRequestHookInput {
        request_id: "req_1".to_owned(),
        project_ref: "proj_1".to_owned(),
        virtual_key_id: Some("vk_1".to_owned()),
        endpoint: "chat/completions".to_owned(),
        model: "gpt-4o-mini".to_owned(),
        stream: true,
        payload: json!({ "model": "gpt-4o-mini" }),
    })
    .expect("serialize pre-request input");
    assert_conforms(&schema, "AiPreRequestHookInput", &pre);

    let allow = serde_json::to_value(AiPreRequestDecision::Allow).expect("serialize allow");
    assert_conforms(&schema, "AiPreRequestDecision", &allow);

    let deny = serde_json::to_value(AiPreRequestDecision::Deny {
        status: 403,
        code: "MODEL_POLICY_BLOCKED".to_owned(),
        message: "blocked".to_owned(),
    })
    .expect("serialize deny");
    assert_conforms(&schema, "AiPreRequestDecision", &deny);

    let mutate = serde_json::to_value(AiPreRequestDecision::Mutate {
        payload: Some(json!({ "temperature": 0.2 })),
        override_model: Some("gpt-4o-mini".to_owned()),
        override_upstream_id: None,
    })
    .expect("serialize mutate");
    assert!(mutate.get("overrideUpstreamId").is_none());
    assert_conforms(&schema, "AiPreRequestDecision", &mutate);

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
        response_preview: Some("{\"ok\":true}".to_owned()),
    })
    .expect("serialize post-response input");
    assert_conforms(&schema, "AiPostResponseHookInput", &post);

    let usage = serde_json::to_value(AiUsageEvent {
        request_id: "req_1".to_owned(),
        project_ref: "proj_1".to_owned(),
        virtual_key_id: Some("vk_1".to_owned()),
        provider_id: "openai".to_owned(),
        provider_kind: "openai".to_owned(),
        endpoint: "chat/completions".to_owned(),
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
    .expect("serialize usage event");
    assert_conforms(&schema, "AiUsageEvent", &usage);

    let usage_minimal = serde_json::to_value(AiUsageEvent {
        request_id: "req_2".to_owned(),
        project_ref: "proj_1".to_owned(),
        virtual_key_id: None,
        provider_id: "openai".to_owned(),
        provider_kind: "openai".to_owned(),
        endpoint: "embeddings".to_owned(),
        model: "text-embedding-3-small".to_owned(),
        prompt_tokens: 4,
        completion_tokens: 0,
        cached_tokens: 0,
        total_tokens: 4,
        ttft_ms: None,
        duration_ms: 8,
        status: 200,
        stream: false,
        aborted: false,
        shadow: true,
        timestamp_ms: 1_700_000_000_001,
    })
    .expect("serialize minimal usage event");
    assert_conforms(&schema, "AiUsageEvent", &usage_minimal);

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
    .expect("serialize shadow report");
    assert_conforms(&schema, "AiShadowReport", &shadow);

    let shadow_with_error = serde_json::to_value(AiShadowReport {
        request_id: "req_1".to_owned(),
        project_ref: "proj_1".to_owned(),
        primary_upstream_id: "u1".to_owned(),
        shadow_upstream_id: "u2".to_owned(),
        model: "gpt-4o-mini".to_owned(),
        primary_status: 200,
        shadow_status: 502,
        primary_latency_ms: 40,
        shadow_latency_ms: 55,
        error: Some("upstream timeout".to_owned()),
    })
    .expect("serialize shadow report with error");
    assert_conforms(&schema, "AiShadowReport", &shadow_with_error);
}
