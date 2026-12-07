//! JSON Schema for the JIT control HTTP bodies.
//!
//! Rust structs are the source of truth. `schemars` reads `#[serde(rename_all)]`,
//! `#[serde(tag)]` and `#[serde(default)]` and emits JSON Schema; Management API
//! generates TypeBox from `contracts/wire.schema.json`. The snapshot test fails
//! when those drift.
//!
//! `#[schemars(deny_unknown_fields)]` closes the exported schema. It does not
//! change serde, so a request with an unknown field is still accepted.

use crate::gateway::{
    BindingInfo, CreateBindingRequest, CreateBindingResult, DeleteBindingResult, GetBindingResult,
    ListBindingsResponse,
};
use crate::policy::AllowedNetworksInput;
use schemars::{schema_for, JsonSchema};
use serde_json::{Map, Value};
use std::fs;
use std::path::PathBuf;

pub(crate) fn wire_schema_document() -> Value {
    let mut contracts = Map::new();
    insert::<AllowedNetworksInput>(&mut contracts, "AllowedNetworksInput");
    insert::<CreateBindingRequest>(&mut contracts, "CreateBindingRequest");
    insert::<BindingInfo>(&mut contracts, "BindingInfo");
    insert::<CreateBindingResult>(&mut contracts, "CreateBindingResult");
    insert::<GetBindingResult>(&mut contracts, "GetBindingResult");
    insert::<DeleteBindingResult>(&mut contracts, "DeleteBindingResult");
    insert::<ListBindingsResponse>(&mut contracts, "ListBindingsResponse");
    serde_json::json!({
        "generator": "schemars",
        "schemaVersion": 1,
        "contracts": Value::Object(contracts),
    })
}

fn insert<T: JsonSchema>(contracts: &mut Map<String, Value>, name: &str) {
    let schema = schema_for!(T);
    contracts.insert(
        name.to_owned(),
        serde_json::to_value(schema).expect("wire schema should serialize"),
    );
}

fn snapshot_path() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("contracts/wire.schema.json")
}

