# Vibecoding Golden Paths & AI Agent Workflow

[English](vibecoding-golden-paths.md) | [简体中文](vibecoding-golden-paths.zh-CN.md)

SupaCloud turns architectural conventions into deterministic compiler contracts so AI coding agents can ship full-stack features quickly without scanning the entire repository, inventing ad-hoc folder layouts, or leaving tables without Row-Level Security.

## 1. Three Sources of Truth (Never Hand-Edit Generated Output)

Every Vibecoding project maintains exactly three human/agent-authored sources:

1. **`zenstack/schema.zmodel`** — Domain models, `@@allow` / `@@deny` RLS rules, and declarative full-stack annotations (`@@meta("supacloud:transitions")`, `supacloud:approval`, `supacloud:outbox`, `supacloud:hybridSearch`, `supacloud:softDelete`, `supacloud:realtime`, `@pii.*`, `@ui.*`).
2. **`src/features/<slice>/**`** — `@Module`, `@Controller`, `@Command`, `@Query`, `@Job`, `@Schedule`, Architecture-as-Code decorators (`@Internal`, `@Closed`, `@Immutable`, `@Experimental`), zero-disk `contentMapper` domain modules (`.linq` declarative queries, `.logdef` typed logs & metrics, `.read.sql`, `.graphql`), and pure TypeScript domain logic.
3. **`supacloud.config.ts`** — Governance tier (`starter` | `standard` | `enterprise`), `moduleBoundaryPreset`, 8-tier Metalama `fabrics` (including `includeDerivedTypes` reference rules), `cacheGovernance` (`profiles` and `tagDependencies` cascading DAG), `contracts`, `platformRequirements`, `storageBuckets`, and `imagePresets`.

`generated/**` and `.supacloud/ai-digest.md` are 100% compiler-owned outputs. Always regenerate and commit them together with source edits.

## 2. The Bounded 5-Step Agent Loop

1. **Read `.supacloud/ai-digest.md` First (`< 4 KB`)**: Instead of grepping dozens of files, inspect `.supacloud/ai-digest.md` (or local MCP resource `supacloud://project/ai-digest`) for a compact map of all models, RLS policies, slices, routes, and governed commands.
2. **Project Focused Slice Context**:

   ```bash
   supacloud app context --target orders --format json > context.json
   ```

3. **Scaffold & Evolve Declaratively**:

   ```bash
   supacloud app generate --kind feature --name invoices
   supacloud app generate --kind aspect --name tenant-metrics
   ```

4. **Verify Only the Changed Graph & Repair Deterministically**:

   ```bash
   supacloud app verify --changed --format json
   supacloud app doctor --format json > doctor.json
   supacloud app fix --from-doctor doctor.json --fix-index 0
   ```

   `fix` previews SHA-256-guarded AST QuickFixes (`reorder_explicit_aspects`, `remove_explicit_aspect`, `remove_module_import`, `remove_aspect_policy`, `allow_experimental_dependency`) by default; pass `--write` only after reviewing the preview, and never expect `fix` to guess business permissions.

5. **Audit Woven Pipelines & Governance via Read-Only Compiler MCP, Offline Dual-Pane HTML & SARIF 2.1.0**:

   Inside a local MCP session (`supacloud mcp serve --project-dir .` or `bunx supacloud-compiler mcp-tool <name>`), agents query 6 `Metalama.Mcp`-aligned read-only compiler tools without triggering full builds:
   - `app_aspect_introspect` / `supacloud://project/aspects-introspection`: `O(1)` single-app or monorepo-wide (`workspace: true`) 8-tier aspect provenance and constant-folded options;
   - `app_aspect_preview_diff`: Authored vs. Woven lexical token diffs and inline Mermaid pipeline diagrams;
   - `app_diagnostic_explain`: Offline lookup across all 277 `docs/errors/SCxxxx.md` counterexamples and remediation guides;
   - `app_compiler_diagnostics_sarif`: In-memory OASIS SARIF 2.1.0 diagnostics enriched with dry-run QuickFix replacements;
   - `app_syntax_pattern_search` & `app_code_metrics`: AST structural search with `$(var)` metavariables and per-operation cyclomatic complexity / DI fan-in metrics.

   Before opening a PR or archiving CI evidence, emit the zero-JS dual-pane HTML weaving workbench and SARIF 2.1.0 report:

   ```bash
   supacloud-compiler aspects . --diff --ade
   supacloud-compiler aspects . --html ./reports/aspects-review.html
   supacloud-compiler check --strict --vcs-clean --sarif ./reports/supacloud.sarif
   ```

## 3. Per-Worktree Standalone Isolation Contract

When multiple AI agents work concurrently across Git worktrees:

- Run **one `supacloud-standalone` instance per worktree** (`supacloud dev` or `./dist/supacloud start --project-dir .`). Each worktree keeps an isolated `.supacloud/` directory with its own private `0700` Unix-socket PostgreSQL instance, built-in loopback OAuth 2.1 / OIDC PKCE S256 & ES256 `id_token` endpoints (`/auth/v1/.well-known/openid-configuration`, `/auth/v1/oauth/{authorize,token,userinfo}`; pass `--full-auth` when external upstream FerrisKey/OIDC providers or MFA are needed), and dynamically allocated HTTP ports—zero Docker daemon or port collisions across parallel agents.
- **Schema & Seed Forward Ledger**: Express every schema change as a forward SQL migration under `supabase/migrations/` (generated/verified against `zenstack/schema.zmodel` via `bun run db:generate && bun run db:check`), applied via `supacloud lite migrate` or automatically during `supacloud dev`.
- **Mandatory RLS & Built-Web Smoke Completion**: A slice is incomplete until `ENABLE ROW LEVEL SECURITY`, `FORCE ROW LEVEL SECURITY`, and multi-role (`anon` / `authenticated`) policies match `schema.zmodel` (`supacloud-db check`), pass unauthenticated/cross-tenant denial probes (`generated/api-smoke.ts`), and pass `supacloud app smoke` against built frontend artifacts (`--dist-dir`, `--reject-dist-placeholders`, `--verify-agent-discovery`, `--oidc-client-id`, `--browser-smoke`).
- **Plan-Only Production MCP**: Local MCP (`supacloud mcp serve --project-dir .`) freely inspects and compiles the local worktree, while remote production MCP tools operate strictly in **plan-only** mode for writes.
