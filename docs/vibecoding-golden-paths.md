# Vibecoding Golden Paths & AI Agent Workflow

[English](vibecoding-golden-paths.md) | [简体中文](vibecoding-golden-paths.zh-CN.md)

SupaCloud turns architectural conventions into deterministic compiler contracts so AI coding agents can ship full-stack features quickly without scanning the entire repository, inventing ad-hoc folder layouts, or leaving tables without Row-Level Security.

## 1. Three Sources of Truth (Never Hand-Edit Generated Output)

Every Vibecoding project maintains exactly three human/agent-authored sources:

1. **`zenstack/schema.zmodel`** — Domain models, `@@allow` / `@@deny` RLS rules, and declarative full-stack annotations (`@@meta("supacloud:transitions")`, `supacloud:approval`, `supacloud:outbox`, `supacloud:hybridSearch`, `supacloud:softDelete`, `supacloud:realtime`, `@pii.*`, `@ui.*`).
2. **`src/features/<slice>/**`** — `@Module`, `@Controller`, `@Command`, `@Query`, `@Job`, `@Schedule` declarations and pure TypeScript domain logic.
3. **`supacloud.config.ts`** — Governance tier (`starter` | `standard` | `enterprise`), `moduleBoundaryPreset`, Metalama `fabrics`, `contracts`, `storageBuckets`, and `imagePresets`.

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

5. **Inspect Woven AOP Diffs When Touching Fabrics**:

   ```bash
   supacloud-compiler aspects . --diff
   ```

## 3. Per-Worktree Standalone Isolation Contract

When multiple AI agents work concurrently across Git worktrees:

- Run **one `supacloud-standalone` instance per worktree** (`supacloud dev` or `./dist/supacloud start --project-dir .`). Each worktree keeps an isolated `.supacloud/` directory with its own private `0700` Unix-socket PostgreSQL instance, built-in loopback OAuth 2.1 / OIDC PKCE S256 & ES256 `id_token` endpoints (`/auth/v1/.well-known/openid-configuration`, `/auth/v1/oauth/{authorize,token,userinfo}`; pass `--full-auth` when external GoTrue providers/MFA are needed), and dynamically allocated HTTP ports—zero Docker daemon or port collisions across parallel agents.
- **Schema & Seed Forward Ledger**: Express every schema change as a forward SQL migration under `supabase/migrations/` (generated/verified against `zenstack/schema.zmodel` via `bun run db:generate && bun run db:check`), applied via `supacloud lite migrate` or automatically during `supacloud dev`.
- **Mandatory RLS & Built-Web Smoke Completion**: A slice is incomplete until `ENABLE ROW LEVEL SECURITY`, `FORCE ROW LEVEL SECURITY`, and multi-role (`anon` / `authenticated`) policies match `schema.zmodel` (`supacloud-db check`), pass unauthenticated/cross-tenant denial probes (`generated/api-smoke.ts`), and pass `supacloud app smoke` against built frontend artifacts (`--dist-dir`, `--reject-dist-placeholders`, `--verify-agent-discovery`, `--oidc-client-id`, `--browser-smoke`).
- **Plan-Only Production MCP**: Local MCP (`supacloud mcp serve --project-dir .`) freely inspects and compiles the local worktree, while remote production MCP tools operate strictly in **plan-only** mode for writes.
