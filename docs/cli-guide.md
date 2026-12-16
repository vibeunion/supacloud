# SupaCloud CLI Guide

SupaCloud exposes three explicit local command surfaces with strict ownership boundaries:

- `@supacloud/cli` / `supacloud`
- `@supacloud/admin` / `supacloud-admin`
- the optional `supacloud` npm package / `supacloudctl`, whose normal dispatch is local-only; `supacloudctl check-update [cli|admin]` explicitly queries npm without downloading or executing `latest`

Project work uses `supacloud`, platform upgrades use `supacloud-admin`, and
the optional local umbrella command is `supacloudctl`. The server's native
`/usr/local/bin/supacloud` is a separate managed-host installation.

```text
supacloud            project-scoped user/developer CLI
supacloud-admin      server and platform administration CLI
supacloudctl         local dispatcher for the two installed CLIs
/usr/local/bin/supacloud  compiled server binary on managed hosts
```

## `supacloud`

Project-scoped by default. Intended for project users and developers.

### Context model

- Supports global interactive authentication via `supacloud login` (browser PKCE loopback, `supacloud login --device` for SSH/headless hosts, or `--token-stdin` / `--token-prompt`), saving revocable credentials to `~/.config/supacloud/credentials.json` (`0600`) with automatic 30-day sliding renewal while active. `--url` accepts a bare hostname or pasted Studio URL and normalizes to its origin, and older servers that return `404` on CLI auth endpoints offer an interactive masked-token fallback.
- Inspect saved profiles with `supacloud whoami --all` or revoke individual device sessions in Studio under Platform Settings → CLI Sessions (or via `supacloud logout`)
- In an interactive TTY (non-CI, without `--format json` or `--env-file`), running a remote command (including `open`, `supabase push`, `app deploy`/`app status`, and `mcp config --stdio` / `mcp serve --remote`) before signing in or linking prompts to run `login` / `link` and resumes automatically; `supacloud login` also offers to link the current project directory afterward, and `app` remote actions inherit `application.id` and `environment` from linked `supacloud.json`.
- Partial shell variables (for example `SUPACLOUD_PROJECT_REF` or `SUPACLOUD_API_URL`) and local `.env` app files no longer shadow saved login sessions unless explicit `SUPACLOUD_API_TOKEN` or `SUPABASE_SERVICE_ROLE_KEY` credentials are present.
- Automatically walks upward from the current working directory (stopping at `.git`) to locate `supacloud.json` or `supacloud.jsonc` (validated against `@supacloud/cli/supacloud.schema.json`), and `link` / `deploy init` preserve existing `.jsonc` comments.
- Reads `default_environment`, `api_url`, `project_ref`, `vars`, and `context.environments.<env>` (including `public` build variables) from `supacloud.json` / `supacloud.jsonc`; when no `default_environment` or `--env` is set, frontend `deploy` defaults to `test` and `env list` / `env check` recognize top-level `supacloud.json` and active `auth_store` sessions.
- `supacloud link --pull-env` (and interactive TTY `link` inside a project with `package.json` when `.env.local` is absent) pulls non-secret public variables (`SUPABASE_URL`, `SUPABASE_ANON_KEY`, framework-prefixed `VITE_*` / `NEXT_PUBLIC_*`) into `.env.local`.
- Reads local non-secret public variables and local dev Postgres URLs (`SUPACLOUD_DEV_DATABASE_URL` / `DATABASE_URL`) from `.dev.vars` and `.env.local` (falling back to running `.supacloud-lite` local runtime state when available; `supabase db_dump` / `db_pull` and `supacloud dev` share this resolution while filtering control-plane tokens).
- `supacloud mcp config --stdio` / `supacloud mcp serve --remote` proxies IDE MCP stdio traffic directly to the linked project endpoint using your saved login session without embedding `SUPACLOUD_API_TOKEN`.
- Accepts `-e <name>` / `--env <name>` for environment selection (or switch default with `supacloud env use staging`), `--env-file <path>` for strict isolated files, `-v` / `--version`, or legacy `.env`
- Production writes require `--confirm-production <project-ref>`; in an interactive TTY (non-CI, non-`--format json`, non-read-only), the CLI prompts you to type `<project-ref>` instead of aborting immediately.
- In CI/automation, `SUPACLOUD_API_TOKEN` alone works when `supacloud.json` / `supacloud.jsonc` supplies `api_url` and `project_ref` (or pass `SUPACLOUD_API_URL` + `SUPACLOUD_PROJECT_REF` explicitly)
- Automatically inherits the linked `project_ref` across project-scoped modules (`project`, `database`, `auth`, `storage`, `edge_functions`, `secrets`, `frontend`, `scheduled_functions`, `mutations`, `gateway`, `branch`, `queue`, `release`, `deploy`)

### First-run project setup

Authenticate once per machine and link any project repository without copying environment variables:

```bash
supacloud init                                            # scaffold app or frontend config
supacloud login --url https://studio.example.com
supacloud login --url https://studio.example.com --device   # headless / SSH
supacloud whoami --all
supacloud link abc123 --pull-env                         # link project and pull public .env.local vars
supacloud mcp config --stdio                              # zero-env stdio proxy config for IDEs
supacloud deploy init                                     # adds frontend defaults without overwriting linked context
supacloud deploy --create-site                            # auto-register frontend site on first deploy
supacloud open sql                                        # open Studio project dashboard or section
supacloud env pull                                        # writes .env.local (or --dev_vars for .dev.vars)
supacloud env use staging                                 # switch default_environment
supacloud status
supacloud project get
supacloud database query "select now()"
supacloud logs database -f -n 50                          # stream logs live (--follow / -f)
supacloud tail database -n 50                             # alias for `logs --follow`
supacloud edge_functions list
supacloud edge_functions deploy --slug hello --code "..." --auto-cas
supacloud secret list                                     # `secret` alias for `secrets`
supacloud secrets put OPENAI_API_KEY
supacloud secrets bulk                                    # defaults to .dev.vars or piped stdin
supacloud completion zsh                                  # bash, zsh, or fish shell completions
```

To migrate legacy `.env.supacloud.<env>` or `.env` files into `supacloud.json` + `~/.config/supacloud/credentials.json`:

```bash
supacloud env migrate          # preview only
supacloud env migrate --write  # writes non-secret metadata + imports tokens safely
```

For headless servers or CI/token login:

```bash
printf '%s\n' "$SUPACLOUD_API_TOKEN" | supacloud login --url https://studio.example.com --token-stdin
supacloud logout
```

