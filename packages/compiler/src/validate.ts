import { posix } from "node:path";
import type {
  ApplicationGraph,
  AspectRefNode,
  ControllerNode,
  Diagnostic,
  DiagnosticFix,
  ModuleBoundaryRule,
  ModuleNode,
  ProviderNode,
  Scope,
  ValidateOptions,
} from "./types";
import { dirname, relative, sep } from "node:path";
import { resolveModuleBoundaries } from "./profiles";
import { findClosestMatch } from "./util";
import { collectModuleConsumers, collectModuleWovenAspects, dependencyFlags, expandCanonicalTokenAliases, moduleDependencies, exportedProviders, resolveDependency, scopeCanDependOn, type ModuleFabricAccessEdge } from "./di-resolution";
import { featureTransitionForRoute, validateFeatureSpec } from "./feature";
import { validateInfraOperationContracts } from "./infra-governance";
import { validateRebacOperationContracts } from "./rebac-governance";
import { validateWebMcpInputCollisions } from "./webmcp-codegen";

export const COMPILER_DIAGNOSTIC_CODES: Record<string, { code: string; docsUrl: string }> = {
  "circular-dependency": { code: "SC1001", docsUrl: "https://supacloud.dev/errors/SC1001" },
  "scope-violation": { code: "SC1002", docsUrl: "https://supacloud.dev/errors/SC1002" },
  "module-boundary-violation": { code: "SC1003", docsUrl: "https://supacloud.dev/errors/SC1003" },
  "module-boundary": { code: "SC1003", docsUrl: "https://supacloud.dev/errors/SC1003" },
  "circular-module-import": { code: "SC1004", docsUrl: "https://supacloud.dev/errors/SC1004" },
  "orphan-module": { code: "SC1005", docsUrl: "https://supacloud.dev/errors/SC1005" },
  "invalid-boundary-preset": { code: "SC1006", docsUrl: "https://supacloud.dev/errors/SC1006" },
  "circular-existing-alias": { code: "SC1007", docsUrl: "https://supacloud.dev/errors/SC1007" },
  "missing-deps": { code: "SC2001", docsUrl: "https://supacloud.dev/errors/SC2001" },
  "unresolved-token": { code: "SC2001", docsUrl: "https://supacloud.dev/errors/SC2001" },
  "duplicate-token": { code: "SC2002", docsUrl: "https://supacloud.dev/errors/SC2002" },
  "duplicate-module": { code: "SC2002", docsUrl: "https://supacloud.dev/errors/SC2002" },
  "disallow-controller-direct-db": { code: "SC2003", docsUrl: "https://supacloud.dev/errors/SC2003" },
  "self-dependency-violation": { code: "SC2004", docsUrl: "https://supacloud.dev/errors/SC2004" },
  "skip-self-dependency-violation": { code: "SC2005", docsUrl: "https://supacloud.dev/errors/SC2005" },
  "export-unprovided-token": { code: "SC2006", docsUrl: "https://supacloud.dev/errors/SC2006" },
  "unresolved-alias-target": { code: "SC2007", docsUrl: "https://supacloud.dev/errors/SC2007" },
  "self-referencing-alias": { code: "SC2008", docsUrl: "https://supacloud.dev/errors/SC2008" },
  "shadowed-route": { code: "SC3001", docsUrl: "https://supacloud.dev/errors/SC3001" },
  "unresolved-route-redirect": { code: "SC3002", docsUrl: "https://supacloud.dev/errors/SC3002" },
  "circular-route-redirect": { code: "SC3003", docsUrl: "https://supacloud.dev/errors/SC3003" },
  "invalid-http-method-body": { code: "SC3004", docsUrl: "https://supacloud.dev/errors/SC3004" },
  "unmatched-route-parameter": { code: "SC3005", docsUrl: "https://supacloud.dev/errors/SC3005" },
  "missing-route-parameter-binding": { code: "SC3006", docsUrl: "https://supacloud.dev/errors/SC3006" },
  "missing-path-param": { code: "SC3006", docsUrl: "https://supacloud.dev/errors/SC3006" },
  "duplicate-route": { code: "SC3007", docsUrl: "https://supacloud.dev/errors/SC3007" },
  "missing-body-schema": { code: "SC3008", docsUrl: "https://supacloud.dev/errors/SC3008" },
  "unused-route-schema": { code: "SC3009", docsUrl: "https://supacloud.dev/errors/SC3009" },
  "malformed-route-path": { code: "SC3010", docsUrl: "https://supacloud.dev/errors/SC3010" },
  "duplicate-path-param": { code: "SC3011", docsUrl: "https://supacloud.dev/errors/SC3011" },
  "wildcard-not-trailing": { code: "SC3012", docsUrl: "https://supacloud.dev/errors/SC3012" },
  "invalid-query-param-name": { code: "SC3013", docsUrl: "https://supacloud.dev/errors/SC3013" },
  "unmatched-path-param-decorator": { code: "SC3014", docsUrl: "https://supacloud.dev/errors/SC3014" },
  "invalid-query-default-type": { code: "SC3015", docsUrl: "https://supacloud.dev/errors/SC3015" },
  "disallowed-body-on-get-delete": { code: "SC3016", docsUrl: "https://supacloud.dev/errors/SC3016" },
  "invalid-body-binding": { code: "SC3016", docsUrl: "https://supacloud.dev/errors/SC3016" },
  "duplicate-query-param-binding": { code: "SC3017", docsUrl: "https://supacloud.dev/errors/SC3017" },
  "conflicting-route-method": { code: "SC3018", docsUrl: "https://supacloud.dev/errors/SC3018" },
  "missing-param-colon": { code: "SC3019", docsUrl: "https://supacloud.dev/errors/SC3019" },
  "missing-token-factory": { code: "SC2009", docsUrl: "https://supacloud.dev/errors/SC2009" },
  "provider-type-mismatch": { code: "SC2010", docsUrl: "https://supacloud.dev/errors/SC2010" },
  "unsupported-provider-helper": { code: "SC2011", docsUrl: "https://supacloud.dev/errors/SC2011" },
  "runtime-injection-disallowed": { code: "SC2012", docsUrl: "https://supacloud.dev/errors/SC2012" },
  "ambiguous-dependency": { code: "SC2013", docsUrl: "https://supacloud.dev/errors/SC2013" },
  "conflicting-injection-flags": { code: "SC2014", docsUrl: "https://supacloud.dev/errors/SC2014" },
  "cross-module-scoped-dependency": { code: "SC2015", docsUrl: "https://supacloud.dev/errors/SC2015" },
  "mixed-multi-provider-scopes": { code: "SC2016", docsUrl: "https://supacloud.dev/errors/SC2016" },
  "command-missing-permission": { code: "SC4001", docsUrl: "https://supacloud.dev/errors/SC4001" },
  "duplicate-command": { code: "SC4002", docsUrl: "https://supacloud.dev/errors/SC4002" },
  "route-command-unresolved": { code: "SC4003", docsUrl: "https://supacloud.dev/errors/SC4003" },
  "command-governance-unsupported": { code: "SC4004", docsUrl: "https://supacloud.dev/errors/SC4004" },
  "route-command-binding-disabled": { code: "SC4005", docsUrl: "https://supacloud.dev/errors/SC4005" },
  "route-command-binding-disallowed": { code: "SC4005", docsUrl: "https://supacloud.dev/errors/SC4005" },
  "command-transaction-readonly": { code: "SC4006", docsUrl: "https://supacloud.dev/errors/SC4006" },
  "invalid-job-scope": { code: "SC4007", docsUrl: "https://supacloud.dev/errors/SC4007" },
  "dynamic-aspect-reference": { code: "SC4010", docsUrl: "https://supacloud.dev/errors/SC4010" },
  "invalid-aspect-reference": { code: "SC4011", docsUrl: "https://supacloud.dev/errors/SC4011" },
  "aspect-operation-mismatch": { code: "SC4030", docsUrl: "https://supacloud.dev/errors/SC4030" },
  "invalid-command-mode": { code: "SC4012", docsUrl: "https://supacloud.dev/errors/SC4012" },
  "invalid-command-rpc": { code: "SC4013", docsUrl: "https://supacloud.dev/errors/SC4013" },
  "command-rpc-unavailable": { code: "SC4014", docsUrl: "https://supacloud.dev/errors/SC4014" },
  "invalid-job-timeout": { code: "SC4015", docsUrl: "https://supacloud.dev/errors/SC4015" },
  "invalid-job-attempts": { code: "SC4016", docsUrl: "https://supacloud.dev/errors/SC4016" },
  "invalid-job-idempotency": { code: "SC4017", docsUrl: "https://supacloud.dev/errors/SC4017" },
  "job-retry-idempotency-required": { code: "SC4027", docsUrl: "https://supacloud.dev/errors/SC4027" },
  "invalid-job-mode": { code: "SC4018", docsUrl: "https://supacloud.dev/errors/SC4018" },
  "invalid-job-schema": { code: "SC4019", docsUrl: "https://supacloud.dev/errors/SC4019" },
  "command-persistence-required": { code: "SC4020", docsUrl: "https://supacloud.dev/errors/SC4020" },
  "command-external-transaction": { code: "SC4021", docsUrl: "https://supacloud.dev/errors/SC4021" },
  "command-permission-unsupported": { code: "SC4022", docsUrl: "https://supacloud.dev/errors/SC4022" },
  "command-audit-unsupported": { code: "SC4023", docsUrl: "https://supacloud.dev/errors/SC4023" },
  "command-idempotency-unsupported": { code: "SC4024", docsUrl: "https://supacloud.dev/errors/SC4024" },
  "command-transaction-rpc-only": { code: "SC4025", docsUrl: "https://supacloud.dev/errors/SC4025" },
  "command-transaction-unsupported": { code: "SC4026", docsUrl: "https://supacloud.dev/errors/SC4026" },
  "command-executor-bypass": { code: "SC4029", docsUrl: "https://supacloud.dev/errors/SC4029" },
  "command-reconcile-required": { code: "SC4028", docsUrl: "https://supacloud.dev/errors/SC4028" },
  "route-missing-permission": { code: "SC4031", docsUrl: "https://supacloud.dev/errors/SC4031" },
  "invalid-permission-syntax": { code: "SC4032", docsUrl: "https://supacloud.dev/errors/SC4032" },
  "invalid-route-contract": { code: "SC3020", docsUrl: "https://supacloud.dev/errors/SC3020" },
  "invalid-route-idempotency": { code: "SC3028", docsUrl: "https://supacloud.dev/errors/SC3028" },
  "route-contract-required": { code: "SC3021", docsUrl: "https://supacloud.dev/errors/SC3021" },
  "route-contract-unverified": { code: "SC3022", docsUrl: "https://supacloud.dev/errors/SC3022" },
  "route-contract-evidence-required": { code: "SC3023", docsUrl: "https://supacloud.dev/errors/SC3023" },
  "invalid-effect-contract": { code: "SC3030", docsUrl: "https://supacloud.dev/errors/SC3030" },
  "invalid-effect-retry": { code: "SC3031", docsUrl: "https://supacloud.dev/errors/SC3031" },
  "invalid-effect-timeout": { code: "SC3032", docsUrl: "https://supacloud.dev/errors/SC3032" },
  "invalid-effect-dependencies": { code: "SC3033", docsUrl: "https://supacloud.dev/errors/SC3033" },
  "invalid-effect-errors": { code: "SC3034", docsUrl: "https://supacloud.dev/errors/SC3034" },
  "effect-return-type": { code: "SC3035", docsUrl: "https://supacloud.dev/errors/SC3035" },
  "effect-contract-required": { code: "SC3036", docsUrl: "https://supacloud.dev/errors/SC3036" },
  "effect-error-mapping-required": { code: "SC3037", docsUrl: "https://supacloud.dev/errors/SC3037" },
  "effect-dependencies-required": { code: "SC3038", docsUrl: "https://supacloud.dev/errors/SC3038" },
  "effect-command-retry-forbidden": { code: "SC3039", docsUrl: "https://supacloud.dev/errors/SC3039" },
  "effect-dependency-type": { code: "SC3040", docsUrl: "https://supacloud.dev/errors/SC3040" },
  "effect-error-type": { code: "SC3041", docsUrl: "https://supacloud.dev/errors/SC3041" },
  "effect-error-mapping-type": { code: "SC3042", docsUrl: "https://supacloud.dev/errors/SC3042" },
  "effect-dependency-mismatch": { code: "SC3043", docsUrl: "https://supacloud.dev/errors/SC3043" },
  "effect-timeout-required": { code: "SC3044", docsUrl: "https://supacloud.dev/errors/SC3044" },
  "effect-direct-runtime-execution": { code: "SC3045", docsUrl: "https://supacloud.dev/errors/SC3045" },
  "effect-direct-throw": { code: "SC3046", docsUrl: "https://supacloud.dev/errors/SC3046" },
  "effect-promise-return": { code: "SC3047", docsUrl: "https://supacloud.dev/errors/SC3047" },
  "effect-retry-target-required": { code: "SC3048", docsUrl: "https://supacloud.dev/errors/SC3048" },
  "effect-retryable-invalid": { code: "SC3049", docsUrl: "https://supacloud.dev/errors/SC3049" },
  "effect-retry-required": { code: "SC3050", docsUrl: "https://supacloud.dev/errors/SC3050" },
  "invalid-route-response-map": { code: "SC3024", docsUrl: "https://supacloud.dev/errors/SC3024" },
  "invalid-route-response-selector": { code: "SC3025", docsUrl: "https://supacloud.dev/errors/SC3025" },
  "conflicting-route-response-schema": { code: "SC3026", docsUrl: "https://supacloud.dev/errors/SC3026" },
  "duplicate-route-response-selector": { code: "SC3027", docsUrl: "https://supacloud.dev/errors/SC3027" },
  "unused-root-provider": { code: "SC5001", docsUrl: "https://supacloud.dev/errors/SC5001" },
  "duplicate-resource": { code: "SC8101", docsUrl: "https://supacloud.dev/errors/SC8101" },
  "unknown-resource": { code: "SC8102", docsUrl: "https://supacloud.dev/errors/SC8102" },
  "undeclared-resource-use": { code: "SC8103", docsUrl: "https://supacloud.dev/errors/SC8103" },
  "invalid-resource-kind": { code: "SC8104", docsUrl: "https://supacloud.dev/errors/SC8104" },
  "invalid-resource-operation": { code: "SC8105", docsUrl: "https://supacloud.dev/errors/SC8105" },
  "missing-environment-binding": { code: "SC8106", docsUrl: "https://supacloud.dev/errors/SC8106" },
  "unknown-environment-binding": { code: "SC8107", docsUrl: "https://supacloud.dev/errors/SC8107" },
  "invalid-environment-binding": { code: "SC8108", docsUrl: "https://supacloud.dev/errors/SC8108" },
  "invalid-feature-states": { code: "SC6101", docsUrl: "https://supacloud.dev/errors/SC6101" },
  "duplicate-feature-transition": { code: "SC6102", docsUrl: "https://supacloud.dev/errors/SC6102" },
  "invalid-feature-transition": { code: "SC6103", docsUrl: "https://supacloud.dev/errors/SC6103" },
  "feature-command-unresolved": { code: "SC6104", docsUrl: "https://supacloud.dev/errors/SC6104" },
  "feature-command-provider-unresolved": { code: "SC6128", docsUrl: "https://supacloud.dev/errors/SC6128" },
  "feature-command-provider-scope": { code: "SC6134", docsUrl: "https://supacloud.dev/errors/SC6134" },
  "feature-adapter-unresolved": { code: "SC6135", docsUrl: "https://supacloud.dev/errors/SC6135" },
  "feature-adapter-requirements-invalid": { code: "SC6136", docsUrl: "https://supacloud.dev/errors/SC6136" },
  "feature-adapter-provider-scope": { code: "SC6137", docsUrl: "https://supacloud.dev/errors/SC6137" },
  "feature-governance-drift": { code: "SC6105", docsUrl: "https://supacloud.dev/errors/SC6105" },
  "feature-persistence-invalid": { code: "SC6110", docsUrl: "https://supacloud.dev/errors/SC6110" },
  "feature-persistence-drift": { code: "SC6111", docsUrl: "https://supacloud.dev/errors/SC6111" },
  "feature-invalidation-tag-unresolved": { code: "SC6113", docsUrl: "https://supacloud.dev/errors/SC6113" },
  "feature-tenant-boundary-invalid": { code: "SC6112", docsUrl: "https://supacloud.dev/errors/SC6112" },
  "feature-tenant-boundary-drift": { code: "SC6127", docsUrl: "https://supacloud.dev/errors/SC6127" },
  "feature-query-tenant-boundary": { code: "SC6114", docsUrl: "https://supacloud.dev/errors/SC6114" },
  "feature-query-provider-unresolved": { code: "SC6130", docsUrl: "https://supacloud.dev/errors/SC6130" },
  "feature-query-provider-scope": { code: "SC6131", docsUrl: "https://supacloud.dev/errors/SC6131" },
  "feature-query-permission": { code: "SC6138", docsUrl: "https://supacloud.dev/errors/SC6138" },
  "feature-job-tenant-boundary": { code: "SC6115", docsUrl: "https://supacloud.dev/errors/SC6115" },
  "feature-command-tenant-boundary": { code: "SC6116", docsUrl: "https://supacloud.dev/errors/SC6116" },
  "feature-job-unresolved": { code: "SC6117", docsUrl: "https://supacloud.dev/errors/SC6117" },
  "feature-job-provider-unresolved": { code: "SC6129", docsUrl: "https://supacloud.dev/errors/SC6129" },
  "feature-job-provider-scope": { code: "SC6132", docsUrl: "https://supacloud.dev/errors/SC6132" },
  "feature-job-idempotency": { code: "SC6118", docsUrl: "https://supacloud.dev/errors/SC6118" },
  "feature-job-mode": { code: "SC6119", docsUrl: "https://supacloud.dev/errors/SC6119" },
  "feature-job-contract": { code: "SC6120", docsUrl: "https://supacloud.dev/errors/SC6120" },
  "feature-job-context": { code: "SC6121", docsUrl: "https://supacloud.dev/errors/SC6121" },
  "feature-database-source-required": { code: "SC6122", docsUrl: "https://supacloud.dev/errors/SC6122" },
  "feature-database-source-invalid": { code: "SC6123", docsUrl: "https://supacloud.dev/errors/SC6123" },
  "feature-database-table-invalid": { code: "SC6124", docsUrl: "https://supacloud.dev/errors/SC6124" },
  "feature-database-row-type-invalid": { code: "SC6125", docsUrl: "https://supacloud.dev/errors/SC6125" },
  "feature-invalidation-tags-required": { code: "SC6126", docsUrl: "https://supacloud.dev/errors/SC6126" },
  "feature-route-unresolved": { code: "SC6106", docsUrl: "https://supacloud.dev/errors/SC6106" },
  "feature-route-drift": { code: "SC6107", docsUrl: "https://supacloud.dev/errors/SC6107" },
  "invalid-feature-spec": { code: "SC6108", docsUrl: "https://supacloud.dev/errors/SC6108" },
};

