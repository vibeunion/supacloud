//! Cross-layer runtime and data-plane contracts shared by `control-bff`,
//! `opsd`, `pingap-edge`, `data-gateway`, `standalone`, and
//! `packages/delivery`.
//!
//! These contracts keep stringly-typed identifiers and Edge Function auth
//! policy decisions in one place so Rust services and TypeScript delivery
//! code do not drift.

use std::fmt;
use std::str::FromStr;

use schemars::{schema_for, JsonSchema};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::public_payload::ContractError;
use crate::snapshot::ApiPrincipalRole;

pub const MANAGED_APPLICATION_UPSTREAM_PREFIX: &str = "application:";
pub const MANAGED_APPLICATION_UPSTREAM_PATTERN: &str =
    r"^application:[A-Za-z0-9_-]{1,64}:[A-Za-z0-9_-]{1,64}:[A-Za-z0-9_-]{1,63}$";
pub const MANAGED_APPLICATION_UPSTREAM_EXAMPLE: &str = "application:fa:production:api";
pub const MAX_APPLICATION_ID_LEN: usize = 64;
pub const MAX_ENVIRONMENT_ID_LEN: usize = 64;
pub const MAX_APPLICATION_TARGET_LEN: usize = 63;

pub const FUNCTION_AUTH_POLICY_SCHEMA: &str = "supacloud.function-auth-policy.v1";
pub const FUNCTION_AUTH_UNAUTHORIZED_STATUS: u16 = 401;
pub const FUNCTION_AUTH_UNAUTHORIZED_ERROR: &str = "UNAUTHORIZED";
pub const FUNCTION_AUTH_UNAUTHORIZED_MESSAGE: &str = "Missing or invalid JWT";

pub const RUNTIME_CONTRACTS_SCHEMA_VERSION: u32 = 1;

fn is_valid_upstream_segment(segment: &str, max_len: usize) -> bool {
    !segment.is_empty()
        && segment.len() <= max_len
        && segment
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

/// Strongly typed form of the dynamic managed upstream identifier
/// `application:<application_id>:<environment_id>:<target>`.
///
/// Segments accept ASCII letters, digits, `-`, and `_`; empty segments,
/// additional `:` separators, path traversal sequences, and over-long segments
/// are rejected.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[schemars(deny_unknown_fields)]
pub struct ManagedApplicationUpstreamRef {
    pub application_id: String,
    pub environment_id: String,
    pub target: String,
}

impl ManagedApplicationUpstreamRef {
    pub fn parse(raw: &str) -> Result<Self, ContractError> {
        let trimmed = raw.trim();
        let Some(rest) = trimmed.strip_prefix(MANAGED_APPLICATION_UPSTREAM_PREFIX) else {
            return Err(ContractError::Validation(format!(
                "managed upstream must match application:<application_id>:<environment_id>:<target>, got '{raw}'"
            )));
        };
        let parts: Vec<&str> = rest.split(':').collect();
        if parts.len() != 3 {
            return Err(ContractError::Validation(format!(
                "managed upstream must match application:<application_id>:<environment_id>:<target>, got '{raw}'"
            )));
        }
        let parsed = Self {
            application_id: parts[0].to_owned(),
            environment_id: parts[1].to_owned(),
            target: parts[2].to_owned(),
        };
        parsed.validate()?;
        Ok(parsed)
    }

    pub fn validate(&self) -> Result<(), ContractError> {
        if !is_valid_upstream_segment(&self.application_id, MAX_APPLICATION_ID_LEN) {
            return Err(ContractError::Validation(format!(
                "managed upstream application_id '{}' must be 1..={MAX_APPLICATION_ID_LEN} chars of [A-Za-z0-9_-]",
                self.application_id
            )));
        }
        if !is_valid_upstream_segment(&self.environment_id, MAX_ENVIRONMENT_ID_LEN) {
            return Err(ContractError::Validation(format!(
                "managed upstream environment_id '{}' must be 1..={MAX_ENVIRONMENT_ID_LEN} chars of [A-Za-z0-9_-]",
                self.environment_id
            )));
        }
        if !is_valid_upstream_segment(&self.target, MAX_APPLICATION_TARGET_LEN) {
            return Err(ContractError::Validation(format!(
                "managed upstream target '{}' must be 1..={MAX_APPLICATION_TARGET_LEN} chars of [A-Za-z0-9_-]",
                self.target
            )));
        }
        Ok(())
    }

    /// Formats the canonical wire identifier.
    pub fn to_wire(&self) -> String {
        format!(
            "{}{}:{}:{}",
            MANAGED_APPLICATION_UPSTREAM_PREFIX,
            self.application_id,
            self.environment_id,
            self.target
        )
    }
}

impl fmt::Display for ManagedApplicationUpstreamRef {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "{}{}:{}:{}",
            MANAGED_APPLICATION_UPSTREAM_PREFIX,
            self.application_id,
            self.environment_id,
            self.target
        )
    }
}

