# Application authoring workflow

Load this reference when creating or changing a SupaCloud application, feature,
route, command, query, job, contract, or Supabase resource. These actions are
local unless the request explicitly deploys or mutates a remote project.

## Loop

```bash
# 1. Create a full-stack project (compiler/Effect + Vite React/Vue/Svelte web/ + supabase/ + supacloud.apphost.json; use --frontend none for API-only)
supacloud app init --root ./orders-api --name orders-api --frontend react --format json

# 2. Start the unified local stack (Lite + Local Studio + AppHost + Model Bridge + hot reload)
supacloud dev --project_dir ./orders-api

# 3. Inspect bounded context and diagnose compiler + Vibecoding failure classes
supacloud app context --format json
supacloud app doctor --format json

# 4. Preview a repair from doctor's fixPlan (RLS migration, Function CORS/env, strict TS env, or compiler AST), then write after review
supacloud app fix --from_doctor doctor.json --fix_index 0
supacloud app fix --from_doctor doctor.json --fix_index 0 --write

# 5. Generate a ZModel-driven 3+1 feature slice (backend + DDL/RLS candidate + web/ UI panel auto-mounted in web/src/features/registry.ts + supabase/db/modules.ts), atomic cross-model tx-command, members RBAC feature, or one-command graduation
supacloud app generate --kind slice --model Order --permission orders:approve --ops list,detail,create,update,delete,approve --storage-bucket order-files --with-relations --format json
supacloud app generate --kind tx-command --name checkout --models Order,OrderItem --permission orders:write --format json
supacloud app generate --kind members --permission members:manage --register-in src/app.module.ts --format json
supacloud app generate --kind delivery-host --name orders-api --format json
supacloud app graduate --target managed-pg --promote-candidates --format json
supacloud app schema-diff --root . --format json
supacloud app generate --kind module --name orders --format json
supacloud app generate --kind controller --module orders --format json
supacloud app generate --kind command --module orders --name accept --format json
supacloud app generate --kind query --module orders --name list --format json
supacloud app generate --kind job --module orders --name sync-orders --format json
supacloud app generate --kind contract --module orders --name accept --format json

# 6. Verify focused changes and multi-user RLS
supacloud lite auth_dev_tokens --project_dir . --format json
supacloud lite complete --project_dir . --module_file supabase/db/modules.ts --format json
supacloud app compile
supacloud app check --format json
supacloud app verify-plan --target orders
supacloud app verify --changed --format json
```

When using `supacloud mcp serve --project_dir .` (configured automatically via `.mcp.json`), local AI agents have 19 workspace tools (`project_status_and_handoff`, `db_schema_and_rls`, `db_apply_migration_and_gen_types`, `debug_recent_errors`, `test_request_as_user` with `target: "lite" | "app"`, `run_rls_matrix`, `preflight_hosted_compat`, `checkpoint_create`, `checkpoint_list`, `checkpoint_rollback`, `app_context`, `app_generate_slice`, `app_generate_tx_command`, `app_doctor`, `app_fix`, `app_verify`, `app_schema_diff`, `preview_check`, `app_graduate`) and 3 live runtime resources (`supacloud://local/preview-errors`, `supacloud://local/traces`, `supacloud://local/doctor`) supporting `resources/subscribe` push updates.

## Diagnostics & Repair Coverage

`supacloud app doctor --format json` checks:

1. **Compiler & Architecture** (`source`, `artifact`, `runtime` layers) and `app fix --from_doctor doctor.json --fix_index <n>` previewable AST edits.
2. **RLS Missing / Empty Result** (`VIBECODING_RLS_MISSING_OR_EMPTY`): detects tables in `supabase/migrations/*.sql` lacking `ENABLE ROW LEVEL SECURITY` or policies, and generates a previewable forward RLS migration.
3. **SQL Migration & Schema Drift** (`VIBECODING_MIGRATION_DRIFT`, `VIBECODING_MIGRATION_CANDIDATE_PENDING`): detects duplicate timestamps, non-standard migration filenames, tables missing from `supabase/db/modules.ts`, and unpromoted `db/migration-candidates/*.sql` files with a previewable `promote_migration_candidate` repair into `supabase/migrations/` (plus `app schema-diff` for additive ZModel DDL deltas).
4. **Edge Function Issues** (`VIBECODING_EDGE_FUNCTION_ISSUE`): checks missing `export default`, missing CORS `OPTIONS` preflight, and env vars absent from `supabase/functions/.env`.
5. **Frontend / Backend & ZModel Contract Drift** (`VIBECODING_CONTRACT_DRIFT`, `VIBECODING_ZMODEL_DRIFT`, `VIBECODING_CONTRACT_FIELD_DRIFT`, `VIBECODING_MUTATION_MISSING_INVALIDATE_TAGS`, `VIBECODING_GENERATED_STALE`): detects stale `database.types.ts`, stale `generated/**` relative to `src/**` or `zenstack/schema.zmodel`, invalid `Type.Pick` contract fields, and `@Post`/`@Put`/`@Patch`/`@Delete` command mutations omitting `invalidateTags` alongside tagged `@Get` queries.
6. **Strict TypeScript Ergonomics** (`VIBECODING_ENV_INDEX_ACCESS`): flags `process.env.KEY` dot-access blocked by `noPropertyAccessFromIndexSignature` and offers previewable `fix_env_index_access` rewrites to `process.env["KEY"]`.

## Guardrails

- Read `app context` before broad edits. Never hand-edit `generated/**`.
- Keep feature code and colocated tests under `src/features/<feature>`.
- For multi-user RLS verification, use `@supacloud/testing` (`defineRlsMatrix` / `runRlsMatrix`) or mint dev-only user tokens via `supacloud lite auth_dev_tokens --format json` (never available in `strict` mode or network-exposed hosts).
- `app fix` is preview-only by default. Pass `--write` only after reviewing the preview, then re-run `app doctor` and `app check`.
- `app verify --changed` tolerates fresh git repositories with no commits yet (unborn `HEAD`) by inspecting staged and untracked files.
- Do not weaken compiler governance or skip `lite complete` to make a diagnostic disappear.
