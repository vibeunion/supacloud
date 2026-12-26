---
name: supacloud
description: Use when operating, implementing, diagnosing, deploying, or documenting a SupaCloud project through supacloud, especially local full-stack dev, project endpoint discovery, database schema, functions/RPC, triggers, RLS, indexes, grants, extensions, migrations, backups, auth, storage, Edge Functions, frontend, queues, task events, diagnostics, or gateway work. Also use when an AI might otherwise call SQL, psql, a database API, or the Management API directly.
---

# SupaCloud CLI

Use `supacloud` as the project-level control surface and keep durable changes reproducible from version-controlled files. Use `supacloud-admin` only for server/platform operations.

## Agent Backbone (8 Core Commands)

Start with this minimal 8-command backbone for everyday Vibecoding and delivery; leave low-frequency platform/operations commands (`remote-dev`, `release`, `gateway`, `branch`, `queue`) out of the default loop unless requested:

| Intent | Primary Command | Notes |
| --- | --- | --- |
| Initialize | `supacloud app init --name my-app --format json` | Creates compiler/Effect app + `supabase/` + `supacloud.apphost.json` |
| Local Full-Stack Dev | `supacloud dev` | Boots Lite (DB, Auth, Storage, Realtime, Functions) + Studio + AppHost + hot reload |
| Database & RLS | `supacloud lite migrate` / `supacloud lite complete --module_file supabase/db/modules.ts` | Live Control RPC routes cleanly while `dev`/`start` runs; `db check` / `db context` inspect ownership |
| Compile & Check | `supacloud app check --format json` | Verifies compiler, generated artifacts, and database contracts |
| Focused Test | `supacloud app verify --changed --format json` | Runs focused module tests (tolerates unborn `HEAD` in fresh git repos) |
| Diagnose & Fix | `supacloud app doctor --format json` / `supacloud app fix --from-doctor doctor.json --fix-index 0` | Covers compiler + 4 Vibecoding failure classes (RLS, migration drift, Edge Functions, contract drift) |
| Preview | `supacloud app preview --ref <project-ref> --id <app-id> --environment_id test --release_id <sha256> --configuration_id <uuid> --wait` | Ephemeral preview branch deployment |
| Deploy | `supacloud --env <name> deploy` | Server-owned full deployment pipeline |

## Non-negotiable rules

1. Inspect repository state and project context before any action:

   ```bash
   git status --short --branch
   supacloud status
   ```

   A missing remote project context does not block local `dev`, `lite`, `app init`, `app generate`, `app context`, `app check`, `app doctor`, `app verify`, `supabase migration_new`, or `supabase db_diff`; it blocks remote inspection/apply until context is supplied.

2. Never place secrets, service-role keys, database URLs, passwords, or tokens in commands that will be logged, source files, migration files, or chat output. The Lite agent handoff is only `url`, `anon_key`, and `next`. Do not request or repeat the `service_role` key.
3. Treat schema, functions/RPC, triggers, RLS policies, indexes, grants, extensions, and seed/reference-data changes as migrations. Do not apply them through `database query`, `psql`, a dashboard SQL editor, or a raw Management API call.
4. Use `database query` only for read-only inspection unless the user explicitly authorizes a documented break-glass operation. Break-glass work still requires a backup, rollback SQL, and a follow-up migration in the same task.
5. Run a remote migration dry-run before apply. Production apply requires explicit user approval in the current task.
6. Do not edit `supabase_migrations.schema_migrations` through ordinary SQL. For a proven-equivalent historical baseline, use the controlled `database baseline_migrations` action with dry-run and explicit approval.
7. Service-role credentials authenticate the SupaCloud Management API. Never reinterpret them as PostgreSQL passwords or forward them to the official Supabase CLI.
8. Read project domains through `supacloud project endpoints`. Do not infer API, Auth, or Studio origins by concatenating project refs and base domains.
9. Cross-project enumeration is an Admin boundary. Use `supacloud-admin project list` or `supacloud-admin project list_endpoints`; do not attempt to widen project credentials.

## Dev Loop vs Pre-Ship Gate

- **Dev Loop (fast iteration + soft warnings + full hot reload)**:
  - Run `supacloud dev` (or `supacloud lite dev --studio --apphost --project_dir .`) to start local Unix-socket PostgreSQL (`crates/standalone`), Auth, Storage, Realtime, Edge Functions, Local Studio (`/_supacloud/studio`), Trace Waterfall (`/_supacloud/traces/ui`), and any `supacloud.apphost.json` services.
  - Saving `supabase/functions/**`, `supabase/migrations/*.sql`, `supabase/config.toml`, or `*.zmodel` hot-reloads functions, applies pending migrations, and regenerates `database.types.ts` automatically.
  - While Lite is running, `supacloud lite migrate`, `supacloud lite complete`, `supacloud lite db_check`, `supacloud lite gen_types`, `supacloud lite auth_create_user`, `supacloud lite auth_dev_tokens`, `supacloud lite inspect`, and `supacloud lite db_reset` route transparently over the Loopback Control RPC without stopping the server.
  - Mint dev-only multi-user JWTs (`userA`, `userB`, `admin`) for instant RLS testing via:
    ```bash
    supacloud lite auth_dev_tokens --project_dir . --format json
    ```
