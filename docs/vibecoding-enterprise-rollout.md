# Enterprise Vibecoding Round 1–4 Rollout & Consumer Upgrade Guide

## 1. Platform Closed-Loop Architecture (26 Codegen + 4 Runtime Consumers)

SupaCloud's Vibecoding stack compiles a single declarative project specification (`zenstack/schema.zmodel`, `src/**/*.module.ts`, and `supacloud.config.ts`) into both compile-time contracts and zero-glue runtime engines:

| Plane | Declarative Source | Generated Artifacts | Runtime / UI Consumer |
| :--- | :--- | :--- | :--- |
| **Data & RLS Plane** | `@@allow`, `db/policies/*.sql`, `@@meta("supacloud:softDelete")`, `@@meta("supacloud:transitions")`, `@@meta("supacloud:hybridSearch")` | Forward SQL migrations, `AS RESTRICTIVE FOR SELECT` soft-delete guards, `soft_delete_*` / `restore_*` RPCs, `generated/rls-matrix.ts`, `generated/fsm.ts`, `generated/hybrid-search.ts` | `@supacloud/db`, `@supacloud/testing`, `web-console` Soft-Delete Recycle Inspector |
| **Event & Outbox Plane** | `@@meta("supacloud:outbox", "queue=...;events=...")` + `/// @pii.*` | `public.supacloud_outbox_events` + `SECURITY DEFINER` PII-masked CloudEvents 1.0 trigger + `generated/events.schema.ts` | `@supacloud/worker/outbox-relay` (`createOutboxRelayEngine`, `OUTBOX_RELAY_STATE_DDL`) + `web-console` DLQ Replay |
| **Durable Approval Plane** | `@@meta("supacloud:approval", "...")` | `generated/approvals.ts` (`GeneratedApprovalDefinition`) | `@supacloud/approval/compiler` (`createApprovalModelFromGenerated`, `createRoleBasedApprovalGuards`) + `@supacloud/worker/approval-sla` (`createApprovalSlaSweeper`) |
| **Frontend & Office Plane** | `/// @ui.i18n(...)`, `/// @pii.*`, `@Get({ tags })`, `@Post({ invalidateTags })`, `@Command` | `generated/ui-catalog.ts`, `generated/i18n.ts`, `generated/office-contracts.ts`, `generated/cache-tags.ts`, `generated/queries.ts`, `generated/dev-personas.ts`, `generated/api-smoke.ts` | `@supacloud/app-svelte` (`createVibecodingRealtimeStore`, `createDevPersonaStore`, `createVibecodingI18nStore`, `createOfficeTabularAdapter`) |
| **Deploy & IDE Plane** | `@Job` + `@Schedule({ cron, timezone, overlapPolicy })` + `envSchema` | Converged `supacloud.json` (`functions`, `schedules`, `secret_names`) + `.supacloud/contract-snapshot.json` + `.zmodel` `SC4101` LSP | `supacloud app sync-manifest`, `supacloud app adopt-sql`, `@supacloud/vscode-extension` |

## 2. Downstream Enterprise Consumer Rollout Checklist (`xigu-fa`)

Execute the following sequence after the Round-3/4 Pull Request merges into `main` and `release-please` publishes the updated npm versions:

1. **Pin Published Toolchain Versions**
   - Update `@supacloud/cli`, `@supacloud/compiler`, `@supacloud/db`, `@supacloud/app`, and `@supacloud/app-svelte` in `package.json` (`dependencies`, `devDependencies`, `overrides`), `app/fa-web/package.json`, and `scripts/fa-supacloud-cli.ts` (`FA_REQUIRED_SUPACLOUD_CLI_VERSION`).
   - Run `bun install` and `bun run check:stack`.

2. **Converge `supacloud.json` Deploy Manifest (`sync-manifest`)**
   - Run `bunx supacloud app sync-manifest` in dry-run preview mode first to verify zero unintended diffs across the 8 Edge Functions, `fa-worker-scheduled` cron, and 32 staging/production `secret_names`.
   - Enforce `VIBECODING_DEPLOY_MANIFEST_DRIFT` in CI preflight.

3. **Migrate Domain Approvals to `@supacloud/approval/compiler`**
   - Annotate approval-governed ZModel entities with `@@meta("supacloud:approval", ...)`, compile `generated/approvals.ts`, and bind role/quorum guards via `createRoleBasedApprovalGuards` + `createApprovalModelFromGenerated`, retiring legacy `@supacloud/approval/fa` imports.

4. **Adopt PII-Safe Office Exports & Svelte 5 Zero-Glue Stores**
   - Wire `app/fa-web` tabular exports through `createOfficeTabularAdapter(GENERATED_OFFICE_CONTRACTS)` so `/// @pii.*` fields are automatically stripped and CSV formula triggers are neutralized.
   - Mount `createVibecodingRealtimeStore` and local-dev `createDevPersonaStore` (`scopeTarget` bound to `createSvelteCommandScope`).

5. **Run Full Verification Gate**
   - Execute `bun run check:stack`, `bun run check:database:sources`, `bun run check:contracts`, `bun run host:typecheck`, `bun run check:functions`, `bun run build:fa`, and `bun test tests/fa-declarative-rls-contract.test.ts`.