const COMPILER_ERROR_DOCS_PREFIX = COMPILER_DIAGNOSTIC_CODES["circular-dependency"]!.docsUrl.slice(0, -6);
COMPILER_DIAGNOSTIC_CODES["streaming-route-transactional-command"] = {
  code: "SC3051",
  docsUrl: `${COMPILER_ERROR_DOCS_PREFIX}SC3051`,
};
COMPILER_DIAGNOSTIC_CODES["conflicting-route-stream-schema"] = {
  code: "SC3052",
  docsUrl: `${COMPILER_ERROR_DOCS_PREFIX}SC3052`,
};
COMPILER_DIAGNOSTIC_CODES["webmcp-input-property-collision"] = {
  code: "SC3053",
  docsUrl: `${COMPILER_ERROR_DOCS_PREFIX}SC3053`,
};
COMPILER_DIAGNOSTIC_CODES["aot-codec-unsupported"] = {
  code: "SC4101",
  docsUrl: `${COMPILER_ERROR_DOCS_PREFIX}SC4101`,
};
COMPILER_DIAGNOSTIC_CODES["aot-schema-fallback"] = {
  code: "SC4102",
  docsUrl: `${COMPILER_ERROR_DOCS_PREFIX}SC4102`,
};
COMPILER_DIAGNOSTIC_CODES["aspect-policy-conflict"] = {
  code: "SC4033",
  docsUrl: `${COMPILER_ERROR_DOCS_PREFIX}SC4033`,
};
COMPILER_DIAGNOSTIC_CODES["aspect-order-cycle"] = {
  code: "SC4034",
  docsUrl: `${COMPILER_ERROR_DOCS_PREFIX}SC4034`,
};
COMPILER_DIAGNOSTIC_CODES["aspect-ineligible-target"] = {
  code: "SC4035",
  docsUrl: `${COMPILER_ERROR_DOCS_PREFIX}SC4035`,
};
COMPILER_DIAGNOSTIC_CODES["aspect-target-contract-violation"] = {
  code: "SC4036",
  docsUrl: `${COMPILER_ERROR_DOCS_PREFIX}SC4036`,
};
COMPILER_DIAGNOSTIC_CODES["fabric-importer-violation"] = {
  code: "SC4037",
  docsUrl: `${COMPILER_ERROR_DOCS_PREFIX}SC4037`,
};
COMPILER_DIAGNOSTIC_CODES["explicit-aspect-order-violation"] = {
  code: "SC4038",
  docsUrl: `${COMPILER_ERROR_DOCS_PREFIX}SC4038`,
};
COMPILER_DIAGNOSTIC_CODES["experimental-dependency-usage"] = {
  code: "SC4039",
  docsUrl: `${COMPILER_ERROR_DOCS_PREFIX}SC4039`,
};
COMPILER_DIAGNOSTIC_CODES["rebac-missing-contract"] = {
  code: "SC4040",
  docsUrl: `${COMPILER_ERROR_DOCS_PREFIX}SC4040`,
};
COMPILER_DIAGNOSTIC_CODES["rebac-unknown-resource-param"] = {
  code: "SC4041",
  docsUrl: `${COMPILER_ERROR_DOCS_PREFIX}SC4041`,
};
COMPILER_DIAGNOSTIC_CODES["rebac-catalog-mismatch"] = {
  code: "SC4042",
  docsUrl: `${COMPILER_ERROR_DOCS_PREFIX}SC4042`,
};
COMPILER_DIAGNOSTIC_CODES["rebac-spec-invariant"] = {
  code: "SC4043",
  docsUrl: `${COMPILER_ERROR_DOCS_PREFIX}SC4043`,
};
COMPILER_DIAGNOSTIC_CODES["cache-missing-tenant-vary"] = {
  code: "SC4044",
  docsUrl: `${COMPILER_ERROR_DOCS_PREFIX}SC4044`,
};
COMPILER_DIAGNOSTIC_CODES["cache-tag-mismatch"] = {
  code: "SC4045",
  docsUrl: `${COMPILER_ERROR_DOCS_PREFIX}SC4045`,
};
COMPILER_DIAGNOSTIC_CODES["transactional-command-external-storage-write"] = {
  code: "SC4046",
  docsUrl: `${COMPILER_ERROR_DOCS_PREFIX}SC4046`,
};
COMPILER_DIAGNOSTIC_CODES["unprotected-storage-bucket"] = {
  code: "SC4047",
  docsUrl: `${COMPILER_ERROR_DOCS_PREFIX}SC4047`,
};
COMPILER_DIAGNOSTIC_CODES["queue-topology-mismatch"] = {
  code: "SC4048",
  docsUrl: `${COMPILER_ERROR_DOCS_PREFIX}SC4048`,
};
COMPILER_DIAGNOSTIC_CODES["outbox-job-schema-mismatch"] = {
  code: "SC4049",
  docsUrl: `${COMPILER_ERROR_DOCS_PREFIX}SC4049`,
};
COMPILER_DIAGNOSTIC_CODES["invalid-image-preset"] = {
  code: "SC4050",
  docsUrl: `${COMPILER_ERROR_DOCS_PREFIX}SC4050`,
};
COMPILER_DIAGNOSTIC_CODES["aspect-mutable-closure-state"] = {
  code: "SC4051",
  docsUrl: `${COMPILER_ERROR_DOCS_PREFIX}SC4051`,
};
COMPILER_DIAGNOSTIC_CODES["invalid-or-stale-diagnostic-suppression"] = {
  code: "SC4052",
  docsUrl: `${COMPILER_ERROR_DOCS_PREFIX}SC4052`,
};
COMPILER_DIAGNOSTIC_CODES["aspect-mutual-exclusion-violation"] = {
  code: "SC4053",
  docsUrl: `${COMPILER_ERROR_DOCS_PREFIX}SC4053`,
};
COMPILER_DIAGNOSTIC_CODES["unused-static-aspect"] = {
  code: "SC4054",
  docsUrl: `${COMPILER_ERROR_DOCS_PREFIX}SC4054`,
};
COMPILER_DIAGNOSTIC_CODES["arch-require-naming-convention"] = {
  code: "SC4216",
  docsUrl: `${COMPILER_ERROR_DOCS_PREFIX}SC4216`,
};
COMPILER_DIAGNOSTIC_CODES["arch-module-dependency"] = {
  code: "SC4217",
  docsUrl: `${COMPILER_ERROR_DOCS_PREFIX}SC4217`,
};
COMPILER_DIAGNOSTIC_CODES["arch-can-only-be-used-from"] = {
  code: "SC4240",
  docsUrl: `${COMPILER_ERROR_DOCS_PREFIX}SC4240`,
};
COMPILER_DIAGNOSTIC_CODES["arch-require-operation-aspects"] = {
  code: "SC4241",
  docsUrl: `${COMPILER_ERROR_DOCS_PREFIX}SC4241`,
};
COMPILER_DIAGNOSTIC_CODES["arch-experimental-api"] = {
  code: "SC4242",
  docsUrl: `${COMPILER_ERROR_DOCS_PREFIX}SC4242`,
};
COMPILER_DIAGNOSTIC_CODES["arch-naming-convention"] = {
  code: "SC4243",
  docsUrl: `${COMPILER_ERROR_DOCS_PREFIX}SC4243`,
};
COMPILER_DIAGNOSTIC_CODES["arch-forbid-sync-heavy-media"] = {
  code: "SC4244",
  docsUrl: `${COMPILER_ERROR_DOCS_PREFIX}SC4244`,
};
COMPILER_DIAGNOSTIC_CODES["arch-require-queue-governance"] = {
  code: "SC4245",
  docsUrl: `${COMPILER_ERROR_DOCS_PREFIX}SC4245`,
};
COMPILER_DIAGNOSTIC_CODES["arch-code-metrics-threshold"] = {
  code: "SC4249",
  docsUrl: `${COMPILER_ERROR_DOCS_PREFIX}SC4249`,
};
COMPILER_DIAGNOSTIC_CODES["arch-layer-violation"] = {
  code: "SC4250",
  docsUrl: `${COMPILER_ERROR_DOCS_PREFIX}SC4250`,
};
COMPILER_DIAGNOSTIC_CODES["arch-cannot-be-used-from"] = {
  code: "SC4251",
  docsUrl: `${COMPILER_ERROR_DOCS_PREFIX}SC4251`,
};
COMPILER_DIAGNOSTIC_CODES["arch-implement-contract"] = {
  code: "SC4252",
  docsUrl: `${COMPILER_ERROR_DOCS_PREFIX}SC4252`,
};
COMPILER_DIAGNOSTIC_CODES["contract-unknown-field"] = {
  code: "SC6014",
  docsUrl: `${COMPILER_ERROR_DOCS_PREFIX}SC6014`,
};
COMPILER_DIAGNOSTIC_CODES["contract-invalid-rule"] = {
  code: "SC6015",
  docsUrl: `${COMPILER_ERROR_DOCS_PREFIX}SC6015`,
};
COMPILER_DIAGNOSTIC_CODES["deprecated-route-response"] = {
  code: "SC9001",
  docsUrl: `${COMPILER_ERROR_DOCS_PREFIX}SC9001`,
};
COMPILER_DIAGNOSTIC_CODES["deprecated-type-safety-noop-option"] = {
  code: "SC9002",
  docsUrl: `${COMPILER_ERROR_DOCS_PREFIX}SC9002`,
};
COMPILER_DIAGNOSTIC_CODES["deprecated-database-url-env"] = {
  code: "SC9003",
  docsUrl: `${COMPILER_ERROR_DOCS_PREFIX}SC9003`,
};
COMPILER_DIAGNOSTIC_CODES["deprecated-elysia-host-target"] = {
  code: "SC9004",
  docsUrl: `${COMPILER_ERROR_DOCS_PREFIX}SC9004`,
};
COMPILER_DIAGNOSTIC_CODES["deprecated-legacy-allow-eval"] = {
  code: "SC9005",
  docsUrl: `${COMPILER_ERROR_DOCS_PREFIX}SC9005`,
};
COMPILER_DIAGNOSTIC_CODES["deprecated-delivery-legacy-allow-runtime-eval"] = {
  code: "SC9006",
  docsUrl: `${COMPILER_ERROR_DOCS_PREFIX}SC9006`,
};
COMPILER_DIAGNOSTIC_CODES["deprecated-openapi-eager-snapshots"] = {
  code: "SC9007",
  docsUrl: `${COMPILER_ERROR_DOCS_PREFIX}SC9007`,
};
COMPILER_DIAGNOSTIC_CODES["deprecated-legacy-rpc-boundary"] = {
  code: "SC9008",
  docsUrl: `${COMPILER_ERROR_DOCS_PREFIX}SC9008`,
};
COMPILER_DIAGNOSTIC_CODES["deprecated-dot-permission-syntax"] = {
  code: "SC9009",
  docsUrl: `${COMPILER_ERROR_DOCS_PREFIX}SC9009`,
};

