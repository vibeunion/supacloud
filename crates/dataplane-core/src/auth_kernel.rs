//! Shared Edge Function authentication policy decisions, opaque API key
//! classification helpers, constant-time comparisons, and tenant resolution
//! abstraction for data-plane services.

use subtle::ConstantTimeEq;
use supacloud_contracts::runtime_contracts::{
    FunctionAuthDecision, FunctionAuthPolicyContract, FunctionCredentialOutcome,
};
use supacloud_contracts::ApiPrincipalRole;

pub const SB_OPAQUE_PREFIX: &str = "sb_";
pub const SB_PUBLISHABLE_PREFIX: &str = "sb_publishable_";
pub const SB_SECRET_PREFIX: &str = "sb_secret_";

/// Classification of a Supabase/API key credential.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OpaqueKeyKind {
    /// `sb_publishable_*` client-safe key (resolves to `anon`/`authenticated`).
    Publishable,
    /// `sb_secret_*` server-only key (resolves to `service_role`).
    Secret,
    /// Non-`sb_` legacy project key or user JWT handled by the legacy path.
    Legacy,
    /// Any other `sb_*` opaque token (unrecognized kind; still opaque).
    UnknownOpaque,
}

impl OpaqueKeyKind {
    pub fn is_opaque(self) -> bool {
        !matches!(self, Self::Legacy)
    }

    pub fn is_publishable(self) -> bool {
        matches!(self, Self::Publishable)
    }

    pub fn is_secret(self) -> bool {
        matches!(self, Self::Secret)
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Publishable => "publishable",
            Self::Secret => "secret",
            Self::Legacy => "legacy",
            Self::UnknownOpaque => "unknown_opaque",
        }
    }
}

/// Classifies a raw API key credential by its opaque prefix.
pub fn classify_opaque_key(raw: &str) -> OpaqueKeyKind {
    let key = raw.trim();
    if key.starts_with(SB_SECRET_PREFIX) {
        OpaqueKeyKind::Secret
    } else if key.starts_with(SB_PUBLISHABLE_PREFIX) {
        OpaqueKeyKind::Publishable
    } else if key.starts_with(SB_OPAQUE_PREFIX) {
        OpaqueKeyKind::UnknownOpaque
    } else {
        OpaqueKeyKind::Legacy
    }
}

/// Returns `true` for any `sb_*` opaque key (including publishable/secret).
pub fn is_opaque_api_key(raw: &str) -> bool {
    raw.trim().starts_with(SB_OPAQUE_PREFIX)
}

pub fn is_publishable_key(raw: &str) -> bool {
    classify_opaque_key(raw).is_publishable()
}

pub fn is_secret_key(raw: &str) -> bool {
    classify_opaque_key(raw).is_secret()
}

/// Constant-time byte comparison. Length mismatch is immediately `false`;
/// equal-length inputs are compared without early exit.
pub fn constant_time_eq_bytes(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    bool::from(a.ct_eq(b))
}

/// Constant-time string comparison using UTF-8 bytes.
pub fn constant_time_eq_str(a: &str, b: &str) -> bool {
    constant_time_eq_bytes(a.as_bytes(), b.as_bytes())
}

/// Shared `verify_jwt` policy decision adapter around the cross-layer
/// [`FunctionAuthPolicyContract`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FunctionAuthDecider {
    contract: FunctionAuthPolicyContract,
}

impl FunctionAuthDecider {
    pub fn new(verify_jwt: bool, allow_third_party_jwt: bool) -> Self {
        Self {
            contract: FunctionAuthPolicyContract::new(verify_jwt, allow_third_party_jwt),
        }
    }

    pub fn from_contract(contract: FunctionAuthPolicyContract) -> Self {
        Self { contract }
    }

    pub fn contract(&self) -> &FunctionAuthPolicyContract {
        &self.contract
    }

    pub fn verify_jwt(&self) -> bool {
        self.contract.verify_jwt
    }

    pub fn allow_third_party_jwt(&self) -> bool {
        self.contract.allow_third_party_jwt
    }

    pub fn decide(&self, outcome: &FunctionCredentialOutcome) -> FunctionAuthDecision {
        self.contract.decide(outcome)
    }

