# RFC: Zero-Downtime Project Release Saga (`supacloud deploy`) & Telemetry-Gated Platform Cutover (`supacloud-admin platform cutover`)

- **Status**: Implemented (`feat/zero-downtime-deploy-saga-and-cutover-gate`)
- **Baseline**: `origin/main` (`012e5dcb8`, post-PR `#3602` & `#3606`)
- **Owners**: Control Plane (`crates/control-bff`), Data/Edge Planes (`crates/pingap-edge`, `crates/edge-supervisor`), Contracts (`crates/contracts`, `packages/delivery`), Developer & Operator CLIs (`packages/cli`, `crates/cli`, `packages/admin`, `crates/admin-cli`)

## 1. Motivation & Separation of Planes

Zero-downtime delivery in SupaCloud spans two strictly distinct failure domains that must never share credentials or conflate blast radii:

1. **Tenant Application Plane (`supacloud deploy` / `supacloud ship`)**: Single-project release orchestration scoped to a project token (`sc_cli_*` / project service key). Previously, running `supacloud deploy` in a `supacloud.json` repository declaring both `frontend` and `backend` (`functions`, `migrationsRoot`, `schedules`, `storage`) silently deployed only frontend assets unless the caller ran `supacloud ship` or `application.id` full-stack mode; moreover, post-activation HTTP canary failures did not automatically roll back `frontend` and `function-releases` pointers, and SQL preflight (`tokenizeTopLevelSqlStatements`) collapsed PL/pgSQL `$$...$$` / `$tag$...$tag$` bodies into `<DOLLAR_BODY>`, missing retired `current_setting('request.jwt.claim.<field>')` GUCs inside functions and RLS policies.
2. **Host & Multi-Tenant Platform Plane (`supacloud-admin platform cutover-plan | cutover | retire-legacy-keys`)**: Multi-tenant host cutover (`cutover-4-waves`) scoped to operator credentials (`Master` / `Admin`). Retiring compat epochs (`compat_epoch < 2`), legacy routing headers (`x-project-ref` without `x-supacloud-project-ref`), legacy endpoints (`/database/sql`, `/v1/storage/*`), or legacy HS256 JWT API keys (`anon` / `service_role`) requires continuous telemetry proof across all active tenants rather than blind host switches.

## 2. Architecture

### 2.1 PL/pgSQL Dollar-Body & Catalog Runtime-Compat Gate (`Wave 1`)

- `classifySqlRuntimeCompat` (`packages/delivery/src/release-saga-contract.ts`) and `classify_sql_runtime_compat` (`crates/contracts/src/migration_safety.rs`) strip SQL comments (`--` and nested `/* ... */`) while inspecting **inside** single-quoted SQL literals and PL/pgSQL dollar-quoted bodies (`$$...$$`, `$fn$...$fn$`).
- Any reference to the retired PostgREST v9 per-field GUC `request.jwt.claim.<field>` emits `RETIRED_GUC_REQUEST_JWT_CLAIM_FIELD` with remediation guidance (`current_setting('request.jwt.claims', true)::jsonb ->> '<field>'` or `auth.uid()` / `auth.jwt()`), whereas canonical `request.jwt.claims` passes cleanly.
- Cross-language parity is enforced by `crates/contracts/contracts/sql-runtime-compat.vectors.json`.
- `crates/db-governance` exposes `CATALOG_DEPRECATED_GUCS_SQL` and `inspect_catalog_deprecated_gucs` to audit live `pg_proc.prosrc` and `pg_policies.{qual,with_check}` catalogs during `cutover-plan`.

### 2.2 Three-Plane Lock-Free Deprecated Contract Telemetry Ledger (`Wave 2`)

Five retired/compat signals are tracked in-memory with bounded cardinality (`MAX_TRACKED_COMPAT_SERIES = 4096` to prevent spoofed-header OOM) via `std::sync::RwLock` + `AtomicU64` in `supacloud_contracts::cutover_plan` and persisted hourly into `public.tenant_compat_telemetry_hourly` (`crates/meta-db/src/schema_sql.rs`):

