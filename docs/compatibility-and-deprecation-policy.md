# Compatibility, Deprecation, and Auto-Retirement Policy

[English](compatibility-and-deprecation-policy.md) | [简体中文](compatibility-and-deprecation-policy.zh-CN.md)

SupaCloud governs backward compatibility by layer instead of applying a single
calendar timer across static toolchains and long-lived self-hosted hosts.
Every compatibility bridge must declare:

1. **Detection**: how remaining usage is surfaced (`SC9xxx` compiler diagnostic,
   Edge Runtime `deprecation_warning`, Prometheus counter, or `--dry-run` scan).
2. **Migration**: the deterministic path off the legacy surface
   (`supacloud-compiler migrate --write`, idempotent host migration script, or explicit replacement).
3. **Retirement trigger**: the bounded version/epoch window or zero-usage gate
   that ends the compatibility shim.

## Layer Matrix

| Layer | Deprecation Signal | Retirement Trigger | Bounded History |
| --- | --- | --- | --- |
| `@supacloud/app` & `@supacloud/compiler` | JSDoc `@deprecated` + `SC9xxx` compiler diagnostic (`DEPRECATION_REGISTRY`) | **Version-gated auto-retirement**: `warn` during `[introducedIn, removeIn)`; automatically escalates to `error` once `@supacloud/compiler` reaches `removeIn` (or immediately under `--strict-deprecations`). CI gate `findOverdueDeprecations()` fails until overdue shims are physically removed while automated codemods remain permanently available. | At least 1 full minor warning window before `removeIn` |
| Edge Runtime (`supacloud.edge-runtime-compat.v1`) | `deprecationStatus: "deprecated"` and `deprecation_warning` on `/check`, `/config`, and function list endpoints | **2-Epoch sliding window `[N-1, N]` clamped to `compat_epoch >= 2`**: Epoch 1 and legacy opt-out flags (`legacy_follow_redirect_error`, `legacy_json_response_coercion`) are physically retired across `@supacloud/edge-runtime`, `crates/worker-supervisor`, and `crates/control-bff`; releasing Epoch `N+1` advances the default host floor to `N` (`COMPAT_EPOCH_RETIRED` / HTTP 503 for `< min`), while `EDGE_RUNTIME_MIN_COMPAT_EPOCH` cannot go below `2`. | At most 1 previous Epoch (`>= 2`) |
| Gateway & Legacy API Keys (`anon` / `service_role`) | Prometheus usage counters (`supacloud_legacy_api_key_uses_total`) + `GET /v1/projects/{ref}/api-keys/legacy-policy` preflight checks | **Prerequisite-gated direct operator cutover**: hard check requires active asymmetric ES256 `JWT_KEYS` and opaque `sb_publishable_*` + `sb_secret_*` keys; retire directly via `PATCH /v1/projects/{ref}/api-keys/legacy-policy` (`{"legacy_api_keys_enabled": false}`). | Operator-controlled, zero silent outages |
| External Protocols (`Realtime`, `MCP`, `GraphQL`) | Frozen upstream compatibility anchor | Fail-closed (`400`/`503`) for unsupported protocol versions; no silent downgrade. | No legacy protocol emulation |

## Physically Retired `SC9001`–`SC9009` Wave & Permanent Codemods

The first compiler deprecation wave (`SC9001`–`SC9009`, plus the transitional `@supacloud/elysia` and `@supacloud/devtools-contract` packages) has completed **physical retirement**. `DEPRECATION_REGISTRY` in `packages/compiler/src/deprecations.ts` currently holds zero overdue shims (`findOverdueDeprecations()` CI gate enforced), while `supacloud-compiler migrate --write` retains permanent AST codemods so older downstream repositories can still upgrade in one command:

| Retired Code | Former Surface | Current Enforced Contract | Permanent Codemod (`supacloud-compiler migrate --write`) |
| --- | --- | --- | --- |
| `SC9001` | Single-schema route `response: Schema` | Status-mapped `responses: { 200: Schema }` (`SC3026`) | `route-response-to-responses` |
| `SC9002` | `typeSafety.noAnyInGenerated` / `scanProductionSource` | Always enabled in strict type-safety gate (`SC6001`–`SC6010`) | `remove-deprecated-compiler-config` |
| `SC9003` | `databaseGovernance.databaseUrlEnv` | Control-plane `db plan`/`db apply` or explicit local `databaseUrl` | `remove-deprecated-compiler-config` |
| `SC9004` | `hostTarget` option & `@supacloud/elysia` | Pure `@supacloud/host` (`bun-native`; `hostTarget` retired) | `migrate-elysia-host-target` |
| `SC9005` | `bundle-edge --legacy-allow-eval` | Unconditional `verifyZeroEval` zero-eval bundle gate | Remove flag and patch eval-emitting dependencies |
| `SC9006` | `delivery.build.legacyAllowRuntimeEval` | Unconditional zero-eval Stage-1 `DeliveryObject` bundles | `remove-deprecated-compiler-config` |
| `SC9007` | `openApi.snapshots: true` eager snapshots & `OPENAPI_JSON` | On-demand `createOpenApiDocument()` / `serializeOpenApiDocument()` | `remove-deprecated-compiler-config`, `openapi-json-to-serializer` |
| `SC9008` | `databaseGovernance.rpcBoundary.legacy` | Governed `registry` / `catalog` SQL contracts | `remove-deprecated-compiler-config` |
| `SC9009` | `permissions.syntax: "dot"` (`orders.approve`) | Unconditional colon syntax `resource:action` (`SC4032`) | `remove-deprecated-compiler-config` |

### Lifecycle Rules for Future `SC9xxx` Entries

- During `[introducedIn, removeIn)`, `supacloud-compiler compile` and `check` emit active `SC9xxx` entries as `warn` even under default `strict: true` so existing applications receive actionable migration guidance without immediate build breakage.
- Passing `--strict-deprecations` (or `strictDeprecations: true` in `supacloud.config.ts`) escalates all active `SC9xxx` warnings to `error` for pre-upgrade CI gates.
- Once `@supacloud/compiler` reaches `removeIn`, `evaluateDeprecationLifecycle()` transitions the entry to `auto-retired` (`severity: "error"`), and `findOverdueDeprecations()` blocks compiler CI until the compatibility shim is physically removed while keeping its codemod in `packages/compiler/src/migrations.ts`.

## Running Automated Migrations

Preview all source and config migrations without modifying files:

```sh
supacloud-compiler migrate
# or via the standalone helper:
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

## Retired & Transitional Package Replacements

- Former `@supacloud/elysia` / `@supacloud/elysia/bun-native` & `SupaCloudConfig.hostTarget` / `CompilerHostTarget` -> `@supacloud/host` and `@supacloud/host/router` (`hostTarget` property removed automatically by `supacloud-compiler migrate --write`).
- Former `aotProfile: "balanced"` alias -> `aotProfile: "compatible"` / `publishAot: false` (rewritten automatically by `supacloud-compiler migrate --write`).
- Former `@supacloud/devtools-contract` -> `@vibeunion/devtools-protocol` (rewritten automatically by `supacloud-compiler migrate --write`).
- Former `@supacloud/cli` `queue` tool `delay_ms` / `delay_ms_release` (`delayMs`) -> `sleep_seconds` (`sleepSeconds`, integer seconds matching PGMQ).
- Former `@supacloud/cli` & `@supacloud/admin` implicit bare `.env` (`legacy_dotenv`) fallback -> explicit `--env <name>` (`.env.supacloud.<name>`), `--env-file <path>`, `supacloud.json`, or `auth_store` (`supacloud env migrate --include_dotenv` imports legacy `.env` files explicitly).
- Former `@supacloud/approval/example` -> declarative `schema.zmodel` `@@meta("supacloud:approval", ...)` + `@supacloud/approval/compiler`.
- Former `@supacloud/worker` `QueueWorkerOptions.retryLimit` -> `policy.maxRetries`.
- Former `/v1/projects/{ref}/egress-policy`, `/v1/projects/{ref}/config/auth`, and `/v1/projects/{ref}/config/storage` routes -> `/v1/projects/{ref}/egress-policies`, `/v1/projects/{ref}/auth/config`, and `/v1/projects/{ref}/storage/config` (retired `/config/auth` and `/config/storage` aliases fail closed with `410 LEGACY_CONFIG_ROUTE_RETIRED`).
- Former `/v1/projects/{ref}/auth` bare root alias, `/v1/projects/{ref}/auth/template` singular alias, `/v1/projects/{ref}/auth/generate_link` underscore alias, `/v1/projects/{ref}/auth/factors/{factor_id}` unscoped delete alias, and `/v1/storage/vector/{operation}` 501 stub -> physically retired in favor of canonical `/v1/projects/{ref}/auth/config`, `/v1/projects/{ref}/auth/templates`, `/v1/projects/{ref}/auth/users/generate-link`, `/v1/projects/{ref}/auth/users/{user_id}/factors/{factor_id}` (+ `GET /v1/projects/{ref}/auth/factors`), and `/v1/projects/{ref}/storage/vector/{operation}`.
- Former bare `/functions/v1/*` compatibility reverse-proxy fallback on Management HTTP (`control-bff` / `:8080`) -> physically retired (`404 MANAGEMENT_FUNCTIONS_PREFIX_RETIRED`); invoke Edge Functions exclusively via the project data-plane API origin (`/v1/projects/{ref}/endpoint/projection` -> `endpoints.api.origin` or explicit `functionsUrl`).
- Former `/v1/storage/*` non-S3 control-plane & media-transform prefix -> retired (`410 LEGACY_STORAGE_PREFIX_RETIRED` with RFC `Deprecation`/`Link`/`Warning` headers); use canonical `/v1/projects/{ref}/storage/*`, `/v1/platform/storage/*`, and `/storage/v1/render/*` (active S3 data-plane `ANY /v1/storage/{ref}/s3/*` remains unchanged).
- Former `POST /v1/projects/{ref}/database/sql` (& `/database/sql/{query_id}/cancel`) -> retired (`410 LEGACY_DATABASE_SQL_RETIRED` with RFC `Deprecation`/`Link`/`Warning` headers); use canonical `POST /v1/projects/{ref}/database/query` (& `/database/query/{query_id}/cancel`) with explicit `mode: "read" | "migration" | "admin"`.
- Former `x-project-ref` internal routing header (migrated automatically by `canonical-project-ref-header` in `supacloud-compiler migrate --write`) -> retired across `pingap-edge` and internal Rust/Bun gateways in favor of canonical `x-supacloud-project-ref` (external `x-project-ref` remains stripped on ingress forgery blocklists).
- Former `enc:v1:` AES-256-GCM secret envelope -> automatically re-encrypted idempotently to `enc:v2:` HKDF-SHA256 + table/column/row AAD during `supacloud-meta-db init-db` (and `supacloud-platformd migrate-secret-envelopes --apply`); runtime secret resolvers enforce `enc:v2:` exclusively (`LegacyV1Retired`).

### Host upgrade prerequisite

`install.sh` runs `--init-db`. Keep `SECRETS_ENCRYPTION_KEY` unchanged if any `enc:v2:` data exists: the installer migrates `enc:v1:` but does not rotate existing `enc:v2:` records.

Native online and offline `upgrade` instead run the staged binary's read-only `migrate-secret-envelopes --verify` before activation. Older upgrade runners lack this guard. Before using one, run the **target** binary's verifier manually with the service database, encryption and KMS environment.

If `enc:v1:` remains, quiesce writers and back up both the control-plane database and `AI_GATEWAY_STATE_DIR` (default `/var/lib/supacloud/ai-gateway`). Use the target binary with the same environment to run `migrate-secret-envelopes --dry-run`, then `--apply` and `--verify`. Keep writers stopped until cutover. Resolve any decryption errors before proceeding.
