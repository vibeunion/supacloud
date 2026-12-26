# Unified CLI & MCP Reference

SupaCloud partitions developer (`supacloud`), platform-operator (`supacloud-admin`), local dispatcher (`supacloudctl`), and single-file standalone (`supacloud-standalone`) command surfaces so everyday feature work never requires server SSH or cluster-wide credentials.

## 1. Four Command Surfaces (Rust-by-Default)

`supacloud`, `supacloud-admin`, and `supacloudctl` execute natively in pure Rust by default whenever the compiled binary (`supacloud-cli`, `supacloud-admin`, or `supacloud-platformd`) is installed locally or on `PATH`. Application compiler commands (`supacloud app *`) and TS Edge Function bundling (`edge_functions deploy --path`) delegate to project-local `@supacloud/compiler` (`supacloud-compiler`) to avoid global-CLI vs project-compiler version skew. Set `SUPACLOUD_FORCE_LEGACY=true` (or `SUPACLOUD_PREFER_NATIVE_CLI=false` / `SUPACLOUD_PREFER_NATIVE_ADMIN=false` / `SUPACLOUD_PREFER_NATIVE_UMBRELLA=false`) to explicitly fall back to the legacy TypeScript launchers.

| Command / Package | Audience | Scope & Responsibility |
| --- | --- | --- |
| `supacloud` (`crates/cli` default + `@supacloud/cli` launcher) | Project developers & AI agents | Pure-Rust control plane (`project`, `logs`/`tail`, `secrets`, `gateway`, `storage`, `edge_functions`, `scheduled_functions`, `frontend`, `release`/`mutations`/`ship`/`deploy`, `remote-dev`, `database`/`db`/`supabase`, `auth`, `oauth_clients`, `queue`, `branch`, `workspace`, `lite`, `ai`, `completion`, `mcp`), delegating `app *` & Edge bundling to `@supacloud/compiler` |
| `supacloud-admin` (`crates/admin-cli` default + `@supacloud/admin` launcher) | Platform operators | Pure-Rust multi-tenant `project` bootstrap/lifecycle, `gateway` routes/TLS, dynamic encrypted `platform` settings, service control, backups/Patroni switchover, upgrades, disk-watermark GC, `secrets`, `completion`, and break-glass `ssh` (`ping`/`versions`/`doctor`/`diagnose-plan`/`exec`) |
| `supacloudctl` (`crates/platformd` / `crates/ops-tooling` default + `supacloud` launcher) | Workstation & host dispatcher | Dispatches `supacloudctl cli ...` and `supacloudctl admin ...` natively in Rust, and runs host offline lifecycle commands (`status`, `switch`, `preflight-db`, `rollback`, `cleanup`, `addon`) |
| `supacloud-standalone` (`crates/standalone`) | Local-first & single-project hosts | Self-contained single-file runtime (`start`, `stop`, `status`, `keys`, `migrate`) with private `0700` Unix-socket PostgreSQL, Rust Realtime, `/_studio`, and embedded `SCR1` Bun worker |

## 2. Project CLI Credential & Environment Precedence

`supacloud` resolves project context deterministically:

1. Explicit flags: `--env <name>` (`-e`), `--env-file <path>`, `--ref <project-ref>`, and `--confirm-production <project-ref>` for guarded production writes;
2. Environment variables: `SUPACLOUD_API_URL` or `SUPABASE_URL`, paired with `SUPACLOUD_API_TOKEN` or `SUPABASE_SERVICE_ROLE_KEY`;
3. Explicit `.env.supacloud.<name>` profiles, `supacloud.json` / `supacloud.environments.json` bindings, and stored `auth_store` credentials (bare workspace `.env` files are never implicitly auto-loaded; run `supacloud env migrate --include_dotenv` to import legacy `.env` files explicitly). Always read authoritative origins via `supacloud project endpoints` rather than concatenating domain strings manually.

## 3. Developer CLI Command Groups (`supacloud`)

| Namespace | Representative Commands |
| --- | --- |
| `dev` & `lite` | `supacloud dev`, `supacloud lite dev --studio --apphost`, `supacloud lite handoff`, `supacloud lite auth_dev_tokens`, `supacloud lite migrate`, `supacloud lite complete --module_file supabase/db/modules.ts` |
| `app` (Vibecoding & Delivery) | `app init` (`--template minimal\|client\|command\|model-command`, `--governance starter\|standard\|enterprise`), `app generate` (`--kind slice\|tx-command\|members\|feature\|module\|controller\|command\|query\|job\|aspect\|contract\|delivery-host`), `app context`, `app check`, `app verify --changed`, `app doctor`, `app fix --from-doctor`, `app heal`, `app smoke` (`--dist-dir`, `--max-js-chunk-bytes`, `--reject-dist-placeholders`, `--verify-agent-discovery`, `--oidc-client-id`, `--browser-smoke`), `app schema-diff`, `app graduate`, `app preview`, `app promote` |
| `db` / `database` / `supabase` | `db context`, `db lint`, `db explain`, `db module_check`, `db role_check`, `db plan`, `db apply --approved_digest`, `database query` (read-only), `database baseline_migrations --dry_run`, `supabase migration_new`, `supabase push --dry_run` |
| `ship` / `deploy` / `edge_functions` | `ship preflight`, `ship deploy`, `supacloud --env <env> deploy`, `edge_functions deploy`, `edge_functions deploy_manifest --atomic`, `edge_functions activate`, `edge_functions config` |
| `frontend` / `storage` / `queue` / `schedules` | `frontend deploy`, `frontend releases`, `frontend rollback`, `frontend prune_releases --keep 20 [--apply]`, `storage config_*`, `queue list`, `schedules list` / `scheduled_functions list`, `secrets upsert`, `branch create` / `promote` |
| `remote-dev` / `ai` / `mcp` | `remote-dev start` (SSH-free `/v1/projects/:ref/dev-sessions` routing), `ai show_skill`, `ai install_skill --target codex\|claude\|agents`, `mcp config --local`, `mcp serve --project-dir .` |