interface ProviderRef {
  module: ModuleNode;
  provider: ProviderNode;
}

/**
 * Validates ApplicationGraph and produces diagnostics list.
 * In strict mode, warn-level diagnostics are promoted to error.
 */
export function validateGraph(
  graph: ApplicationGraph,
  options: boolean | ValidateOptions = false,
): Diagnostic[] {
  const strict = typeof options === "boolean" ? options : (options.strict ?? false);
  const generateOpenApi = typeof options === "object" && options.generateOpenApi === true;
  const permissionSyntax = typeof options === "object" ? options.permissions?.syntax : undefined;
  const diagnostics: Diagnostic[] = [];
  const checkPermissionSyntax = (
    permission: string | undefined,
    file: string,
    subject: string,
  ): void => {
    if (permissionSyntax === undefined || permission === undefined || permission.trim().length === 0) return;
    const valid = permissionSyntax === "colon"
      ? /^[a-z][a-z0-9._-]*:[a-z][a-z0-9._-]*$/.test(permission)
      : /^[a-z][a-z0-9_-]*(?:\.[a-z][a-z0-9_-]*)+$/.test(permission);
    if (valid) return;
    const meta = COMPILER_DIAGNOSTIC_CODES["invalid-permission-syntax"];
    diagnostics.push({
      severity: "error",
      code: "invalid-permission-syntax",
      message: `${subject} permission ${JSON.stringify(permission)} does not match configured ${permissionSyntax} syntax.`,
      file,
      suggestion: permissionSyntax === "colon"
        ? 'Use resource:action (for example "case:create") or change permissions.syntax to "dot" for a legacy dot-separated control plane.'
        : 'Use resource.action (for example "case.create") or change permissions.syntax to "colon" for the data-plane default.',
      ...(meta ? { errorCode: meta.code, docsUrl: meta.docsUrl } : {}),
    });
  };
  for (const module of graph.modules) {
    for (const owner of [...module.providers, ...module.controllers]) {
      if (owner.functionalInjects?.length) diagnostics.push({
        severity: "error", code: "runtime-injection-disallowed", errorCode: "SC2012",
        docsUrl: "https://supacloud.dev/errors/SC2012", file: owner.file,
        message: "Property inject() requires runtime token resolution. Compiled applications require constructor injection.",
        suggestion: "Move injected fields into typed constructor parameters with @Inject(TOKEN) where needed.",
      });
    }
  }

  let moduleBoundaries: ModuleBoundaryRule[] | undefined;
  if (typeof options === "object") {
    try {
      moduleBoundaries = resolveModuleBoundaries({
        ...(options.moduleBoundaryPreset ? { preset: options.moduleBoundaryPreset } : {}),
        ...(options.moduleBoundaries ? { rules: options.moduleBoundaries } : {}),
      });
    } catch (err) {
      const meta = COMPILER_DIAGNOSTIC_CODES["invalid-boundary-preset"];
      diagnostics.push({
        severity: "error",
        code: "invalid-boundary-preset",
        message: err instanceof Error ? err.message : String(err),
        ...(graph.modules[0] ? { file: graph.modules[0].file, line: graph.modules[0].line } : {}),
        ...(meta ? { errorCode: meta.code, docsUrl: meta.docsUrl } : {}),
      });
    }
  }

  // Global token -> provider index (duplicate registrations within same module reported by duplicate-token; index keeps first).
  const globalProviders = new Map<string, ProviderRef>();
  for (const module of graph.modules) {
    for (const provider of module.providers) {
      if (!globalProviders.has(provider.token)) {
        globalProviders.set(provider.token, { module, provider });
      }
    }
  }

  function resolveDep(module: ModuleNode, token: string, flags: { self?: boolean; skipSelf?: boolean } = {}, scope: Scope = "application"): ProviderRef | undefined {
    const resolved = resolveDependency(graph, module, token, scope, flags);
    return resolved.kind === "provider" ? resolved.target : undefined;
  }

  const error = (
    code: string,
    message: string,
    file?: string,
    line?: number,
    suggestion?: string,
    fix?: DiagnosticFix,
  ): void => {
    const meta = COMPILER_DIAGNOSTIC_CODES[code];
    diagnostics.push({
      severity: "error",
      code,
      message,
      ...(file === undefined ? {} : { file }),
      ...(line === undefined ? {} : { line }),
      ...(suggestion === undefined ? {} : { suggestion }),
      ...(meta ? { errorCode: meta.code, docsUrl: meta.docsUrl } : {}),
      ...(fix === undefined ? {} : { fix }),
    });
  };
  const warn = (
    code: string,
    message: string,
    file?: string,
    line?: number,
    suggestion?: string,
    fix?: DiagnosticFix,
  ): void => {
    const meta = COMPILER_DIAGNOSTIC_CODES[code];
    diagnostics.push({
      severity: strict ? "error" : "warn",
      code,
      message,
      ...(file === undefined ? {} : { file }),
      ...(line === undefined ? {} : { line }),
      ...(suggestion === undefined ? {} : { suggestion }),
      ...(meta ? { errorCode: meta.code, docsUrl: meta.docsUrl } : {}),
      ...(fix === undefined ? {} : { fix }),
    });
  };

  function validateDependencies(module: ModuleNode, owner: ProviderNode | ControllerNode): void {
    const ownerName = "token" in owner ? owner.token : owner.className;
    const fail = (code: string, message: string, suggestion?: string, fix?: DiagnosticFix) =>
      error(code, message, owner.file, "line" in owner ? owner.line : undefined, suggestion, fix);
    for (const [index, token] of owner.deps.entries()) {
      const flags = dependencyFlags(owner, token, index);
      if (flags.self && flags.skipSelf) {
        fail("conflicting-injection-flags", `${ownerName}: ${token} cannot use both @Self() and @SkipSelf().`);
        continue;
      }
      const resolution = resolveDependency(graph, module, token, owner.scope, flags);
      if (resolution.kind === "ambiguous") {
        fail("ambiguous-dependency", `${ownerName}: ${token} has multiple visible providers in ${resolution.candidates.map(item => item.module.name).join(", ")}. Declare an explicit local binding.`);
      } else if (resolution.kind === "context") {
        if (owner.scope !== resolution.scope) fail("scope-violation", `${ownerName} (${owner.scope}) cannot inject ${resolution.scope} context ${token}.`);
      } else if (resolution.kind === "provider") {
        const target = resolution.target;
        if (!scopeCanDependOn(owner.scope, target.provider.scope)) {
          fail("scope-violation", `${ownerName} (${owner.scope}) cannot depend on ${token} (${target.provider.scope}).`,
            "Keep execution context in its owning scope, or inject an application port and pass context explicitly.",
            "token" in owner ? { type: "change_provider_scope", targetFile: owner.file, provider: owner.token, from: owner.scope, to: target.provider.scope } : undefined);
        } else if (target.module !== module && target.provider.scope !== "application") {
          fail("cross-module-scoped-dependency", `${ownerName}: ${token} belongs to the ${target.provider.scope} scope of module ${target.module.name}. Keep scoped providers in their owning feature and share an application port.`);
        }
      } else if (resolution.kind === "missing" && !flags.optional) {
        const privateOwner = globalProviders.get(token);
        if (flags.self || flags.skipSelf) {
          fail(flags.self ? "self-dependency-violation" : "skip-self-dependency-violation",
            `${ownerName}: ${token} is not visible in ${module.name} with ${flags.self ? "@Self()" : "@SkipSelf()"}.`,
            "Provide a binding at the selected scope or correct the parameter modifier.");
        } else if (privateOwner) {
          const path = relative(dirname(module.file), privateOwner.module.file).replace(/\.(tsx?|mts|cts)$/, "").split(sep).join("/");
          fail("module-boundary", `${ownerName}: ${token} from ${privateOwner.module.name} is not visible in ${module.name}.`,
            `Import and explicitly export ${token} from ${privateOwner.module.name}.`, {
              type: "add_module_import", targetFile: module.file, module: privateOwner.module.name,
              provider: token, symbol: privateOwner.module.className, targetModule: module.name,
              importPath: path.startsWith(".") ? path : `./${path}`,
            });
        } else if (token.includes("TOKEN") || token.endsWith("Token") || (token.length > 2 && token === token.toUpperCase())) {
          fail("missing-token-factory", `InjectionToken '${token}' referenced by '${ownerName}' has no visible provider or default factory.`,
            `Provide '${token}' in @Module({ providers: [...] }) or declare it with new InjectionToken('${token}', { factory: () => ... }).`);
        } else {
          fail("unresolved-token", `${ownerName}: ${token} is not visible in ${module.name}.`,
            `Provide ${token} or declare it @Optional().`, { type: "add_provider", targetFile: module.file, token, module: module.name });
        }
      }
    }
  }

  const modulesByName = new Map<string, ModuleNode>();
  const commandsByName = new Map<string, { module: ModuleNode; className: string }>();
  const routesByKey = new Map<string, { module: ModuleNode; controller: ControllerNode }>();
  const declaredRoutes: Array<{ method: string; path: string; fullPath: string; rawFullPath: string; controller: ControllerNode; module: ModuleNode; handler: string; redirectTo?: string }> = [];

  function validateAspectDependencies(module: ModuleNode, aspect: AspectRefNode): void {
    if (!aspect.deps || aspect.deps.length === 0) return;
    const ownerScope: Scope = aspect.diScope ?? "application";
    const ownerName = `Aspect ${aspect.name}`;
    const fail = (code: string, message: string, suggestion?: string, fix?: DiagnosticFix) =>
      error(code, message, module.file, module.line, suggestion, fix);
    for (const [index, token] of aspect.deps.entries()) {
      const flags = dependencyFlags({ dependencyOptions: aspect.dependencyOptions }, token, index);
      if (flags.self && flags.skipSelf) {
        fail("conflicting-injection-flags", `${ownerName}: ${token} cannot use both @Self() and @SkipSelf().`);
        continue;
      }
      const resolution = resolveDependency(graph, module, token, ownerScope, flags);
      if (resolution.kind === "ambiguous") {
        fail("ambiguous-dependency", `${ownerName}: ${token} has multiple visible providers in ${resolution.candidates.map(item => item.module.name).join(", ")}. Declare an explicit local binding.`);
      } else if (resolution.kind === "context") {
        if (ownerScope !== resolution.scope) {
          fail("scope-violation", `${ownerName} (${ownerScope}) cannot inject ${resolution.scope} context ${token}.`);
        }
      } else if (resolution.kind === "provider") {
        const target = resolution.target;
        if (!scopeCanDependOn(ownerScope, target.provider.scope)) {
          fail(
            "scope-violation",
            `${ownerName} (${ownerScope}) cannot depend on ${token} (${target.provider.scope}).`,
            "Match defineInjectableAspect({ scope }) to the injected dependency scope, or inject an application-scoped port.",
          );
        } else if (target.module !== module && target.provider.scope !== "application") {
          fail(
            "cross-module-scoped-dependency",
            `${ownerName}: ${token} belongs to the ${target.provider.scope} scope of module ${target.module.name}. Keep scoped providers in their owning feature and share an application port.`,
          );
        }
      } else if (resolution.kind === "missing" && !flags.optional) {
        const privateOwner = globalProviders.get(token);
        if (flags.self || flags.skipSelf) {
          fail(
            flags.self ? "self-dependency-violation" : "skip-self-dependency-violation",
            `${ownerName}: ${token} is not visible in ${module.name} with ${flags.self ? "@Self()" : "@SkipSelf()"}.`,
            "Provide a binding at the selected scope or correct the dependency modifier.",
          );
        } else if (privateOwner) {
          const path = relative(dirname(module.file), privateOwner.module.file).replace(/\.(tsx?|mts|cts)$/, "").split(sep).join("/");
          fail(
            "module-boundary",
            `${ownerName}: ${token} from ${privateOwner.module.name} is not visible in ${module.name}.`,
            `Import and explicitly export ${token} from ${privateOwner.module.name}.`,
            {
              type: "add_module_import",
              targetFile: module.file,
              module: privateOwner.module.name,
              provider: token,
              symbol: privateOwner.module.className,
              targetModule: module.name,
              importPath: path.startsWith(".") ? path : `./${path}`,
            },
          );
        } else if (token.includes("TOKEN") || token.endsWith("Token") || (token.length > 2 && token === token.toUpperCase())) {
          fail(
            "missing-token-factory",
            `InjectionToken '${token}' referenced by '${ownerName}' has no visible provider or default factory.`,
            `Provide '${token}' in @Module({ providers: [...] }) or declare it with new InjectionToken('${token}', { factory: () => ... }).`,
          );
        } else {
          fail(
            "unresolved-token",
            `${ownerName}: ${token} is not visible in ${module.name}.`,
            `Provide ${token} or declare it optional in defineInjectableAspect({ deps: [{ token: ${token}, optional: true }] }).`,
            { type: "add_provider", targetFile: module.file, token, module: module.name },
          );
        }
      }
    }
  }

  function validateAspects(
    module: ModuleNode,
    aspects: AspectRefNode[] | undefined,
    file: string,
    kind?: "route" | "command" | "job",
    name?: string,
  ): void {
    for (const aspect of aspects ?? []) {
      if (aspect.operation && (aspect.operation.kind !== kind || aspect.operation.name !== name)) {
        error("aspect-operation-mismatch", `Aspect ${aspect.name} targets ${aspect.operation.kind} ${aspect.operation.name}, but is bound to ${kind ?? "module"} ${name ?? "boundary"}.`, file,
          undefined, "Bind typed aspects to their exact operation; use generic functions for module-wide aspects.");
      }
      if (aspect.diScope === "request") {
        if (kind === "job") {
          error(
            "scope-violation",
            `Aspect ${aspect.name} (request) cannot be woven onto job ${name ?? "boundary"} because background jobs execute in a job scope without an HTTP request scope.`,
            file,
            undefined,
            "Use scope: 'application' or scope: 'job' in defineInjectableAspect for job-bound aspects.",
          );
        } else if (kind === undefined && (module.jobs?.length ?? 0) > 0) {
          error(
            "scope-violation",
            `Module-wide aspect ${aspect.name} (request) cannot be applied to module ${module.name} because it declares background jobs without an HTTP request scope.`,
            file,
            module.line,
            "Use scope: 'application' for module-wide aspects on modules with jobs, or bind the request-scoped aspect to routes/commands only.",
          );
        }
      } else if (aspect.diScope === "job") {
        if (kind === "route" || kind === "command") {
          error(
            "scope-violation",
            `Aspect ${aspect.name} (job) cannot be woven onto ${kind} ${name ?? "boundary"} because HTTP routes and commands do not create a job scope.`,
            file,
            undefined,
            "Use scope: 'application' or scope: 'request' in defineInjectableAspect for route or command aspects.",
          );
        } else if (kind === undefined && (module.controllers.some((c) => c.routes.length > 0) || module.commands.length > 0)) {
          error(
            "scope-violation",
            `Module-wide aspect ${aspect.name} (job) cannot be applied to module ${module.name} because its routes/commands do not create a job scope.`,
            file,
            module.line,
            "Use scope: 'application' for module-wide aspects, or bind the job-scoped aspect to @Job boundaries only.",
          );
        }
      }
    }
  }

  for (const module of graph.modules) {
    validateAspects(module, module.aspects, module.file);
    for (const command of module.commands) validateAspects(module, command.aspects, module.file, "command", command.name);
    for (const job of module.jobs ?? []) validateAspects(module, job.aspects, module.file, "job", job.name);
    for (const controller of module.controllers) for (const route of controller.routes) {
      validateAspects(module, route.aspects, controller.file, "route", `${route.method} ${joinRoutePaths(controller.path, route.path)}`);
    }
    for (const aspect of collectModuleWovenAspects(module)) {
      validateAspectDependencies(module, aspect);
    }
    if (module.featureSpec) {
      for (const diagnostic of validateFeatureSpec(module.featureSpec, module)) {
        const meta = COMPILER_DIAGNOSTIC_CODES[diagnostic.code];
        diagnostics.push({ ...diagnostic, ...(meta ? { errorCode: meta.code, docsUrl: meta.docsUrl } : {}) });
      }
    }
    const previousModule = modulesByName.get(module.name);
    if (previousModule) {
      error(
        "duplicate-module",
        `模块名 ${module.name} 重复（首次声明于 ${previousModule.file}:${previousModule.line}）`,
        module.file,
        module.line,
      );
    } else {
      modulesByName.set(module.name, module);
    }

    for (const command of module.commands) {
      const previousName = commandsByName.get(command.name);
      if (previousName) {
        error(
          "duplicate-command",
          `command 名 ${command.name} 重复（首次由模块 ${previousName.module.name} 的 ${previousName.className} 声明）`,
          module.file,
          module.line,
        );
      } else {
        commandsByName.set(command.name, { module, className: command.className });
      }
    }

  }

  for (const module of graph.modules) {
    for (const controller of module.controllers) {
      for (const route of controller.routes) {
        // Malformed route path detection (SC3010, Angular Ivy Router style)
        if (route.path.includes("//") || controller.path.includes("//")) {
          error(
            "malformed-route-path",
            `Route ${route.method} ${route.path} has malformed path: contains consecutive slashes '//'.`,
            controller.file,
            undefined,
            "Remove duplicate consecutive slashes from the route path.",
          );
        } else if (/(^|\/):(\/|$)/.test(route.path) || route.path.endsWith("/:")) {
          error(
            "malformed-route-path",
            `Route ${route.method} ${route.path} has malformed path: parameter colon ':' is missing a parameter identifier.`,
            controller.file,
            undefined,
            "Specify a valid parameter name following the colon (e.g. ':id').",
          );
        } else if (route.path.includes("?") || route.path.includes("#")) {
          error(
            "malformed-route-path",
            `Route ${route.method} ${route.path} has malformed path: contains invalid URL query '?' or fragment '#' character.`,
            controller.file,
            undefined,
            "Declare query parameters using @Query() decorators instead of in the route path.",
          );
        }

        // Wildcard '**' position checking (SC3012, Angular Router style)
        if (route.path.includes("**")) {
          const segments = route.path.split("/").filter(Boolean);
          const wildcardIdx = segments.indexOf("**");
          if (wildcardIdx !== -1 && wildcardIdx !== segments.length - 1) {
            error(
              "wildcard-not-trailing",
              `Route ${route.method} '${route.path}' defines wildcard '**' in the middle of the path. In Angular Router semantics, wildcard '**' must be the trailing segment.`,
              controller.file,
              undefined,
              `Move the wildcard '**' to the end of the route path, e.g. '${segments.slice(0, wildcardIdx).join("/")}/**'.`,
            );
          }
        }

        const fullPath = joinRoutePaths(controller.path, route.path);
        const rawFullPath = joinRawRoutePaths(controller.path, route.path);
        // OpenAPI cannot distinguish parameter names or a wildcard at the same path position.
        const key = `${route.method} ${generateOpenApi ? fullPath.replace(/:[A-Za-z0-9_]+|\*$/g, "{}") : fullPath}`;

        // Detect OpenAPI-style {param} in route paths (SC3019)
        const openApiMatch = route.path.match(/\{([a-zA-Z0-9_]+)\}/);
        if (openApiMatch) {
          error(
            "missing-param-colon",
            `Route path '${route.path}' in '${controller.className}.${route.handler}' uses OpenAPI-style '{${openApiMatch[1]}}'. SupaCloud routes require Express/Angular-style ':${openApiMatch[1]}'.`,
            controller.file,
            undefined,
            `Replace '{${openApiMatch[1]}}' with ':${openApiMatch[1]}'.`,
          );
        }

        const previous = routesByKey.get(key);
        if (previous) {
          error(
            "duplicate-route",
            `路由 ${key} 重复（首次声明于模块 ${previous.module.name} 的 ${previous.controller.className}）`,
            controller.file,
          );
        } else {
          routesByKey.set(key, { module, controller });
        }

        // Shadowed route detection: specific route shadowed by earlier parameterized route on same HTTP method
        for (const prev of declaredRoutes) {
          if (prev.method === route.method && isRouteShadowed(prev.rawFullPath, rawFullPath)) {
            warn(
              "shadowed-route",
              `Route ${route.method} ${rawFullPath} (${controller.className}.${route.handler}) is shadowed by earlier parameterized route ${prev.method} ${prev.rawFullPath} (${prev.controller.className}.${prev.handler}) and will never be matched.`,
              controller.file,
              undefined,
              `Move specific route '${route.path}' before parameterized route '${prev.path}'.`,
            );
          }
        }
        declaredRoutes.push({
          method: route.method, path: route.path, fullPath, rawFullPath, controller, module, handler: route.handler,
          ...(route.redirectTo === undefined ? {} : { redirectTo: route.redirectTo }),
        });
        const featureTransition = featureTransitionForRoute(module, controller, route);
        const effectiveCommandRef = route.command ?? featureTransition?.command;
        const effectiveCommand = effectiveCommandRef === undefined ? undefined
          : module.commands.find((command) =>
            command.className === effectiveCommandRef || command.name === effectiveCommandRef);
        const effectiveIdempotency = route.idempotency ?? featureTransition?.idempotency;
        const effectivePermission = route.permission ?? effectiveCommand?.permission ?? featureTransition?.permission;
        checkPermissionSyntax(route.permission ?? effectiveCommand?.permission ?? featureTransition?.permission, controller.file, `Route ${key}`);
        const permissionRequired = route.auth !== "public" && route.auth !== "authenticated";
        if (typeof options === "object" && options.requireRoutePermissions === true && permissionRequired
          && (effectivePermission === undefined || effectivePermission.trim().length === 0)) {
          error(
            "route-missing-permission",
            `Route ${key} (${controller.className}.${route.handler}) must declare permission or auth: "public" | "authenticated" when requireRoutePermissions is enabled.`,
            controller.file,
            undefined,
            `Add permission: "resource.action" to the route decorator, bind a governed @Command with permission, or explicitly declare auth: "public" | "authenticated".`,
          );
        }

        if (route.command && !effectiveCommand) {
          error(
            "route-command-unresolved",
            `路由 ${key} 绑定的 command ${route.command} 未在模块 ${module.name} 声明`,
            controller.file,
          );
        }

        // Command transaction safety on safe HTTP methods (SC4006, Angular CQRS style)
        if ((route.method === "GET" || route.method === "HEAD") && effectiveCommand) {
          const boundCommand = effectiveCommand;
          if (boundCommand && boundCommand.transaction === "required") {
            error(
              "command-transaction-readonly",
              `GET route '${route.path}' in '${controller.className}.${route.handler}' binds mutating command '${boundCommand.name}' with transaction: 'required'. Mutating transactions are not permitted on read-only HTTP GET requests.`,
              controller.file,
              undefined,
              `Use POST, PUT, or PATCH for mutating command routes, or set transaction: 'none'.`,
            );
          }
        }

        // Streaming route transactional / idempotent command prohibition (SC3051)
        const isStreamingRoute = route.sse !== undefined || route.ndjson !== undefined;
        if (isStreamingRoute) {
          if (effectiveIdempotency === "required") {
            error(
              "streaming-route-transactional-command",
              `Streaming route ${key} (${controller.className}.${route.handler}) cannot declare idempotency: "required"; open-ended SSE/NDJSON streams cannot be buffered into execution_receipts.`,
              controller.file,
              undefined,
              `Remove idempotency: "required" from the streaming route and execute short-lived idempotent commands per yielded event if needed.`,
            );
          } else if (
            effectiveCommand
            && (
              effectiveCommand.transaction === "required"
              || effectiveCommand.idempotency === "required"
              || Boolean(effectiveCommand.audit)
            )
          ) {
            error(
              "streaming-route-transactional-command",
              `Streaming route ${key} (${controller.className}.${route.handler}) binds transactional/idempotent command '${effectiveCommand.name}'. Holding a database transaction or idempotency receipt across a long-lived SSE/NDJSON stream exhausts connection pools.`,
              controller.file,
              undefined,
              `Unbind command '${effectiveCommand.name}' from the streaming route and invoke short-lived reads or commands inside the async generator per event.`,
            );
          }
        }

        if (typeof options === "object" && options.allowRouteCommandBindings === false && route.command) {
          error(
            "route-command-binding-disallowed",
            `Route ${key} binds command ${route.command}, but route-level command bindings are disabled by policy. Use an application service (${controller.className}.${route.handler}, ${controller.file}).`,
            controller.file,
          );
        }

        if (route.redirectTo) {
          const target = route.redirectTo.replace(/\/+$/, "");
          const current = fullPath.replace(/\/+$/, "");
          if (target === current || target === route.path.replace(/\/+$/, "")) {
            error(
              "circular-route-redirect",
              `Route ${key} defines circular redirectTo '${route.redirectTo}'`,
              controller.file,
            );
          }
        }

        const pathParams = route.pathParams ?? [];
        const seenParams = new Set<string>();
        for (const p of pathParams) {
          if (seenParams.has(p)) {
            error(
              "duplicate-path-param",
              `Route ${route.method} '${route.path}' defines duplicate path parameter ':${p}'. Each parameter in a route path must be unique.`,
              controller.file,
              undefined,
              `Rename the duplicate parameter ':${p}' to a unique name (e.g. ':${p}Id').`,
            );
          }
          seenParams.add(p);
        }

        const paramBindings = route.paramBindings ?? [];

        for (const binding of paramBindings) {
          if (!binding || binding.trim().length === 0) {
            error(
              "unmatched-path-param-decorator",
              `Controller ${controller.className} handler ${route.handler} specifies an empty @Param() parameter binding.`,
              controller.file,
              undefined,
              `Specify a non-empty path parameter name matching a segment in route path '${route.path}'.`,
            );
          } else if (/[#?&=/\s]/.test(binding)) {
            error(
              "unmatched-path-param-decorator",
              `Controller ${controller.className} handler ${route.handler} specifies invalid @Param('${binding}') with illegal character. Path parameter names cannot contain '#', '?', '&', '=', '/', or whitespace.`,
              controller.file,
              undefined,
              `Rename path parameter binding '${binding}' to a valid identifier matching route path segment.`,
            );
          } else if (!pathParams.includes(binding)) {
            const suggestion = findClosestMatch(binding, pathParams);
            error(
              "unmatched-path-param",
              `Controller ${controller.className} handler ${route.handler} binds @Param('${binding}'), but route path '${route.path}' does not define parameter ':${binding}'.`,
              controller.file,
              undefined,
              suggestion ? `Did you mean @Param('${suggestion}')?` : undefined,
            );
          }
        }

        if (paramBindings.length > 0) {
          for (const param of pathParams) {
            if (!paramBindings.includes(param)) {
              warn(
                "missing-path-param",
                `Route path '${route.path}' defines parameter ':${param}', but handler ${controller.className}.${route.handler} does not bind it with @Param('${param}').`,
                controller.file,
                undefined,
                `Add @Param('${param}') to ${route.handler} arguments.`,
                {
                  type: "add_route_parameter_binding",
                  targetFile: controller.file,
                  controller: controller.className,
                  route: route.handler,
                  parameter: param,
                  binding: "param",
                },
              );
            }
          }
        }

        // Angular Ivy-style query parameter static validation (SC3013)
        const queryBindings = route.queryBindings ?? [];
        const seenQueries = new Set<string>();
        for (const q of queryBindings) {
          if (!q || q.trim().length === 0) {
            error(
              "invalid-query-param-name",
              `Controller ${controller.className} handler ${route.handler} specifies an empty @Query() parameter binding.`,
              controller.file,
              undefined,
              `Specify a non-empty parameter name in @Query('paramName').`,
            );
          } else if (/[#?&=/\s]/.test(q)) {
            error(
              "invalid-query-param-name",
              `Controller ${controller.className} handler ${route.handler} specifies invalid @Query('${q}') with illegal character. Query parameter names cannot contain '#', '?', '&', '=', '/', or whitespace.`,
              controller.file,
              undefined,
              `Rename query parameter '${q}' to a valid identifier name without reserved characters.`,
            );
          } else if (seenQueries.has(q)) {
            error(
              "duplicate-query-param-binding",
              `Controller ${controller.className} handler ${route.handler} specifies duplicate @Query('${q}') parameter binding. Each query parameter should only be bound once per handler.`,
              controller.file,
              undefined,
              `Remove or rename the duplicate @Query('${q}') parameter binding in ${route.handler}.`,
            );
          }
          seenQueries.add(q);
        }

        // Query parameter default value type validation (SC3015)
        if (route.queryDefaults && route.queryTransforms) {
          for (const [paramName, defVal] of Object.entries(route.queryDefaults)) {
            const transform = route.queryTransforms[paramName];
            if (transform === "number" && typeof defVal !== "number") {
              error(
                "invalid-query-default-type",
                `Controller ${controller.className} handler ${route.handler} specifies transform 'number' for @Query('${paramName}'), but default value '${String(defVal)}' is not a number.`,
                controller.file,
                undefined,
                `Provide a numeric default (e.g. default: 0) or change transform type to 'string'.`,
              );
            } else if (transform === "boolean" && typeof defVal !== "boolean") {
              error(
                "invalid-query-default-type",
                `Controller ${controller.className} handler ${route.handler} specifies transform 'boolean' for @Query('${paramName}'), but default value '${String(defVal)}' is not a boolean.`,
                controller.file,
                undefined,
                `Provide a boolean default (e.g. default: false) or change transform type.`,
              );
            }
          }
        }

        if (route.allowDeleteBody && (route.method !== "DELETE" || !route.body)) {
          error("invalid-delete-body-opt-in",
            `Route ${controller.className}.${route.handler} allowDeleteBody requires DELETE and an explicit body schema.`,
            controller.file);
        }
        if (effectiveIdempotency === "required"
          && (route.method === "GET" || route.method === "HEAD" || route.method === "OPTIONS")) {
          error("invalid-route-idempotency",
            `Route ${controller.className}.${route.handler} cannot require idempotency on HTTP ${route.method}.`,
            controller.file,
            undefined,
            `Use idempotency: "required" only on a mutation route.`);
        }
        if (route.parse === "none" && (route.body || route.hasBodyBinding || route.contract?.body !== "domain" || !route.contract.evidence?.trim())) {
          error("invalid-raw-body-contract",
            `Route ${controller.className}.${route.handler} parse: "none" requires domain body ownership and evidence, without a parsed body schema or @Body binding.`,
            controller.file);
        }
        if ((route.method === "GET" || route.method === "HEAD" || route.method === "OPTIONS" || (route.method === "DELETE" && !route.allowDeleteBody)) && (route.hasBodyBinding || route.body)) {
          error(
            "disallowed-body-on-get-delete",
            `Route handler ${controller.className}.${route.handler} binds @Body() or declares body schema on HTTP ${route.method} route '${route.path}'. Request bodies are not supported on ${route.method} requests.`,
            controller.file,
            undefined,
            `Use POST, PUT, or PATCH for routes accepting a request body, or bind parameters via @Query() / @Param().`,
            {
              type: "remove_route_body_binding",
              targetFile: controller.file,
              controller: controller.className,
              route: route.handler,
            },
          );
        }
        if (route.hasBodyBinding && (route.method === "GET" || route.method === "HEAD" || route.method === "OPTIONS")) {
          error(
            "invalid-body-binding",
            `Route handler ${controller.className}.${route.handler} binds @Body() on HTTP ${route.method} route '${route.path}'. Request bodies are not supported on ${route.method} requests.`,
            controller.file,
            undefined,
            `Use POST, PUT, or PATCH for routes accepting a request body, or bind parameters via @Query() / @Param().`,
            {
              type: "remove_route_body_binding",
              targetFile: controller.file,
              controller: controller.className,
              route: route.handler,
            },
          );
        } else if (route.hasBodyBinding && !route.body) {
          warn(
            "missing-body-schema",
            `Route handler ${controller.className}.${route.handler} binds @Body() on route '${route.path}', but route definition does not specify a body validation schema.`,
            controller.file,
            undefined,
            `Add schema to route options (e.g. body: Schema) for compile-time and runtime validation.`,
          );
        } else if (route.body && !route.hasBodyBinding && !route.command) {
          warn(
            "unused-route-schema",
            `Route '${route.path}' defines body schema '${route.body}', but handler ${controller.className}.${route.handler} does not bind @Body().`,
            controller.file,
            undefined,
            `Bind parameter with @Body() in ${controller.className}.${route.handler} or remove unused body schema option.`,
          );
        }
      }

      // Check for handler methods annotated with multiple distinct HTTP methods (SC3018)
      const handlerMethodMap = new Map<string, string[]>();
      for (const route of controller.routes) {
        const methods = handlerMethodMap.get(route.handler) ?? [];
        methods.push(route.method);
        handlerMethodMap.set(route.handler, methods);
      }
      for (const [handler, methods] of handlerMethodMap.entries()) {
        const uniqueMethods = Array.from(new Set(methods));
        if (uniqueMethods.length > 1) {
          warn(
            "conflicting-route-method",
            `Controller ${controller.className} handler '${handler}' is mapped to multiple HTTP methods: ${uniqueMethods.join(", ")}.`,
            controller.file,
            undefined,
            `Separate distinct HTTP methods into separate controller handlers.`,
          );
        }
      }

      if (typeof options === "object" && options.disallowControllerDirectDb) {
        for (const dep of controller.deps) {
          const isDbClient =
            dep === "DB_CLIENT" ||
            dep === "DatabaseClient" ||
            graph.tokenNames?.[dep] === "supacloud.db-client";
          if (isDbClient) {
            error(
              "controller-direct-db-access",
              `Controller ${controller.className} directly injects database client '${dep}', violating presentation layer separation (${controller.file})`,
              controller.file,
            );
          }
        }
      }

      validateDependencies(module, controller);
    }
  }

  // Unresolved route redirect target detection (Angular Router style)
  const allTargetPaths = declaredRoutes.map((r) => r.rawFullPath);
  for (const item of declaredRoutes) {
    if (item.redirectTo) {
      const target = item.redirectTo;
      if (target.startsWith("/") && !target.startsWith("//")) {
        const normalizedTarget = target.replace(/\/+$/, "") || "/";
        const matchesTarget = declaredRoutes.some((candidate) => {
          if (candidate.rawFullPath === normalizedTarget) return true;
          return routeMatchesTarget(candidate.rawFullPath, normalizedTarget);
        });
        if (!matchesTarget) {
          const suggestion = findClosestMatch(normalizedTarget, allTargetPaths);
          warn(
            "unresolved-route-redirect",
            `Route ${item.method} ${item.rawFullPath} (${item.controller.className}.${item.handler}) redirects to '${target}', but no matching route was found in the application graph.`,
            item.controller.file,
            undefined,
            suggestion ? `Did you mean '${suggestion}'?` : undefined,
          );
        }
      }
    }
  }

  // Multi-hop circular redirect detection (e.g. /a -> /b -> /a)
  const routeByRawPath = new Map<string, typeof declaredRoutes[0]>();
  for (const item of declaredRoutes) {
    if (!routeByRawPath.has(item.rawFullPath)) {
      routeByRawPath.set(item.rawFullPath, item);
    }
  }
  const reportedRedirectCycles = new Set<string>();
  for (const item of declaredRoutes) {
    if (item.redirectTo) {
      const chain = [item.rawFullPath];
      let curr = item;
      while (curr && curr.redirectTo) {
        const target = curr.redirectTo.replace(/\/+$/, "") || "/";
        if (chain.includes(target)) {
          const cycle = [...chain.slice(chain.indexOf(target)), target];
          if (cycle.length > 2) {
            const cycleKey = [...cycle].sort().join("|");
            if (!reportedRedirectCycles.has(cycleKey)) {
              reportedRedirectCycles.add(cycleKey);
              error(
                "circular-route-redirect",
                `Route redirect chain forms a cycle: ${cycle.join(" -> ")}`,
                item.controller.file,
                undefined,
                "Break the redirect loop by terminating at a concrete non-redirect route.",
              );
            }
          }
          break;
        }
        chain.push(target);
        const next = routeByRawPath.get(target);
        if (!next || !next.redirectTo) break;
        curr = next;
      }
    }
  }

  for (const module of graph.modules) {
    // duplicate-token: Same token registered multiple times within the same module.
    const seen = new Map<string, ProviderNode>();
    for (const provider of module.providers) {
      const first = seen.get(provider.token);
      if (first) {
        if (first.multi && provider.multi) {
          if (first.scope !== provider.scope) error("mixed-multi-provider-scopes", `Multi token ${provider.token} must use one scope in module ${module.name}.`, provider.file, provider.line);
          continue;
        }
        error(
          "duplicate-token",
          `模块 ${module.name} 重复注册 token ${provider.token}（首次注册于 ${first.file}:${first.line}）`,
          provider.file,
          provider.line,
          "If multiple providers are intended for this token, specify 'multi: true' on each provider definition (Angular multi-providers pattern).",
        );
      } else {
        seen.set(provider.token, provider);
      }
    }

    for (const provider of module.providers) validateDependencies(module, provider);
    for (const query of module.queries) {
      checkPermissionSyntax(query.permission, module.file, `Query ${query.name}`);
    }

    // command-missing-permission: Commands without permission declarations must not generate adoptable applications.
    for (const command of module.commands) {
      checkPermissionSyntax(command.permission, module.file, `Command ${command.name}`);
      if (!command.permission) {
        error(
          "command-missing-permission",
          `模块 ${module.name} 的 command ${command.name} (${command.className}) 未声明 permission`,
          module.file,
          module.line,
          "Add 'permission: string' to @Command({ ... }); every executable command must declare its authorization capability.",
          {
            type: "add_command_permission",
            targetFile: module.providers.find((provider) =>
              provider.useClass === command.className || provider.token === command.className)?.file ?? module.file,
            command: command.className,
            module: module.name,
            permission: `${module.name}:${command.name}`,
          },
        );
      }

      if (command.rpc && command.branches) {
        error("command-rpc-branches-conflict", `Command ${command.name} cannot declare both rpc and branches.`, module.file, module.line);
      }
      if (command.branchesFallback !== undefined && command.branchesFallback !== "reject" && command.branchesFallback !== "command") {
        error("command-branches-fallback-invalid", `Command ${command.name} has an invalid branches fallback.`, module.file, module.line);
      }
      const branchAdapters = command.branches ?? [];
      if (command.branchesFallback === "command" && branchAdapters.length === 0) {
        error("command-branches-fallback-without-branches", `Command ${command.name} declares a fallback without branches.`, module.file, module.line);
      }
      for (const branch of branchAdapters) {
        if (typeof options !== "object" ||
          !Object.hasOwn(options.commandCapabilities?.rpc ?? {}, branch.rpc)) {
          error("command-rpc-unavailable", `Command ${command.name} requires configured RPC adapter '${branch.rpc}'.`, module.file, module.line);
        }
      }
      if (command.rpc && (typeof options !== "object" ||
        !Object.hasOwn(options.commandCapabilities?.rpc ?? {}, command.rpc))) {
        error("command-rpc-unavailable", `Command ${command.name} requires configured RPC adapter '${command.rpc}'.`, module.file, module.line);
      }
      if (typeof options === "object" && options.commandCapabilities) {
        const hostCaps = options.commandCapabilities;
        const rpcCaps = command.rpc && Object.hasOwn(hostCaps.rpc ?? {}, command.rpc) ? hostCaps.rpc?.[command.rpc] : undefined;
        const branchCaps = branchAdapters.map((branch) => ({
          branch,
          capabilities: Object.hasOwn(hostCaps.rpc ?? {}, branch.rpc) ? hostCaps.rpc?.[branch.rpc] : undefined,
        }));
        for (const { branch, capabilities } of branchCaps) {
          if (capabilities?.boundary === "external" && (branch.transaction === "required" || capabilities.transaction === true)) {
            error("command-external-transaction",
              `Command ${command.name} branch '${branch.when}' calls an external service; use transaction: 'none'.`,
              module.file, module.line,
              "Use transaction: 'none' with durable intent and reconciliation.");
          }
          if (branch.audit && capabilities?.audit !== true) {
            error("command-audit-unsupported",
              `Command ${command.name} branch '${branch.when}' declares audit, but runtime audit persistence is unavailable.`,
              module.file, module.line);
          }
          if (branch.idempotency === "required" && capabilities?.idempotency !== true) {
            error("command-idempotency-unsupported",
              `Command ${command.name} branch '${branch.when}' declares idempotency, but receipt persistence is unavailable.`,
              module.file, module.line);
          }
          if (branch.transaction === "required" && capabilities?.transaction !== true) {
            error("command-transaction-unsupported",
              `Command ${command.name} branch '${branch.when}' declares transaction, but transaction support is unavailable.`,
              module.file, module.line);
          }
        }
        if (hostCaps.requirePersistentAdapters && (
          (command.rpc !== undefined && (!rpcCaps?.boundary || rpcCaps.audit !== true || rpcCaps.idempotency !== true))
          || (branchCaps.length > 0 && branchCaps.some(({ branch, capabilities }) =>
            !capabilities?.boundary || capabilities.audit !== true || capabilities.idempotency !== true
            || (capabilities.boundary === "database" && (capabilities.transaction !== true || branch.transaction !== "required"))
          ))
          || hostCaps.permission !== true || !command.permission
          || (branchCaps.length === 0 && (!command.audit || command.idempotency !== "required"))
          || (branchCaps.length > 0 && branchCaps.some(({ branch }) => !branch.audit || branch.idempotency !== "required"))
          || (branchCaps.length > 0 && branchCaps.some(({ capabilities }) =>
            capabilities?.boundary === "external" && capabilities.reconcile !== true))
          || (command.branchesFallback === "command" && (!command.audit || command.idempotency !== "required"
            || command.transaction !== "required" || hostCaps.audit !== true || hostCaps.idempotency !== true || hostCaps.transaction !== true))
          || (command.rpc !== undefined && rpcCaps?.boundary === "database" && (rpcCaps.transaction !== true || command.transaction !== "required"))
          || (command.rpc === undefined && branchCaps.length === 0 && (hostCaps.audit !== true || hostCaps.idempotency !== true
            || hostCaps.transaction !== true || command.transaction !== "required"))
          || (command.rpc !== undefined && rpcCaps?.boundary === "external" && rpcCaps.reconcile !== true)
        )) {
          error("command-persistence-required",
            `Command ${command.name} requires an explicit persistent adapter, permission, audit and idempotency policy.`,
            module.file, module.line,
            "Register a named database/external adapter, enable permission checks and declare permission, audit and required idempotency on the command.");
        }
        if (rpcCaps?.boundary === "external" && (command.transaction === "required" || rpcCaps.transaction === true)) {
          error("command-external-transaction",
            `Command ${command.name} calls an external service; use durable intent and reconciliation, not transaction: 'required'.`,
            module.file, module.line,
            "Use transaction: 'none' with createExternalCommand; recover with read-only reconciliation. Do not claim a database transaction covers a remote request.");
        }
        if (rpcCaps?.boundary === "external" && rpcCaps.reconcile !== true) {
          error(
            "command-reconcile-required",
            `Command ${command.name} uses an external adapter without a receipt reconciliation capability.`,
            module.file,
            module.line,
            "Declare reconcile: true only when the adapter can look up the same idempotency key and resolve unknown outcomes without redispatching.",
          );
        }
        const caps = command.rpc
          ? { permission: hostCaps.permission, audit: rpcCaps?.audit === true,
            transaction: rpcCaps?.transaction === true, idempotency: rpcCaps?.idempotency === true }
          : hostCaps;
        const location = `${command.className} (${module.file})`;
        if (command.permission && caps.permission === false) {
          error(
            "command-permission-unsupported",
            `Command ${command.name} declares permission, but runtime permission checks are unavailable (${location}).`,
            module.file,
            module.line,
          );
        }
        if (branchCaps.length === 0 && command.audit && caps.audit === false) {
          error(
            "command-audit-unsupported",
            `Command ${command.name} declares audit, but audit persistence is unavailable (${location}).`,
            module.file,
            module.line,
          );
        }
        if (branchCaps.length === 0 && command.idempotency === "required" && caps.idempotency === false) {
          error(
            "command-idempotency-unsupported",
            `Command ${command.name} declares idempotency, but idempotency receipt persistence is unavailable (${location}).`,
            module.file,
            module.line,
          );
        }
        if (branchCaps.length === 0 && command.transaction === "required") {
          if (caps.transaction === "rpc-only") {
            warn(
              "command-transaction-rpc-only",
              `Command ${command.name} declares transaction: 'required', but only DB RPC transactions are available; multi-table writes must use one DB RPC (${location}).`,
              module.file,
              module.line,
            );
          } else if (caps.transaction === false) {
            error(
              "command-transaction-unsupported",
              `Command ${command.name} declares transaction: 'required', but transaction support is unavailable (${location}).`,
              module.file,
              module.line,
            );
          }
        }
      }
    }
  }

  // module-boundary-violation: Architecture layering and dependency flow validation based on module tags and boundary rules.
  if (moduleBoundaries && moduleBoundaries.length > 0) {
    for (const module of graph.modules) {
      const sourceTags = module.tags ?? [];
      for (const importName of module.imports) {
        const targetModule = graph.modules.find((m) => m.name === importName);
        if (!targetModule) continue;
        const targetTags = targetModule.tags ?? [];

        for (const rule of moduleBoundaries) {
          const matchesSource = rule.sourceTag === "*" || sourceTags.includes(rule.sourceTag);
          if (!matchesSource) continue;

          if (rule.bannedDependenciesWithTags) {
            for (const bannedTag of rule.bannedDependenciesWithTags) {
              if (targetTags.includes(bannedTag)) {
                error(
                  "module-boundary-violation",
                  `模块 ${module.name} (tags: [${sourceTags.join(", ")}]) 禁止依赖带有标签 '${bannedTag}' 的模块 ${targetModule.name} (tags: [${targetTags.join(", ")}])`,
                  module.file,
                  module.line,
                );
              }
            }
          }

          if (rule.onlyDependOnLibsWithTags && rule.onlyDependOnLibsWithTags.length > 0) {
            const allowedTags = rule.onlyDependOnLibsWithTags;
            const hasAllowed = targetTags.some((t) => allowedTags.includes(t));
            if (!hasAllowed && targetTags.length > 0) {
              error(
                "module-boundary-violation",
                `模块 ${module.name} (tags: [${sourceTags.join(", ")}]) 仅允许依赖带有 [${rule.onlyDependOnLibsWithTags.join(", ")}] 标签的模块，但模块 ${targetModule.name} 的标签为 [${targetTags.join(", ")}]`,
                module.file,
                module.line,
              );
            }
          }
        }
      }
    }
  }

  // Colocated Module Fabric importer contracts (`SC4037` — Metalama CanOnlyBeUsedFrom / CannotBeUsedFrom equivalent,
  // covering direct imports, module/token re-exports, providedIn: "root" cross-module resolution, and includeTransitive)
  const describeFabricAccessVerb = (edge: ModuleFabricAccessEdge): string => {
    switch (edge.kind) {
      case "direct-import":
        return `cannot import module "${edge.target.name}"`;
      case "re-exported-module":
        return `cannot consume module "${edge.target.name}" via re-export chain (${edge.chain.join(" -> ")})`;
      case "re-exported-provider":
        return `cannot consume module "${edge.target.name}" via re-exported provider "${edge.token}"`;
      case "root-provider":
        return `cannot consume module "${edge.target.name}" via providedIn: "root" provider "${edge.token}"`;
      case "transitive-import":
        return `cannot transitively depend on module "${edge.target.name}" via import chain (${edge.chain.join(" -> ")})`;
    }
  };

  for (const targetModule of graph.modules) {
    const importerRule = targetModule.fabric?.importers;
    if (!importerRule) continue;
    const rationale = importerRule.message ? ` (${importerRule.message})` : "";
    const accessEdges = collectModuleConsumers(graph, targetModule, {
      includeTransitive: importerRule.includeTransitive === true,
    });

    for (const edge of accessEdges) {
      const consumer = edge.consumer;
      const sourceTags = consumer.tags ?? [];
      const accessVerb = describeFabricAccessVerb(edge);
      const directRemoveFix: DiagnosticFix | undefined = edge.kind === "direct-import"
        ? {
            type: "remove_module_import",
            targetFile: consumer.file,
            targetModule: consumer.name,
            importedModule: targetModule.name,
            ...(targetModule.className ? { importedSymbol: targetModule.className } : {}),
          }
        : undefined;

      if (importerRule.onlyModules && importerRule.onlyModules.length > 0 && !importerRule.onlyModules.includes(consumer.name)) {
        error(
          "fabric-importer-violation",
          `Module "${consumer.name}" ${accessVerb}: colocated fabric.importers.onlyModules restricts access to [${importerRule.onlyModules.join(", ")}]${rationale}.`,
          consumer.file,
          consumer.line,
          `Remove the dependency on "${targetModule.name}" from @Module("${consumer.name}"), encapsulate it behind an authorized facade module, or add "${consumer.name}" to "${targetModule.name}" fabric.importers.onlyModules.`,
          directRemoveFix,
        );
      }

      if (importerRule.forbidModules && importerRule.forbidModules.length > 0 && importerRule.forbidModules.includes(consumer.name)) {
        error(
          "fabric-importer-violation",
          `Module "${consumer.name}" ${accessVerb}: colocated fabric.importers.forbidModules explicitly forbids "${consumer.name}"${rationale}.`,
          consumer.file,
          consumer.line,
          `Decouple @Module("${consumer.name}") from "${targetModule.name}" or remove "${consumer.name}" from "${targetModule.name}" fabric.importers.forbidModules.`,
          directRemoveFix,
        );
      }

      if (importerRule.onlyModulesWithTags && importerRule.onlyModulesWithTags.length > 0) {
        const hasAllowedTag = sourceTags.some((tag) => importerRule.onlyModulesWithTags!.includes(tag));
        if (!hasAllowedTag) {
          error(
            "fabric-importer-violation",
            `Module "${consumer.name}" (tags: [${sourceTags.join(", ") || "none"}]) ${accessVerb}: colocated fabric.importers.onlyModulesWithTags requires one of [${importerRule.onlyModulesWithTags.join(", ")}]${rationale}.`,
            consumer.file,
            consumer.line,
            `Add an authorized tag from [${importerRule.onlyModulesWithTags.join(", ")}] to @Module("${consumer.name}"), or remove the dependency on "${targetModule.name}".`,
            directRemoveFix,
          );
        }
      }

      if (importerRule.forbidModulesWithTags && importerRule.forbidModulesWithTags.length > 0) {
        for (const forbiddenTag of importerRule.forbidModulesWithTags) {
          if (sourceTags.includes(forbiddenTag)) {
            error(
              "fabric-importer-violation",
              `Module "${consumer.name}" (tags: [${sourceTags.join(", ")}]) ${accessVerb}: colocated fabric.importers.forbidModulesWithTags forbids tag "${forbiddenTag}"${rationale}.`,
              consumer.file,
              consumer.line,
              `Decouple @Module("${consumer.name}") from "${targetModule.name}" via a public domain port or remove forbidden tag "${forbiddenTag}".`,
              directRemoveFix,
            );
          }
        }
      }
    }
  }

  // Metalama [Experimental] compile-time opt-in gate (`SC4039`):
  // Blocks cross-module imports, cross-module DI injection, and external/cross-module aspect weaving
  // of experimental modules/providers/commands/jobs/aspects unless listed in consumer `allowExperimental`.
  const isSameFeatureDirectory = (modFileRaw: string, candidateFileRaw: string | undefined): boolean => {
    if (!candidateFileRaw) return false;
    const normMod = modFileRaw.replaceAll("\\", "/").replace(/^\.\//, "");
    const normCand = candidateFileRaw.replaceAll("\\", "/").replace(/^\.\//, "");
    if (normMod === normCand) return true;
    const slashIdx = normMod.lastIndexOf("/");
    if (slashIdx <= 0) return false;
    const modDir = normMod.slice(0, slashIdx + 1);
    return normCand.startsWith(modDir);
  };
  const consumerAllowsExperimental = (
    consumer: ModuleNode,
    identifiers: readonly (string | undefined)[],
  ): boolean => {
    const allow = consumer.allowExperimental;
    if (!allow || allow.length === 0) return false;
    if (allow.includes("*")) return true;
    return identifiers.some((id) => Boolean(id && allow.includes(id)));
  };

  const reportedExperimentalPairs = new Set<string>();
  for (const targetModule of graph.modules) {
    if (!targetModule.experimental) continue;
    for (const edge of collectModuleConsumers(graph, targetModule)) {
      const consumer = edge.consumer;
      if (consumer.className === "SupaCloudRootProviders") continue;
      if (consumerAllowsExperimental(consumer, [targetModule.name, targetModule.className])) continue;
      const pairKey = `mod:${consumer.name}->${targetModule.name}`;
      if (reportedExperimentalPairs.has(pairKey)) continue;
      reportedExperimentalPairs.add(pairKey);
      error(
        "experimental-dependency-usage",
        `Module "${consumer.name}" depends on experimental module "${targetModule.name}" (${targetModule.experimental}) without opting in via allowExperimental.`,
        consumer.file,
        consumer.line,
        `Add allowExperimental: [${JSON.stringify(targetModule.name)}] to @Module("${consumer.name}") to explicitly opt in.`,
        {
          type: "allow_experimental_dependency",
          targetFile: consumer.file,
          targetModule: consumer.name,
          dependency: targetModule.name,
        },
      );
    }
  }

  for (const consumer of graph.modules) {
    if (consumer.className === "SupaCloudRootProviders") continue;
    const checkExperimentalDep = (
      token: string,
      scope: Scope,
      flags: { self?: boolean; skipSelf?: boolean },
      ownerFile: string,
      ownerLine?: number,
    ): void => {
      const res = resolveDependency(graph, consumer, token, scope, flags);
      if (res.kind !== "provider") return;
      const targetProv = res.target.provider;
      const targetMod = res.target.module;
      if (!targetProv.experimental) return;
      if (targetMod.name === consumer.name) return;
      if (targetMod.className === "SupaCloudRootProviders" && isSameFeatureDirectory(consumer.file, targetProv.file)) {
        return;
      }
      if (consumerAllowsExperimental(consumer, [targetProv.token, targetProv.useClass, targetMod.name, targetMod.className])) {
        return;
      }
      const pairKey = `prov:${consumer.name}->${targetProv.token}`;
      if (reportedExperimentalPairs.has(pairKey)) return;
      reportedExperimentalPairs.add(pairKey);
      error(
        "experimental-dependency-usage",
        `Module "${consumer.name}" injects experimental provider "${targetProv.token}" (${targetProv.experimental}) from "${targetMod.name}" without opting in via allowExperimental.`,
        ownerFile,
        ownerLine,
        `Add allowExperimental: [${JSON.stringify(targetProv.token)}] to @Module("${consumer.name}") to explicitly opt in.`,
        {
          type: "allow_experimental_dependency",
          targetFile: consumer.file,
          targetModule: consumer.name,
          dependency: targetProv.token,
        },
      );
    };

    for (const owner of [...consumer.providers, ...consumer.controllers]) {
      const ownerLine = "line" in owner ? owner.line : undefined;
      for (const [idx, dep] of owner.deps.entries()) {
        checkExperimentalDep(dep, owner.scope, dependencyFlags(owner, dep, idx), owner.file, ownerLine);
      }
      if ("useExisting" in owner && owner.useExisting) {
        checkExperimentalDep(owner.useExisting, owner.scope, {}, owner.file, ownerLine);
      }
    }

    for (const aspect of collectModuleWovenAspects(consumer)) {
      const aspectScope = aspect.diScope ?? "application";
      for (const [idx, dep] of (aspect.deps ?? []).entries()) {
        checkExperimentalDep(dep, aspectScope, dependencyFlags({ dependencyOptions: aspect.dependencyOptions }, dep, idx), consumer.file, consumer.line);
      }
      if (!aspect.experimental) continue;
      const aspectLocalFile = aspect.file ?? (aspect.importPath ? `${aspect.importPath}.ts` : undefined);
      const isSameModuleAspect = aspect.importModule === undefined && isSameFeatureDirectory(consumer.file, aspectLocalFile);
      if (isSameModuleAspect) continue;
      if (consumerAllowsExperimental(consumer, [aspect.name, aspect.importModule])) continue;
      const pairKey = `asp:${consumer.name}->${aspect.name}`;
      if (reportedExperimentalPairs.has(pairKey)) continue;
      reportedExperimentalPairs.add(pairKey);
      error(
        "experimental-dependency-usage",
        `Module "${consumer.name}" weaves experimental aspect "${aspect.name}" (${aspect.experimental}) without opting in via allowExperimental.`,
        consumer.file,
        consumer.line,
        `Add allowExperimental: [${JSON.stringify(aspect.name)}] to @Module("${consumer.name}") to explicitly opt in.`,
        {
          type: "allow_experimental_dependency",
          targetFile: consumer.file,
          targetModule: consumer.name,
          dependency: aspect.name,
        },
      );
    }
  }

  // Angular Ivy-style Tree-Shaking: Detect unreferenced root providers
  const referencedTokens = new Set<string>();
  const markReferenced = (token: string) => {
    for (const alias of expandCanonicalTokenAliases(token)) referencedTokens.add(alias);
  };
  for (const mod of graph.modules) {
    for (const exp of mod.exports) markReferenced(exp);
    for (const ctrl of mod.controllers) {
      for (const d of ctrl.deps ?? []) markReferenced(d);
      for (const d of ctrl.optionalDeps ?? []) markReferenced(d);
      for (const d of ctrl.selfDeps ?? []) markReferenced(d);
      for (const d of ctrl.skipSelfDeps ?? []) markReferenced(d);
      for (const d of ctrl.hostDeps ?? []) markReferenced(d);
    }
    for (const p of mod.providers) {
      for (const d of p.deps ?? []) markReferenced(d);
      for (const d of p.optionalDeps ?? []) markReferenced(d);
      for (const d of p.selfDeps ?? []) markReferenced(d);
      for (const d of p.skipSelfDeps ?? []) markReferenced(d);
      for (const d of p.hostDeps ?? []) markReferenced(d);
      if (p.useExisting) markReferenced(p.useExisting);
    }
    for (const aspect of collectModuleWovenAspects(mod)) {
      for (const d of aspect.deps ?? []) markReferenced(d);
    }
  }

  for (const mod of graph.modules) {
    for (const provider of mod.providers) {
      if (provider.providedIn === "root" && !provider.multi && !referencedTokens.has(provider.token) && !provider.exported) {
        warn(
          "unused-root-provider",
          `Root provider "${provider.token}" is declared with providedIn: 'root' but is never injected or depended on by any module, controller, or command.`,
          provider.file,
          provider.line,
          `Inject "${provider.token}" in a service or controller, export it, or remove providedIn: 'root' to enable tree-shaking.`,
        );
      }
    }
  }

  // Angular Ivy-style export validation (SC2006)
  for (const module of graph.modules) {
    for (const expToken of module.exports) {
      const exportedModule = graph.modules.find(item => item.name === expToken || item.className === expToken);
      if (exportedModule && module.imports.includes(exportedModule.name)) continue;
      const resolved = exportedProviders(graph, module, expToken);
      if (resolved.length === 1) continue;
      if (resolved.length > 1) {
        error("ambiguous-dependency", `Module ${module.name} re-exports ambiguous token ${expToken}.`, module.file, module.line);
        continue;
      }

      error(
        "export-unprovided-token",
        `Module '${module.name}' exports token '${expToken}', but it is neither provided in '${module.name}' nor imported from an imported module.`,
        module.file,
        module.line,
        `Add a provider for '${expToken}' to '${module.name}.providers', or remove '${expToken}' from exports.`,
      );
    }
  }

  // Angular Ivy-style useExisting target validation (SC2007)
  for (const module of graph.modules) {
    for (const provider of module.providers) {
      if (provider.useExisting) {
        const target = provider.useExisting;
        if (target === provider.token) {
          error(
            "self-referencing-alias",
            `Module '${module.name}' defines provider '${provider.token}' with useExisting referencing itself.`,
            provider.file ?? module.file,
            provider.line ?? module.line,
            `Change useExisting to reference a different provider token, or remove the self-referencing alias.`,
          );
        } else {
          const resolved = resolveDep(module, target);
          if (!resolved && !graph.externalTokens.includes(target)) {
            error(
              "unresolved-alias-target",
              `Module '${module.name}' defines provider '${provider.token}' with useExisting: '${target}', but '${target}' is neither provided in '${module.name}' nor imported from an imported module.`,
              provider.file ?? module.file,
              provider.line ?? module.line,
              `Add a provider for '${target}' to '${module.name}.providers' or an imported module, or update useExisting to reference an available token.`,
            );
          }
        }
      }
    }
  }

  diagnostics.push(...detectCycles(graph, resolveDep));
  diagnostics.push(...detectExistingAliasCycles(graph, resolveDep));
  diagnostics.push(...detectModuleCycles(graph));
  if (typeof options === "object" && options.detectOrphanModules) {
    diagnostics.push(...detectOrphanModules(graph));
  }
  diagnostics.push(...validateRebacOperationContracts(graph));
  diagnostics.push(...validateInfraOperationContracts(graph, typeof options === "object" ? options : undefined));
  diagnostics.push(...validateWebMcpInputCollisions(graph, typeof options === "object" ? {
    ...(options.generateWebMcp !== undefined ? { generateWebMcp: options.generateWebMcp } : {}),
    ...(options.webMcp !== undefined ? { webMcp: options.webMcp } : {}),
    ...(options.contracts !== undefined ? { contracts: options.contracts } : {}),
  } : {}));
  return diagnostics;
}

function joinRoutePaths(prefix: string, path: string): string {
  const joined = `${prefix}/${path}`.replace(/\/{2,}/g, "/");
  const normalized = joined.length > 1 ? joined.replace(/\/+$/, "") : joined;
  return normalized.replace(/:[^/]+/g, ":param");
}

function joinRawRoutePaths(prefix: string, path: string): string {
  const joined = `${prefix}/${path}`.replace(/\/{2,}/g, "/");
  return joined.length > 1 ? joined.replace(/\/+$/, "") : joined;
}

/**
 * Detects if laterPath is shadowed by earlierPath on the same HTTP method.
 * E.g., earlierPath="/users/:id" shadows laterPath="/users/profile".
 * But earlierPath="/users/profile" does NOT shadow laterPath="/users/:id".
 */
function isRouteShadowed(earlierPath: string, laterPath: string): boolean {
  const earlierSegments = earlierPath.split("/").filter(Boolean);
  const laterSegments = laterPath.split("/").filter(Boolean);

  if (earlierSegments.length !== laterSegments.length) {
    return false;
  }

  let hasParamShadowing: boolean = false;
  for (let i: number = 0; i < earlierSegments.length; i += 1) {
    const e = earlierSegments[i];
    const l = laterSegments[i];
    if (e === undefined || l === undefined) return false;

    if (e === l) {
      continue;
    }
    if (e.startsWith(":") && !l.startsWith(":")) {
      hasParamShadowing = true;
      continue;
    }
    return false;
  }

  return hasParamShadowing;
}

function routeMatchesTarget(routePattern: string, targetPath: string): boolean {
  const pSegs = routePattern.split("/").filter(Boolean);
  const tSegs = targetPath.split("/").filter(Boolean);
  if (pSegs.length !== tSegs.length) return false;
  for (let i: number = 0; i < pSegs.length; i += 1) {
    if (pSegs[i]?.startsWith(":")) continue;
    if (pSegs[i] !== tSegs[i]) return false;
  }
  return true;
}

/** Provider-level circular dependency detection (DFS, reporting cycle path). */
function detectCycles(
  graph: ApplicationGraph,
  resolveDep: (
    module: ModuleNode,
    token: string,
    flags?: { self?: boolean; skipSelf?: boolean },
    scope?: Scope,
  ) => ProviderRef | undefined,
): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const nodeId = (ref: ProviderRef) => `${ref.module.name}:${ref.provider.token}:${ref.module.providers.indexOf(ref.provider)}`;
  const nodes: ProviderRef[] = graph.modules.flatMap((module) =>
    module.providers.map((provider) => ({ module, provider })),
  );

  const state = new Map<string, "visiting" | "done">();
  const stack: ProviderRef[] = [];
  const reported = new Set<string>();

  const visit = (ref: ProviderRef): void => {
    const id = nodeId(ref);
    if (state.get(id) === "done") return;
    if (state.get(id) === "visiting") {
      const cycleStart = stack.findIndex((item) => nodeId(item) === id);
      const cycle = [...stack.slice(cycleStart), ref];
      const path = cycle.map((item) => item.provider.token).join(" -> ");
      const cycleKey = cycle
        .map((item) => nodeId(item))
        .sort()
        .join("|");
      if (!reported.has(cycleKey)) {
        reported.add(cycleKey);
        const meta = COMPILER_DIAGNOSTIC_CODES["circular-dependency"];
        diagnostics.push({
          severity: "error",
          code: "circular-dependency",
          message: `provider 循环依赖: ${path}`,
          file: ref.provider.file,
          line: ref.provider.line,
          suggestion: "Break the cycle by extracting a shared port. @Optional() does not break a cycle when the provider exists.",
          ...(meta ? { errorCode: meta.code, docsUrl: meta.docsUrl } : {}),
        });
      }
      return;
    }
    state.set(id, "visiting");
    stack.push(ref);
    for (const [index, dep] of ref.provider.deps.entries()) {
      const resolved = resolveDep(ref.module, dep, dependencyFlags(ref.provider, dep, index), ref.provider.scope);
      if (resolved) {
        for (const provider of resolved.module.providers.filter(item => item.token === resolved.provider.token)) {
          visit({ module: resolved.module, provider });
        }
      }
    }
    stack.pop();
    state.set(id, "done");
  };

  for (const ref of nodes) visit(ref);
  return diagnostics;
}

/** Provider-level circular alias detection for useExisting (DFS, reporting cycle path). */
function detectExistingAliasCycles(
  graph: ApplicationGraph,
  resolveDep: (module: ModuleNode, token: string) => ProviderRef | undefined,
): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const existingProviders: ProviderRef[] = [];
  for (const module of graph.modules) {
    for (const provider of module.providers) {
      if (provider.useExisting) {
        existingProviders.push({ module, provider });
      }
    }
  }

  const reported = new Set<string>();

  for (const start of existingProviders) {
    const visited: string[] = [start.provider.token];
    let current: ProviderRef | undefined = start;

    while (current && current.provider.useExisting) {
      const targetToken = current.provider.useExisting;
      if (visited.includes(targetToken)) {
        const cycle = [...visited.slice(visited.indexOf(targetToken)), targetToken];
        const cycleKey = [...cycle].sort().join("|");
        if (!reported.has(cycleKey)) {
          reported.add(cycleKey);
          const meta = COMPILER_DIAGNOSTIC_CODES["circular-existing-alias"];
          diagnostics.push({
            severity: "error",
            code: "circular-existing-alias",
            message: `Provider alias cycle detected in useExisting: ${cycle.join(" -> ")}`,
            file: start.provider.file,
            line: start.provider.line,
            suggestion: "Break the alias cycle by pointing useExisting to a concrete provider instead of a circular alias.",
            ...(meta ? { errorCode: meta.code, docsUrl: meta.docsUrl } : {}),
          });
        }
        break;
      }

      visited.push(targetToken);
      current = resolveDep(current.module, targetToken);
    }
  }

  return diagnostics;
}

/** Module-level circular import detection (DFS, reporting import cycle). */
function detectModuleCycles(graph: ApplicationGraph): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const moduleMap = new Map<string, ModuleNode>(graph.modules.map((m) => [m.name, m]));
  const state = new Map<string, "visiting" | "done">();
  const stack: string[] = [];
  const reported = new Set<string>();

  const visit = (name: string): void => {
    if (state.get(name) === "done") return;
    if (state.get(name) === "visiting") {
      const cycleStart = stack.indexOf(name);
      const cycle = [...stack.slice(cycleStart), name];
      const cycleKey = [...cycle].sort().join("|");
      if (!reported.has(cycleKey)) {
        reported.add(cycleKey);
        const mod = moduleMap.get(name);
        const meta = COMPILER_DIAGNOSTIC_CODES["circular-module-import"];
        diagnostics.push({
          severity: "error",
          code: "circular-module-import",
          message: `Module initialization cycle detected: ${cycle.join(" -> ")}`,
          ...(mod ? { file: mod.file, line: mod.line } : {}),
          suggestion: "Refactor module imports and implicit root dependencies into a unidirectional acyclic graph.",
          ...(meta ? { errorCode: meta.code, docsUrl: meta.docsUrl } : {}),
        });
      }
      return;
    }

    state.set(name, "visiting");
    stack.push(name);
    const mod = moduleMap.get(name);
    if (mod) {
      for (const importName of moduleDependencies(graph, mod)) {
        if (moduleMap.has(importName)) {
          visit(importName);
        }
      }
    }
    stack.pop();
    state.set(name, "done");
  };

  for (const mod of graph.modules) {
    visit(mod.name);
  }
  return diagnostics;
}

/** Detects modules declared in the application that are unreachable from root modules. */
function detectOrphanModules(graph: ApplicationGraph): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const rootModules = graph.modules.filter(
    (m) =>
      (m.tags && (m.tags.includes("type:root") || m.tags.includes("type:app"))) ||
      m.name === "app" ||
      m.name === "root",
  );
  if (rootModules.length === 0) return diagnostics;

  const reachable = new Set<string>();
  const moduleMap = new Map<string, ModuleNode>(graph.modules.map((m) => [m.name, m]));
  const queue: string[] = rootModules.map((m) => m.name);
  for (const root of rootModules) {
    reachable.add(root.name);
  }

  let head = 0;
  while (head < queue.length) {
    const current = queue[head++];
    if (!current) continue;
    const mod = moduleMap.get(current);
    if (!mod) continue;
    for (const imp of mod.imports) {
      if (!reachable.has(imp)) {
        reachable.add(imp);
        queue.push(imp);
      }
    }
  }

  for (const mod of graph.modules) {
    if (!reachable.has(mod.name)) {
      const meta = COMPILER_DIAGNOSTIC_CODES["orphan-module"];
      const targetRoot = rootModules[0];
      let fix: DiagnosticFix | undefined;
      if (targetRoot?.file && mod.className && mod.file) {
        const rootDir = posix.dirname(targetRoot.file.replaceAll("\\", "/").replace(/^\.\//, ""));
        const modFileNorm = mod.file.replaceAll("\\", "/").replace(/^\.\//, "");
        const relImport = posix.relative(rootDir === "." ? "" : rootDir, modFileNorm).replace(/\.(?:ts|mts|cts)$/, "");
        const importPath = relImport.startsWith(".") ? relImport : `./${relImport}`;
        fix = {
          type: "add_module_import",
          targetFile: targetRoot.file,
          module: targetRoot.name,
          importPath,
          symbol: mod.className,
          targetModule: targetRoot.name,
        };
      }
      diagnostics.push({
        severity: "warn",
        code: "orphan-module",
        message: `Module '${mod.name}' is declared but not reachable from any root module (${rootModules.map((r) => r.name).join(", ")})`,
        file: mod.file,
        line: mod.line,
        ...(meta ? { errorCode: meta.code, docsUrl: meta.docsUrl } : {}),
        ...(fix ? { fix } : {}),
      });
    }
  }
  return diagnostics;
}
