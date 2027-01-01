# Unified CLI, Compiler Subcommands & MCP Reference

[English](cli-guide.md) | [简体中文](cli-guide.zh-CN.md)

SupaCloud partitions developer (`supacloud`), static-compiler (`supacloud-compiler`), platform-operator (`supacloud-admin`), local/host dispatcher (`supacloudctl`), single-file standalone (`supacloud-standalone`), and repository/readiness verifier (`supacloud-doctor`) command surfaces so everyday feature work never requires server SSH or cluster-wide credentials.

## 1. Command Surfaces (Rust-by-Default) & Host Scripts

`supacloud`, `supacloud-admin`, and `supacloudctl` execute natively in **pure Rust by default** whenever the compiled binary (`supacloud-cli`, `supacloud-admin`, or `supacloud-platformd`) is installed locally or on `PATH`. Application compiler commands (`supacloud app *`) and TS Edge Function bundling (`edge_functions deploy --path`) delegate to project-local `@supacloud/compiler` (`supacloud-compiler`) to prevent global-CLI vs. project-compiler version skew. Set `SUPACLOUD_FORCE_LEGACY=true` (or `SUPACLOUD_PREFER_NATIVE_CLI=false` / `SUPACLOUD_PREFER_NATIVE_ADMIN=false` / `SUPACLOUD_PREFER_NATIVE_UMBRELLA=false`) to explicitly fall back to the legacy TypeScript launchers.

| Command / Script | Package / Crate | Audience & Scope |
| --- | --- | --- |
| `supacloud` | `crates/cli` default + `@supacloud/cli` launcher | Project developers & AI agents: pure-Rust control plane (`project`, `logs`/`tail`, `secrets`, `gateway`, `storage`, `edge_functions`, `scheduled_functions`, `frontend`, `release`/`mutations`/`ship`/`deploy`, `remote-dev`, `database`/`db`/`supabase`, `auth`, `oauth_clients`, `queue`, `branch`, `workspace`, `lite`, `ai`, `completion`, `mcp`), delegating `app *` & Edge bundling to `@supacloud/compiler` |
| `supacloud-compiler` | `@supacloud/compiler` | Static application compiler, Metalama Fabric weaver, `260` `SC1xxx`–`SC8xxx` diagnostics, two-mode `publishAot` (`false | true`, plus optional `"compatible"` CLI diagnostic bridge) / Stage-2 `derive-binary` & `explain-aot` analyzer, offline `aspects --html` / SARIF 2.1.0 (`--sarif`), `doctor --production`, OpenAPI 3.1 / GraphQL / polyglot `client-sdk` emitter, `migrate` codemods, and stdio `lsp` server |
| `supacloud-admin` | `crates/admin-cli` default + `@supacloud/admin` launcher | Platform operators: pure-Rust multi-tenant `project` bootstrap/lifecycle, `gateway` routes/TLS, dynamic encrypted `platform` settings, service control, backups/Patroni switchover, upgrades, disk-watermark GC, `secrets`, `completion`, and break-glass `ssh` (`ping`/`versions`/`doctor`/`diagnose-plan`/`exec`) |
| `supacloudctl` | `crates/platformd` / `crates/ops-tooling` default + `supacloud` launcher | Workstation & host dispatcher: dispatches `supacloudctl cli ...` and `supacloudctl admin ...` natively in Rust, and runs host offline lifecycle commands (`status`, `switch`, `preflight-db`, `rollback`, `cleanup`, `addon`) |
| `supacloud-standalone` | `crates/standalone` | Local-first & single-project binary (`start`, `stop`, `status`, `keys`, `migrate`) with private `0700` Unix-socket PostgreSQL, Rust Realtime, `/_studio`, and embedded `SCR1` Bun worker |
| `supacloud-doctor` | `crates/repo-doctor` | Native repository boundary, `production-readiness` surface-freeze verifier (`docs/production-readiness-matrix.json`), multi-window `soak` probe, and transport parity checker |
| `setup.sh` / `install.sh` / `switch.sh` | Root host scripts + `crates/installer` | Bare-host verified bootstrap (`setup.sh`), profile installation & systemd unit generation (`install.sh`), and active configuration/profile switching (`switch.sh`) |