    /// Convenience wrapper for gateway credential verification results.
    ///
    /// `verified_role = None` is treated as `Missing`; `third_party = true`
    /// maps a verified role to `VerifiedThirdParty`.
    pub fn decide_credential(
        &self,
        verified_role: Option<ApiPrincipalRole>,
        third_party: bool,
    ) -> FunctionAuthDecision {
        let outcome = match verified_role {
            None => FunctionCredentialOutcome::Missing,
            Some(role) if third_party => FunctionCredentialOutcome::VerifiedThirdParty { role },
            Some(role) => FunctionCredentialOutcome::Verified { role },
        };
        self.decide(&outcome)
    }
}

/// Minimal tenant resolution port shared by data-plane services.
pub trait TenantResolver {
    type Tenant;
    type Error;

    fn resolve_active_tenant(&self, project_ref: &str) -> Result<Self::Tenant, Self::Error>;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_publishable_secret_and_legacy_keys() {
        assert_eq!(
            classify_opaque_key("sb_publishable_abc"),
            OpaqueKeyKind::Publishable
        );
        assert_eq!(
            classify_opaque_key("  sb_secret_xyz  "),
            OpaqueKeyKind::Secret
        );
        assert_eq!(
            classify_opaque_key("sb_other_123"),
            OpaqueKeyKind::UnknownOpaque
        );
        assert_eq!(
            classify_opaque_key("legacy-anon-key"),
            OpaqueKeyKind::Legacy
        );
        assert!(is_opaque_api_key("sb_publishable_abc"));
        assert!(!is_opaque_api_key("legacy-anon-key"));
        assert!(is_publishable_key("sb_publishable_abc"));
        assert!(!is_publishable_key("sb_secret_xyz"));
        assert!(is_secret_key("sb_secret_xyz"));
        assert_eq!(OpaqueKeyKind::Secret.as_str(), "secret");
    }

    #[test]
    fn constant_time_helpers_match_equal_inputs_only() {
        assert!(constant_time_eq_bytes(b"same", b"same"));
        assert!(!constant_time_eq_bytes(b"same", b"diff"));
        assert!(!constant_time_eq_bytes(b"short", b"longer"));
        assert!(constant_time_eq_str("token-1", "token-1"));
        assert!(!constant_time_eq_str("token-1", "token-2"));
    }

    #[test]
    fn decider_matches_verify_jwt_contract_semantics() {
        let strict = FunctionAuthDecider::new(true, false);
        assert!(strict.verify_jwt());
        assert!(!strict.allow_third_party_jwt());
        assert!(!strict.decide(&FunctionCredentialOutcome::Missing).allowed);
        assert!(!strict.decide(&FunctionCredentialOutcome::Invalid).allowed);
        let verified = strict.decide_credential(Some(ApiPrincipalRole::Authenticated), false);
        assert!(verified.allowed);
        assert_eq!(verified.principal_role, ApiPrincipalRole::Authenticated);
        assert!(
            !strict
                .decide_credential(Some(ApiPrincipalRole::Authenticated), true)
                .allowed
        );

        let permissive = FunctionAuthDecider::new(false, false);
        let missing = permissive.decide_credential(None, false);
        assert!(missing.allowed);
        assert_eq!(missing.principal_role, ApiPrincipalRole::Anon);
        let untrusted = permissive.decide_credential(Some(ApiPrincipalRole::Authenticated), true);
        assert!(untrusted.allowed);
        assert_eq!(untrusted.principal_role, ApiPrincipalRole::Anon);

        let trusted = FunctionAuthDecider::new(false, true);
        let third_party = trusted.decide_credential(Some(ApiPrincipalRole::ServiceRole), true);
        assert!(third_party.allowed);
        assert_eq!(third_party.principal_role, ApiPrincipalRole::ServiceRole);
    }

    struct StaticTenantResolver;

    impl TenantResolver for StaticTenantResolver {
        type Tenant = &'static str;
        type Error = &'static str;

        fn resolve_active_tenant(&self, project_ref: &str) -> Result<Self::Tenant, Self::Error> {
            if project_ref.is_empty() {
                Err("missing project ref")
            } else {
                Ok("tenant")
            }
        }
    }

    #[test]
    fn tenant_resolver_trait_is_object_safe_and_usable() {
        let resolver = StaticTenantResolver;
        assert_eq!(resolver.resolve_active_tenant("proj"), Ok("tenant"));
        assert!(resolver.resolve_active_tenant("").is_err());
        let dynamic: &dyn TenantResolver<Tenant = &'static str, Error = &'static str> = &resolver;
        assert_eq!(dynamic.resolve_active_tenant("p"), Ok("tenant"));
    }
}
