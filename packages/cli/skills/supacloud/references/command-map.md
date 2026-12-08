# SupaCloud CLI command map

Load this reference when selecting a command surface or when a user asks an AI to “just change the database.”

## Primary Agent Backbone

| Intent | Use | Guardrail |
| --- | --- | --- |
| Create a local application | `supacloud app init --format json` | Empty real directory; emits app + `supabase/` + `supacloud.apphost.json` |
| Start unified local full-stack dev | `supacloud dev` / `supacloud lite dev --studio --apphost` | Boots Lite DB, Auth, Storage, Realtime, Functions, Studio, AppHost, and hot reload |
| Inspect compiled application context | `supacloud app context --format json` | Read the module neighborhood; do not scan the whole repository |
| Generate a module/feature/route/command/query/job/contract/resource | `supacloud app generate --kind <kind> --format json` | Explicit business inputs; never invent permissions, RPCs or database ownership |
| Diagnose or repair compiler & Vibecoding issues | `supacloud app doctor --format json`, `supacloud app fix --from-doctor doctor.json --fix-index 0` | Preview-only by default; review and recheck after `--write` |
| Focus and run application tests | `supacloud app verify-plan --target <module>`, `supacloud app verify --changed` | Focused tests only (tolerates fresh git repos without `HEAD`) |
| Compile or check application artifacts | `supacloud app compile`, `supacloud app check --format json` | Fix maintained source and regenerate; never hand-edit `generated/` |
| Run live Lite migrations, types, dev tokens & RLS check | `supacloud lite migrate`, `supacloud lite gen_types`, `supacloud lite auth_dev_tokens`, `supacloud lite complete` | Routes over Loopback Control RPC while `dev`/`start` runs; never prints `service_role` |
| Preview or deploy the bound application | `supacloud app preview --ref <ref> --id <app> --environment_id test --release_id <sha256> --configuration_id <uuid>`, `supacloud --env <name> deploy` | Server owns deployment orchestration |
| Inspect current project binding & origins | `supacloud status`, `supacloud project endpoints` | Read-only; run first for remote work |
| Author or push Supabase SQL migrations | `supacloud supabase migration_new`, `supacloud supabase db_diff`, `supacloud supabase push --dry_run` | Forward migrations only; remote apply requires dry-run + approval |

## Low-Frequency & Platform Operations

Keep these outside the default Vibecoding loop; use them only for explicit platform, recovery, or test-server tasks:

| Intent | Use | Guardrail |
| --- | --- | --- |
| Sync files via SSH/rsync to a non-prod remote dev host | `supacloud remote-dev sync --env test --target functions` / `status` / `watch` | Refuses production; never syncs secrets |
| Inspect or reconcile database modules & ownership | `supacloud db context`, `supacloud db lint`, `supacloud db module_check` | `db module_check --lite` verifies live catalog |
| Read remote database rows or metadata | `supacloud database query`, `supacloud database database_lint` | Read-only by default; never bypass migrations for DDL |
| Reconcile historical schema drift | `supacloud database baseline_migrations --dry_run` | Requires schema-equivalence proof, backup, and explicit approval |
| Inspect project health, logs, queues, tasks, auth, storage, gateway | `project`, `queue`, `task_events`, `diagnostics`, `auth`, `storage`, `edge_functions`, `secrets`, `gateway` | Bounded reads; production writes need `--confirm-production <ref>` |
| Preview branches, logical backups, or canary replay | `branch`, `release` (`logical_backup_*`, `postrust_*`, `release_canary_fixture_*`) | Operator maintenance only |
| Fleet-wide or server-level administration | `supacloud-admin` | Separate admin CLI boundary |

## Safe inspection pattern

```bash
supacloud status
supacloud project get
supacloud project endpoints
supacloud project health
supacloud supabase migration_list --db_url "$SUPACLOUD_DB_URL"
```

Do not paste DSN values into chat or commit them to shell scripts. Prefer environment variables supplied outside the repository.