## 4. Atomic Multi-Function & Full-Project Delivery

### Atomic Multi-Function Manifest Contract

Batch function updates use a deterministic manifest contract: the atomic Function manifest contract is implemented by `edge_functions deploy_manifest --atomic`:

```bash
supacloud edge_functions deploy_manifest --atomic --manifest ./supacloud.functions.json
```

Implemented `edge_functions deploy_manifest --atomic` validates `verifyZeroEval` and compatibility epochs across every listed slug, preheats all candidate bundles, and swaps active function pointers atomically with CAS verification so partial rollouts never leave mixed function versions serving live traffic.

<a id="bind-a-function-database"></a>
### Bind a Function Database & Secrets

For synchronous `model-command` functions on a trusted project deployment, bind request-scoped database access and allowlisted secrets through `edge_functions deploy` and `secrets upsert` rather than hardcoding static `DATABASE_URL` credentials in bundle code:

```bash
supacloud secrets upsert --ref <project-ref> --from-env ORDER_SIGNING_KEY
supacloud edge_functions deploy --ref <project-ref> --slug orders-api --path ./supabase/functions/orders-api --expected-active-version 1 --expected-activation-id <uuid>
```

### Stage-2 Application Binary Derivation (`delivery_tier` & `derive-binary`)

Compiled application HTTP/Worker releases default to `delivery_tier: "js-bundle"` (running the zero-eval Stage-1 `bundle/index.js` directly on `Bun.serve` with JSC FTL JIT). Projects can opt into node-local Stage-2 shared-runtime `native-aot` derivation or `auto` promotion globally or per target in application runtime configuration:

```json
{
  "bun_version": "1.5.0",
  "delivery_tier": "auto",
  "targets": [
    {
      "name": "api",
      "kind": "http",
      "hosts": ["orders-api.internal"],
      "delivery_tier": "native-aot"
    }
  ]
}
```

| `delivery_tier` | Hosted `opsd` / `control-bff` Behavior |
| --- | --- |
| `js-bundle` (default) | Executes Stage-1 `bundle/index.js` directly on the shared host Bun runtime with JSC FTL JIT |
| `native-aot` | Same-ABI host only: requires and compiles the verified type-preserving `bundle/index.aot.ts` with `--compile --aot --no-compile-runtime --disallow-code-generation-from-strings=strict --no-compile-function-source --define __SUPACLOUD_PURE_AOT__=true` (omitting `--trim`); missing or invalid `.aot.ts` fails closed, and the result runs via `bun --aot-program-file <artifact>` |
| `auto` | Control-plane config only: `control-bff` promotes a target to `native-aot` only when `opsd` cross-verifies `bundle/aot.json` (`pureAotCompatible == true`, `recommendedDeliveryTier == "native-aot"`) and `bun_version >= 1.5.0`; otherwise falls back to `js-bundle` |

For local or CI verification of a standalone self-contained binary (`--tier <compatible|native-aot>` or `--publish-aot` / `--no-publish-aot`) from an immutable Stage-1 bundle before upload:

```bash
bunx supacloud-compiler derive-binary ./generated/delivery/objects/<objectId>/bundle/index.js \
  --expected-sha256 <64-hex-sha256> \
  --out ./dist/orders-api \
  --tier native-aot \
  --json
```

See [Two-Mode PublishAot Governance](architecture/tiered-aot-governance.md).

## 5. Multi-Application Monorepo Map (`supacloud.workspace.json`)

Repositories building multiple applications declare a single root `supacloud.workspace.json` (`schema: "supacloud.workspace.v1"`):

```json
{
  "schema": "supacloud.workspace.v1",
  "applications": [
    {
      "id": "orders-api",
      "path": "apps/orders-api",
      "environments": { "staging": { "project_ref": "ord_stg" } }
    }
  ],
  "shared_paths": ["packages/*", "tools"]
}
```

`shared_paths` entries identify in-repo package roots and accept either an exact directory path (such as `"tools"`) or a relative glob (such as `"packages/*"`). Plan and execute affected releases with `supacloud workspace plan --env staging`.

## 6. Operator CLI (`supacloud-admin`) & Local/Remote MCP

```bash
npx @supacloud/admin status
npx @supacloud/admin project list
npx @supacloud/admin project bootstrap --file ./project-bootstrap.yml
npx @supacloud/admin gateway upsert_route --ref <ref> --route_id api --hosts "api.example.com" --paths "/*" --upstream 127.0.0.1:9112
npx @supacloud/admin platform effective_settings
npx @supacloud/admin platform create_backup
npx @supacloud/admin platform upgrade_trigger --version <published-version>
```

- **Local Workspace MCP (`supacloud mcp serve --project-dir .`)**: Exposes 19 workspace tools (`project_status_and_handoff`, `db_schema_and_rls`, `run_rls_matrix`, `app_context`, `app_generate_slice`, `app_doctor`, `app_fix`, `app_verify`, `app_schema_diff`, etc.), `< 4 KB` `supacloud://project/ai-digest`, and 3 push-subscribable runtime resources (`supacloud://local/{preview-errors,traces,doctor}`).
- **Remote Operations MCP**: Streamable HTTP MCP on `platformd` restricted by collaborator RBAC and **plan-only** write safety (emits auditable recovery/upgrade plans without mutating production hosts autonomously).