fn ensure_schema_snapshot(actual: &Value) {
    let path = snapshot_path();
    if std::env::var("SUPACLOUD_UPDATE_RUST_CONTRACTS")
        .ok()
        .as_deref()
        == Some("1")
    {
        fs::create_dir_all(path.parent().expect("contracts directory")).expect("create contracts");
        let body = serde_json::to_string_pretty(actual).expect("pretty schema");
        fs::write(&path, body + "\n").expect("write schema snapshot");
        return;
    }
    let committed = fs::read_to_string(&path).unwrap_or_else(|error| {
        panic!(
            "missing {} ({error}). Regenerate with SUPACLOUD_UPDATE_RUST_CONTRACTS=1 cargo test --lib wire_schema -- --exact",
            path.display()
        )
    });
    let parsed: Value = serde_json::from_str(&committed).expect("schema snapshot should be JSON");
    assert_eq!(
        parsed, *actual,
        "JIT control schema drifted from {}. Regenerate with SUPACLOUD_UPDATE_RUST_CONTRACTS=1 cargo test --lib wire_schema -- --exact, then bun packages/management-api/scripts/rust-gateway-typebox.ts --write",
        path.display()
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gateway::{
        CreateBindingRequest, CreateBindingResult, DeleteBindingResult, DeleteBindingStatus,
        GetBindingResult, ListBindingsResponse,
    };
    use serde_json::json;

    fn contract<'a>(schema: &'a Value, name: &str) -> &'a Value {
        &schema["contracts"][name]
    }

    fn resolve<'a>(schema: &'a Value, node: &'a Value) -> &'a Value {
        let Some(reference) = node.get("$ref").and_then(Value::as_str) else {
            return node;
        };
        let name = reference
            .rsplit('/')
            .next()
            .unwrap_or_else(|| panic!("bad $ref {reference}"));
        schema["$defs"].get(name).unwrap_or_else(|| {
            panic!(
                "missing $defs/{name} in {}",
                serde_json::to_string(schema).unwrap()
            )
        })
    }

    fn variant_tags(schema: &Value) -> Vec<String> {
        let variants = schema["oneOf"].as_array().unwrap_or_else(|| {
            panic!(
                "expected an internally tagged oneOf, got {}",
                serde_json::to_string_pretty(schema).unwrap()
            )
        });
        variants
            .iter()
            .map(|variant| {
                let status = &variant["properties"]["status"];
                status["const"]
                    .as_str()
                    .or_else(|| status["enum"][0].as_str())
                    .unwrap_or_else(|| panic!("status tag missing from {status}"))
                    .to_owned()
            })
            .collect()
    }

    #[test]
    fn wire_schema_respects_serde_and_matches_snapshot() {
        let schema = wire_schema_document();

        let networks = contract(&schema, "AllowedNetworksInput");
        assert_eq!(networks["properties"]["ipv4"]["default"], json!([]));
        assert_eq!(networks["properties"]["ipv6"]["default"], json!([]));
        assert!(
            networks["required"].as_array().is_none()
                || networks["required"].as_array().unwrap().is_empty()
        );
        assert_eq!(networks["additionalProperties"], json!(false));

        let request = contract(&schema, "CreateBindingRequest");
        for field in ["credential_id", "port", "expires_at_ms", "allowed_networks"] {
            assert!(request["properties"].get(field).is_some(), "{field}");
            assert!(
                request["required"]
                    .as_array()
                    .expect("request fields are required")
                    .iter()
                    .any(|item| item == field),
                "{field} should be required"
            );
        }

        let mut get_tags = variant_tags(contract(&schema, "GetBindingResult"));
        get_tags.sort();
        assert_eq!(get_tags, vec!["not_found".to_owned(), "ok".to_owned()]);
        let rendered = serde_json::to_string(contract(&schema, "GetBindingResult")).unwrap();
        assert!(
            !rendered.contains("NotFound"),
            "rename_all should snake_case the tag"
        );

        let mut create_tags = variant_tags(contract(&schema, "CreateBindingResult"));
        create_tags.sort();
        assert_eq!(create_tags, vec!["error".to_owned(), "ok".to_owned()]);

        let delete = contract(&schema, "DeleteBindingResult");
        let status =
            serde_json::to_string(resolve(delete, &delete["properties"]["status"])).unwrap();
        assert!(status.contains("\"ok\""), "{status}");
        assert!(!status.contains("\"Ok\""), "{status}");

        ensure_schema_snapshot(&schema);
    }

    #[test]
    fn control_responses_keep_the_existing_json() {
        assert_eq!(
            serde_json::to_value(CreateBindingResult::Ok {
                credential_id: "cred".into(),
                bound_port: 5432,
            })
            .unwrap(),
            json!({"status": "ok", "credential_id": "cred", "bound_port": 5432})
        );
        assert_eq!(
            serde_json::to_value(CreateBindingResult::Error {
                message: "unauthorized".into(),
            })
            .unwrap(),
            json!({"status": "error", "message": "unauthorized"})
        );
        assert_eq!(
            serde_json::to_value(GetBindingResult::NotFound {
                message: "Binding not found".into(),
            })
            .unwrap(),
            json!({"status": "not_found", "message": "Binding not found"})
        );
        assert_eq!(
            serde_json::to_value(DeleteBindingResult {
                status: DeleteBindingStatus::Ok,
                released: true,
                credential_id: "cred".into(),
            })
            .unwrap(),
            json!({"status": "ok", "released": true, "credential_id": "cred"})
        );
        assert_eq!(
            serde_json::to_value(ListBindingsResponse {
                bindings: vec![BindingInfo {
                    credential_id: "cred".into(),
                    port: 1,
                    expires_at_ms: 2,
                }],
            })
            .unwrap(),
            json!({"bindings": [{"credential_id": "cred", "port": 1, "expires_at_ms": 2}]})
        );
    }

    #[test]
    fn binding_request_still_defaults_networks_and_ignores_unknown_fields() {
        let parsed: CreateBindingRequest = serde_json::from_value(json!({
            "credential_id": "cred",
            "port": 0,
            "expires_at_ms": 5,
            "allowed_networks": {},
            "unexpected": true
        }))
        .unwrap();
        assert!(parsed.allowed_networks.ipv4.is_empty());
        assert!(parsed.allowed_networks.ipv6.is_empty());
    }
}
