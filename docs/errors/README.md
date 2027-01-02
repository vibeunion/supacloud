# Compiler Diagnostic Codes

Every public compiler diagnostic has a stable code, an actionable page, and a
negative fixture requirement. Codes are owned by exactly one registry; aliases
may share a page only when they describe the same rule family.

Run the gate with:

```sh
bun run check:diagnostic-docs
```

To intentionally regenerate the generated pages after a reviewed diagnostic
contract change:

```sh
bun scripts/check_diagnostic_docs.ts --write
```

| Code | Diagnostic names | Owner |
| --- | --- | --- |
| [SC1001](SC1001.md) | `circular-dependency` | compiler |
| [SC1002](SC1002.md) | `scope-violation` | compiler |
| [SC1003](SC1003.md) | `module-boundary-violation`, `module-boundary` | compiler |
| [SC1004](SC1004.md) | `circular-module-import` | compiler |
| [SC1005](SC1005.md) | `orphan-module` | compiler |
| [SC1006](SC1006.md) | `invalid-boundary-preset` | compiler |
| [SC1007](SC1007.md) | `circular-existing-alias` | compiler |
| [SC2001](SC2001.md) | `missing-deps`, `unresolved-token` | compiler |
| [SC2002](SC2002.md) | `duplicate-token`, `duplicate-module` | compiler |
| [SC2003](SC2003.md) | `disallow-controller-direct-db` | compiler |
| [SC2004](SC2004.md) | `self-dependency-violation` | compiler |
| [SC2005](SC2005.md) | `skip-self-dependency-violation` | compiler |
| [SC2006](SC2006.md) | `export-unprovided-token` | compiler |
| [SC2007](SC2007.md) | `unresolved-alias-target` | compiler |
| [SC2008](SC2008.md) | `self-referencing-alias` | compiler |
| [SC2009](SC2009.md) | `missing-token-factory` | compiler |
| [SC2010](SC2010.md) | `provider-type-mismatch` | compiler |
| [SC2011](SC2011.md) | `unsupported-provider-helper` | compiler |
| [SC2012](SC2012.md) | `runtime-injection-disallowed` | compiler |
| [SC2013](SC2013.md) | `ambiguous-dependency` | compiler |
| [SC2014](SC2014.md) | `conflicting-injection-flags` | compiler |
| [SC2015](SC2015.md) | `cross-module-scoped-dependency` | compiler |
| [SC2016](SC2016.md) | `mixed-multi-provider-scopes` | compiler |
| [SC3001](SC3001.md) | `shadowed-route` | compiler |
| [SC3002](SC3002.md) | `unresolved-route-redirect` | compiler |
| [SC3003](SC3003.md) | `circular-route-redirect` | compiler |
| [SC3004](SC3004.md) | `invalid-http-method-body` | compiler |
| [SC3005](SC3005.md) | `unmatched-route-parameter` | compiler |
| [SC3006](SC3006.md) | `missing-route-parameter-binding`, `missing-path-param` | compiler |
| [SC3007](SC3007.md) | `duplicate-route` | compiler |
| [SC3008](SC3008.md) | `missing-body-schema` | compiler |
| [SC3009](SC3009.md) | `unused-route-schema` | compiler |
| [SC3010](SC3010.md) | `malformed-route-path` | compiler |
| [SC3011](SC3011.md) | `duplicate-path-param` | compiler |
| [SC3012](SC3012.md) | `wildcard-not-trailing` | compiler |
| [SC3013](SC3013.md) | `invalid-query-param-name` | compiler |
| [SC3014](SC3014.md) | `unmatched-path-param-decorator` | compiler |
| [SC3015](SC3015.md) | `invalid-query-default-type` | compiler |
| [SC3016](SC3016.md) | `disallowed-body-on-get-delete`, `invalid-body-binding` | compiler |
| [SC3017](SC3017.md) | `duplicate-query-param-binding` | compiler |
| [SC3018](SC3018.md) | `conflicting-route-method` | compiler |
| [SC3019](SC3019.md) | `missing-param-colon` | compiler |
| [SC3020](SC3020.md) | `invalid-route-contract` | compiler |
| [SC3021](SC3021.md) | `route-contract-required` | compiler |
| [SC3022](SC3022.md) | `route-contract-unverified` | compiler |
| [SC3023](SC3023.md) | `route-contract-evidence-required` | compiler |
| [SC3024](SC3024.md) | `invalid-route-response-map` | compiler |
| [SC3025](SC3025.md) | `invalid-route-response-selector` | compiler |
| [SC3026](SC3026.md) | `conflicting-route-response-schema` | compiler |
| [SC3027](SC3027.md) | `duplicate-route-response-selector` | compiler |
| [SC3028](SC3028.md) | `invalid-route-idempotency` | compiler |
| [SC3029](SC3029.md) | `invalid-route-tags`, `invalid-route-invalidate-tags` | governance |
| [SC3030](SC3030.md) | `invalid-effect-contract` | compiler |
| [SC3031](SC3031.md) | `invalid-effect-retry` | compiler |
| [SC3032](SC3032.md) | `invalid-effect-timeout` | compiler |
| [SC3033](SC3033.md) | `invalid-effect-dependencies` | compiler |
| [SC3034](SC3034.md) | `invalid-effect-errors` | compiler |
| [SC3035](SC3035.md) | `effect-return-type` | compiler |
| [SC3036](SC3036.md) | `effect-contract-required` | compiler |
| [SC3037](SC3037.md) | `effect-error-mapping-required` | compiler |
| [SC3038](SC3038.md) | `effect-dependencies-required` | compiler |
| [SC3039](SC3039.md) | `effect-command-retry-forbidden` | compiler |
| [SC3040](SC3040.md) | `effect-dependency-type` | compiler |
| [SC3041](SC3041.md) | `effect-error-type` | compiler |
| [SC3042](SC3042.md) | `effect-error-mapping-type` | compiler |
| [SC3043](SC3043.md) | `effect-dependency-mismatch` | compiler |
| [SC3044](SC3044.md) | `effect-timeout-required` | compiler |
| [SC3045](SC3045.md) | `effect-direct-runtime-execution` | compiler |
| [SC3046](SC3046.md) | `effect-direct-throw` | compiler |
| [SC3047](SC3047.md) | `effect-promise-return` | compiler |
| [SC3048](SC3048.md) | `effect-retry-target-required` | compiler |
| [SC3049](SC3049.md) | `effect-retryable-invalid` | compiler |
| [SC3050](SC3050.md) | `effect-retry-required` | compiler |
| [SC3051](SC3051.md) | `streaming-route-transactional-command` | compiler |
| [SC3052](SC3052.md) | `conflicting-route-stream-schema` | compiler |
| [SC3053](SC3053.md) | `webmcp-input-property-collision` | compiler |
| [SC3054](SC3054.md) | `duplicate-route-tags`, `duplicate-route-invalidate-tags` | compiler |
| [SC3055](SC3055.md) | `unresolved-route-body-policy` | compiler |
| [SC3056](SC3056.md) | `invalid-route-parser` | compiler |
| [SC3057](SC3057.md) | `invalid-delete-body-opt-in` | compiler |
| [SC4001](SC4001.md) | `command-missing-permission` | compiler |
| [SC4002](SC4002.md) | `duplicate-command` | compiler |
| [SC4003](SC4003.md) | `route-command-unresolved` | compiler |
| [SC4004](SC4004.md) | `command-governance-unsupported` | compiler |
| [SC4005](SC4005.md) | `route-command-binding-disabled`, `route-command-binding-disallowed` | compiler |
| [SC4006](SC4006.md) | `command-transaction-readonly` | compiler |
| [SC4007](SC4007.md) | `invalid-job-scope` | compiler |
| [SC4008](SC4008.md) | `invalid-command-branches`, `duplicate-command-branch`, `command-rpc-branches-conflict` | compiler |
| [SC4009](SC4009.md) | `invalid-command-branches-fallback`, `command-branches-fallback-invalid`, `command-branches-fallback-without-branches` | compiler |
| [SC4010](SC4010.md) | `dynamic-aspect-reference` | compiler |
| [SC4011](SC4011.md) | `invalid-aspect-reference` | compiler |
| [SC4012](SC4012.md) | `invalid-command-mode` | compiler |
| [SC4013](SC4013.md) | `invalid-command-rpc` | compiler |
| [SC4014](SC4014.md) | `command-rpc-unavailable` | compiler |
| [SC4015](SC4015.md) | `invalid-job-timeout` | compiler |
| [SC4016](SC4016.md) | `invalid-job-attempts` | compiler |
| [SC4017](SC4017.md) | `invalid-job-idempotency` | compiler |
| [SC4018](SC4018.md) | `invalid-job-mode` | compiler |
| [SC4019](SC4019.md) | `invalid-job-schema` | compiler |
| [SC4020](SC4020.md) | `command-persistence-required` | compiler |
| [SC4021](SC4021.md) | `command-external-transaction` | compiler |
| [SC4022](SC4022.md) | `command-permission-unsupported` | compiler |
| [SC4023](SC4023.md) | `command-audit-unsupported` | compiler |
| [SC4024](SC4024.md) | `command-idempotency-unsupported` | compiler |
| [SC4025](SC4025.md) | `command-transaction-rpc-only` | compiler |
| [SC4026](SC4026.md) | `command-transaction-unsupported` | compiler |
| [SC4027](SC4027.md) | `job-retry-idempotency-required` | compiler |
| [SC4028](SC4028.md) | `command-reconcile-required` | compiler |
| [SC4029](SC4029.md) | `command-executor-bypass` | compiler |
| [SC4030](SC4030.md) | `aspect-operation-mismatch` | compiler |
| [SC4031](SC4031.md) | `route-missing-permission` | compiler |
| [SC4032](SC4032.md) | `invalid-permission-syntax` | compiler |
| [SC4033](SC4033.md) | `aspect-policy-conflict` | compiler |
| [SC4034](SC4034.md) | `aspect-order-cycle` | compiler |
| [SC4035](SC4035.md) | `aspect-ineligible-target` | compiler |
| [SC4036](SC4036.md) | `aspect-target-contract-violation` | compiler |
| [SC4037](SC4037.md) | `fabric-importer-violation` | compiler |
| [SC4038](SC4038.md) | `explicit-aspect-order-violation` | compiler |
| [SC4039](SC4039.md) | `experimental-dependency-usage` | compiler |
| [SC4040](SC4040.md) | `rebac-missing-contract` | compiler |
| [SC4041](SC4041.md) | `rebac-unknown-resource-param` | compiler |
| [SC4042](SC4042.md) | `rebac-catalog-mismatch` | compiler |
| [SC4043](SC4043.md) | `rebac-spec-invariant` | compiler |
| [SC4044](SC4044.md) | `cache-missing-tenant-vary` | compiler |
| [SC4045](SC4045.md) | `cache-tag-mismatch` | compiler |
| [SC4046](SC4046.md) | `transactional-command-external-storage-write` | compiler |
| [SC4047](SC4047.md) | `unprotected-storage-bucket` | compiler |
| [SC4048](SC4048.md) | `queue-topology-mismatch` | compiler |
| [SC4049](SC4049.md) | `outbox-job-schema-mismatch` | compiler |
| [SC4050](SC4050.md) | `invalid-image-preset` | compiler |
| [SC4051](SC4051.md) | `aspect-mutable-closure-state` | compiler |
| [SC4052](SC4052.md) | `invalid-or-stale-diagnostic-suppression` | compiler |
| [SC4053](SC4053.md) | `aspect-mutual-exclusion-violation` | compiler |
| [SC4054](SC4054.md) | `unused-static-aspect` | compiler |
| [SC4055](SC4055.md) | `cache-key-field-violation` | compiler |
| [SC4056](SC4056.md) | `invalid-cache-profile` | compiler |
| [SC4057](SC4057.md) | `cache-tag-dependency-cycle` | compiler |
| [SC4058](SC4058.md) | `unsupported-platform-matrix` | compiler |
| [SC4059](SC4059.md) | `invalid-skip-aspect` | compiler |
| [SC4060](SC4060.md) | `unknown-skip-aspect` | compiler |
| [SC4101](SC4101.md) | `aot-codec-unsupported` | compiler |
| [SC4102](SC4102.md) | `aot-schema-fallback` | compiler |
| [SC4103](SC4103.md) | `sql-unknown-column` | governance |
| [SC4104](SC4104.md) | `sql-param-count-mismatch` | governance |
| [SC4105](SC4105.md) | `aspect-read-cache-on-write` | governance |
| [SC4106](SC4106.md) | `aspect-telemetry-order` | governance |
| [SC4107](SC4107.md) | `effect-error-governance` | governance |
| [SC4108](SC4108.md) | `aot-incompatible-dependency` | compiler |
| [SC4109](SC4109.md) | `database-rls-missing-index` | governance |
| [SC4110](SC4110.md) | `sql-unknown-table` | governance |
| [SC4201](SC4201.md) | `arch-forbid-import` | governance |
| [SC4202](SC4202.md) | `arch-require-command-governance` | governance |
| [SC4203](SC4203.md) | `arch-forbid-controller-write-sql` | governance |
| [SC4204](SC4204.md) | `arch-forbid-shared-business-io` | governance |
| [SC4205](SC4205.md) | `arch-forbid-unowned-src-files` | governance |
| [SC4206](SC4206.md) | `arch-forbid-client-write-bypass` | governance |
| [SC4207](SC4207.md) | `arch-forbid-cross-feature-table-write` | governance |
| [SC4208](SC4208.md) | `arch-forbid-cross-feature-deep-import` | governance |
| [SC4209](SC4209.md) | `arch-forbid-unguarded-mutation-route` | governance |
| [SC4210](SC4210.md) | `env-undeclared-variable` | governance |
| [SC4211](SC4211.md) | `env-missing-required` | governance |
| [SC4212](SC4212.md) | `env-invalid-enum`, `env-invalid-pattern`, `env-placeholder-value` | governance |
| [SC4213](SC4213.md) | `env-secret-in-client` | governance |
| [SC4214](SC4214.md) | `client-unprotected-table-access` | governance |
| [SC4215](SC4215.md) | `client-sensitive-column-exposure` | governance |
| [SC4216](SC4216.md) | `arch-require-naming-convention` | compiler |
| [SC4217](SC4217.md) | `arch-module-dependency` | compiler |
| [SC4220](SC4220.md) | `hygiene-file-too-large` | governance |
| [SC4221](SC4221.md) | `hygiene-method-too-large` | governance |
| [SC4222](SC4222.md) | `hygiene-dead-command` | governance |
| [SC4230](SC4230.md) | `ratchet-governance-downgrade` | governance |
| [SC4231](SC4231.md) | `ratchet-tsconfig-downgrade` | governance |
| [SC4232](SC4232.md) | `ratchet-historical-migration-edited` | governance |
| [SC4233](SC4233.md) | `ratchet-escape-hatch-added` | governance |
| [SC4234](SC4234.md) | `ratchet-schema-contract-weakened` | governance |
| [SC4235](SC4235.md) | `ratchet-aot-coverage-regressed` | governance |
| [SC4236](SC4236.md) | `ratchet-test-assertions-weakened` | governance |
| [SC4237](SC4237.md) | `database-rls-policy-always-true` | governance |
| [SC4238](SC4238.md) | `database-unindexed-foreign-key` | governance |
| [SC4239](SC4239.md) | `database-rls-auth-initplan` | governance |
| [SC4240](SC4240.md) | `arch-can-only-be-used-from` | compiler |
| [SC4241](SC4241.md) | `arch-require-operation-aspects` | compiler |
| [SC4242](SC4242.md) | `arch-experimental-api` | compiler |
| [SC4243](SC4243.md) | `arch-naming-convention` | compiler |
| [SC4244](SC4244.md) | `arch-forbid-sync-heavy-media` | compiler |
| [SC4245](SC4245.md) | `arch-require-queue-governance` | compiler |
| [SC4246](SC4246.md) | `env-scattered-client-access` | governance |
| [SC4247](SC4247.md) | `client-cjs-default-import` | governance |
| [SC4248](SC4248.md) | `vite-env-dts-drift` | governance |
| [SC4249](SC4249.md) | `arch-code-metrics-threshold` | compiler |
| [SC4250](SC4250.md) | `arch-layer-violation` | compiler |
| [SC4251](SC4251.md) | `arch-cannot-be-used-from` | compiler |
| [SC4252](SC4252.md) | `arch-implement-contract` | compiler |
| [SC4253](SC4253.md) | `arch-forbid-legacy-aot-package` | compiler |
| [SC4254](SC4254.md) | `aot-polymorphic-object-shape` | compiler |
| [SC4255](SC4255.md) | `linq-missing-composite-index` | compiler |
| [SC4256](SC4256.md) | `arch-syntax-pattern-violation` | compiler |
| [SC4257](SC4257.md) | `internal-dependency-usage` | compiler |
| [SC4258](SC4258.md) | `internal-only-implement-violation` | compiler |
| [SC4259](SC4259.md) | `database-rls-multiple-permissive-policies` | governance |
| [SC5001](SC5001.md) | `unused-root-provider` | compiler |
| [SC6001](SC6001.md) | `generated-any` | type-safety |
| [SC6002](SC6002.md) | `source-any` | type-safety |
| [SC6003](SC6003.md) | `source-type-assertion` | type-safety |
| [SC6004](SC6004.md) | `source-non-null-assertion` | type-safety |
| [SC6005](SC6005.md) | `source-implicit-widening` | type-safety |
| [SC6006](SC6006.md) | `source-type-suppression` | type-safety |
| [SC6007](SC6007.md) | `sql-result-assertion` | type-safety |
| [SC6008](SC6008.md) | `sql-raw-dynamic` | type-safety |
| [SC6009](SC6009.md) | `source-unsafe-any` | type-safety |
| [SC6010](SC6010.md) | `source-floating-promise` | type-safety |
| [SC6011](SC6011.md) | `source-non-exhaustive-switch` | type-safety |
| [SC6012](SC6012.md) | `source-alternative-library` | type-safety |
| [SC6013](SC6013.md) | `pii-invalid-path` | governance |
| [SC6014](SC6014.md) | `contract-unknown-field` | compiler |
| [SC6015](SC6015.md) | `contract-invalid-rule` | compiler |
| [SC6016](SC6016.md) | `source-immutable-boundary-mutation` | type-safety |
| [SC6017](SC6017.md) | `source-missing-abort-signal` | type-safety |
| [SC6018](SC6018.md) | `source-unmanaged-disposable` | type-safety |
| [SC6019](SC6019.md) | `source-sync-io-in-async-handler` | type-safety |
| [SC6020](SC6020.md) | `source-missing-abort-signal-parameter` | type-safety |
| [SC6021](SC6021.md) | `source-dynamic-log-template` | type-safety |
| [SC6022](SC6022.md) | `source-unredacted-pii-in-log` | type-safety |
| [SC6023](SC6023.md) | `source-swallowed-or-causeless-catch` | type-safety |
| [SC6024](SC6024.md) | `source-insecure-randomness` | type-safety |
| [SC6025](SC6025.md) | `metrics-unbounded-cardinality-tag` | type-safety |
| [SC6026](SC6026.md) | `source-suspicious-self-operation` | type-safety |
| [SC6027](SC6027.md) | `source-dynamic-regex-redos` | type-safety |
| [SC6028](SC6028.md) | `source-static-regex-redos` | type-safety |
| [SC6029](SC6029.md) | `sql-prepare-invalid` | governance |
| [SC6030](SC6030.md) | `sql-prepare-cache-miss` | governance |
| [SC6031](SC6031.md) | `sql-prepare-schema-drift` | governance |
| [SC6032](SC6032.md) | `pii-unknown-field` | governance |
| [SC6101](SC6101.md) | `invalid-feature-states` | compiler |
| [SC6102](SC6102.md) | `duplicate-feature-transition` | compiler |
| [SC6103](SC6103.md) | `invalid-feature-transition` | compiler |
| [SC6104](SC6104.md) | `feature-command-unresolved` | compiler |
| [SC6105](SC6105.md) | `feature-governance-drift` | compiler |
| [SC6106](SC6106.md) | `feature-route-unresolved` | compiler |
| [SC6107](SC6107.md) | `feature-route-drift` | compiler |
| [SC6108](SC6108.md) | `invalid-feature-spec` | compiler |
| [SC6110](SC6110.md) | `feature-persistence-invalid` | compiler |
| [SC6111](SC6111.md) | `feature-persistence-drift` | compiler |
| [SC6112](SC6112.md) | `feature-tenant-boundary-invalid` | compiler |
| [SC6113](SC6113.md) | `feature-invalidation-tag-unresolved` | compiler |
| [SC6114](SC6114.md) | `feature-query-tenant-boundary` | compiler |
| [SC6115](SC6115.md) | `feature-job-tenant-boundary` | compiler |
| [SC6116](SC6116.md) | `feature-command-tenant-boundary` | compiler |
| [SC6117](SC6117.md) | `feature-job-unresolved` | compiler |
| [SC6118](SC6118.md) | `feature-job-idempotency` | compiler |
| [SC6119](SC6119.md) | `feature-job-mode` | compiler |
| [SC6120](SC6120.md) | `feature-job-contract` | compiler |
| [SC6121](SC6121.md) | `feature-job-context` | compiler |
| [SC6122](SC6122.md) | `feature-database-source-required` | compiler |
| [SC6123](SC6123.md) | `feature-database-source-invalid` | compiler |
| [SC6124](SC6124.md) | `feature-database-table-invalid` | compiler |
| [SC6125](SC6125.md) | `feature-database-row-type-invalid` | compiler |
| [SC6126](SC6126.md) | `feature-invalidation-tags-required` | compiler |
| [SC6127](SC6127.md) | `feature-tenant-boundary-drift` | compiler |
| [SC6128](SC6128.md) | `feature-command-provider-unresolved` | compiler |
| [SC6129](SC6129.md) | `feature-job-provider-unresolved` | compiler |
| [SC6130](SC6130.md) | `feature-query-provider-unresolved` | compiler |
| [SC6131](SC6131.md) | `feature-query-provider-scope` | compiler |
| [SC6132](SC6132.md) | `feature-job-provider-scope` | compiler |
| [SC6134](SC6134.md) | `feature-command-provider-scope` | compiler |
| [SC6135](SC6135.md) | `feature-adapter-unresolved` | compiler |
| [SC6136](SC6136.md) | `feature-adapter-requirements-invalid` | compiler |
| [SC6137](SC6137.md) | `feature-adapter-provider-scope` | compiler |
| [SC6138](SC6138.md) | `feature-query-permission` | compiler |
| [SC8101](SC8101.md) | `duplicate-resource` | compiler |
| [SC8102](SC8102.md) | `unknown-resource` | compiler |
| [SC8103](SC8103.md) | `undeclared-resource-use` | compiler |
| [SC8104](SC8104.md) | `invalid-resource-kind` | compiler |
| [SC8105](SC8105.md) | `invalid-resource-operation` | compiler |
| [SC8106](SC8106.md) | `missing-environment-binding` | compiler |
| [SC8107](SC8107.md) | `unknown-environment-binding` | compiler |
| [SC8108](SC8108.md) | `invalid-environment-binding` | compiler |