For an existing SupaCloud application with a Vue/Vite, Svelte or static frontend,
initialize the project profiles once:

```bash
supacloud deploy init
supacloud env list
supacloud env check
supacloud -e test deploy
```

## Reduced configuration and automation

The CLI keeps the environment file as a small, environment-specific input. Run
an onboarding plan before writing repository metadata:

```bash
supacloud onboard --profile solo --domain api.example.com
supacloud onboard --profile solo --domain api.example.com --write
supacloud config doctor --format json
supacloud config explain --key SUPACLOUD_API_URL
supacloud app infer --format json
supacloud app doctor --format json
```

`onboard` derives the Studio origin, storage backend, internal service URLs and
component versions from the selected profile. It never adopts an arbitrary
PostgreSQL process and never prints credentials. `config doctor` reports each
value as a profile input, a derived default, a secret, or a local override.
After `env sync`, `app doctor` also reports missing named secrets without
including their values.

`app infer` is the read-only structural inference report used by generators,
`doctor` and AI context. It can identify a unique application root and
unambiguous route bindings, but never invents permissions, tenant/RLS policy,
database ownership or production migration decisions.

After `project bootstrap` or an existing project binding, `env sync` stores
non-secret environment metadata in `supacloud.json`. It writes only a reduced
profile example containing `SUPACLOUD_ENV` and a runtime-injected API token;
secret values and service-role credentials never enter that file:

```bash
supacloud env sync --env test
supacloud env sync --env test --write
supacloud --env test status
```

The Management URL, project ref and application IDs can then be read from the
selected `supacloud.json` environment metadata. The token remains the only
credential supplied by the selected environment file.

Generate a provider workflow without putting a token in the repository:

```bash
supacloud pipeline connect --provider github --preview
supacloud pipeline connect --provider github --preview --write
```

The generated workflow references provider-managed secrets (only `SUPACLOUD_DEPLOY_TOKEN` when `supacloud.json` already binds `api_url` and `project_ref`) and reuses the existing `deploy` and application Preview contracts. It does not create a provider webhook or copy secrets automatically. A repository with `supacloud.workspace.json` is the exception: `pipeline connect` writes a plan-only `workspace plan` workflow and does not emit `deploy` (`workspace plan` inherits `default_environment` when `--environment` is omitted). See [Monorepo workspace plan](./workspace-monorepo.md).

```bash
supacloud workspace plan --environment staging --base <commit> --format json
```

`workspace plan` reads the monorepo map and prints affected applications. It
does not build, deploy, or select a project that the map does not name.
`workspace execute`, `retry`, `promote`, `rollback`, and `reconcile` are
separate commands and do nothing unless `--execute` is set. Staging execute is
the authorized build. Production execute does not build or upload; it activates
a stored release only after a matching server approval. `workspace status` is
not a deployment receipt. See [Monorepo workspace plan](./workspace-monorepo.md).

### Permission catalog checks

`app compile` emits `generated/permissions.manifest.json` alongside
`permissions.ts` when `generatePermissions` is enabled. The manifest contains
the sorted permission catalog, its SHA-256 digest, and protected route bindings.

```bash
supacloud permissions check --root . --format json
supacloud permissions sync --ref <project-ref> --application_id <id> --dry_run
```

`permissions check` runs offline and verifies manifest JSON, sorting,
duplicates, digest integrity, and route binding references. `permissions sync`
registers the catalog with the Management API (`PUT
/v1/projects/:ref/rbac/catalogs/:applicationId`); `--dry_run` reads the current
catalog and reports whether it would change. Registration and role permission
writes return soft `warnings` (`UNKNOWN_PERMISSION` / `DEPRECATED_PERMISSION`)
unless `--strict` is passed, which rejects writes when warnings are present.

`deploy init` creates `supacloud.json`, non-secret
`.env.supacloud.test.example` and `.env.supacloud.production.example` files,
and adds ignore rules for real profile files. It never overwrites an existing
`supacloud.json`. The output directory is inferred from the detected framework
(`dist` for Vite/Vue, `out` for Next.js and `build` for Svelte).
Set `SUPACLOUD_APPLICATION_ID` in the selected profile to the application's ID,
and configure its current SupaCloud delivery build. A standalone frontend profile
without an application binding no longer enables deployment.

Copy an example to a real profile and fill in credentials locally:

```bash
cp .env.supacloud.test.example .env.supacloud.test
supacloud env check --format json
```

`env list` and `env check` are local-only. They never contact the Management API
and never print token or service-role values. `env check` distinguishes a profile
that is valid for `status` from one that is ready for `deploy`; incomplete
production profiles fail before any remote command is attempted.

When auto-linking from `SUPABASE_URL`, the CLI accepts tenant API domains and
derives the matching Management API host. For example,
`https://api.example.com` maps to `https://studio.example.com`, and
`https://abc123.api.example.com` maps to `https://studio-abc123.example.com`.
The managed hostname also supplies project ref `abc123`. A custom domain such
as `https://api.example.com` can derive the Management API host but not a project
ref; set `SUPACLOUD_PROJECT_REF` or pass `--ref`. Set `SUPACLOUD_API_URL`
explicitly to override host inference. When `SUPACLOUD_API_TOKEN` is present,
the inferred host is used for Management API commands, so a standard managed
project only needs its project API URL and Management token. The
`SUPABASE_SERVICE_ROLE_KEY` remains an application credential and is never
used as a Management token.

### Typical commands

```bash
npm install -g @supacloud/cli

supacloud status
supacloud deploy
supacloud project get
supacloud project logs --log_type database
supacloud database query --sql "select now()"
supacloud database query --ref abc123 --file ./queries/vector-search.sql
supacloud database push_migrations --ref abc123 --dir supabase/migrations --dry_run
supacloud supabase migration_new --name add_accounts
supacloud supabase db_diff --schema public --name add_accounts
supacloud supabase push --ref abc123 --dir supabase/migrations --dry_run
supacloud frontend list --ref abc123
supacloud frontend list_releases --ref abc123 --id web
```

### One-command deploy

`supacloud deploy` publishes the configured static frontend through its direct
release path. It does not wait for the Application backend, migrations, Edge
Functions or Storage. Use `supacloud deploy --backend` for an Application
backend release; it builds and uploads the immutable artifact, inserts a durable
job, and returns `accepted` before background migration/runtime activation.
Use `supacloud deploy --status <deployment-id>` to read its verified state.
Only a later `succeeded` receipt means the backend is complete. The CLI builds
and uploads artifacts; SupaCloud plans the release, reads CAS and verifies the
result.
The CLI first performs a bounded read-only protocol check. A missing, mismatched
or cross-environment response stops the command before building or uploading.
Upgrade the CLI and server together; there is no legacy deployment fallback.