## 2. Project CLI Credential & Environment Precedence

`supacloud` resolves project context deterministically (see [Environment Reference](environment-reference.md) for all environment variables):

1. Explicit flags: `--env <name>` (`-e`), `--env-file <path>`, `--ref <project-ref>`, and `--confirm-production <project-ref>` for guarded production writes;
2. Environment variables: `SUPACLOUD_API_URL` or `SUPABASE_URL`, paired with `SUPACLOUD_API_TOKEN`, `SUPACLOUD_ACCESS_TOKEN`, or `SUPABASE_SERVICE_ROLE_KEY`;
3. Explicit `.env.supacloud.<name>` profiles, `supacloud.json` / `supacloud.environments.json` bindings, and XDG Base Directory (`$XDG_CONFIG_HOME/supacloud/`) named profile credentials with per-profile HTTP/SOCKS proxy settings (bare workspace `.env` files are never implicitly auto-loaded; run `supacloud env migrate --include_dotenv` to import legacy `.env` files explicitly). Always read authoritative origins via `supacloud project endpoints` rather than concatenating domain strings manually.

## 3. Developer CLI Command Groups (`supacloud`)

| Namespace | Representative Commands |
| --- | --- |
| `dev` & `lite` | `supacloud dev`, `supacloud lite dev --studio --apphost`, `supacloud lite handoff`, `supacloud lite auth_dev_tokens`, `supacloud lite migrate`, `supacloud lite complete --module_file supabase/db/modules.ts` |
| `app` (Vibecoding & Delivery) | `app init` (`--template minimal\|client\|command\|model-command\|fullstack\|enterprise-vibecoding`, `--frontend react\|vue\|svelte\|none`, `--governance starter\|standard\|enterprise`), `app generate` (`--kind slice\|tx-command\|members\|feature\|module\|controller\|command\|query\|job\|aspect\|contract\|delivery-host`), `app context`, `app check`, `app verify --changed`, `app doctor [--production]`, `app fix --from-doctor`, `app heal`, `app smoke` (`--dist-dir`, `--max-js-chunk-bytes`, `--reject-dist-placeholders`, `--verify-agent-discovery`, `--oidc-client-id`, `--browser-smoke`), `app schema-diff`, `app graduate`, `app preview`, `app promote` |
| `db` / `database` / `supabase` | `db context`, `db lint`, `db explain`, `db module_check`, `db role_check`, `db plan`, `db apply --approved_digest`, `database query` (read-only), `database delivery_migration_plan`, `database baseline_migrations --dry_run`, `supabase migration_new`, `supabase push --dry_run` |
| `ship` / `deploy` / `edge_functions` | `ship preflight`, `ship deploy`, `ship status`, `supacloud --env <env> deploy`, `edge_functions deploy` (`--prebundled-path`, `--auto-cas`, `--verify-jwt`), `edge_functions deploy_manifest --atomic`, `edge_functions activate`, `edge_functions config` |
| `frontend` / `storage` / `queue` / `schedules` | `frontend deploy`, `frontend releases`, `frontend rollback`, `frontend prune_releases --keep 20 [--apply]`, `storage config_*`, `queue list`, `schedules list` / `scheduled_functions list`, `secrets upsert`, `branch create` / `promote` |
| `remote-dev` / `ai` / `mcp` | `remote-dev start` (SSH-free `/v1/projects/:ref/dev-sessions` routing), `ai show_skill`, `ai install_skill --target codex\|claude\|agents`, `mcp config --local`, `mcp serve --project-dir .` |

## 4. Complete Static Compiler CLI Reference (`supacloud-compiler`)

Invoke via `bunx supacloud-compiler <subcommand>` inside any `@supacloud/app` project (34 subcommands):

