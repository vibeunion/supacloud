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

- Each entry defines `id`, `diagnosticCode`, `errorCode` (`SC9xxx`), `introducedIn`,
  `removeIn`, optional `migrationId`, `summary`, and `remediation`.
- During `[introducedIn, removeIn)`, `supacloud-compiler compile` and `check`
  emit `SC9xxx` as `warn` even under default `strict: true` so existing
  applications are warned without breaking immediately.
- Passing `--strict-deprecations` (or `strictDeprecations: true` in
  `supacloud.config.ts`) escalates all active `SC9xxx` warnings to `error` for
  pre-upgrade verification and starter/example CI gates.
- Once `@supacloud/compiler` reaches `removeIn`, `evaluateDeprecationLifecycle()`
  automatically transitions the entry to `auto-retired` (`severity: "error"`),
  and `findOverdueDeprecations()` flags the shim in compiler tests so dead
  compatibility code cannot accumulate across releases.