impl FromStr for ManagedApplicationUpstreamRef {
    type Err = ContractError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        Self::parse(s)
    }
}

impl TryFrom<&str> for ManagedApplicationUpstreamRef {
    type Error = ContractError;

    fn try_from(value: &str) -> Result<Self, Self::Error> {
        Self::parse(value)
    }
}

fn default_verify_jwt() -> bool {
    true
}

/// Shared Edge Function auth policy.
///
/// `verify_jwt` defaults to `true` (fail closed). `allow_third_party_jwt`
/// defaults to `false` and only controls whether credentials verified through
/// the third-party JWT policy are trusted.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[schemars(deny_unknown_fields)]
pub struct FunctionAuthPolicyContract {
    #[serde(default = "default_verify_jwt")]
    pub verify_jwt: bool,
    #[serde(default)]
    pub allow_third_party_jwt: bool,
}

impl Default for FunctionAuthPolicyContract {
    fn default() -> Self {
        Self {
            verify_jwt: true,
            allow_third_party_jwt: false,
        }
    }
}

impl FunctionAuthPolicyContract {
    pub fn new(verify_jwt: bool, allow_third_party_jwt: bool) -> Self {
        Self {
            verify_jwt,
            allow_third_party_jwt,
        }
    }

    /// Evaluates a credential verification outcome against this policy.
    ///
    /// - `verify_jwt = true`: missing, invalid, or disallowed third-party
    ///   credentials are rejected with the standard 401 contract.
    /// - `verify_jwt = false`: an already verified local principal keeps its
    ///   role; missing/invalid credentials degrade to `anon` instead of
    ///   rejecting the request. Third-party outcomes are only honoured when
    ///   `allow_third_party_jwt` is enabled, otherwise they degrade to `anon`.
    pub fn decide(&self, outcome: &FunctionCredentialOutcome) -> FunctionAuthDecision {
        match outcome {
            FunctionCredentialOutcome::Missing | FunctionCredentialOutcome::Invalid => {
                if self.verify_jwt {
                    FunctionAuthDecision::rejected()
                } else {
                    FunctionAuthDecision::allowed(ApiPrincipalRole::Anon)
                }
            }
            FunctionCredentialOutcome::Verified { role } => FunctionAuthDecision::allowed(*role),
            FunctionCredentialOutcome::VerifiedThirdParty { role } => {
                if self.allow_third_party_jwt {
                    FunctionAuthDecision::allowed(*role)
                } else if self.verify_jwt {
                    FunctionAuthDecision::rejected()
                } else {
                    FunctionAuthDecision::allowed(ApiPrincipalRole::Anon)
                }
            }
        }
    }
}

/// Credential verification outcome supplied to [`FunctionAuthPolicyContract::decide`].
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(tag = "outcome", rename_all = "snake_case", deny_unknown_fields)]
#[schemars(deny_unknown_fields)]
pub enum FunctionCredentialOutcome {
    Missing,
    Verified { role: ApiPrincipalRole },
    VerifiedThirdParty { role: ApiPrincipalRole },
    Invalid,
}

/// Standard 401 response contract emitted when function auth rejects a request.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[schemars(deny_unknown_fields)]
pub struct FunctionAuthRejectionContract {
    pub status: u16,
    pub error: String,
    pub message: String,
}

/// Result of evaluating a function auth policy.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[schemars(deny_unknown_fields)]
pub struct FunctionAuthDecision {
    pub allowed: bool,
    pub principal_role: ApiPrincipalRole,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rejection: Option<FunctionAuthRejectionContract>,
}

impl FunctionAuthDecision {
    pub fn allowed(principal_role: ApiPrincipalRole) -> Self {
        Self {
            allowed: true,
            principal_role,
            rejection: None,
        }
    }