### User-managed frontend environment variables

Project users can update a frontend deployment without SSH access. Pass a JSON
object to `frontend set_env`; the CLI sends it through the project-scoped
Management API and the deployment keeps the values masked on reads:

```bash
supacloud frontend set_env --ref abc123 --id web \
  --env_vars '{"VITE_API_URL":"https://api.example.com","VITE_FLAG":"on"}'
```

Build-time variables remain in `supacloud.json` under `frontend.buildEnv` and
are supplied by `supacloud deploy`. Edge Function secrets use
`supacloud secrets upsert --from-env` instead of being embedded in a static
frontend build.

### Application rollback

Application releases can be inspected and rolled back without guessing from the
release list:

```bash
supacloud app rollback-plan --id reviews --environment_id test
supacloud app rollback --id reviews --environment_id test
```

The plan is read-only. For a default rollback, SupaCloud selects the previous
activation from the successful journal, verifies its retained release and
configuration evidence, and uses the current activation as the CAS value. The
CLI creates a new activation ID and does not replay an uncertain request.
Rollback re-runs compatibility, readiness and route checks; it does not reverse
database migrations, restore business data, or undo external side effects.
Explicit `--release_id`, `--configuration_id` and
`--expected_activation_id` values remain available when an operator has a
separately verified target.

### Remote test development sync

For a dedicated test server, use `dev` to synchronize source files over SSH and
reload only the affected development target. This path is separate from
immutable Function releases and is rejected for production environments.

```bash
supacloud --env test dev sync --target functions --function api
supacloud --env test dev sync --target db
supacloud --env test dev watch --target project
supacloud --env test dev status
```

The selected environment supplies `SUPACLOUD_DEV_HOST` (or `SUPACLOUD_HOST`)
and the existing `SUPACLOUD_SSH_*` settings. A repository may add a `dev` section to
`supacloud.json`:

```json
{
  "dev": {
    "remoteRoot": "/var/lib/supacloud/dev/test-project",
    "reloadCommand": "supacloud-dev-agent reload",
    "compile": true,
    "compileRoot": ".",
    "compileOutDir": "generated",
    "compileStrict": true,
    "excludes": ["node_modules", ".git", ".env*", "dist"]
  }
}
```

The syncer creates the target directory remotely, transfers the selected source
tree with checksum-aware `rsync`, and invokes the configured reload agent over
SSH. Secrets and environment files are excluded by default. Database syncing is
explicit (`dev sync --target db`); file watching does not execute migrations
automatically. When `dev.compile` is enabled, `@supacloud/compiler` runs before
sync; generated factories and `app.manifest.json` must be written inside the
selected sync tree or be included by the project target. Compilation errors stop
the sync and reload. Migration candidates are generated locally and reviewed before
using the existing SupaCloud database plan/apply workflow:

```bash
bun run db:generate
bun run db:plan
bun run db:apply -- --approved_digest <reviewed-digest>
```

The plan and apply commands use the Management API project binding. The CLI
does not receive `DATABASE_URL`, open a PostgreSQL connection, or require a
public database port. An existing database can be adopted before any model
exists: `bun run db:pull -- --candidate output/database-audit/schema.zmodel`
introspects inside the Management API and writes only that candidate. Review it,
add the policy plugin and `@@allow` rules, move it to `zenstack/schema.zmodel`,
then run `bun run db:generate`; `db:plan` and `db:generate` remain blocked until
the maintained model exists. Apply only the exact digest returned by `db:plan`.
See [upgrade steps](architecture/zenstack-upgrade.md).

For executable application delivery, bind the application in the selected profile
or repository-root `supacloud.json`. Static-only sites omit `application` entirely.
For a frontend in a separate directory:

```json
{
  "application": { "id": "orders", "environmentId": "test" },
  "frontend": {
    "root": "apps/web",
    "id": "web",
    "buildCommand": "bun run build",
    "outputDirectory": "dist",
    "buildEnv": ["VITE_API_URL", "VITE_SUPABASE_ANON_KEY"]
  }
}
```

`buildEnv` is for public build-time variables. The CLI rejects platform
credentials and sensitive names such as tokens, passwords, database URLs, and
private keys. Runtime secrets use the separate Secrets API and are never copied
into a static frontend build.

`ship`/`preview` can discover a backend outside the conventional
`supabase/migrations` and `supabase/functions` directories. Declare both roots
in `supacloud.json`; paths must be relative to the project directory, must not
escape it, and must resolve to real directories without symlinked path
components:

```json
{
  "backend": {
    "migrationsRoot": "supacloud/example/migrations",
    "functionsRoot": "supacloud/example/functions"
  }
}
```

`supacloud ship preflight --format json` is the read-only plan. It prints the
resolved roots and discovered migrations/functions without making a remote
write, plus a `plan` object describing what a deploy would change: active versus
declared Function members (`added`/`removed`), schedule drift
(`create`/`update`/`delete`, using the same rules the converger applies), and
whether the local output directory would reuse the active static release or
upload a new archive (`tree_sha256` comparison). Every remote read degrades to a
skipped reason instead of failing the preflight, and nothing is written. Missing or escaping configured roots fail closed. This does not change
the separate Application (`deploy --backend`) contract.

When the backend does not use `<functionsRoot>/<slug>/index.ts` entrypoints, or
needs an exact Function inventory and JWT policy, declare it explicitly:

```json
{
  "backend": {
    "migrationsRoot": "supacloud/example/migrations",
    "functionsRoot": "supacloud/example/functions",
    "functions": [
      { "slug": "api", "entrypoint": "supacloud/example/app/platform/api.ts", "verifyJwt": false },
      { "slug": "worker", "entrypoint": "supacloud/example/functions/worker/index.ts", "verifyJwt": true }
    ],
    "schedules": [
      { "name": "Worker", "slug": "worker", "cron": "* * * * *", "method": "POST" }
    ]
  }
}
```

The post-deploy smoke check treats `401`/`403` from the project REST root as
reachable: `/rest/v1/` exposes no table, so an auth-only answer proves the API
is up. `404`, `5xx`, and transport failures still fail the deploy.

Declare `backgroundRoutes` on a Function when a request path should run in the
platform background pool instead of holding the caller open. The platform
persists the invocation, returns `202`, retries within the project's background
task budget and reports it in the task ledger, so the path is not a place to
keep polling or cron-sweeping latency down:

```json
{ "slug": "api", "entrypoint": "supacloud/example/app/platform/api.ts", "backgroundRoutes": ["/kick"] }
```

`backgroundRoutes` is part of the Function config the release publishes, so it
is reapplied on every deploy and must be declared here rather than set once by
hand. Routes must start with `/`; the matching request is enqueued before the
Function runs, so the handler must be idempotent.

`backend.functions` replaces directory discovery with the declared exact set.
An empty array is an explicit empty set and removes every managed Function.
Entrypoints must be real files with no symlinked path components. Only members
already enrolled in the active release need confirmation to be dropped: the
publish is rejected unless `allow_removed_functions` (API) or `--allow-remove`
(CLI) is set, because a dropped member answers `404 Function not found`. `backend.schedules`
requires `backend.functions`; it is the exact schedule desired state, so an
explicit empty array removes every managed schedule, while omitting the field
leaves schedules unmanaged. A schedule may also pin the contract fields
`overlapPolicy` (`skip`/`buffer_one`/`allow`), `maxAttempts` (1..10) and
`timeoutSeconds` (1..300): they are compared against the live schedule, so a
declared value that differs is converged on the next deploy, and an undeclared
value keeps whatever the server has. Schedules are applied after the atomic Function
release, and preflight validates the same five-field cron rules as the schedule
API before any write. `ship preflight` remains read-only and reports the
normalized plan. The schedule contract itself (budgets, overlap, retry, misfire
and the run ledger) is documented in
[`scheduled-functions.md`](scheduled-functions.md). Omit these fields to keep
conventional `supabase/` discovery and per-function deployment.

For backends whose migration history intentionally manages RLS later, the
generic scan can be disabled explicitly:

```json
{
  "backend": {
    "preflight": { "requireRls": false }
  }
}
```

This only disables the migration-text RLS heuristic and the live Lite RLS
probe; it does not disable authentication, secret, or Function checks.

```bash
# Upgrade before migrating an old deployment script.
npm install -g @supacloud/cli@latest
supacloud --env test deploy
# Existing Web output and an application manifest configured in the profile:
supacloud --env test deploy --skip_build
# Publish only static assets while preserving a mixed repository's backend:
supacloud --env test deploy --assets_only
```

`--target`, `--id`, `--build_command`, `--output_dir`, `--plan`, `--diff` and
`--dry_run` were removed from `deploy`. Build settings belong in configuration.
Use `app deploy-plan` for an explicit read-only review of an uploaded application
release. Standalone `edge_function` target declarations must be migrated to the
application delivery configuration; the CLI will not silently omit them.
Historical `deploy-manifest.json` files are not reused as deployment scopes.
Explicit `--assets_only` leaves them and all Functions/schedules untouched.

### `ship` deploy semantics

`ship` separates planning from publication:

```bash
supacloud ship preflight --ref <ref> --format json
supacloud ship deploy --dry-run --ref <ref> --format json
supacloud ship deploy --ref <ref>
```

- `ship preflight` and `ship deploy --dry-run` are read-only: they run the
  hosted-compatibility plan and make no remote writes. `--dry-run` is accepted
  on `ship deploy` as the Wrangler-compatible spelling.
- `ship deploy` performs the migration push, immutable Function staging,
  atomic Function release, schedule convergence and frontend release.
- `deploy --dry_run` remains removed; use `ship deploy --dry-run` for the
  one-command deploy plan.

The current immutable/publish split is:

| Layer | Immutable upload | Publish / activate |
| --- | --- | --- |
| Edge Functions | `edge_functions stage`, `deploy_manifest --atomic` | `edge_functions activate` |
| Frontend | release archive upload | release activation |
| Migrations | `database push_migrations` | applied in order |

Per-file frontend asset upload is not part of this CLI contract yet; it is
tracked as a separate platform design change.

Production profiles retain the standard explicit confirmation gate:

```bash
supacloud --env production --confirm-production abc123 deploy
```

Both `--key value` and `--key=value` syntax are supported. `supacloud status`
reports configuration, Management API connectivity, and authentication as
separate checks, and returns a non-zero exit code when a required check fails.

One-off execution without global install:

```bash
npm exec --package @supacloud/cli -- supacloud status
```

Bun users can force the same package to run with Bun, including on Windows:

```bash
bunx --bun --package @supacloud/cli supacloud status
```

### Application framework commands

Local commands for the application framework (`@supacloud/app` +
`@supacloud/compiler`) and database governance (`@supacloud/db`). They run
without a Management API context and never mutate the database.

```bash
# scaffold modules, commands, queries and controllers
supacloud app generate --kind module --name case
supacloud app generate --kind command --name accept --module case

# compile decorator metadata into static factories + app.manifest.json
supacloud app compile --root . --out_dir generated --strict

# validate only (no files written), print the module dependency tree,
# or explain a single provider/command/controller
supacloud app check
supacloud app graph --format json
supacloud app explain --target CaseService
supacloud app export-tools
supacloud app export-tools --format json
supacloud app context --target case --format json
supacloud app verify --changed --format json

# one entry: source contract + module lint + optional live Catalog reconcile
supacloud db check --module_file db/modules.ts
supacloud db check --module_file db/modules.ts --database_url "$DATABASE_URL"
supacloud db check --module_file db/modules.ts --remote --ref <project-ref>

# SQL governance over defineDatabaseModule sources
supacloud db context --root . --module_file db/modules.ts --module cases
supacloud db context --root . --module_file db/modules.ts --target public.case_create
supacloud db lint --module_file db/modules.ts
supacloud db explain --target public.case_create

# classify table operations before switching ownership enforcement on
supacloud db operation-ownership suggest --module cases
supacloud db operation-ownership adopt --module cases
supacloud db operation-ownership adopt --module cases --write

# read-only catalog reconcile against a live database
supacloud db module_check --module_file db/modules.ts --database_url "$DATABASE_URL"

# or reconcile against a local SupaCloud Lite project (delegates to supacloud-lite db check)
supacloud db module_check --lite --project_dir .

# managed project: the Management API selects the tenant database server-side,
# so no database URL or tenant credentials are needed on the client
supacloud db module_check --module_file db/modules.ts --remote --ref <project-ref>
```

`app export-tools` reads `generated/app.manifest.json` and exports commands with
declared permissions as OpenAI Function Calling and MCP tool contracts. The
default mode writes `generated/tool-definitions.openai.json` and
`generated/tool-definitions.mcp.json`; `--format json` prints both contracts
without writing files. Input schemas retain their source TypeBox symbol names
as references until a schema exporter is added to the compiler.

