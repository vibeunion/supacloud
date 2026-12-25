# Compatibility, Deprecation, and Auto-Retirement Policy

SupaCloud governs backward compatibility by layer instead of applying a single
calendar timer across static toolchains and long-lived self-hosted hosts.
Every compatibility bridge must declare:

1. **Detection**: how remaining usage is surfaced (`SC9xxx` compiler diagnostic,
   Edge Runtime `deprecation_warning`, Prometheus counter, or `--dry-run` scan).
2. **Migration**: the deterministic path off the legacy surface
   (`supacloud-compiler migrate`, idempotent host migration script, or explicit replacement).
3. **Retirement trigger**: the bounded version/epoch window or zero-usage gate
   that ends the compatibility shim.

## Layer Matrix

| Layer | Deprecation Signal | Retirement Trigger | Bounded History |
| --- | --- | --- | --- |
| `@supacloud/app` & `@supacloud/compiler` | JSDoc `@deprecated` + `SC9xxx` compiler diagnostic (`DEPRECATION_REGISTRY`) | **Version-gated auto-retirement**: `warn` during `[introducedIn, removeIn)`; automatically escalates to `error` once `@supacloud/compiler` reaches `removeIn` (or immediately under `--strict-deprecations`). CI gate `findOverdueDeprecations()` fails until overdue shims are physically removed. | At least 1 full minor warning window before `removeIn` |
| Edge Runtime (`supacloud.edge-runtime-compat.v1`) | `deprecationStatus: "deprecated"` and `deprecation_warning` on `/check`, `/config`, and function list endpoints | **2-Epoch sliding window `[N-1, N]`**: releasing Epoch `N+1` advances the default host floor to `N` (`COMPAT_EPOCH_RETIRED` / HTTP 503 for `< min`), while operators can still override `EDGE_RUNTIME_MIN_COMPAT_EPOCH` during rollout. | At most 1 previous Epoch |
| Gateway, Secrets, and Storage (`API keys`, `supa-<ref>`, `enc:v1:`) | Prometheus usage counters (e.g. `supacloud_legacy_api_key_uses_total`) + idempotent `--dry-run` scanners | **Zero-usage operator switch**: no wall-clock auto-expiry; retire after observing zero legacy traffic/files across a full client/job cycle via explicit switch (e.g. `SUPACLOUD_LEGACY_API_KEYS_ENABLED=false`) or migration script (`scripts/migrate_storage_tenant_prefix.sh --apply`). | Operator-controlled, zero silent outages |
| External Protocols (`Realtime`, `MCP`, `GraphQL`) | Frozen upstream compatibility anchor | Fail-closed (`400`/`503`) for unsupported protocol versions; no silent downgrade. | No legacy protocol emulation |

## Compiler Auto-Retirement (`SC9xxx`)

Compiler deprecations live in `packages/compiler/src/deprecations.ts`
(`DEPRECATION_REGISTRY`):

| Error Code | Diagnostic Code | Target Surface | `introducedIn` | `removeIn` | Migration Path |
| --- | --- | --- | --- | --- | --- |
| `SC9001` | `deprecated-route-response` | Single-schema route `response` field | `0.92.2` | `0.100.0` | Automated codemod `route-response-to-responses` (`0.11.0 -> 0.12.0`) |
| `SC9002` | `deprecated-type-safety-noop-option` | `typeSafety.noAnyInGenerated` / `typeSafety.scanProductionSource` | `0.92.2` | `0.100.0` | Automated codemod `remove-deprecated-compiler-config` (`0.13.0 -> 0.14.0`) |
| `SC9003` | `deprecated-database-url-env` | `databaseGovernance.databaseUrlEnv` | `0.92.2` | `0.100.0` | Flagged by `remove-deprecated-compiler-config`; migrate to Management API or explicit local `databaseUrl` |
| `SC9004` | `deprecated-elysia-host-target` | `hostTarget: "elysia"` compatibility host | `0.92.2` | `0.100.0` | Automated codemod `migrate-elysia-host-target` (`0.14.0 -> 0.15.0`) |
| `SC9005` | `deprecated-legacy-allow-eval` | `bundle-edge --legacy-allow-eval` escape hatch | `0.92.2` | `0.100.0` | Remove flag and patch eval-emitting dependencies so `--verify-zero-eval` passes |
| `SC9006` | `deprecated-delivery-legacy-allow-runtime-eval` | `delivery.build.legacyAllowRuntimeEval` escape hatch | `0.97.0` | `0.100.0` | Flagged by `remove-deprecated-compiler-config`; remove flag and eliminate `eval` / `new Function` / `ElysiaAdapter` |
| `SC9007` | `deprecated-openapi-eager-snapshots` | Explicit `openApi.snapshots: true` eager snapshots | `0.97.0` | `0.100.0` | Automated codemod `remove-deprecated-compiler-config` rewrites `snapshots: true` -> `false`; use `createOpenApiDocument()` |
| `SC9008` | `deprecated-legacy-rpc-boundary` | `databaseGovernance.rpcBoundary.legacy` | `0.97.0` | `0.100.0` | Flagged by `remove-deprecated-compiler-config`; migrate legacy RPCs to `registry` / `catalog` |
| `SC9009` | `deprecated-dot-permission-syntax` | `permissions.syntax: "dot"` | `0.97.0` | `0.100.0` | Flagged by `remove-deprecated-compiler-config`; migrate permissions to `resource:action` (`"colon"`) |