    pub fn rejected() -> Self {
        Self {
            allowed: false,
            principal_role: ApiPrincipalRole::Anon,
            rejection: Some(FunctionAuthRejectionContract {
                status: FUNCTION_AUTH_UNAUTHORIZED_STATUS,
                error: FUNCTION_AUTH_UNAUTHORIZED_ERROR.to_owned(),
                message: FUNCTION_AUTH_UNAUTHORIZED_MESSAGE.to_owned(),
            }),
        }
    }
}

/// Emits the JSON Schema bundle for runtime contracts shared across layers.
pub fn emit_runtime_contracts_json_schema() -> Value {
    let mut contracts = Map::new();
    insert_contract::<ManagedApplicationUpstreamRef>(
        &mut contracts,
        "ManagedApplicationUpstreamRef",
    );
    insert_contract::<FunctionAuthPolicyContract>(&mut contracts, "FunctionAuthPolicyContract");
    insert_contract::<FunctionCredentialOutcome>(&mut contracts, "FunctionCredentialOutcome");
    insert_contract::<FunctionAuthDecision>(&mut contracts, "FunctionAuthDecision");
    insert_contract::<FunctionAuthRejectionContract>(
        &mut contracts,
        "FunctionAuthRejectionContract",
    );
    serde_json::json!({
        "generator": "schemars",
        "schemaVersion": RUNTIME_CONTRACTS_SCHEMA_VERSION,
        "contracts": Value::Object(contracts),
        "managedApplicationUpstream": {
            "prefix": MANAGED_APPLICATION_UPSTREAM_PREFIX,
            "pattern": MANAGED_APPLICATION_UPSTREAM_PATTERN,
            "example": MANAGED_APPLICATION_UPSTREAM_EXAMPLE,
            "maxSegmentLengths": {
                "applicationId": MAX_APPLICATION_ID_LEN,
                "environmentId": MAX_ENVIRONMENT_ID_LEN,
                "target": MAX_APPLICATION_TARGET_LEN,
            },
        },
    })
}

fn insert_contract<T: JsonSchema>(contracts: &mut Map<String, Value>, name: &str) {
    let schema = schema_for!(T);
    contracts.insert(
        name.to_owned(),
        serde_json::to_value(schema).expect("runtime contract schema should serialize"),
    );
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProjectReleaseMemberMeta {
    pub slug: String,
    pub absent: bool,
    pub verify_jwt: Option<bool>,
    pub version: Option<String>,
    pub background_routes: Vec<String>,
    pub schedule: Option<String>,
}

fn parse_single_release_member(slug: &str, member: &Value) -> Option<ProjectReleaseMemberMeta> {
    let trimmed_slug = slug.trim();
    if trimmed_slug.is_empty() {
        return None;
    }
    let target_state = member
        .get("authority")
        .and_then(|a| a.get("target_state").or_else(|| a.get("targetState")))
        .and_then(Value::as_str);
    let absent = matches!(target_state, Some("absent"));
    let cfg = member.get("config").unwrap_or(member);

    let verify_jwt = cfg
        .get("verify_jwt")
        .or_else(|| cfg.get("verifyJwt"))
        .or_else(|| member.get("verify_jwt"))
        .or_else(|| member.get("verifyJwt"))
        .and_then(Value::as_bool);

    let version = cfg
        .get("version")
        .or_else(|| member.get("version"))
        .and_then(|v| {
            v.as_str()
                .map(ToOwned::to_owned)
                .or_else(|| v.as_i64().map(|n| n.to_string()))
                .or_else(|| v.as_u64().map(|n| n.to_string()))
        })
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());

    let extract_routes = |src: &Value| -> Vec<String> {
        src.get("background_routes")
            .or_else(|| src.get("backgroundRoutes"))
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToOwned::to_owned)
                    .collect()
            })
            .unwrap_or_default()
    };
    let mut background_routes = extract_routes(cfg);
    if background_routes.is_empty() {
        background_routes = extract_routes(member);
    }

    let schedule = cfg
        .get("schedule")
        .or_else(|| cfg.get("cron"))
        .or_else(|| member.get("schedule"))
        .or_else(|| member.get("cron"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);

    Some(ProjectReleaseMemberMeta {
        slug: trimmed_slug.to_owned(),
        absent,
        verify_jwt,
        version,
        background_routes,
        schedule,
    })
}