`db role_check` is classified read-only. With `--remote` the Management API
inspects the project connection's `pg_roles`, database/schema CREATE privileges,
and owned objects using internal credentials, so callers do not need a tenant
`DATABASE_URL`. The response contains the bounded role state and any restriction
failure but never the connection string.

`db check` is the agent-facing default: it runs the local source-contract check
when `database.sources.json` exists, lints `defineDatabaseModule` sources when
`db/modules.ts` exists, and only then reconciles the live Catalog when a
database URL, `--lite` or `--remote` is selected. It returns a JSON report with
one entry per check and marks unavailable checks as skipped instead of failing
unrelated projects. `db module_check` remains available for a single explicit
Catalog reconcile.

`db module_check` is classified read-only: it introspects `pg_policy`,
`pg_proc`, `pg_class` and grants, and reports drift between the declared
manifest and the live catalog (missing policies, RLS disabled, security
definer without a pinned `search_path`, PUBLIC grants). With `--lite` the
check runs against a local SupaCloud Lite project instead of a connection
URL (requires `supacloud-lite` on PATH). With `--remote` the Management API
performs the same reconciliation against the project's tenant database using
its internal credentials; the response contains only bounded diagnostics and
never returns the connection URL. See
[Database Governance](./database-governance.md) and
[Application Framework](./application-framework.md).

`db context` is a read-only, structured context projection for AI agents. It
returns only the selected database modules or object and includes each
maintained source/test path, the ZModel-versus-SQL ownership boundary,
protected/generated paths, and focused verification commands. It does not
read or rewrite the historical migration directory.

`db operation-ownership suggest` emits deterministic ownership evidence without
opening a database connection. `adopt` previews source edits by default and
`--write` applies only high-confidence suggestions; ambiguous writes require
`--target`, `--operation` and an explicit `--owner`. The `suggest` report adds an
`enforcement` block (`ready`, `unclassified`, `blocking`, `next`); when `ready`
is true, set `databaseGovernance.ownership` to `"enforce"` and rerun
`app check`. The `adopt` report records `sourceHash` plus an `audit` entry list
for review; neither command accesses a database.

### AI/Agent Skill

`@supacloud/cli` ships a `supacloud` Skill for Codex and other Skill-compatible
agents. The human guide remains this document; the Skill converts the same
rules into runtime instructions so an agent does not default to direct remote
SQL or Management API writes.

```bash
# Inspect the packaged source and default Codex destination.
supacloud ai show_skill

# Preview installation; no project credentials are needed.
supacloud ai install_skill --dry_run

# Install into $CODEX_HOME/skills or ~/.codex/skills.
supacloud ai install_skill

# Install into a named agent root: codex, claude, agents or project.
supacloud ai install_skill --target claude
supacloud ai install_skill --target project

# Or use an explicit Skill root.
supacloud ai install_skill --target /path/to/skills
```

Aliases resolve to `$CODEX_HOME/skills`, `$CLAUDE_CONFIG_DIR/skills`,
`$AGENTS_HOME/skills`, or `<project>/.agents/skills` respectively. The default
remains the Codex root.

Installation is idempotent. If an existing `supacloud` Skill differs, the
CLI refuses to overwrite it. `--force` creates a timestamped adjacent backup
before replacement; combine it with `--dry_run` to preview the backup path.

The packaged Skill enforces these defaults for agents:

- local application work uses the `app init/context/generate/check/doctor/fix/verify-plan/verify` loop;
- database schema, functions/RPC, triggers, RLS, indexes, grants, extensions,
  and reference-data changes are migration-first;
- `database query` is read-only by default;
- remote migration apply must follow local verification and `--dry_run`;
- production apply needs explicit approval in the current task;
- direct historical edits must be pulled, backed up, compared, and reconciled;
- migration-history rows must never be edited through ordinary SQL commands.

Restart or reload the agent after installing/updating a Skill so its discovery
catalog is refreshed.

### SupaCloud Lite CLI adapter

Lite supports CLI workflows through its standalone `supacloud-lite` binary and
through `supacloud lite`. The main CLI adapter is local-only: it does not
use Management API credentials, the official Supabase CLI, or a Postgres DSN
for the PGlite state directory.

```bash
supacloud lite migrate --project_dir .
supacloud lite status --project_dir .
supacloud lite db_diff --project_dir . --file add_accounts
supacloud lite db_pull --project_dir . --file remote_schema
supacloud lite gen_types --project_dir . --output src/database.types.ts
supacloud lite snapshot_create --project_dir . --output backups/lite.tar.gz
supacloud lite doctor --project_dir . --format json --production --runtime_mode strict
supacloud lite db_check --project_dir . --module_file supabase/db/modules.ts
supacloud lite start --project_dir . --port 54321 --runtime_mode strict \
  --identity_module ./lite.identity.ts \
  --external_auth_proxy_issuer https://auth.example.com/auth/v1 \
  --external_auth_proxy_redirect_origin https://app.example.com
```

The adapter forwards the existing Lite flags for runtime mode, an
operator-managed `--postgres_dir`, the identity module, the same-origin auth
proxy, `doctor --production`, and `db check`. It does not accept Auth
passwords: `auth create-user` stays on the `supacloud-lite` binary, which
reads one password line from stdin.

Executable resolution is `SUPACLOUD_LITE_CLI_BIN`, then the project-local
`@supacloud/lite` launcher, then `supacloud-lite` on `PATH`. The `supabase`
module remains reserved for the official Supabase CLI and Management-backed
remote project operations.

### Official Supabase CLI adapter

`supacloud supabase` is a thin, allowlisted adapter around the official
open-source Supabase CLI. SupaCloud does not fork or vendor the upstream CLI.
The adapter resolves the executable in this order:

1. `SUPACLOUD_SUPABASE_CLI_BIN` (an explicit executable path)
2. `SUPABASE_CLI_VERSION=2.122.0` as the recommended pinned Bun/npm package runner version
3. `<workdir>/node_modules/supabase`
4. `supabase` on `PATH`

The normal path does not contact npm. Install the official CLI through its
supported package manager, or add it as a project development dependency. On
Windows under Node.js, use an installed official CLI or
`SUPACLOUD_SUPABASE_CLI_BIN`; the adapter will not invoke `.cmd` through a shell.

