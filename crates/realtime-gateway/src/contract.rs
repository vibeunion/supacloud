//! JSON Schema for the Realtime control payloads Management API already sends.
//!
//! `TenantConfig` is the flat body `GET /api/tenants/:id` returns and
//! `POST /api/tenants` accepts. `TenantRegistrationEnvelope` is the
//! `{ tenant: { extensions: [...] } }` body `buildRealtimeTenantPayload` sends.
//! The server still parses that body with `TenantConfig::from_registration`;
//! these structs describe the same JSON for schemars and are checked against
//! that parser in the tests below. Replacing the parser with this type would
//! change empty-string and non-positive handling, so the handler stays as it is.
//!
//! `db_port` and the poll counters are a string-or-number union because the
//! Management API sends `db_port` as a string and the parser accepts both.

use crate::tenant::{JsonWebKeySetDocument, TenantConfig};
use jsonwebtoken::jwk::JwkSet;
use schemars::{schema_for, JsonSchema};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::fs;
use std::path::PathBuf;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(untagged)]
#[schemars(inline)]
pub(crate) enum WireInt {
    Number(i64),
    Text(String),
}

/// CDC settings block inside a `postgres_cdc_rls` extension.
///
/// `subcriber_pool_size` keeps the spelling the Management API already sends.
/// Fields the Rust gateway does not copy into `TenantConfig` stay here so the
/// Elixir rollback payload remains part of the same contract.
#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
#[schemars(deny_unknown_fields)]
pub(crate) struct PostgresCdcSettings {
    #[serde(default)]
    pub ssl_enforced: Option<bool>,
    #[serde(default)]
    pub region: Option<String>,
    #[serde(default)]
    pub poll_interval_ms: Option<WireInt>,
    #[serde(default)]
    pub poll_max_changes: Option<WireInt>,
    #[serde(default)]
    pub poll_max_record_bytes: Option<WireInt>,
    #[serde(default)]
    pub publication: Option<String>,
    #[serde(default)]
    pub db_pool: Option<WireInt>,
    #[serde(default)]
    pub subcriber_pool_size: Option<WireInt>,
    #[serde(default)]
    pub subs_pool_size: Option<WireInt>,
    #[serde(default)]
    pub db_host: Option<String>,
    #[serde(default)]
    pub db_port: Option<WireInt>,
    #[serde(default)]
    pub db_name: Option<String>,
    #[serde(default)]
    pub db_user: Option<String>,
    #[serde(default)]
    pub db_password: Option<String>,
    #[serde(default)]
    pub slot_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
#[schemars(deny_unknown_fields)]
pub(crate) struct TenantRegistrationExtension {
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default)]
    pub settings: PostgresCdcSettings,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