### Lifecycle Rules

- During `[introducedIn, removeIn)`, `supacloud-compiler compile` and `check`
  emit `SC9001`–`SC9004` and `SC9006`–`SC9009` as `warn` even under default `strict: true` so existing
  applications are warned without breaking immediately; `bundle-edge --legacy-allow-eval`
  emits `SC9005` as `warn` on `stderr`, and `createDeliveryPlan` emits `SC9006` as `warn` when `delivery.build.legacyAllowRuntimeEval: true`.
- Passing `--strict-deprecations` (or `strictDeprecations: true` in
  `supacloud.config.ts`) escalates all active `SC9xxx` warnings to `error` for
  pre-upgrade verification and starter/example CI gates.
- Once `@supacloud/compiler` reaches `removeIn`, `evaluateDeprecationLifecycle()`
  automatically transitions the entry to `auto-retired` (`severity: "error"`),
  and `findOverdueDeprecations()` flags the shim in compiler tests so dead
  compatibility code cannot accumulate across releases.

## Running Automated Migrations

Preview all source and config migrations without modifying files:

```sh
supacloud-compiler migrate
# or via the standalone helper (also prints the SC9xxx registry status):
bun scripts/migrate_deprecations.ts --root /path/to/app --runtime-checklist
```

Apply automated codemods atomically:

```sh
supacloud-compiler migrate --write
# or:
bun scripts/migrate_deprecations.ts --root /path/to/app --write
```

Verify zero remaining deprecations before upgrading:

```sh
supacloud-compiler check --strict-deprecations
```

## Additional Deprecated Surfaces

### SDK (`@supacloud/supacloud-js`) & CLI Queue Tools
- `SupaCloudQueueSendOptions.delayMs` / `SupaCloudQueueReleaseOptions.delayMs` / `SupaCloudQueueReceiveOptions.visibilityTimeoutSec` -> use `sleepSeconds` (or `sleep_seconds`).
- `SupaCloudQueueReceiveOptions.count` -> use `n`.
- `SupaCloudQueueFailOptions` & `queue.fail()` -> legacy alias for `archive()`; call `archive(messageId)` directly.
- `client.compat.supabase` -> access `client.supabase` directly.
- `client.withClient(apiClient)` -> use `client.withApp(apiClient)`.
- CLI `queue` actions `get_message`, `fail`, and `retry` emit `[DEPRECATED]` warnings at runtime; legacy send envelope fields (`max_attempts`, `idempotency_key`, `correlation_id`, `business_task_id`, `metadata`) are marked `[DEPRECATED]` in the tool schema.

### Transitional Packages & Worker Options
- `@supacloud/devtools-contract` (npm `deprecated` metadata) -> import `@vibeunion/devtools-protocol` directly (auto-rewritten by `migrate-elysia-host-target`).
- `@supacloud/elysia/bun-native` and `@supacloud/elysia/bun-native/router` -> import `@supacloud/host` and `@supacloud/host/router` (auto-rewritten by `migrate-elysia-host-target`).
- `@supacloud/approval/example` -> use `schema.zmodel` `@@meta("supacloud:approval", ...)` and `@supacloud/approval/compiler` (flagged by `migrate-elysia-host-target`).
- `@supacloud/worker` `QueueWorkerOptions.retryLimit` -> configure `policy.maxRetries`.

### Control-Plane HTTP & Host CLI
- `GET`/`PUT /v1/projects/{ref}/egress-policy` return RFC 8594 `Deprecation: true`, `Link: <.../egress-policies>; rel="successor-version"`, and `Warning` headers (`edge-runtime` now calls `/egress-policies` directly).
- `GET`/`PATCH /v1/projects/{ref}/config/auth` return RFC 8594 `Deprecation: true`, `Link: <.../auth/config>; rel="successor-version"`, and `Warning` headers.
- `supacloud-platformd` legacy flags `--server` and `--role` / `--role=<val>` emit `[deprecated]` warnings on `stderr` when stripped.