CLI 2.122+ reads `supabase/supabase.lock` when it is present in the workdir, so
`stack` commands can reproduce an exact service-version set. PostgreSQL TLS
settings are forwarded to official `db push --linked`, `db pull`, and `pg_dump`
calls: `PGSSLMODE`, `PGSSLROOTCERT`, `PGSSLCERT`, `PGSSLKEY`, `PGSSLCRL`,
`PGSSLCRLDIR`, `PGSSLSNI`, `PGSSLNEGOTIATION`, `PGSSLCOMPRESSION`, and
`PGREQUIRESSL`. Passwords, connection URLs, and `PGPASSFILE` remain blocked.

```bash
# Local schema authoring; SupaCloud credentials are not required.
supacloud supabase migration_new --name add_accounts
supacloud supabase db_diff --schema public --name add_accounts
supacloud supabase db_reset --no_seed

# Remote inspection and backup require an explicit, percent-encoded Postgres DSN.
supacloud supabase db_pull --db_url "$SUPACLOUD_DB_URL" --declarative
supacloud supabase migration_list --db_url "$SUPACLOUD_DB_URL"
supacloud supabase db_dump --db_url "$SUPACLOUD_DB_URL" --file backups/schema.sql
supacloud supabase gen_types --db_url "$SUPACLOUD_DB_URL" --schema public --file src/database.types.ts

# Remote migration application stays on the SupaCloud control plane.
supacloud supabase push --ref abc123 --dir supabase/migrations --dry_run
supacloud supabase push --ref abc123 --dir supabase/migrations
```

`supabase push` deliberately delegates to the existing
`database push_migrations` callback. It authenticates with the project-scoped
`SUPABASE_SERVICE_ROLE_KEY` or `SUPACLOUD_API_TOKEN`, uses the Management API,
and records successful migrations in `supabase_migrations.schema_migrations`.
The service-role credential is never converted into a Postgres password and is
never forwarded to the official CLI child process.

`push` requires a resolved project ref; pass `--ref` explicitly or set
`SUPACLOUD_PROJECT_REF`. A relative `--dir` is resolved against `--workdir` (or
the current directory) before dispatch, avoiding launch-directory ambiguity in
monorepos.

Official CLI child processes receive a scrubbed environment: service-role keys,
SupaCloud/API access tokens, database URLs, passwords, credentials, and secret
or key variables are removed. Returned output is also redacted. Remote
`db_pull`, `db_dump`, `migration_list`, and `gen_types` accept the DSN only as an
explicit command input because SupaCloud does not expose a long-lived database
administrator password through the control plane.

Database changes made directly through SQL consoles or `psql` do not generate a
migration file or migration-history row automatically. Treat migration files as
the source of truth, use `db_pull --declarative` to capture an intentional remote
baseline, and use `supabase push --dry_run` before applying it.

For an existing database that was already changed directly, first take a schema
dump, pull and review the remote schema in an isolated branch/worktree, and prove
that the resulting baseline/reconciliation migrations reproduce the same schema
from a clean local database. Only then record the historical files through the
controlled baseline action:

```bash
supacloud database baseline_migrations \
  --ref abc123 \
  --dir supabase/migrations \
  --dry_run

# After reviewing every listed file and receiving explicit approval:
supacloud database baseline_migrations \
  --ref abc123 \
  --dir supabase/migrations
```

`baseline_migrations` updates migration tracking through the SupaCloud
migration-mode API without executing the migration DDL. It is appropriate only
when the live schema has already been proven equivalent to those files. Never
write migration-history tables through `database query`.

For a large historical migration chain, use the local rebase workflow after
capturing and reviewing a schema-only snapshot. The command never writes the
remote database and never removes the source directory. Without `--write` it
only prints the plan:

```bash
supacloud database rebase_migrations \
  --dir supabase/migrations \
  --baseline_file backups/pre-rebase-schema.sql \
  --baseline_version 20261008000000 \
  --retain_after_version 20261001000000 \
  --output_dir supabase/migrations-rebased

supacloud database rebase_migrations \
  --dir supabase/migrations \
  --baseline_file backups/pre-rebase-schema.sql \
  --baseline_version 20261008000000 \
  --retain_after_version 20261001000000 \
  --output_dir supabase/migrations-rebased \
  --write
```

The output contains one reconstructed baseline, selected forward migrations
and `migration-rebase.manifest.json` with SHA-256 records for the complete
source history. Review the baseline for omitted data backfills, reference data,
extensions, grants, RLS, functions and triggers; replay it in a clean database
before replacing the active migration directory. Keep the original directory
as an archive until remote migration history and schema read-back are complete.

### Database SQL files

For complex SQL, pgvector queries, and transaction blocks, prefer `--file`:

```bash
supacloud database query --ref abc123 --file ./queries/vector-search.sql
```

The Management API response shape is stable:

```json
{
  "rows": [],
  "rowCount": 0,
  "command": "SELECT",
  "fields": [],
  "notices": []
}
```

### pgvector example

```sql
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  content text NOT NULL,
  embedding vector(1536)
);

CREATE INDEX documents_embedding_hnsw_idx
ON documents
USING hnsw (embedding vector_cosine_ops);

SELECT id, content
FROM documents
ORDER BY embedding <=> '[0.1,0.2,0.3]'::vector
LIMIT 5;
```

`push_migrations --dry_run` checks pending migration files and warns when pgvector usage is detected while the `vector` extension is not enabled.

Storage Vector Buckets use the same pgvector operators on a managed HNSW or IVFFlat index. That API does not embed text. See [Vector ANN](vector-ann.md).

### Transaction boundary

Supported:

- Migration endpoint execution is transactional.
- A single SQL request may contain its own transaction block: `BEGIN; ... COMMIT;`.

Not supported:

- Long-lived HTTP transaction APIs such as `/transaction/begin`, `/transaction/query`, and `/transaction/commit`.

Use a direct Postgres DSN with `pg`, `postgres.js`, or equivalent drivers for application-side long transactions.

### Owned command areas

- `project`: get, health, logs, api_keys, settings, tasks
- `database`
- `auth`
- `storage`
- `frontend`
- `edge_functions`
- `secrets`
- `queue`
- `task_events`
- `diagnostics`
- `gateway` (requires an admin-capable token)

The `frontend` group supports hosting management, inspection and explicit
operator rollback. Use `get_active_release` to read
the verified current artifact and activation IDs without scanning historical
archives. `list_releases` remains the paginated, full-integrity audit interface.
Publishing commands `deploy_git`, `deploy_upload`, `redeploy`, `upload_release`
and `activate_release` were removed. Use `supacloud deploy` instead.
Production mutations require exact project confirmation; read-only mode blocks
them before opening an archive or sending HTTP.