#[schemars(deny_unknown_fields)]
pub(crate) struct TenantRegistrationBody {
    #[serde(default)]
    pub external_id: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
    pub jwt_secret: String,
    #[serde(default)]
    #[schemars(with = "Option<JsonWebKeySetDocument>")]
    pub jwt_jwks: Option<JwkSet>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub publishable_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub secret_key_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous_secret_key_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub anon_key_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub service_role_key_hash: Option<String>,
    #[serde(default)]
    pub legacy_api_keys_enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub domains: Vec<String>,
    #[serde(default)]
    pub extensions: Vec<TenantRegistrationExtension>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
#[schemars(deny_unknown_fields)]
pub(crate) struct TenantRegistrationEnvelope {
    pub tenant: TenantRegistrationBody,
}

pub(crate) fn wire_schema_document() -> Value {
    let mut contracts = Map::new();
    insert::<TenantConfig>(&mut contracts, "TenantConfig");
    insert::<TenantRegistrationEnvelope>(&mut contracts, "TenantRegistrationEnvelope");
    insert::<TenantRegistrationBody>(&mut contracts, "TenantRegistrationBody");
    insert::<TenantRegistrationExtension>(&mut contracts, "TenantRegistrationExtension");
    insert::<PostgresCdcSettings>(&mut contracts, "PostgresCdcSettings");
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
        "Realtime control schema drifted from {}. Regenerate with SUPACLOUD_UPDATE_RUST_CONTRACTS=1 cargo test --lib wire_schema -- --exact, then bun packages/management-api/scripts/rust-gateway-typebox.ts --write",
        path.display()
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn contract<'a>(schema: &'a Value, name: &str) -> &'a Value {
        &schema["contracts"][name]
    }

    #[test]
    fn wire_schema_respects_serde_and_matches_snapshot() {
        let schema = wire_schema_document();

        let tenant = contract(&schema, "TenantConfig");
        assert_eq!(
            tenant["properties"]["db_host"]["default"],
            json!("127.0.0.1")
        );
        assert_eq!(tenant["properties"]["db_port"]["default"], json!(5432));
        assert_eq!(tenant["additionalProperties"], json!(false));
        let required = tenant["required"]
            .as_array()
            .expect("id and jwt_secret are required");
        assert!(required.iter().any(|item| item == "id"));
        assert!(required.iter().any(|item| item == "jwt_secret"));
        assert!(!required.iter().any(|item| item == "db_host"));
        assert!(tenant["properties"].get("jwt_jwks").is_some());

        let extension = contract(&schema, "TenantRegistrationExtension");
        assert!(
            extension["properties"].get("type").is_some(),
            "serde rename type"
        );
        assert!(extension["properties"].get("kind").is_none());
        assert!(extension["required"]
            .as_array()
            .expect("type is required")
            .iter()
            .any(|item| item == "type"));

        let settings = contract(&schema, "PostgresCdcSettings");
        assert_eq!(settings["additionalProperties"], json!(false));
        let port = serde_json::to_string(&settings["properties"]["db_port"]).unwrap();
        assert!(
            port.contains("string") && port.contains("integer"),
            "{port}"
        );
        let settings_required = settings["required"].as_array();
        assert!(settings_required
            .map(|items| items.is_empty())
            .unwrap_or(true));
        assert!(settings["properties"].get("subcriber_pool_size").is_some());

        ensure_schema_snapshot(&schema);
    }

    #[test]
    fn registration_contract_matches_the_parser() {
        let payload = json!({
            "tenant": {
                "external_id": "proj_demo",
                "name": "Project proj_demo",
                "jwt_secret": "tenant_secret",
                "jwt_jwks": null,
                "extensions": [{
                    "type": "postgres_cdc_rls",
                    "settings": {
                        "ssl_enforced": false,
                        "region": "us-east-1",
                        "poll_interval_ms": 250,
                        "poll_max_changes": "400",
                        "poll_max_record_bytes": 2048,
                        "publication": "custom_pub",
                        "db_pool": 1,
                        "subcriber_pool_size": 1,
                        "subs_pool_size": 1,
                        "db_host": "10.0.0.5",
                        "db_port": "5433",
                        "db_name": "db_proj_demo",
                        "db_user": "supabase_admin",
                        "db_password": "secret",
                        "slot_name": "supabase_realtime_proj_demo"
                    }
                }]
            }
        });

        let parsed = TenantConfig::from_registration(payload.clone()).unwrap();
        let envelope: TenantRegistrationEnvelope = serde_json::from_value(payload).unwrap();
        let settings = &envelope.tenant.extensions[0].settings;
        assert_eq!(parsed.id, "proj_demo");
        assert_eq!(parsed.external_id.as_deref(), Some("proj_demo"));
        assert_eq!(parsed.jwt_secret, envelope.tenant.jwt_secret);
        assert!(parsed.jwt_jwks.is_none());
        assert!(envelope.tenant.jwt_jwks.is_none());
        assert_eq!(parsed.db_host, "10.0.0.5");
        assert_eq!(settings.db_host.as_deref(), Some("10.0.0.5"));
        assert_eq!(parsed.db_port, 5433);
        assert_eq!(settings.db_port, Some(WireInt::Text("5433".into())));
        assert_eq!(parsed.db_name, "db_proj_demo");
        assert_eq!(parsed.db_user, "supabase_admin");
        assert_eq!(parsed.db_password, "secret");
        assert_eq!(
            parsed.slot_name.as_deref(),
            Some("supabase_realtime_proj_demo")
        );
        assert_eq!(parsed.publication, "custom_pub");
        assert_eq!(parsed.poll_interval_ms, 250);
        assert_eq!(settings.poll_interval_ms, Some(WireInt::Number(250)));
        assert_eq!(parsed.poll_max_changes, 400);
        assert_eq!(settings.poll_max_changes, Some(WireInt::Text("400".into())));
        assert_eq!(parsed.poll_max_record_bytes, 2048);
        assert_eq!(envelope.tenant.extensions[0].kind, "postgres_cdc_rls");

        let numeric = json!({
            "tenant": {
                "external_id": "proj_n",
                "jwt_secret": "s",
                "extensions": [{
                    "type": "postgres_cdc_rls",
                    "settings": { "db_port": 5434, "db_name": "db_n" }
                }]
            }
        });
        let parsed_number = TenantConfig::from_registration(numeric.clone()).unwrap();
        let numeric_envelope: TenantRegistrationEnvelope = serde_json::from_value(numeric).unwrap();
        assert_eq!(parsed_number.db_port, 5434);
        assert_eq!(
            numeric_envelope.tenant.extensions[0].settings.db_port,
            Some(WireInt::Number(5434))
        );
        assert_eq!(parsed_number.db_host, "127.0.0.1");
    }
}
