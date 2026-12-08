# Application authoring workflow

Load this reference when creating or changing a SupaCloud application, feature,
route, command, query, job, contract, or Supabase resource. These actions are
local unless the request explicitly deploys or mutates a remote project.

## Loop

```bash
# 1. Create a project (includes compiler/Effect app + supabase/ + supacloud.apphost.json)
supacloud app init --root ./orders-api --name orders-api --format json

# 2. Start the unified local stack (Lite + Local Studio + AppHost + hot reload)
supacloud dev --project_dir ./orders-api

# 3. Inspect bounded context and diagnose compiler + Vibecoding failure classes
supacloud app context --format json
supacloud app doctor --format json

# 4. Preview a repair from doctor's fixPlan (RLS migration, Function CORS/env, or compiler AST), then write after review
supacloud app fix --from-doctor doctor.json --fix-index 0
supacloud app fix --from-doctor doctor.json --fix-index 0 --write

# 5. Generate a ZModel-driven 3+1 feature slice (preferred) or granular scaffold
supacloud app generate --kind slice --model Order --permission orders:approve --format json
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

## Diagnostics & Repair Coverage

`supacloud app doctor --format json` checks:

1. **Compiler & Architecture** (`source`, `artifact`, `runtime` layers) and `app fix --from-doctor doctor.json --fix-index <n>` previewable AST edits.
2. **RLS Missing / Empty Result** (`VIBECODING_RLS_MISSING_OR_EMPTY`): detects tables in `supabase/migrations/*.sql` lacking `ENABLE ROW LEVEL SECURITY` or policies, and generates a previewable forward RLS migration.
3. **SQL Migration & Schema Drift** (`VIBECODING_MIGRATION_DRIFT`): detects duplicate timestamps, non-standard migration filenames, and tables missing from `supabase/db/modules.ts`.
4. **Edge Function Issues** (`VIBECODING_EDGE_FUNCTION_ISSUE`): checks missing `export default`, missing CORS `OPTIONS` preflight, and env vars absent from `supabase/functions/.env`.
5. **Frontend / Backend Contract Drift** (`VIBECODING_CONTRACT_DRIFT`): detects stale `database.types.ts` relative to newer migrations.

## Guardrails

- Read `app context` before broad edits. Never hand-edit `generated/**`.
- Keep feature code and colocated tests under `src/features/<feature>`.
- For multi-user RLS verification, use `@supacloud/testing` (`defineRlsMatrix` / `runRlsMatrix`) or mint dev-only user tokens via `supacloud lite auth_dev_tokens --format json` (never available in `strict` mode or network-exposed hosts).
- `app fix` is preview-only by default. Pass `--write` only after reviewing the preview, then re-run `app doctor` and `app check`.
- `app verify --changed` tolerates fresh git repositories with no commits yet (unborn `HEAD`) by inspecting staged and untracked files.
- Do not weaken compiler governance or skip `lite complete` to make a diagnostic disappear.