| Subcommand | Purpose & Key Flags |
| --- | --- |
| `compile [rootDir]` | Analyzes AST, validates DI/Fabrics/contracts, and emits `generated/*` plus `.supacloud/ai-digest.md` (supports `--vcs-clean` hermetic source gate and `--sarif <file\|->`) |
| `check [rootDir]` | Read-only zero-drift check (`--strict`, `--strict-deprecations`, `--vcs-clean`, `--offline`, `--sarif <file\|->`, `--json`); exits non-zero if `generated/*` or contracts drifted |
| `dev [rootDir]` | Incremental watch mode (`--debounce <ms>`); retains last healthy output across compile errors |
| `diagnostics [rootDir]` | Emits structured `SC1xxx`–`SC8xxx` compiler and governance diagnostics (`--json`) or GitHub Code Scanning / IDE SARIF 2.1.0 reports (`--sarif`) |
| `doctor [rootDir]` | Layered `source` / `artifact` / `runtime` project health audit (`--production` rejects warnings, `starter` governance, incomplete route/command contracts, and non-zero-eval delivery bundles; `--json`) |
| `graph` / `health-graph` | Prints module dependency topology (`graph`) or weighted architectural health graph (`health-graph --json`) |
| `explain <name>` | Explains a module, provider, token, or static Command execution plan |
| `context <name>` | Emits bounded neighborhood context pack for AI agents (also correlates immutable `delivery.manifest.json` snapshots via `--delivery-manifest` / `--delivery-target` / `--events`) |
| `dev-context` / `environment-bindings` | Read-only local development context (`dev-context`) and declared runtime secret/capability bindings (`environment-bindings`) |
| `aot [rootDir]` | Inspects per-route TypeBox static AOT coverage, ZModel bindings (`--zmodel`), and fallback reasons (`--target`, `--json`) |
| `explain-aot <entrypoint>` | Runs `bun build --compile --aot --explain=json` in a temp sandbox and ranks slow-path causes (`--app-only`, `--limit <n>`, `--timeout-ms <ms>`, `--json`) |
| `aspects [rootDir]` | Previews woven Metalama Fabrics as unified/ADE diffs (`--diff [--ade]`), single-file zero-JS dual-pane offline HTML reports (`--html <file\|->`), `.mlsym` manifests (`--introspect`), monorepo-wide workspace introspection (`--workspace`), or `divorce` physical materialization (`--materialize [--strip-config] [--write]`) |
| `lens` / `semantic-diff` | Computes `sourceHash` + `semanticHash` identity (`lens [--detail]`) and diffs two snapshots for governance regressions (`semantic-diff <base.json> <current.json>`) |
| `preview-fix` / `fix <fix.json>` | Validates semantic AST quickfixes (`fix --dry-run` default; `--write` mutates atomically) or previews transaction/idempotency policy changes (`preview-fix`) |
| `migrate` / `migration-assess` | Runs deterministic AST codemods (`migrate [--write]`, covering retired `SC9001`–`SC9009`, `hostTarget`, and `balanced` `aotProfile`) or produces read-only tuple/OpenAPI upgrade assessments (`migration-assess --json`) |
| `plan` / `build-delivery` | Read-only workload target topology preview (`plan --json`) and isolated Stage-1 zero-eval `DeliveryObject` builder (`build-delivery --json`, preserving typed `bundle/index.aot.ts` sidecars) |
| `release-evidence` | Verifies immutable Stage-1 zero-eval, AOT capability, and command-governance evidence (`--delivery-manifest <file> --delivery-target <name> --json`) |
| `derive-binary <bundlePath>` | Compiles a SHA-256-verified Stage-1 bundle into a standalone executable (`--expected-sha256 <hex> --out <file> --tier <compatible\|aot-compatible\|native-aot>`, `--pgo-auto`, `--aot-order`, `--bytecode-order`, `--no-compile-runtime`, `--invariant-globalization`, `--trim-locales`, `--external-sourcemap`, `--json`) |
| `bundle-edge <entrypoint>` | Bundles an Edge Function entrypoint with ES3 native virtual shims and `verifyZeroEval` enforcement (`--out`, `--slug`, `--file-type <stub\|memory-only>`, `--verify-zero-eval`, `--json`) |
| `openapi-export` / `openapi-diff` | Exports `generated/openapi.ts` to standalone JSON (`openapi-export <module> <out.json>`) and gates breaking API changes (`openapi-diff <base.json> <current.json>`) |
| `graphql-schema` / `graphql` | Exports/checks role-scoped Postrust GraphQL SDL (`graphql-schema --url ... --key-env ... [--check]`) and checks `graphql compatibility`, `graphql diff`, or `graphql roles` |
| `database-contracts <config.json>` | Generates or drift-checks (`--check`) unified Postrust + ZModel + RPC + GraphQL `database.manifest.json` and `data-catalog.json` |
| `client-sdk` | Generates typed polyglot client SDKs from `data-catalog.json` / `openapi.json` (`--lang <python\|go\|dart> --out <dir> --package <name>`) |
| `mcp-tool <toolName>` | Executes one of the 6 `Metalama.Mcp`-aligned read-only compiler analysis tools offline (`--project <dir>`, `--args <json>`) |
| `lsp` / `content-mapper` | Starts `SupaCloudLanguageServer` over stdio (`lsp [--root <dir>]`) or runs the TypeScript 7 `.svelte` / domain virtual content mapper (`content-mapper`) |