```bash
supacloud frontend list_releases --ref abc123 --id web
supacloud frontend get_active_release --ref abc123 --id web
supacloud frontend get_release --ref abc123 --id web --release_id <sha256>
supacloud frontend verify_release --ref abc123 --id web
supacloud frontend rollback --ref abc123 --id web --release_id <retained-sha256>
supacloud frontend rollback --ref abc123 --id web
```

The active snapshot is read-only and protected by the deployment lock. It
verifies the active immutable archive/tree, returns zero or one release, and
does not hash unrelated historical releases. Inspection and operator rollback
use this path. `verify_release` checks the active release together with its live
deployment URL and returns a `supacloud.frontend-release-verification.v1`
receipt containing the release identity, activation identity, HTTP status,
content type, and byte count. It reads at most 1 MiB plus the chunk crossing
that limit and cancels oversized responses. Before returning success, it reads
the active authority again; a changed release or activation returns
`ok: false` with `error_code: "STALE_AUTHORITY"`, and a failed authority
readback returns `ACTIVE_RELEASE_READBACK_FAILED`. It requires no release ID
or extra verification flags. An HTTP 404 reports that the deployment or endpoint
is missing; check the deployment and upgrade the server. There is no historical-inventory
fallback for older servers.

For immutable frontend deployments the platform retains previous artifacts.
`deploy --format json` returns the application receipt for executable application delivery,
or the immutable frontend receipt for assets-only delivery. Assets-only publication
keeps the pre-upload CAS and exposes its mutation ID even on an unknown outcome.
For an operator rollback,
run `frontend rollback`; SupaCloud supplies the journal-verified previous
release, while the CLI observes current CAS and creates the mutation UUID.
An explicit `--release_id <previous-release-sha256>` remains available for a
deliberate target. Concurrent writes fail without refreshing CAS or retrying.
Release history is content-hash-sorted, so the client never guesses from its
first record. Automated deployment compensation belongs on the server, not in
client scripts that refresh CAS and retry writes.
No download, rebuild or reupload is needed. A null previous release indicates legacy/initial
deployment, not a verified rollback backup. This does not replace database or
Storage backups and never authorizes automatic database restore.

`edge_functions deploy --path <file-or-directory>` uses Bun to bundle local
TypeScript and dependencies and runs a local syntax check before upload. The
Management API applies the Edge Runtime module policy to the final server-side
artifact for CLI, Web Console, and direct API deployments alike. For
`deploy_bundle`, pass the file map as JSON, for example
`--files '{"index.ts":"export default { fetch: () => new Response(\"ok\") }"}'`.
Release automation that already has a final runtime artifact can use
`edge_functions deploy --prebundled-path <file> --expected-sha256 <sha256>`.
Use `--bytecode off|auto|required` on `deploy`, `deploy_bundle`, or `config` to
control the host-generated Bun bytecode cache for the Function. The setting
defaults to `off`, is applied during Edge Runtime preheat, and is returned in
the Function configuration. `auto` falls back to JavaScript when the final
artifact is not bytecode-compatible; `required` makes preheat fail instead.
The CLI does not upload `.jsc` files and bytecode is never compiled per
request.
The lowercase SHA-256 binds the caller-approved bytes before any request. The
CLI reads through a held regular-file descriptor and rejects file drift or
non-round-trippable UTF-8; the server independently validates the digest and
runtime policy and rejects any normalization change instead of rebundling.
This mode cannot be combined with `--path`, `--code`, or `--minify`.
Use `edge_functions source --slug <name> --version <N> --output <file>` to read back large
Function sources without depending on terminal capture limits. The CLI writes
the complete original TS/JS source code and refuses to overwrite an existing
destination. Supplying the positive version observed from `list` binds the read
to that immutable release and remains safe if the active pointer changes A→B→A.

Function release mutations use optimistic concurrency control. Before
`deploy`, `deploy_bundle`, or `activate`, run `edge_functions list` and pass the
observed non-negative integer version as `--expected-active-version <N>`. Use
`0` only for a listed legacy Function, and pass `--expected-active-version absent`
only for the first deployment of a new slug.
A stale value returns HTTP 409 before build, preheat, version creation, or
manifest activation. Successful mutations return the
`supacloud.cli.release-control.v1` receipt with `project_ref`, `slug`,
`previous_active_version`, `active_version`, `version`, and `verify_jwt`.
Transport failures, HTTP 408/5xx responses, and malformed 2xx receipts exit
non-zero as `OUTCOME_UNKNOWN`; read back `edge_functions list` before retrying.
Version `0` is reserved for a listed legacy Function's active-version CAS token.
The public CLI and Management API accept it only as the expected active version;
immutable source reads and activation targets still require positive versions.

Multi-Function release units are available through the opt-in Management
`function-releases` API and the CLI `edge_functions deploy_manifest --atomic`;
see [project release manifests](project-release-manifest.md) for the manifest
format, staging, atomic authority switching, recovery and in-flight semantics.

A cross-component release can be described as one immutable
`supacloud.release-control.v2` contract and checked locally before any mutation:

```bash
supacloud release contract_plan --file supacloud.release.json   --ref abc123 --environment_id production --require_current_source
```

The plan is read-only, rejects a contract bound to another project or
environment, and reports the canonical `scope_sha256`. See
[application release contract](application-release-contract.md) for the schema,
receipt and execution boundaries.

`edge_functions deploy_manifest --atomic` stages every manifest entry and
publishes one complete project release. Existing per-function runners must
still stop on `OUTCOME_UNKNOWN` and reconcile with `edge_functions list` plus
immutable version reads. They cannot mutate members already enrolled in a
project release individually. Dropping an active member requires
`--allow-remove`: without it the CLI fails before staging when the manifest
omits a routed Function, because that Function would immediately answer
`404 Function not found`.

The readback contract stays simple for automation: `edge_functions list`
prints a JSON array whose entries have a string `slug` and a non-negative safe
integer numeric `version`; `edge_functions source` prints exactly
`{ "code": "..." }`. Release automation uses `source --version <N>` rather than
the moving active source endpoint.

#### Bind a Function Database

Store the least-privileged PostgreSQL login URL as a project secret, then pass
its **name** to `edge_functions deploy` with `--database-secret APP_ORDERS_DATABASE_URL`.
No `--capabilities` JSON is needed to declare the database credential. If the
Function also needs the project API, add `--project-api true`. This grants the
service-role key, which bypasses RLS, so use it only for trusted Functions.
Use Edge Runtime `0.39.2` and Management API `0.138.4` or later; upgrade before
storing the credential on a legacy instance.

