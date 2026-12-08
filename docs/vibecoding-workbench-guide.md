# SupaCloud Vibecoding & AI Workbench Guide

This guide covers the two supported Vibecoding lanes in SupaCloud:

- **Route A (Local AI Coding Agent BaaS)**: Claude Code / Cursor / Codex / Antigravity editing your workspace with `supacloud-lite`, local `supacloud mcp serve`, RLS explain diagnostics, and one-command cloud graduation (`supacloud preview` / `supacloud ship`).
- **Route B (Built-in Web Console AI Workbench)**: Conversational fullstack editing inside `/project/[ref]/workbench`, backed by a fail-closed isolated execution sandbox, Git workspace commits, coupled Code + CoW DB branch checkpoints, and browser preview error telemetry.

---

## Route A: Local AI Agent BaaS (`supacloud-lite` + Stdio MCP + Cloud Graduation)

### 1. Scaffold a fullstack starter

```bash
supacloud app init my-app --template fullstack
```

The `fullstack` template (`packages/cli/src/shared/tools/app-fullstack-starter.ts`) provisions:

- React + Vite + Tailwind (`src/App.tsx`, `src/components/AuthShell.tsx`, `src/lib/supabase.ts`, `src/lib/database.types.ts`)
- Dev-only iframe telemetry bridge (`src/lib/preview-telemetry.ts`, imported by `src/main.tsx`)
- Forward SQL migration with owner-scoped RLS (`supabase/migrations/20260101000000_init_tasks.sql`)
- Edge Function (`supabase/functions/task-summary/index.ts`)
- `@supacloud/testing` cross-tenant RLS test (`tests/rls.test.ts`)
- Unified frontend + Lite dev config (`supacloud.apphost.json`, `supacloud.json`)
- Workspace `AGENTS.md` with exact commands and RLS rules

> `minimal` remains the default when `--template` is omitted.

### 2. Local Stdio MCP Server (`supacloud mcp serve`)

Run over stdio for Cursor / Claude Code / Codex / Antigravity:

```bash
supacloud mcp serve
```

Local MCP exposes 10 structured tools without emitting any `service_role` secret:

- `project_status_and_handoff`
- `db_schema_and_rls`
- `db_apply_migration_and_gen_types`
- `debug_recent_errors`
- `test_request_as_user`
- `run_rls_matrix`
- `explain_last_rls_denial`
- `checkpoint_create`
- `checkpoint_list`
- `checkpoint_rollback`

### 3. Local RLS Explain & Time-Travel Checkpoints in Lite

Loopback-only (`127.0.0.1` / `localhost` / `::1`) dev endpoints on `supacloud-lite`:

- `GET /_supacloud/debug/rls` — inspect recent `401`/`403`/empty-array/0-row RLS denials (role, safe JWT claims, `pg_policy` `USING`/`WITH CHECK`, missing `GRANT`, or `rls_enabled = false`)
- `GET /_supacloud/debug/schema` — schema & RLS audit summary
- `GET /_supacloud/debug/errors` — recent runtime/SQL/HTTP errors
- `POST /_supacloud/debug/test-as-user`, `POST /_supacloud/debug/rls-matrix`, `POST /_supacloud/debug/apply-migrations`
- `POST /_supacloud/debug/checkpoints/capture` & `POST /_supacloud/debug/checkpoints/restore` — logical public-table snapshot/restore coupled with Git tree SHAs (`packages/supacloud-lite/src/checkpoint.ts`)

### 4. Graduate to Cloud Preview / Production

```bash
supacloud preview up
supacloud ship
```

Before provisioning a branch or releasing to production, `runHostedCompatPreflight` checks:

- missing RLS on `public` tables
- `service_role` key leaks in frontend files
- loopback URLs (`localhost`/`127.0.0.1`) remaining in `site_url`
- Lite-only extensions or missing hosted secrets
- missing or invalid frontend / Edge Function definitions

---

## Route B: Web Console AI Workbench (`/project/[ref]/workbench`)

### 1. Fail-Closed Isolated Sandbox

Route `POST /v1/projects/:ref/workbench/sandbox/exec` uses `packages/management-api/src/services/agent-sandbox.service.ts`:

- **Disabled by default**: fails closed with `HTTP 503` unless `SUPACLOUD_AGENT_SANDBOX_ENABLED=true`.
- **Supported backends**: `gvisor` (`runsc`), `kata-microvm`, `podman-rootless`, `docker-hardened`.
- Hardened execution: `--network=none` by default (explicit allowlist only when egress is enabled), `--cap-drop=ALL`, `--security-opt=no-new-privileges`, `--read-only` rootfs, PID/CPU/memory/timeout limits, and `sanitizeSandboxEnv` blocking `MASTER_TOKEN`, `JWT_SECRET`, `DB_PASSWORD`, and `*SERVICE_ROLE*`.

### 2. Git Workspace Edits, Persistent Checkpoints & Rollback

- `GET /v1/projects/:ref/workbench/files` & `GET /v1/projects/:ref/workbench/files/content?path=...` inspect the project's managed Git workspace (`packages/management-api/src/services/agent-workspace.service.ts`).
- `POST /v1/projects/:ref/workbench/files/apply` rejects traversal, `.git`/`.env*` writes, and frontend `service_role` exposure, commits a real Git tree (`git write-tree` + commit), and optionally records a coupled checkpoint in `ProjectConfigWorkbenchCheckpointStore` (`project.config.workbench_checkpoints`).
- `POST /v1/projects/:ref/workbench/checkpoints` auto-captures the live Git tree SHA when `git_tree_sha` is omitted.
- `POST /v1/projects/:ref/workbench/checkpoints/:checkpointId/rollback` records an optional safety checkpoint, restores the Git workspace tree (`git read-tree --reset -u <sha>` + `git clean -fd -q`), and switches the active DB branch reference.

### 3. Live Preview Telemetry Feedback Loop

When a Vite dev preview loads inside the Web Console Workbench iframe (`?_sc_sid=<sessionId>`), `src/lib/preview-telemetry.ts` forwards Console errors/warnings, runtime exceptions, unhandled rejections, and HTTP `>= 400` fetch responses (plus `x-supacloud-trace-id`) via `postMessage` to `/project/[ref]/workbench`. The Workbench redacts tokens/keys, buffers events under `/v1/projects/:ref/workbench/telemetry`, and automatically injects captured preview errors and sandbox `stderr` into the next Agent repair prompt.

---

## E2E Vibecoding Benchmark

Run the v2 6-scenario evaluator against recorded agent runs (for example the sample fixture):

```bash
bun scripts/vibecoding-eval.ts scripts/fixtures/vibecoding-benchmark-sample.json
```

Tracked metrics:

1. First-pass and final E2E success rate (`firstPassE2eSuccessRate`, `finalE2eSuccessRate`)
2. Mean repair rounds and token cost (`meanRepairRounds`, `meanTotalTokens`)
3. Security compliance rate (`securityComplianceRate` — zero missing RLS, zero `service_role` leaks, cross-tenant isolation verified)
4. Time to First App (`meanTtfaMs`, `p50TtfaMs`, `p95TtfaMs`)

Use `verifyBenchmarkWorkspace` (`scripts/vibecoding-benchmark-runner.ts`) to audit a workspace's static security hygiene and `@supacloud/testing` / migration presence.

---

## Operational Verification Boundary

Local unit tests, starter generation checks, and mocked/in-memory route tests verify logic, contracts, and fail-closed guards in development. Per repository policy, **gVisor / Kata MicroVM / rootless Podman host execution, ZFS CoW DB branching, and production Control Plane deployments require dated verification on a real target host**.