| Signal Code | Emission Plane | Semantics |
| --- | --- | --- |
| `legacy_header_x_project_ref_only` | `crates/pingap-edge` (`compat_plugin.rs`) | Inbound request carries `x-project-ref` **without** `x-supacloud-project-ref` (dual-header transition requests are exempt). |
| `loopback_x_project_ref_only` | `crates/edge-supervisor` (`server.rs`) | Loopback `:9005` worker/cron invocation carries `x-project-ref` **without** `x-supacloud-project-ref`. |
| `legacy_jwt_api_key` | `crates/pingap-edge` & `crates/control-bff` (`api_key_legacy_policy.rs`) | Request authenticates with legacy HS256 JWT `anon` or `service_role` key instead of opaque `sb_publishable_*` / `sb_secret_*`. |
| `legacy_mgmt_database_sql` | `crates/control-bff` (`legacy_api_governance.rs`) | Retired `POST /v1/projects/{ref}/database/sql` hit (`410 Gone`). |
| `legacy_mgmt_unscoped_storage` | `crates/control-bff` (`legacy_api_governance.rs`) | Retired unscoped `/v1/storage/*` hit (`410 Gone`). |

### 2.3 Unified Zero-Downtime Project Release Saga (`Wave 3`)

When `supacloud.json` declares `backend` (`functions`, `migrationsRoot`, `schedules`, or `storage`) alongside `frontend`, `supacloud deploy` (and `supacloud deploy --backend` / `--plan-only`) executes the deterministic zero-downtime Saga:

1. **Preflight & Deterministic Plan (`preflight_fenced`)**:
   - Validates `classifySqlRuntimeCompat` (blocking retired `request.jwt.claim.*` GUCs) and `classifyMigrationRollbackSafety` (blocking destructive DDL unless `--allow-destructive` is explicitly passed; sets `autoRollbackEligible`).
   - Resolves `VITE_SUPABASE_PUBLISHABLE_KEY` (`sb_publishable_*`) alongside `VITE_SUPABASE_ANON_KEY` for dual-stack web builds without leaking secret keys.
   - Records `beforeSnapshot` (`beforeFunctionReleaseId`, `beforeFrontendReleaseId`).
2. **Expand Resources & Migrations (`resources_reconciled` -> `migrations_applied`)**:
   - Reconciles storage buckets and applies Expand-only SQL migrations (`database/migrations/apply`).
3. **Stage & Preheat Immutable Releases (`candidates_preheated` -> `functions_activated` -> `frontend_activated`)**:
   - Publishes all Edge Functions atomically (`atomic: true`) with `expected_release_id` CAS and publishes immutable content-addressed frontend release blobs before flipping active pointers.
4. **Converge Declarative Schedules (`schedules_converged`)**:
   - Converges `supacloud.json` `backend.schedules` via control-plane scheduled functions APIs (eliminating host-level loopback `:9000` `systemd` timers).
5. **Canary Verification & Automatic Pointer Rollback (`canary_verifying` -> `reconciled` | `rolled_back`)**:
   - Executes post-activation HTTP smoke probes against frontend and Edge Function health routes.
   - If schedule convergence or canary probes fail and `autoRollbackEligible` is `true`, the orchestrator automatically rolls back `frontend` (to `beforeFrontendReleaseId`) and `function-releases` (to `beforeFunctionReleaseId`) via CAS while retaining Expand-safe migrations, returning a structured `phase: "rolled_back"` receipt.

### 2.4 Operator Telemetry Admission Gate & Legacy Key Retirement (`Wave 4`)

- `GET /v1/platform/cutover-plan?target_version=<ver>&window_hours=<h>`:
  - Computes per-tenant readiness across Edge Function `compat_epoch` (`auto_reactivatable` vs `hard_blocked`), observed deprecated contract signals, catalog GUC offenders, and `legacy_api_keys_enabled` state, sealed by canonical `plan_sha256`.
- `POST /v1/platform/cutover`:
  - Enforces `expected_plan_sha256` CAS (`409 PLAN_STALE_CONFLICT` on telemetry or function drift) and Fail-Closed blocker rejection (`409 CUTOVER_BLOCKED` unless `force: true` for non-hard blockers), reactivates `auto_reactivatable` functions onto `CURRENT_EDGE_RUNTIME_COMPAT_EPOCH`, and emits `supacloud.platform-cutover-receipt.v1`.
- `POST /v1/platform/api-keys/retire-legacy`:
  - Verifies active asymmetric ES256 `JWT_KEYS`, opaque `sb_publishable_*` / `sb_secret_*` provisioning, and zero `legacy_jwt_api_key` traffic across the observation window before atomically setting `legacy_api_keys_enabled = false` in MetaDB and `/etc/supabase/tenants/<ref>.env`.