/// Parses `.project-release.json` function members uniformly across both object-map
/// (`{"members": {"slug": {...}}}` / `{"functions": {"slug": {...}}}`) and array
/// (`{"members": [{"slug": "...", ...}]}` / `{"functions": [{"slug": "...", ...}]}`)
/// wire shapes so `data-gateway` and `standalone` never diverge on release manifests.
pub fn parse_project_release_members(document: &Value) -> Vec<ProjectReleaseMemberMeta> {
    let mut out = Vec::new();
    for key in ["members", "functions"] {
        let Some(section) = document.get(key) else {
            continue;
        };
        if let Some(obj) = section.as_object() {
            for (slug, item) in obj {
                if let Some(parsed) = parse_single_release_member(slug, item) {
                    out.push(parsed);
                }
            }
        } else if let Some(arr) = section.as_array() {
            for item in arr {
                let slug = item
                    .get("slug")
                    .or_else(|| item.get("name"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if let Some(parsed) = parse_single_release_member(slug, item) {
                    out.push(parsed);
                }
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn managed_application_upstream_matches_delivery_wire_rule() {
        // Canonical example used by packages/delivery/src/application-deploy-operation.test.ts.
        let parsed = ManagedApplicationUpstreamRef::parse("application:fa:production:api")
            .expect("canonical delivery upstream must parse");
        assert_eq!(parsed.application_id, "fa");
        assert_eq!(parsed.environment_id, "production");
        assert_eq!(parsed.target, "api");
        assert_eq!(parsed.to_wire(), "application:fa:production:api");
        assert_eq!(parsed.to_string(), "application:fa:production:api");
        assert_eq!(
            parsed,
            "application:fa:production:api"
                .parse::<ManagedApplicationUpstreamRef>()
                .expect("FromStr must match parse")
        );
        assert_eq!(
            parsed,
            ManagedApplicationUpstreamRef::try_from("application:fa:production:api")
                .expect("TryFrom must match parse")
        );

        // Underscore-containing identifiers are accepted and trimmed on input.
        let underscored = ManagedApplicationUpstreamRef::parse(
            "  application:my_app_1:preview_env_2:admin_api  ",
        )
        .expect("underscore segments must be accepted");
        assert_eq!(underscored.application_id, "my_app_1");
        assert_eq!(underscored.environment_id, "preview_env_2");
        assert_eq!(underscored.target, "admin_api");
        assert_eq!(
            underscored.to_wire(),
            "application:my_app_1:preview_env_2:admin_api"
        );
    }

    #[test]
    fn managed_application_upstream_rejects_empty_traversal_and_overlong_segments() {
        let invalid = [
            "",
            "edge-functions",
            "application:",
            "application:fa",
            "application:fa:production",
            "application:fa:production:api:extra",
            "application::production:api",
            "application:fa::api",
            "application:fa:production:",
            "application:../etc:production:api",
            "application:fa:../production:api",
            "application:fa:production:../api",
            "application:fa/prod:production:api",
            "application:fa:prod uction:api",
            "application:fa:production:api.v2",
            "other:fa:production:api",
        ];
        for raw in invalid {
            assert!(
                ManagedApplicationUpstreamRef::parse(raw).is_err(),
                "expected '{raw}' to be rejected"
            );
        }

        let long_app = format!("application:{}:production:api", "a".repeat(65));
        assert!(ManagedApplicationUpstreamRef::parse(&long_app).is_err());
        let long_env = format!("application:fa:{}:api", "e".repeat(65));
        assert!(ManagedApplicationUpstreamRef::parse(&long_env).is_err());
        let long_target = format!("application:fa:production:{}", "t".repeat(64));
        assert!(ManagedApplicationUpstreamRef::parse(&long_target).is_err());

        let max_app = format!(
            "application:{}:{}:{}",
            "a".repeat(MAX_APPLICATION_ID_LEN),
            "e".repeat(MAX_ENVIRONMENT_ID_LEN),
            "t".repeat(MAX_APPLICATION_TARGET_LEN)
        );
        assert!(ManagedApplicationUpstreamRef::parse(&max_app).is_ok());
    }

    #[test]
    fn function_auth_policy_verify_jwt_true_rejects_with_standard_401() {
        let policy = FunctionAuthPolicyContract::default();
        assert!(policy.verify_jwt);
        assert!(!policy.allow_third_party_jwt);

        for outcome in [
            FunctionCredentialOutcome::Missing,
            FunctionCredentialOutcome::Invalid,
        ] {
            let decision = policy.decide(&outcome);
            assert!(!decision.allowed);
            assert_eq!(decision.principal_role, ApiPrincipalRole::Anon);
            let rejection = decision.rejection.expect("must include 401 contract");
            assert_eq!(rejection.status, 401);
            assert_eq!(rejection.error, "UNAUTHORIZED");
            assert_eq!(rejection.message, "Missing or invalid JWT");
        }

        let verified = policy.decide(&FunctionCredentialOutcome::Verified {
            role: ApiPrincipalRole::Authenticated,
        });
        assert!(verified.allowed);
        assert_eq!(verified.principal_role, ApiPrincipalRole::Authenticated);
        assert!(verified.rejection.is_none());

        let third_party = policy.decide(&FunctionCredentialOutcome::VerifiedThirdParty {
            role: ApiPrincipalRole::Authenticated,
        });
        assert!(!third_party.allowed);
        assert_eq!(
            third_party.rejection.expect("rejection").status,
            FUNCTION_AUTH_UNAUTHORIZED_STATUS
        );

        let third_party_allowed = FunctionAuthPolicyContract::new(true, true).decide(
            &FunctionCredentialOutcome::VerifiedThirdParty {
                role: ApiPrincipalRole::ServiceRole,
            },
        );
        assert!(third_party_allowed.allowed);
        assert_eq!(
            third_party_allowed.principal_role,
            ApiPrincipalRole::ServiceRole
        );
    }

    #[test]
    fn function_auth_policy_verify_jwt_false_preserves_roles_and_degrades_to_anon() {
        let policy = FunctionAuthPolicyContract::new(false, false);

        let missing = policy.decide(&FunctionCredentialOutcome::Missing);
        assert!(missing.allowed);
        assert_eq!(missing.principal_role, ApiPrincipalRole::Anon);
        assert!(missing.rejection.is_none());

        let invalid = policy.decide(&FunctionCredentialOutcome::Invalid);
        assert!(invalid.allowed);
        assert_eq!(invalid.principal_role, ApiPrincipalRole::Anon);

        let verified = policy.decide(&FunctionCredentialOutcome::Verified {
            role: ApiPrincipalRole::ServiceRole,
        });
        assert!(verified.allowed);
        assert_eq!(verified.principal_role, ApiPrincipalRole::ServiceRole);

        let untrusted_third_party = policy.decide(&FunctionCredentialOutcome::VerifiedThirdParty {
            role: ApiPrincipalRole::Authenticated,
        });
        assert!(untrusted_third_party.allowed);
        assert_eq!(untrusted_third_party.principal_role, ApiPrincipalRole::Anon);

        let trusted_third_party = FunctionAuthPolicyContract::new(false, true).decide(
            &FunctionCredentialOutcome::VerifiedThirdParty {
                role: ApiPrincipalRole::Authenticated,
            },
        );
        assert!(trusted_third_party.allowed);
        assert_eq!(
            trusted_third_party.principal_role,
            ApiPrincipalRole::Authenticated
        );
    }

    #[test]
    fn function_auth_policy_deserializes_fail_closed_defaults() {
        let policy: FunctionAuthPolicyContract =
            serde_json::from_str("{}").expect("empty object uses defaults");
        assert_eq!(policy, FunctionAuthPolicyContract::new(true, false));

        let parsed: FunctionAuthPolicyContract =
            serde_json::from_str(r#"{"verifyJwt":false,"allowThirdPartyJwt":true}"#)
                .expect("camelCase policy parses");
        assert_eq!(parsed, FunctionAuthPolicyContract::new(false, true));

        let decision = parsed.decide(&FunctionCredentialOutcome::Verified {
            role: ApiPrincipalRole::Authenticated,
        });
        let json = serde_json::to_value(&decision).expect("decision serializes");
        assert_eq!(json["allowed"], Value::Bool(true));
        assert_eq!(
            json["principalRole"],
            Value::String("authenticated".to_owned())
        );
        assert!(json.get("rejection").is_none());
    }

    #[test]
    fn runtime_contracts_json_schema_is_valid_and_documents_upstream_rule() {
        let schema = emit_runtime_contracts_json_schema();
        assert_eq!(schema["generator"], Value::String("schemars".to_owned()));
        assert_eq!(
            schema["schemaVersion"],
            Value::from(RUNTIME_CONTRACTS_SCHEMA_VERSION)
        );
        let contracts = schema["contracts"]
            .as_object()
            .expect("contracts must be an object");
        for name in [
            "ManagedApplicationUpstreamRef",
            "FunctionAuthPolicyContract",
            "FunctionCredentialOutcome",
            "FunctionAuthDecision",
            "FunctionAuthRejectionContract",
        ] {
            let entry = contracts
                .get(name)
                .unwrap_or_else(|| panic!("missing schema for {name}"));
            assert!(entry.is_object(), "schema for {name} must be an object");
            assert!(
                entry.get("$schema").is_some(),
                "schema for {name} must declare $schema"
            );
        }
        let upstream_schema = &contracts["ManagedApplicationUpstreamRef"];
        let properties = upstream_schema["properties"]
            .as_object()
            .expect("upstream schema properties");
        assert!(properties.contains_key("applicationId"));
        assert!(properties.contains_key("environmentId"));
        assert!(properties.contains_key("target"));

        let auth_schema = &contracts["FunctionAuthPolicyContract"];
        let auth_properties = auth_schema["properties"]
            .as_object()
            .expect("policy schema properties");
        assert!(auth_properties.contains_key("verifyJwt"));
        assert!(auth_properties.contains_key("allowThirdPartyJwt"));

        let rule = &schema["managedApplicationUpstream"];
        assert_eq!(
            rule["pattern"],
            Value::String(MANAGED_APPLICATION_UPSTREAM_PATTERN.to_owned())
        );
        assert_eq!(
            rule["example"],
            Value::String(MANAGED_APPLICATION_UPSTREAM_EXAMPLE.to_owned())
        );
        let example = ManagedApplicationUpstreamRef::parse(MANAGED_APPLICATION_UPSTREAM_EXAMPLE)
            .expect("schema example must satisfy parser");
        assert_eq!(example.to_wire(), MANAGED_APPLICATION_UPSTREAM_EXAMPLE);
        assert_eq!(
            schema["managedApplicationUpstream"]["maxSegmentLengths"]["applicationId"],
            Value::from(MAX_APPLICATION_ID_LEN)
        );
        assert_eq!(
            schema["managedApplicationUpstream"]["maxSegmentLengths"]["environmentId"],
            Value::from(MAX_ENVIRONMENT_ID_LEN)
        );
        assert_eq!(
            schema["managedApplicationUpstream"]["maxSegmentLengths"]["target"],
            Value::from(MAX_APPLICATION_TARGET_LEN)
        );

        let serialized = serde_json::to_string(&schema).expect("schema serializes");
        let reparsed: Value = serde_json::from_str(&serialized).expect("schema is valid JSON");
        assert_eq!(reparsed, schema);
    }

    #[test]
    fn function_auth_policy_schema_constant_is_stable() {
        assert_eq!(
            FUNCTION_AUTH_POLICY_SCHEMA,
            "supacloud.function-auth-policy.v1"
        );
    }

    #[test]
    fn runtime_compat_window_conforms_to_shared_golden_vectors() {
        let raw = include_str!("../contracts/runtime-compat.vectors.json");
        let doc: Value = serde_json::from_str(raw).expect("valid runtime-compat vectors json");
        assert_eq!(
            doc["minSupportedEpochFloor"].as_u64(),
            Some(u64::from(MIN_EDGE_RUNTIME_COMPAT_EPOCH))
        );
        assert_eq!(
            doc["currentEpoch"].as_u64(),
            Some(u64::from(CURRENT_EDGE_RUNTIME_COMPAT_EPOCH))
        );
        assert_eq!(
            doc["maxEpoch"].as_u64(),
            Some(u64::from(MAX_EDGE_RUNTIME_COMPAT_EPOCH))
        );
        let flags: Vec<&str> = doc["supportedFlags"]
            .as_array()
            .expect("supportedFlags array")
            .iter()
            .filter_map(Value::as_str)
            .collect();
        assert_eq!(flags.as_slice(), EDGE_RUNTIME_SUPPORTED_COMPAT_FLAGS);

        for case in doc["admissionCases"]
            .as_array()
            .expect("admissionCases array")
        {
            let name = case["name"].as_str().unwrap_or("<unnamed>");
            let w = &case["window"];
            let window = RuntimeCompatWindow::new(
                w["minSupportedEpoch"].as_u64().unwrap() as u32,
                w["maxSupportedEpoch"].as_u64().unwrap() as u32,
                w["deprecatedBelowEpoch"].as_u64().unwrap() as u32,
            )
            .unwrap_or_else(|e| panic!("vector '{name}' window should be valid: {e}"));
            let req_epoch = case["requestedEpoch"].as_u64().unwrap() as u32;
            let expected = case["expectedOutcome"].as_str().unwrap();
            let actual = match window.evaluate_epoch(req_epoch) {
                Ok(None) => "admitted_current",
                Ok(Some(_)) => "admitted_deprecated",
                Err(CompatEpochError::Retired { .. }) => "retired",
                Err(CompatEpochError::TooNew { .. }) => "too_new",
            };
            assert_eq!(actual, expected, "runtime-compat vector '{name}' mismatch");
        }
    }
}

pub const EDGE_RUNTIME_COMPAT_SCHEMA: &str = "supacloud.edge-runtime-compat.v1";
pub const MIN_EDGE_RUNTIME_COMPAT_EPOCH: u32 = 2;
pub const CURRENT_EDGE_RUNTIME_COMPAT_EPOCH: u32 = 2;
pub const MAX_EDGE_RUNTIME_COMPAT_EPOCH: u32 = 1_000_000;
pub const EDGE_RUNTIME_SUPPORTED_COMPAT_FLAGS: &[&str] = &[
    "allow_shared_fetch_cache",
    "strict_fetch_cache_mode",
    "strict_fetch_redirect_error",
    "strict_response_type",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CompatEpochError {
    TooNew { requested: u32, max_supported: u32 },
    Retired { requested: u32, min_supported: u32 },
}

impl fmt::Display for CompatEpochError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::TooNew {
                requested,
                max_supported,
            } => write!(
                f,
                "COMPAT_EPOCH_TOO_NEW: artifact epoch {requested} exceeds host max {max_supported}"
            ),
            Self::Retired {
                requested,
                min_supported,
            } => write!(
                f,
                "COMPAT_EPOCH_RETIRED: artifact epoch {requested} is below host min {min_supported}"
            ),
        }
    }
}

fn parse_optional_compat_epoch_value(
    raw: Option<&str>,
    env_name: &str,
) -> Result<Option<u32>, String> {
    let Some(trimmed) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    let parsed = trimmed.parse::<u32>().map_err(|_| {
        format!("{env_name} must be a positive integer compatibility epoch (got '{trimmed}')")
    })?;
    if parsed == 0 || parsed > MAX_EDGE_RUNTIME_COMPAT_EPOCH {
        return Err(format!(
            "{env_name} must be between 1 and {MAX_EDGE_RUNTIME_COMPAT_EPOCH} (got {parsed})"
        ));
    }
    Ok(Some(parsed))
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
pub struct RuntimeCompatWindow {
    pub min_supported_epoch: u32,
    pub max_supported_epoch: u32,
    pub deprecated_below_epoch: u32,
}

impl Default for RuntimeCompatWindow {
    fn default() -> Self {
        Self {
            min_supported_epoch: MIN_EDGE_RUNTIME_COMPAT_EPOCH,
            max_supported_epoch: CURRENT_EDGE_RUNTIME_COMPAT_EPOCH,
            deprecated_below_epoch: CURRENT_EDGE_RUNTIME_COMPAT_EPOCH,
        }
    }
}

impl RuntimeCompatWindow {
    pub fn new(
        min_supported_epoch: u32,
        max_supported_epoch: u32,
        deprecated_below_epoch: u32,
    ) -> Result<Self, String> {
        if min_supported_epoch < MIN_EDGE_RUNTIME_COMPAT_EPOCH {
            return Err(format!(
                "min_supported_epoch ({min_supported_epoch}) cannot be below retired epoch floor ({MIN_EDGE_RUNTIME_COMPAT_EPOCH})"
            ));
        }
        if max_supported_epoch > MAX_EDGE_RUNTIME_COMPAT_EPOCH {
            return Err(format!(
                "max_supported_epoch ({max_supported_epoch}) exceeds maximum ({MAX_EDGE_RUNTIME_COMPAT_EPOCH})"
            ));
        }
        if min_supported_epoch > max_supported_epoch {
            return Err(format!(
                "min_supported_epoch ({min_supported_epoch}) cannot exceed max_supported_epoch ({max_supported_epoch})"
            ));
        }
        if deprecated_below_epoch != 0
            && (deprecated_below_epoch < min_supported_epoch
                || deprecated_below_epoch > max_supported_epoch.saturating_add(1))
        {
            return Err(format!(
                "deprecated_below_epoch ({deprecated_below_epoch}) must be 0 ('none') or lie within [{min_supported_epoch}, {}]",
                max_supported_epoch.saturating_add(1)
            ));
        }
        Ok(Self {
            min_supported_epoch,
            max_supported_epoch,
            deprecated_below_epoch,
        })
    }

    pub fn from_lookup<'a, F>(mut lookup: F) -> Result<Self, String>
    where
        F: FnMut(&str) -> Option<&'a str>,
    {
        let min_supported_epoch = parse_optional_compat_epoch_value(
            lookup("EDGE_RUNTIME_MIN_COMPAT_EPOCH"),
            "EDGE_RUNTIME_MIN_COMPAT_EPOCH",
        )?
        .unwrap_or(MIN_EDGE_RUNTIME_COMPAT_EPOCH);
        let max_supported_epoch = parse_optional_compat_epoch_value(
            lookup("EDGE_RUNTIME_MAX_COMPAT_EPOCH"),
            "EDGE_RUNTIME_MAX_COMPAT_EPOCH",
        )?
        .unwrap_or(CURRENT_EDGE_RUNTIME_COMPAT_EPOCH);
        let deprecated_below_epoch = match lookup("EDGE_RUNTIME_DEPRECATED_BELOW_COMPAT_EPOCH")
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(raw) if raw.eq_ignore_ascii_case("none") => 0,
            raw => parse_optional_compat_epoch_value(
                raw,
                "EDGE_RUNTIME_DEPRECATED_BELOW_COMPAT_EPOCH",
            )?
            .unwrap_or_else(|| {
                CURRENT_EDGE_RUNTIME_COMPAT_EPOCH
                    .max(min_supported_epoch)
                    .min(max_supported_epoch)
            }),
        };
        Self::new(
            min_supported_epoch,
            max_supported_epoch,
            deprecated_below_epoch,
        )
    }

    pub fn from_env() -> Result<Self, String> {
        let min_raw = std::env::var("EDGE_RUNTIME_MIN_COMPAT_EPOCH").ok();
        let max_raw = std::env::var("EDGE_RUNTIME_MAX_COMPAT_EPOCH").ok();
        let dep_raw = std::env::var("EDGE_RUNTIME_DEPRECATED_BELOW_COMPAT_EPOCH").ok();
        Self::from_lookup(|key| match key {
            "EDGE_RUNTIME_MIN_COMPAT_EPOCH" => min_raw.as_deref(),
            "EDGE_RUNTIME_MAX_COMPAT_EPOCH" => max_raw.as_deref(),
            "EDGE_RUNTIME_DEPRECATED_BELOW_COMPAT_EPOCH" => dep_raw.as_deref(),
            _ => None,
        })
    }

    pub fn current_epoch(&self) -> u32 {
        CURRENT_EDGE_RUNTIME_COMPAT_EPOCH
            .max(self.min_supported_epoch.max(MIN_EDGE_RUNTIME_COMPAT_EPOCH))
            .min(self.max_supported_epoch)
    }

    pub fn evaluate_epoch(&self, compat_epoch: u32) -> Result<Option<String>, CompatEpochError> {
        let effective_min = self.min_supported_epoch.max(MIN_EDGE_RUNTIME_COMPAT_EPOCH);
        if compat_epoch > self.max_supported_epoch {
            return Err(CompatEpochError::TooNew {
                requested: compat_epoch,
                max_supported: self.max_supported_epoch,
            });
        }
        if compat_epoch < effective_min {
            return Err(CompatEpochError::Retired {
                requested: compat_epoch,
                min_supported: effective_min,
            });
        }
        if self.deprecated_below_epoch > 0 && compat_epoch < self.deprecated_below_epoch {
            Ok(Some(format!(
                "compat_epoch {compat_epoch} is deprecated below {}",
                self.deprecated_below_epoch
            )))
        } else {
            Ok(None)
        }
    }
}
