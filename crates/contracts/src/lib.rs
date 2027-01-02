#![forbid(unsafe_code)]

pub mod cutover_plan;
pub mod migration_safety;
pub mod public_payload;
pub mod release_v2;
pub mod runtime_contracts;
pub mod saga;
pub mod snapshot;
pub mod wire_schema;

pub use cutover_plan::{
    drain_deprecated_contract_signal_deltas, parse_platform_cutover_plan,
    record_deprecated_contract_signal, render_compat_telemetry_prometheus,
    reset_deprecated_signals_for_test, snapshot_all_deprecated_signals,
    snapshot_project_deprecated_signals, CatalogDeprecatedGucOffender, DeprecatedContractSignal,
    DeprecatedSignalDelta, DeprecatedSignalSummary, PlatformCutoverApplyRequest,
    PlatformCutoverPlan, PlatformCutoverReceipt, PlatformRetireLegacyKeysProjectOutcome,
    PlatformRetireLegacyKeysReceipt, PlatformRetireLegacyKeysRequest, TenantCutoverBlocker,
    TenantCutoverReadiness, MAX_TRACKED_COMPAT_SERIES, PLATFORM_CUTOVER_PLAN_SCHEMA,
    PLATFORM_CUTOVER_RECEIPT_SCHEMA, PLATFORM_LEGACY_KEY_RETIREMENT_RECEIPT_SCHEMA,
};
pub use migration_safety::{
    classify_migration_rollback_safety, classify_sql_runtime_compat,
    tokenize_top_level_sql_statements, DestructiveDdlFinding, MigrationSafetyClassification,
    SqlRuntimeCompatClassification, SqlRuntimeCompatFinding,
    RETIRED_GUC_REQUEST_JWT_CLAIM_FIELD_CODE,
};
pub use public_payload::{
    assert_public_mutation_payload, canonicalize_json, canonicalize_json_value, is_environment_id,
    is_function_slug, is_lower_hex_len, is_migration_name, is_operational_project_ref,
    is_sensitive_projection_key, is_strict_project_ref, is_uuid_v4, normalize_custom_hostname,
    project_ref_from_api_host, stable_sha256, ContractError, MAX_JSON_DEPTH,
    MAX_PUBLIC_PAYLOAD_BYTES,
};
pub use release_v2::{
    parse_release_receipt, parse_release_scope, ReleaseComponentV2, ReleaseReceiptPhase,
    ReleaseReceiptV2, ReleaseScopeV2, RELEASE_CONTRACT_SCHEMA,
};
pub use runtime_contracts::{
    emit_runtime_contracts_json_schema, parse_project_release_members, CompatEpochError,
    FunctionAuthDecision, FunctionAuthPolicyContract, FunctionAuthRejectionContract,
    FunctionCredentialOutcome, ManagedApplicationUpstreamRef, ProjectReleaseMemberMeta,
    RuntimeCompatWindow, CURRENT_EDGE_RUNTIME_COMPAT_EPOCH, EDGE_RUNTIME_COMPAT_SCHEMA,
    EDGE_RUNTIME_SUPPORTED_COMPAT_FLAGS, FUNCTION_AUTH_POLICY_SCHEMA,
    FUNCTION_AUTH_UNAUTHORIZED_ERROR, FUNCTION_AUTH_UNAUTHORIZED_MESSAGE,
    FUNCTION_AUTH_UNAUTHORIZED_STATUS, MANAGED_APPLICATION_UPSTREAM_EXAMPLE,
    MANAGED_APPLICATION_UPSTREAM_PATTERN, MANAGED_APPLICATION_UPSTREAM_PREFIX,
    MAX_APPLICATION_ID_LEN, MAX_APPLICATION_TARGET_LEN, MAX_EDGE_RUNTIME_COMPAT_EPOCH,
    MAX_ENVIRONMENT_ID_LEN, MIN_EDGE_RUNTIME_COMPAT_EPOCH, RUNTIME_CONTRACTS_SCHEMA_VERSION,
};
pub use saga::{
    ActiveFrontendPointer, ActiveFunctionMemberPointer, AfterReadBackSnapshot,
    BeforeReadBackSnapshot, ChildMutationIds, DeclaredResourceBinding, DesiredScheduleSpec,
    EnvironmentResourceKind, ReleaseCanaryPolicy, ReleaseSagaCheckpoint, ReleaseSagaStep,
    RustCutoverReceipt, ScheduleHttpMethod, ScheduleOverlapPolicy, SmokeProbeSpec,
    StagedFrontendBinding, StagedFunctionBinding, StagedMigrationPayload,
    SubmitProjectReleaseInput, PROJECT_RELEASE_APPLY_SCHEMA, PROJECT_RELEASE_CHECKPOINT_SCHEMA,
    RUST_CUTOVER_RECEIPT_SCHEMA,
};
pub use snapshot::{
    hash_opaque_api_key, match_background_route, ApiPrincipalRole, DataPlaneSnapshot,
    JwksRsaOrEcPublicKey, OpaqueKeyDigestEntry, TenantDataPlaneProjection, TenantServingStatus,
    DATA_PLANE_SNAPSHOT_SCHEMA,
};

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::collections::BTreeMap;

    #[test]
    fn release_scope_v2_enforces_exact_keys_sorting_and_canonical_sha256() {
        let raw = json!({
            "schema": "supacloud.release-control.v2",
            "releaseId": "example-release-20261219",
            "sourceCommit": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "targetProjectRef": "vxmnblbzsxzutzrjntyu",
            "targetEnvironmentId": "production",
            "components": [
                { "kind": "function", "slug": "example-api", "artifactSha256": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" },
                { "kind": "migration", "name": "20261219060000_add_audit_col" },
                { "kind": "web", "artifactSha256": "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc" }
            ]
        });

        let scope = parse_release_scope(raw.clone()).expect("valid v2 scope should parse");
        let digest1 = scope.scope_sha256().expect("digest should compute");
        let digest2 = stable_sha256(&raw).expect("generic canonical sha256");
        assert_eq!(
            digest1, digest2,
            "scope_sha256 must match canonical JSON sha256"
        );

        // Unknown field must fail closed (`deny_unknown_fields` === `exactKeys`)
        let mut with_unknown = raw.clone();
        with_unknown
            .as_object_mut()
            .unwrap()
            .insert("extra".into(), json!(true));
        assert!(parse_release_scope(with_unknown).is_err());

        // Unsorted components must fail closed
        let unsorted = json!({
            "schema": "supacloud.release-control.v2",
            "releaseId": "example-release-20261219",
            "sourceCommit": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "targetProjectRef": "vxmnblbzsxzutzrjntyu",
            "targetEnvironmentId": "production",
            "components": [
                { "kind": "web", "artifactSha256": "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc" },
                { "kind": "migration", "name": "20261219060000_add_audit_col" }
            ]
        });
        assert!(parse_release_scope(unsorted).is_err());
    }

    #[test]
    fn release_receipt_transitions_and_readback_invariants_hold() {
        assert!(ReleaseReceiptPhase::Planned.can_transition_to(ReleaseReceiptPhase::Mutating));
        assert!(ReleaseReceiptPhase::Mutating.can_transition_to(ReleaseReceiptPhase::Applied));
        assert!(ReleaseReceiptPhase::Applied.can_transition_to(ReleaseReceiptPhase::Reconciled));
        assert!(
            ReleaseReceiptPhase::Applied.can_transition_to(ReleaseReceiptPhase::RollbackRequired)
        );
        assert!(ReleaseReceiptPhase::RollbackRequired
            .can_transition_to(ReleaseReceiptPhase::RolledBack));
        assert!(!ReleaseReceiptPhase::Reconciled.can_transition_to(ReleaseReceiptPhase::Mutating));
        assert!(!ReleaseReceiptPhase::RolledBack.can_transition_to(ReleaseReceiptPhase::Applied));

        // Applied without read-backs must fail closed
        let invalid_applied = json!({
            "schema": "supacloud.release-control.v2",
            "releaseId": "rel-1",
            "scopeSha256": "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
            "phase": "applied",
            "beforeReadBack": null,
            "afterReadBack": null
        });
        assert!(parse_release_receipt(invalid_applied).is_err());
    }

    #[test]
    fn public_payload_guard_blocks_sensitive_keys_and_allows_saga_checkpoint() {
        assert!(assert_public_mutation_payload(&json!({"lease_token": "abc"})).is_err());
        assert!(assert_public_mutation_payload(&json!({"nested": {"api_key": "x"}})).is_err());
        assert!(assert_public_mutation_payload(&json!({"dbPassword": "x"})).is_err());
        assert!(assert_public_mutation_payload(&json!({"secrets": ["A"]})).is_err());

        let checkpoint = ReleaseSagaCheckpoint {
            schema: PROJECT_RELEASE_CHECKPOINT_SCHEMA.to_owned(),
            step: ReleaseSagaStep::PreflightFenced,
            scope_sha256: "e".repeat(64),
            auto_rollback_eligible: true,
            child_ids: ChildMutationIds::generate(),
            before_snapshot: BeforeReadBackSnapshot {
                function_release_id: None,
                function_generation: 0,
                functions: Vec::new(),
                frontend: None,
                schedules: None,
                max_migration_version: None,
            },
            after_snapshot: None,
            canary_deadline_iso: None,
            failure_reason_code: None,
            retained_expand_migrations: Vec::new(),
            receipt_draft: ReleaseReceiptV2 {
                schema: RELEASE_CONTRACT_SCHEMA.to_owned(),
                release_id: "rel-1".to_owned(),
                scope_sha256: "e".repeat(64),
                phase: ReleaseReceiptPhase::Planned,
                before_read_back: Some(serde_json::Map::new()),
                after_read_back: None,
            },
        };
        let verified = checkpoint
            .to_verified_public_json()
            .expect("checkpoint must satisfy 64KiB and sensitive-key rules");
        assert!(verified.is_object());
    }

    #[test]
    fn migration_classifier_distinguishes_expand_vs_destructive_and_ignores_quotes() {
        let expand_sql = vec![r#"
            -- DROP TABLE should be ignored inside comment
            CREATE TABLE IF NOT EXISTS public.orders (
                id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
                note text DEFAULT 'DROP COLUMN fake'
            );
            ALTER TABLE public.orders ADD COLUMN status text NOT NULL DEFAULT 'pending';
            CREATE OR REPLACE FUNCTION public.cleanup_temp() RETURNS void LANGUAGE plpgsql AS $fn$
            BEGIN
                -- Inside dollar body, local temp drop is not top-level DDL
                RAISE NOTICE 'DROP TABLE ignored inside dollar body';
            END;
            $fn$;
            "#
        .to_owned()];
        let safe = classify_migration_rollback_safety(&expand_sql);
        assert!(
            safe.auto_rollback_eligible,
            "{:?}",
            safe.destructive_findings
        );

        let destructive_sql = vec![
            "ALTER TABLE public.orders DROP COLUMN note;".to_owned(),
            "ALTER TABLE public.orders ADD COLUMN strict_col text NOT NULL;".to_owned(),
        ];
        let unsafe_res = classify_migration_rollback_safety(&destructive_sql);
        assert!(!unsafe_res.auto_rollback_eligible);
        assert_eq!(unsafe_res.destructive_findings.len(), 2);
    }

    #[test]
    fn signed_data_plane_snapshot_verifies_and_detects_tampering() {
        let key = b"supacloud-snapshot-signing-secret-32b";
        let mut tenants = BTreeMap::new();
        let mut bg = BTreeMap::new();
        bg.insert(
            "api".to_owned(),
            vec!["/kick".to_owned(), "/jobs/*".to_owned()],
        );
        tenants.insert(
            "vxmnblbzsxzutzrjntyu".to_owned(),
            TenantDataPlaneProjection {
                project_ref: "vxmnblbzsxzutzrjntyu".to_owned(),
                status: TenantServingStatus::Active,
                postrust_port: 3101,
                rate_limit_rps: 200,
                storage_max_object_bytes: 1_073_741_824,
                opaque_keys: vec![OpaqueKeyDigestEntry {
                    key_id: "pub_1".to_owned(),
                    digest_sha256: hash_opaque_api_key("sb_publishable_demo123"),
                    role: ApiPrincipalRole::Anon,
                    expires_at_ms: None,
                }],
                jwks_public_keys: Vec::new(),
                background_routes: bg,
                active_function_release_id: None,
                active_frontend_release_id: None,
                ai_gateway_config: None,
                api_hosts: Vec::new(),
            },
        );
        let mut snap = DataPlaneSnapshot::unsigned(1, "2026-12-19T03:00:00.000Z", false, tenants);
        snap.sign(key).expect("signing should succeed");
        snap.verify(key).expect("signature should verify");

        let mut tampered = snap.clone();
        tampered.generation = 2;
        assert!(tampered.verify(key).is_err());

        let patterns = vec!["/kick".to_owned(), "/jobs/*".to_owned()];
        assert!(match_background_route(&patterns, "/kick"));
        assert!(match_background_route(&patterns, "/jobs/123/run"));
        assert!(!match_background_route(&patterns, "/kick/extra"));
    }

    #[test]
    fn snapshot_projection_accepts_legacy_payloads_without_ai_gateway_config() {
        let legacy = json!({
            "projectRef": "vxmnblbzsxzutzrjntyu",
            "status": "active",
            "postrustPort": 3101,
            "rateLimitRps": 200,
            "storageMaxObjectBytes": 1073741824
        });
        let projection: TenantDataPlaneProjection =
            serde_json::from_value(legacy).expect("legacy projection without aiGatewayConfig");
        assert!(projection.ai_gateway_config.is_none());

        let with_ai = json!({
            "projectRef": "vxmnblbzsxzutzrjntyu",
            "status": "active",
            "postrustPort": 3101,
            "rateLimitRps": 200,
            "storageMaxObjectBytes": 1073741824,
            "aiGatewayConfig": { "enabled": true, "revision": 3 }
        });
        let projection: TenantDataPlaneProjection =
            serde_json::from_value(with_ai).expect("projection with aiGatewayConfig");
        assert_eq!(projection.ai_gateway_config.unwrap()["revision"], json!(3));
    }

    #[test]
    fn canonicalize_json_follows_rfc8785_jcs_for_floats_and_keys() {
        let raw: serde_json::Value =
            serde_json::from_str(r#"{"z": 1.0, "a": -0.0, "m": {"b": 2, "a": 1}}"#).unwrap();
        assert_eq!(
            canonicalize_json_value(&raw),
            r#"{"a":0,"m":{"a":1,"b":2},"z":1}"#
        );
        let normalized = canonicalize_json(&raw);
        assert_eq!(normalized["z"], json!(1));
        assert_eq!(normalized["a"], json!(0));
    }
}