On redeploy, the CLI keeps the capabilities of the observed activation unless
you supply `--capabilities` explicitly. `--project-api false` revokes that
binding. When switching from unscoped legacy injection, declare any additional
custom secrets the Function uses in `--capabilities` as well; they are not
automatically included.

### Deliberately excluded

- Server installation
- SSH diagnostics
- Tenant runtime management
- Platform metrics
- Project create/delete/pause/restore/restart

## `supacloud-admin`

Platform-scoped by default. Intended for server administrators and operators.

### Operator authentication

`supacloud-admin` supports persistent operator sign-in while staying strictly isolated from project credentials:

- Credentials are stored separately in `~/.config/supacloud/admin-credentials.json` (`0600`), never mixed with `~/.config/supacloud/credentials.json`.
- Only `admin`-scoped sessions are accepted; `login` and `whoami` reject project-scoped tokens and project `SUPABASE_SERVICE_ROLE_KEY` credentials. Browser and `--device` logins pre-select the admin scope automatically in Studio, `--url` normalizes bare hostnames or Studio URLs, and older servers without CLI PKCE routes fall back to an interactive masked-token prompt.
- Repository `.env` files containing project `SUPABASE_*` vars or shell `SUPACLOUD_HOST` no longer block saved `~/.config/supacloud/admin-credentials.json` sessions (explicit process-env or `--env-file` project credentials still fail loudly).
- Persistent SSH targets (`SUPACLOUD_HOST`, user, port, key path, pinned fingerprint) can be saved in `~/.config/supacloud/admin-hosts.json` (`0600`) via `supacloud-admin host <add|list|use|remove>` so SSH commands do not require repeating env vars.
- In an interactive TTY (non-CI, without `--format json` or `--env-file`), running `project`/`platform`/`gateway`/`frontend` before signing in prompts to run `supacloud-admin login` and resumes automatically; stored profiles/hosts can bind a default `environment` (`supacloud-admin login --environment test` or `host add ... --environment production`), unbound `auth_store` writes prompt for the target environment interactively, and production writes prompt you to type the exact `--confirm-production` target.
- Supports `-e <name>` / `--env <name>` shorthand, upward project root discovery, `login` (browser PKCE or `--device` / `--token-stdin`), `whoami [--all]`, and `logout [--all]`.

```bash
supacloud-admin login --url https://studio.example.com
supacloud-admin login --url https://studio.example.com --device
supacloud-admin host add prod --host 198.51.100.10 --fingerprint SHA256:...
supacloud-admin whoami --all
supacloud-admin project list
supacloud-admin project get abc123                        # positional ref shortcut
supacloud-admin completion zsh                            # bash, zsh, or fish shell completions
```

### Typical commands

```bash
npx @supacloud/admin status
npx @supacloud/admin ssh ping
npx @supacloud/admin ssh diagnose
npx @supacloud/admin ssh install --public_domain api.example.com --studio_domain studio.example.com
npx @supacloud/admin project list
npx @supacloud/admin project create --name my-app
npx @supacloud/admin project bootstrap --from ./supacloud.yaml --wait
npx @supacloud/admin project bootstrap_status --ref abc123
npx @supacloud/admin project bootstrap_reconcile --ref abc123
npx @supacloud/admin platform doctor
```

`project bootstrap` composes the existing project create endpoint with its
durable provisioning saga. The receipt contains only the project identity and
task summary; one-time credentials are not printed. If a provisioning task
fails, `bootstrap_reconcile` retries the failed task identity rather than
creating another project. `platform doctor` reads project health and backup
readiness and returns a bounded, secret-free upgrade preflight summary.

SSH actions additionally require a pinned server host key:

```bash
export SUPACLOUD_SSH_HOST_FINGERPRINT='SHA256:...'
```

Verify that fingerprint through a trusted out-of-band channel before setting
it. Without it, `supacloud-admin` keeps HTTP administration available but leaves
all executable SSH actions disabled.

### Protected offline upgrade handoff

Protected offline upgrades use Admin's verified local artifact transport. Admin
authenticates the target Management binary, Web Console, and Edge Runtime on the
operator host against the signed manifests, checksums, sizes, source commits,
architectures, GitHub attestations, and pinned trusted root before any target
code is transferred or executed. Pin both component versions; do not use
`latest`:

```bash
npx @supacloud/admin@0.14.1 ssh upgrade \
  --version 0.60.1 \
  --edge_runtime_version 0.18.2 \
  --artifact_transport local \
  --github_proxy direct
```

The direct `sudo <bundle-runner> upgrade --asset-bundle-dir ...` handoff is not
a supported trust bootstrap: bundle code must not authenticate itself after it
already has root execution. Admin selects amd64 or arm64 from the verified SSH
preflight, transfers a protected bundle and, only after remote byte-for-byte
verification, executes that bundle's target Management runner. If the
transaction is nonterminal or recovery is incomplete, retain the reported
stage, runner, status, log, and recovery paths until read-back is complete.

The Admin-created bundle root and both component directories are canonical,
root-owned directories with mode `0700`. Every file must be a root-owned direct
regular file with mode `0600`, one link, and no symlink traversal. The fixed
layout is:

```text
<bundle>/
  management-api/
    SUPACLOUD-RELEASE.json
    SUPACLOUD-RELEASE.attestation.jsonl
    SHA256SUMS
    supacloud-linux-<arch>
    web-console-build.tar.gz
  edge-runtime/
    SUPACLOUD-RELEASE.json
    SUPACLOUD-RELEASE.attestation.jsonl
    SHA256SUMS
    supacloud-edge-runtime-linux-<arch>
```

The protected offline transport requires both exact component versions. The
server reads no GitHub release metadata and downloads no release asset. Before
upload or execution, Admin verifies the supplied provenance with its pinned
`gh` and TUF-reviewed trusted root, then checks the signed manifest,
`SHA256SUMS`, asset sizes and digests, including the target runner bytes. Before
executing that authenticated runner, the server checks the protected filesystem
identity and verifies every transferred byte against the size and digest frozen
by Admin. The target runner then repeats the offline manifest, checksum, size,
digest, and attestation verification before upgrade mutation or activation.
This path does not initialize a live Sigstore TUF client and remains strict
without TUF DNS, network access, or a pre-populated cache. A missing or outdated
verifier, an invalid embedded root, an extra file, or a component/version
mismatch fails before the upgrade transaction. Management and Edge Runtime may
come from different valid release commits; each component proves its own source
commit.

### Owned command areas

- `ssh`
- `project`: list, create, delete, pause, restore, restart, update_settings
- `platform`