### 4.1 Offline Dual-Pane Aspect Weaving HTML Report (`aspects --html`), OASIS SARIF 2.1.0 (`--sarif`) & 6 Read-Only Compiler MCP Tools

Both `--html` (on `aspects`) and `--sarif` (on `diagnostics`, `check`, and `compile`) accept either an output file path or `-` (streaming directly to `stdout`), producing deterministic governance evidence locally, in air-gapped reviews, and in GitHub Actions CI without network or database access:

```bash
# 1. Generate a zero-JS offline dual-pane HTML weaving report (project-wide or filtered via --target)
bunx supacloud-compiler aspects --root ./src --out ./generated --html ./reports/aspects-review.html
bunx supacloud-compiler aspects --target orders --html ./reports/orders-aspects.html

# 2. Export an OASIS SARIF 2.1.0 report enriched with precomputed dry-run QuickFix replacements
bunx supacloud-compiler diagnostics --root ./src --out ./generated --strict --sarif ./reports/compiler.sarif

# 3. Emit SARIF alongside zero-drift & hermetic clean-tree (--vcs-clean) checks in CI
bunx supacloud-compiler check --strict --vcs-clean --sarif ./reports/supacloud.sarif
```

#### Four-Layer Anatomy of the Offline Dual-Pane HTML Workbench (`aspects --html`)

Aligned with `Metalama.Extensions.HtmlWriter` (`2026.1` LTS), the emitted HTML5 report contains zero `<script>` tags, zero external CDN assets, and full HTML-entity escaping across all code and audit strings:

1. **Header `.mlsym` Semantic Hash & 6 KPI Cards**: Displays the 64-char SHA-256 `Semantic Hash` of `supacloud.aspects.introspection.v1` alongside module count, operation count, woven bindings, `Direct Fast-Path` (zero-aspect monomorphic calls) vs. `Pipeline Routes` (unrolled onion chains), and active exemptions.
2. **Reverse Aspect Usage Index**: Maps every `Aspect Symbol -> Bound Operations` (including compiler-synthesized inline contract aspects `createInline_*ContractAspect`) so reviewers can audit under- or over-weaving at a glance.
3. **Per-Operation 8-Tier Provenance Table & Dual-Pane Code Diff (Before vs. After Weaving)**: Lists topological execution order, provenance tier (`defaultAspects`, `moduleFabric`, `controllerFabric`, `contracts`, `route`, etc.), role/effect kind, and constant-folded options above side-by-side `Authored Boundary (Before Weaving)` and `Static AOT Woven Pipeline (After Weaving)` panes (marking zero-aspect operations with a green `direct` badge).
4. **Audited Governance Exemptions Ledger**: Lists every active `skipAspects` and `suppressDiagnostics` entry (including parameter-scoped `target` qualifiers) alongside its mandatory human-readable `reason`.

#### OASIS SARIF 2.1.0 Payload with Precomputed Dry-Run QuickFixes

Whenever a diagnostic carries a deterministic AST QuickFix (such as `SC6024` replacing `Math.random()`, `SC4253` legacy package replacement, `SC4254` canonical object-shape ordering, or `SC4255` ZModel composite-index insertion), `createSarifReportWithFixes` executes `applyDiagnosticFix(..., { dryRun: true })` in memory and embeds exact 1-based line/column replacements inside `results[].fixes`:

```json
{
  "version": "2.1.0",
  "runs": [
    {
      "tool": {
        "driver": {
          "name": "@supacloud/compiler",
          "semanticVersion": "0.163.0",
          "informationUri": "https://supacloud.dev/",
          "rules": [
            {
              "id": "SC6024",
              "name": "source-insecure-randomness",
              "helpUri": "https://supacloud.dev/errors/SC6024",
              "defaultConfiguration": { "level": "error" }
            }
          ]
        }
      },
      "results": [
        {
          "ruleId": "SC6024",
          "level": "error",
          "locations": [
            {
              "physicalLocation": {
                "artifactLocation": { "uri": "orders.module.ts", "uriBaseId": "%SRCROOT%" },
                "region": { "startLine": 50, "startColumn": 1 }
              }
            }
          ],
          "fixes": [
            {
              "description": { "text": "Apply SupaCloud QuickFix (replace_insecure_random) on orders.module.ts" },
              "artifactChanges": [
                {
                  "artifactLocation": { "uri": "orders.module.ts", "uriBaseId": "%SRCROOT%" },
                  "replacements": [
                    {
                      "deletedRegion": { "startLine": 50, "startColumn": 1, "endLine": 50, "endColumn": 89 },
                      "insertedContent": {
                        "text": "    return { orderId: \"ord_01\", status: \"approved\", token: crypto.randomUUID() };"
                      }
                    }
                  ]
                }
              ]
            }
          ]
        }
      ]
    }
  ]
}
```

#### Six Read-Only Compiler MCP Tools (`supacloud mcp serve` / `supacloud-compiler mcp-tool`)

| MCP Tool Name | Arguments (`--args '<json>'`) | Purpose |
| --- | --- | --- |
| `app_aspect_introspect` | `{ "target"?: string, "aspect"?: string, "workspace"?: boolean }` | `O(1)` single-app or `supacloud.workspace.json`-wide `.mlsym` 8-tier aspect provenance, merged options, and exemption lookup |
| `app_aspect_preview_diff` | `{ "target"?: string, "format"?: "ade" \| "unified" }` | Previews Authored vs. Woven lexical token diffs, ADE review markdown, and inline Mermaid pipeline diagrams |
| `app_syntax_pattern_search` | `{ "pattern": string, "maxMatches"?: number }` | Searches Rust Oxc / TS ASTs across files using `$(var)` metavariables |
| `app_compiler_diagnostics_sarif` | `{ "strict"?: boolean }` | Returns in-memory OASIS SARIF 2.1.0 diagnostics with precomputed dry-run QuickFixes |
| `app_diagnostic_explain` | `{ "code": string }` | Air-gapped offline lookup across all 260 `docs/errors/SC*.md` guides by `SCxxxx` code or semantic slug |
| `app_code_metrics` | `{ "module"?: string, "kind"?: string, "minCyclomaticComplexity"?: number }` | Computes per-module and per-operation cyclomatic complexity, statement count, LOC, and constructor DI fan-in |

#### GitHub Actions CI Code Scanning & HTML Artifact Recipe

```yaml
- name: Run SupaCloud Governance Gate & Emit SARIF + HTML Weaving Report
  run: |
    bunx supacloud-compiler aspects --html ./reports/aspects-review.html
    bunx supacloud-compiler check --strict --vcs-clean --sarif ./reports/supacloud.sarif

- name: Upload SARIF 2.1.0 to GitHub Code Scanning
  if: always()
  uses: github/codeql-action/upload-sarif@v3
  with:
    sarif_file: ./reports/supacloud.sarif
    category: supacloud-compiler

- name: Archive Offline Aspect Weaving HTML Workbench
  if: always()
  uses: actions/upload-artifact@v4
  with:
    name: supacloud-aspects-html-report
    path: ./reports/aspects-review.html
```

## 5. Atomic Multi-Function & Stage-2 AOT Binary Delivery

### Atomic Multi-Function Manifest Contract

Batch function updates use a deterministic manifest contract: the atomic Function manifest contract is implemented by `edge_functions deploy_manifest --atomic`:

```bash
supacloud edge_functions deploy_manifest --atomic --manifest ./supacloud.functions.json
```

Implemented `edge_functions deploy_manifest --atomic` validates `verifyZeroEval` and `compat_epoch >= 2` across every listed slug, preheats all candidate bundles (supporting multi-file bundles up to `600 MiB`), and swaps active function pointers atomically with CAS verification so partial rollouts never leave mixed function versions serving live traffic.

