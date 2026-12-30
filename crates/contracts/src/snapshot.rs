use crate::public_payload::{is_lower_hex_len, ContractError};
use hmac::{Hmac, Mac};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use subtle::ConstantTimeEq;

pub const DATA_PLANE_SNAPSHOT_SCHEMA: &str = "supacloud.data-plane-snapshot.v1";

type HmacSha256 = Hmac<Sha256>;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum TenantServingStatus {
    Active,
    Paused,
    MaintenanceQuiesced,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ApiPrincipalRole {
    Anon,
    Authenticated,
    ServiceRole,
}

impl ApiPrincipalRole {
    pub const fn as_claim_str(self) -> &'static str {
        match self {
            Self::Anon => "anon",
            Self::Authenticated => "authenticated",
            Self::ServiceRole => "service_role",
        }
    }
}

/// SHA-256 digest of a project API key (`sb_*` or legacy `anon` / `service_role` JWT)
/// so `supacloud-data-gateway` authenticates directly without calling Management API
/// or storing plaintext keys in the snapshot.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[schemars(deny_unknown_fields)]
pub struct OpaqueKeyDigestEntry {
    pub key_id: String,
    pub digest_sha256: String,
    pub role: ApiPrincipalRole,
    #[serde(default)]
    pub expires_at_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[schemars(deny_unknown_fields)]
pub struct JwksRsaOrEcPublicKey {
    pub kid: String,
    pub kty: String,
    pub alg: String,
    #[serde(default)]
    pub crv: Option<String>,
    #[serde(default)]
    pub x: Option<String>,
    #[serde(default)]
    pub y: Option<String>,
    #[serde(default)]
    pub n: Option<String>,
    #[serde(default)]
    pub e: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[schemars(deny_unknown_fields)]
pub struct TenantDataPlaneProjection {
    pub project_ref: String,
    pub status: TenantServingStatus,
    pub postrust_port: u16,
    pub rate_limit_rps: u32,
    pub storage_max_object_bytes: u64,
    #[serde(default)]
    pub opaque_keys: Vec<OpaqueKeyDigestEntry>,
    #[serde(default)]
    pub jwks_public_keys: Vec<JwksRsaOrEcPublicKey>,
    #[serde(default)]
    pub background_routes: BTreeMap<String, Vec<String>>,
    #[serde(default)]
    pub active_function_release_id: Option<String>,
    #[serde(default)]
    pub active_frontend_release_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ai_gateway_config: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub api_hosts: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[schemars(deny_unknown_fields)]
pub struct DataPlaneSnapshot {
    pub schema: String,
    pub generation: u64,
    pub issued_at: String,
    pub global_maintenance_quiesced: bool,
    pub tenants: BTreeMap<String, TenantDataPlaneProjection>,
    pub signature_hmac_sha256: String,
}

impl DataPlaneSnapshot {
    pub fn unsigned(
        generation: u64,
        issued_at: impl Into<String>,
        global_maintenance_quiesced: bool,
        tenants: BTreeMap<String, TenantDataPlaneProjection>,
    ) -> Self {
        Self {
            schema: DATA_PLANE_SNAPSHOT_SCHEMA.to_owned(),
            generation,
            issued_at: issued_at.into(),
            global_maintenance_quiesced,
            tenants,
            signature_hmac_sha256: "0".repeat(64),
        }
    }

    fn canonical_signing_bytes(&self) -> Result<Vec<u8>, ContractError> {
        let mut unsigned_value = serde_json::to_value(self).map_err(|err| {
            ContractError::Validation(format!("snapshot serialize failed: {err}"))
        })?;
        if let Some(obj) = unsigned_value.as_object_mut() {
            obj.remove("signatureHmacSha256");
        }
        serde_json_canonicalizer::to_vec(&unsigned_value)
            .map_err(|err| ContractError::Validation(format!("snapshot canonical encode: {err}")))
    }

    pub fn sign(&mut self, key: &[u8]) -> Result<String, ContractError> {
        if key.len() < 16 {
            return Err(ContractError::SignatureInvalid(
                "snapshot signing key must be at least 16 bytes".to_owned(),
            ));
        }
        let payload = self.canonical_signing_bytes()?;
        let mut mac = HmacSha256::new_from_slice(key)
            .map_err(|err| ContractError::SignatureInvalid(err.to_string()))?;
        mac.update(&payload);
        let sig = hex::encode(mac.finalize().into_bytes());
        self.signature_hmac_sha256.clone_from(&sig);
        Ok(sig)
    }

    pub fn verify(&self, key: &[u8]) -> Result<(), ContractError> {
        if self.schema != DATA_PLANE_SNAPSHOT_SCHEMA {
            return Err(ContractError::Validation(
                "data-plane snapshot schema mismatch".to_owned(),
            ));
        }
        if key.len() < 16 {
            return Err(ContractError::SignatureInvalid(
                "snapshot verification key must be at least 16 bytes".to_owned(),
            ));
        }
        if !is_lower_hex_len(&self.signature_hmac_sha256, 64) {
            return Err(ContractError::SignatureInvalid(
                "signatureHmacSha256 is malformed".to_owned(),
            ));
        }
        let expected_bytes = hex::decode(&self.signature_hmac_sha256)
            .map_err(|err| ContractError::SignatureInvalid(err.to_string()))?;
        let payload = self.canonical_signing_bytes()?;
        let mut mac = HmacSha256::new_from_slice(key)
            .map_err(|err| ContractError::SignatureInvalid(err.to_string()))?;
        mac.update(&payload);
        let actual_bytes = mac.finalize().into_bytes();
        if actual_bytes.as_slice().ct_eq(&expected_bytes).into() {
            Ok(())
        } else {
            Err(ContractError::SignatureInvalid(
                "HMAC-SHA256 mismatch".to_owned(),
            ))
        }
    }
}

pub fn hash_opaque_api_key(raw_key: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(raw_key.as_bytes());
    hex::encode(hasher.finalize())
}

pub fn match_background_route(patterns: &[String], request_path: &str) -> bool {
    if !request_path.starts_with('/') || patterns.is_empty() {
        return false;
    }
    let mut builder = globset::GlobSetBuilder::new();
    for pattern in patterns {
        if let Some(prefix) = pattern.strip_suffix("/*") {
            if let Ok(exact) = globset::GlobBuilder::new(prefix)
                .literal_separator(true)
                .build()
            {
                builder.add(exact);
            }
            let deep = format!("{prefix}/**");
            if let Ok(glob) = globset::GlobBuilder::new(&deep)
                .literal_separator(true)
                .build()
            {
                builder.add(glob);
            }
        } else if let Ok(glob) = globset::GlobBuilder::new(pattern)
            .literal_separator(true)
            .build()
        {
            builder.add(glob);
        }
    }
    builder
        .build()
        .map(|set| set.is_match(request_path))
        .unwrap_or(false)
}