- **Pre-Ship Gate (strict fail-closed)**:
  - Run `supacloud lite complete --project_dir . --module_file supabase/db/modules.ts --format json` (or `supacloud db module_check --lite --project_dir .`), `supacloud app check --format json`, `supacloud app verify --changed`, and multi-user RLS tests using `@supacloud/testing` (`defineRlsMatrix` / `runRlsMatrix`).
  - `completion.rls_checks: "skipped"` is not done. Never ship with `--runtime-mode` weaknesses or privileged keys in client bundles.

## Goal Alignment & Domain Reframing

- **Align before editing**: When a request is ambiguous, restate the user's goal, problem, and pass/fail done check in plain human language before scaffolding or mutating files.
- **Reframe into declarative primitives**: Translate informal feature descriptions into SupaCloud's ZModel & decorator primitives in [references/vibecoding-autogen.md](references/vibecoding-autogen.md) (`@@allow`, `supacloud:optimisticLock`, `supacloud:transitions`, `supacloud:approval`, `supacloud:outbox`, `supacloud:hybridSearch`, `supacloud:softDelete`, `/// @pii.mask`) rather than hand-rolling ad-hoc glue or workaround patches that future turns would copy.
- **Prove empirically**: Fix root causes in schema, contracts, or `@Module` wiring rather than symptom guards, and verify against real command output (`completion.done: true` and focused tests), never compilation alone.

## Workflow

For normal application deployment, run `supacloud --env <name> deploy`.
The server owns that deployment sequence. Old `deploy --target` and standalone `frontend` publishing actions are removed.

1. Classify the request using [references/command-map.md](references/command-map.md).
2. For application code changes, load [references/app-workflow.md](references/app-workflow.md) and [references/vibecoding-autogen.md](references/vibecoding-autogen.md), and use the init → dev → context → doctor → fix → check → verify loop.
3. For database work, load [references/database-workflow.md](references/database-workflow.md) and choose either new-change or historical-drift reconciliation.
4. For AI-assisted database changes, first request bounded context:

   ```bash
   supacloud db context --root . --module_file db/modules.ts --module <module>
   supacloud db context --root . --module_file db/modules.ts --target <object>
   ```

5. Preview remote changes with `--dry_run`, apply only within the user-authorized environment, and read back migration history.

## Application authoring & Local Lite Backend

Use the stable local loop when creating or changing application code:

```bash
supacloud app init --root ./orders-api --name orders-api --format json
supacloud dev --project_dir ./orders-api
supacloud app context --format json
supacloud app generate --kind slice --model Order --permission orders:approve --format json
supacloud app check --format json
supacloud app doctor --format json
supacloud app fix --from-doctor doctor.json --fix-index 0
supacloud app verify-plan --target orders
```

For an explicit Lite handoff or headless dev server:

```bash
supacloud lite dev --project_dir . --studio --apphost --format json
supacloud lite handoff --project_dir .
supacloud lite auth_dev_tokens --project_dir . --format json
supacloud lite complete --project_dir . --module_file supabase/db/modules.ts --format json
```

`handoff` prints only `url`, `anon_key`, and `next`. Schema and seed changes are forward files under `supabase/migrations`, applied with `supacloud lite migrate` (or automatically on save in `supacloud dev`). See `docs/vibecoding-golden-paths.md` and [references/app-workflow.md](references/app-workflow.md).

## Project endpoint inspection

```bash
supacloud status
supacloud project endpoints
```

## Database default

```bash
supacloud supabase migration_new --name add_accounts
supacloud supabase db_reset --no_seed
supacloud supabase push --ref <project-ref> --dir supabase/migrations --dry_run
supacloud supabase push --ref <project-ref> --dir supabase/migrations
```

For historical drift reconciliation, see [references/database-workflow.md](references/database-workflow.md) and preview with:

```bash
supacloud database baseline_migrations --ref <project-ref> --dir supabase/migrations --dry_run
```

## CLI boundaries

- `supacloud`: unified local `dev`, `app`, `lite`, `db`, `database`, `supabase`, `auth`, `storage`, `edge_functions`, `frontend`, `secrets`, `deploy`, and `remote-dev` (non-prod SSH sync).
- `supacloud-admin`: installation, upgrades, SSH diagnostics, fleet-wide inventory, and server operations.
- Official `supabase` CLI: invoked only through `supacloud supabase`.

## Completion evidence

Before declaring success, provide:

- the Lite `complete` result (or `db module_check` evidence) whose `completion.done` is `true` when the change touches a backend schema (`rls_checks: "skipped"` is not done);
- `@supacloud/testing` RLS Matrix / focused test results (`app verify --changed` or `bun test <file>`);
- migration filenames and reviewed diff (`git diff --check`);
- remote dry-run evidence and explicit approval reference when deploying or mutating a remote environment.