<a id="bind-a-function-database"></a>
### Bind a Function Database & Secrets

For synchronous `model-command` functions on a trusted project deployment, bind request-scoped database access and allowlisted secrets through `edge_functions deploy` and `secrets upsert` rather than hardcoding static `DATABASE_URL` credentials in bundle code:

```bash
supacloud secrets upsert --ref <project-ref> --from-env ORDER_SIGNING_KEY
supacloud edge_functions deploy --ref <project-ref> --slug orders-api --path ./supabase/functions/orders-api --expected-active-version 1 --expected-activation-id <uuid>
```

### Stage-2 Application Binary Derivation (`delivery_tier`, `derive-binary` & `explain-aot`)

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
| `native-aot` | Same-ABI host only: requires and compiles the verified type-preserving `bundle/index.aot.ts` with `--compile --aot --no-compile-runtime --disallow-code-generation-from-strings=strict --no-compile-function-source --define __SUPACLOUD_PURE_AOT__=true` (omitting `--trim`, optional `--aot-order=pgo.order`); missing or invalid `.aot.ts` fails closed, and the result runs via `bun --aot-program-file <artifact>` |
| `auto` | Control-plane config only: `control-bff` promotes a target to `native-aot` only when `opsd` cross-verifies `bundle/aot.json` (`pureAotCompatible == true`, `recommendedDeliveryTier == "native-aot"`) and `bundle/index.aot.ts` on `bun_version >= 1.5.0`; otherwise falls back to `js-bundle` |

For local or CI verification of a standalone self-contained binary across the two primary modes (`--tier <compatible|native-aot>` or `--no-publish-aot` / `--publish-aot`) and optional local diagnostic bridge (`aot-compatible` / `--publish-aot=compatible`, plus optional `--pgo-auto`) and slow-path inspection:

```bash
bunx supacloud-compiler explain-aot ./src/index.ts --app-only --limit 20 --json

bunx supacloud-compiler derive-binary ./generated/delivery/objects/<objectId>/bundle/index.aot.ts \
  --expected-sha256 <64-hex-sha256> \
  --out ./dist/orders-api \
  --tier native-aot \
  --pgo-auto \
  --json
```

See [Two-Mode PublishAot Governance](architecture/tiered-aot-governance.md).

## 6. Multi-Application Monorepo Map (`supacloud.workspace.json`)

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

## 7. Operator CLI (`supacloud-admin`) & Local/Remote MCP

```bash
npx @supacloud/admin status
npx @supacloud/admin project list
npx @supacloud/admin project bootstrap --file ./project-bootstrap.yml
npx @supacloud/admin gateway upsert_route --ref <ref> --route_id api --hosts "api.example.com" --paths "/*" --upstream 127.0.0.1:9112
npx @supacloud/admin platform effective_settings
npx @supacloud/admin platform create_backup
npx @supacloud/admin platform upgrade_trigger --version <published-version>
```

- **Local Workspace MCP (`supacloud mcp serve --project-dir .`)**: Exposes 23+ workspace and compiler tools—including project/database workflows (`project_status_and_handoff`, `db_schema_and_rls`, `run_rls_matrix`, `app_context`, `app_compiler_check`, `app_generate_slice`, `app_doctor`, `app_fix`, `app_verify`, `app_schema_diff`, etc.) plus **6 `Metalama.Mcp`-aligned read-only compiler tools** (`app_aspect_introspect`, `app_aspect_preview_diff`, `app_syntax_pattern_search`, `app_compiler_diagnostics_sarif`, `app_diagnostic_explain` across all 260 `SCxxxx` guides, and `app_code_metrics` cyclomatic complexity & LOC metrics)—alongside `< 4 KB` `supacloud://project/ai-digest`, `.mlsym`-aligned `supacloud://project/aspects-introspection`, and 3 push-subscribable runtime resources (`supacloud://local/{preview-errors,traces,doctor}`).
- **Remote Operations MCP**: Streamable HTTP MCP on `platformd` restricted by collaborator RBAC and **plan-only** write safety (emits auditable recovery/upgrade plans without mutating production hosts autonomously).
