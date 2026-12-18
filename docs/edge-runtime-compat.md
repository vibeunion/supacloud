# Edge Runtime Compatibility Epochs & Flags (`supacloud.edge-runtime-compat.v1`)

SupaCloud separates version governance into three orthogonal layers so SDK evolution, control-plane CAS durability, and multi-tenant Edge Worker behavioral upgrades never collide:

1. **Workspace & Published Package APIs (`@supacloud/*`)**: SemVer + `public-api.json` declaration snapshots (`scripts/check_public_api.ts`).
2. **Control-Plane & Delivery Artifacts**: Explicit algebraic schema tags (`supacloud.release-control.v2`, `supacloud.edge-function-activation.v1`, `supacloud.project-function-release.v1`) + immutable SHA-256 digests (`artifactSha256`, `bytecodeSha256`).
3. **Edge Runtime Behavioral Semantics (`supacloud.edge-runtime-compat.v1`)**: Discrete integer `compat_epoch` (`compatEpoch`) + bidirectional `compat_flags` (`compatFlags`), resolved once at the contract boundary into strongly typed boolean `ResolvedEdgeRuntimeCompatFlags`.

## Epoch Defaults & Backward Compatibility

| Epoch | Constant | Default Role | `strictFetchRedirectError` | `strictFetchCacheMode` | `strictResponseType` |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `1` | `LEGACY_EDGE_RUNTIME_COMPAT_EPOCH` | Implicit fallback when `compat_epoch` is omitted on disk | `false` | `false` | `false` |
| `2` | `CURRENT_EDGE_RUNTIME_COMPAT_EPOCH` | Default stamped by `@supacloud/compiler` `bundleEdgeFunctionArtifact` | `true` | `true` | `true` |

Existing deployed Functions without `compat_epoch` or `compat_flags` resolve to Epoch `1` (`e1-c0-r0-t0`), preserving legacy behavior with zero disruption while reporting `deprecationStatus: "deprecated"`.

## Bidirectional Compatibility Flags

Each behavioral change is paired with an explicit enable flag (for early opt-in on Epoch `1`) and an explicit disable flag (for targeted opt-out on Epoch `2`):

| Enable Hardened Semantics | Restore Legacy Semantics | `ResolvedEdgeRuntimeCompatFlags` Property | Runtime Enforcement Location |
| :--- | :--- | :--- | :--- |
| `strict_fetch_redirect_error` | `legacy_follow_redirect_error` | `strictFetchRedirectError` | `packages/edge-runtime/outbound-egress-policy.ts` throws `TypeError` on 3xx when `redirect: "error"` |
| `strict_fetch_cache_mode` | `allow_shared_fetch_cache` | `strictFetchCacheMode` | `packages/edge-runtime/outbound-egress-policy.ts` rejects shared `"force-cache"` / `"only-if-cached"` modes |
| `strict_response_type` | `legacy_json_response_coercion` | `strictResponseType` | `packages/edge-runtime/worker-executor.ts` requires handlers to return a `Response` instance |

Mutually exclusive pairs (e.g., `strict_response_type` + `legacy_json_response_coercion`) and duplicate flags are rejected with `EdgeRuntimeCompatError` (`COMPAT_FLAGS_CONFLICT` / `COMPAT_FLAGS_DUPLICATE`) across Delivery schema validation, Compiler bundling, Management API config mutation, CLI projection, and Edge Runtime preheat/dispatch.

## Finite Host Support Window (`[minSupportedEpoch, maxSupportedEpoch]`)

Unlike perpetual emulation of unbounded historical epochs, every `@supacloud/edge-runtime` host advertises a bounded `[min_supported_epoch, max_supported_epoch]` window via authenticated `GET /internal/runtime-compat`, controlled by environment variables:

- `EDGE_RUNTIME_MIN_COMPAT_EPOCH` (default: `1`)
- `EDGE_RUNTIME_MAX_COMPAT_EPOCH` (default: `2`)
- `EDGE_RUNTIME_DEPRECATED_BELOW_COMPAT_EPOCH` (default: `2`)

The advertised maximum cannot exceed the binary's `CURRENT_EDGE_RUNTIME_COMPAT_EPOCH`; a host that configures a future maximum fails startup validation instead of claiming semantics it does not implement. Management activation preflight fails closed with HTTP `503` when the Edge Runtime does not expose a valid `/internal/runtime-compat` descriptor for compatibility-annotated Functions (for example during an old-runtime rolling upgrade), so compatibility-annotated artifacts can never be activated behind an endpoint that ignores them; unannotated legacy Functions keep their pre-existing deployment path.

Admission rules enforced identically in `@supacloud/management-api` (`commitFunctionActivation`, `prepareProjectReleaseMembers`) and `@supacloud/edge-runtime` (`beginFunctionActivation`, `preheat`, `dispatch`):

- **Upper-bound fail-fast (`compat_epoch > max_supported_epoch`)**: Rejected with `COMPAT_EPOCH_TOO_NEW` (HTTP `503` / `blocked-safely`), preventing an older host binary from silently executing a newer artifact with downgraded semantics.
- **Deprecation window (`min_supported_epoch <= compat_epoch < deprecated_below_epoch`)**: Admitted (`compatible`) with structured `deprecation_warning` surfaced in `GET /v1/projects/:ref/functions/:slug/check` and `config` projections.
- **Lower-bound retirement (`compat_epoch < min_supported_epoch`)**: Rejected with `COMPAT_EPOCH_RETIRED` (HTTP `503` / `blocked-safely`) once historical compatibility shims are retired.

## Worker Isolation & Runtime Introspection

- **Module Cache & Import Isolation**: `worker-executor.ts` incorporates `compatFingerprint` (`e<epoch>-c<0|1>-r<0|1>-t<0|1>`) into `ModuleIdentity` (`buildModuleCacheKey`, `buildModuleImportUrl`) and `server.ts` incorporates `compat:<fingerprint>` into `moduleVersion`, ensuring changing `compat_epoch` or `compat_flags` rotates cached ESM modules deterministically.
- **In-Worker Introspection**: Running Functions can inspect frozen `globalThis.EdgeRuntime.compat` (`{ epoch, flags, rawFlags }`). Every preheat path (single Function, versioned activation, atomic project release, foreground and background pools) installs the same compatibility runtime, capability policy, and outbound fetch policy before evaluating the module, so initialization-time inspection and captured `fetch` bindings match dispatch semantics.
- **Consistent Reporting**: `GET /v1/projects/:ref/functions/:slug/check`, the `config` projection, and `GET /v1/projects/:ref/functions` resolve compatibility against the live host descriptor (falling back to no warning only when the host is unreachable for read-only reporting), surface retired or too-new Functions as compatibility warnings instead of hiding them, and list entries include effective `compat_epoch`, configured `compat_flags`, and `compat_deprecation`.
- **Legacy Upgrades During Retirement**: When a host has retired epoch `1`, deploying or reconfiguring an unversioned legacy Function preserves its immutable version `0` snapshot on disk without fencing the runtime onto the retired epoch; the replacement epoch `2` activation proceeds directly.
- **Manifest Deployments**: `edge_functions.deploy_manifest` parses, validates, and forwards `compat_epoch` / `compat_flags` per Function when staging immutable versions, including explicit empty `compat_flags` used to clear prior overrides.
