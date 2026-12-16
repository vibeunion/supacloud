# Enterprise Vibecoding Round 1–4 Rollout & `example-app` Consumer Integration Guide

## 1. Platform Closed-Loop Architecture (26 Codegen + Round-4 Runtime Consumers)

SupaCloud compiles a single declarative project specification (`zenstack/schema.zmodel`, `src/**/*.module.ts`, and `supacloud.config.ts`) into both compile-time contracts and zero-glue runtime engines:

| Plane | Declarative Source | Generated Artifacts | Runtime / UI Consumer |
| :--- | :--- | :--- | :--- |
| **Data & RLS Plane** | `@@allow`, `db/policies/*.sql`, `@@meta("supacloud:softDelete")`, `@@meta("supacloud:transitions")`, `@@meta("supacloud:hybridSearch")` | Forward SQL migrations, `AS RESTRICTIVE FOR SELECT` soft-delete guards, `soft_delete_*` / `restore_*` RPCs, `generated/rls-matrix.ts`, `generated/fsm.ts`, `generated/hybrid-search.ts` | `@supacloud/db`, `@supacloud/testing`, `web-console` `/project/[ref]/data-governance` |
| **Event & Outbox Plane** | `@@meta("supacloud:outbox", "queue=...;events=...")` + `/// @pii.*` | `public.supacloud_outbox_events` + `SECURITY DEFINER` PII-masked CloudEvents 1.0 trigger + `generated/events.schema.ts` | `@supacloud/worker/outbox-relay` (`createOutboxRelayEngine`, `OUTBOX_RELAY_STATE_DDL`) + `web-console` DLQ Replay |
| **Durable Approval Plane** | `@@meta("supacloud:approval", "...")` | `generated/approvals.ts` (`GeneratedApprovalDefinition`) | `@supacloud/approval/compiler` (`createApprovalModelFromGenerated`, `createRoleBasedApprovalGuards`) + `@supacloud/worker/approval-sla` (`createApprovalSlaSweeper`) |
| **Frontend & Office Plane** | `/// @ui.i18n(...)`, `/// @pii.*`, `@Get({ tags })`, `@Post({ invalidateTags })`, `@Command` | `generated/ui-catalog.ts`, `generated/i18n.ts`, `generated/office-contracts.ts`, `generated/cache-tags.ts`, `generated/queries.ts`, `generated/dev-personas.ts`, `generated/api-smoke.ts` | `@supacloud/app-svelte` (`createVibecodingRealtimeStore`, `createDevPersonaStore`, `createVibecodingI18nStore`, `createOfficeTabularAdapter`) |
| **Deploy, IDE & Nightly PG18 Plane** | `@Job` + `@Schedule({ cron, overlapPolicy })` + `envSchema` | Converged `supacloud.json` (`functions`, `schedules`, `secret_names`) + `.supacloud/contract-snapshot.json` + `.zmodel` `SC4101` LSP | `supacloud app sync-manifest`, `supacloud app adopt-sql`, `--template enterprise-vibecoding`, `.github/workflows/vibecoding-pg18-nightly.yml` |

## 2. `example-app` Post-Release Round-4 Integration Playbook

Once this Pull Request merges into `main` and `release-please` publishes `@supacloud/app-svelte@0.11.0` and `@supacloud/cli@0.145.0` to npm, execute the following steps in `/Users/zhd/workspace/example-app`:

### Step 1 — Upgrade Published Toolchain Pins
Update `@supacloud/app-svelte` (`^0.11.0`) and `@supacloud/cli` (`0.145.0`) across `package.json`, `app/example-web/package.json`, and `scripts/example-supacloud-cli.ts` (`EXAMPLE_REQUIRED_SUPACLOUD_CLI_VERSION`), then run `bun install && bun run check:stack`.

### Step 2 — Migrate Example Approval Workflows from `@supacloud/approval/example` to `@supacloud/approval/compiler`
Declare `@@meta("supacloud:approval", ...)` on `ExampleIntakeOrder` and `ExampleReport` in `schema.zmodel` so `supacloud app compile` emits `generated/approvals.ts`, and bind role/separation-of-duties guards via `@supacloud/approval/compiler`:

```ts
import {
  createApprovalModelFromGenerated,
  createRoleBasedApprovalGuards,
} from "@supacloud/approval/compiler";
import {
  EXAMPLE_INTAKE_ORDER_APPROVAL_DEFINITION,
  EXAMPLE_REPORT_APPROVAL_DEFINITION,
} from "./generated/approvals";

export const exampleIntakeApprovalModel = createApprovalModelFromGenerated(
  EXAMPLE_INTAKE_ORDER_APPROVAL_DEFINITION,
  createRoleBasedApprovalGuards({
    canSubmit: "allow",
    canAutoOrAdminApprove: {
      anyOfRoles: ["system_auto", "example_admin"],
      forbidSelfApproval: true,
    },
    canAdminReject: {
      anyOfRoles: ["example_admin"],
    },
  }),
);

export const exampleReportApprovalModel = createApprovalModelFromGenerated(
  EXAMPLE_REPORT_APPROVAL_DEFINITION,
  createRoleBasedApprovalGuards({
    canSubmitInternal: { anyOfRoles: ["analyst", "example_admin"] },
    canTechnicalDecide: {
      anyOfRoles: ["technical_reviewer", "example_admin"],
      forbidSelfApproval: true,
    },
    canQualityDecide: {
      anyOfRoles: ["quality_reviewer", "example_admin"],
      forbidSelfApproval: true,
      custom: (ctx, scope) =>
        ctx.attributes?.["technicalReviewerId"] === scope.actorId
          ? { allowed: false, reason: "Quality reviewer must differ from approving technical reviewer" }
          : { allowed: true },
    },
    canSignReport: {
      anyOfRoles: ["authorized_signer"],
      requiredPermission: "example:report:sign",
    },
  }),
);
```

### Step 3 — Wire `createOfficeTabularAdapter` & `createVibecodingRealtimeStore` in `app/example-web`
Bind `createOfficeTabularAdapter` (automatically stripping `/// @pii.*` customer contact fields and neutralizing `=+-@` CSV formulas) and `createVibecodingRealtimeStore` (bridging the 4 declarative RLS tables `example_cases`, `example_reports`, `example_samples`, `example_evidence_assets` into `invalidateExampleQueries`):

```ts
import {
  createOfficeTabularAdapter,
  createVibecodingRealtimeStore,
} from "@supacloud/app-svelte";
import { invalidateExampleQueries } from "./procedure-query";
import { GENERATED_OFFICE_CONTRACTS } from "../../generated/office-contracts";
import { GENERATED_REALTIME_QUERY_BINDINGS } from "../../generated/queries";
import { GENERATED_COMMAND_INVALIDATIONS } from "../../generated/cache-tags";

export const exampleOfficeExporter = createOfficeTabularAdapter(GENERATED_OFFICE_CONTRACTS);

export const exampleRealtimeStore = createVibecodingRealtimeStore({
  bindings: GENERATED_REALTIME_QUERY_BINDINGS,
  commandInvalidations: GENERATED_COMMAND_INVALIDATIONS,
  onInvalidateTags: (tags) => {
    for (const tag of tags) {
      if (tag.startsWith("example_cases")) invalidateExampleQueries("/cases");
      else if (tag.startsWith("example_reports")) invalidateExampleQueries("/reports");
      else if (tag.startsWith("example_samples")) invalidateExampleQueries("/samples");
      else if (tag.startsWith("example_evidence_assets")) invalidateExampleQueries("/evidence");
    }
  },
});
```

### Step 4 — Run `example-app` Verification Gate
```bash
bun run check:example && \
bun run check:stack && \
bun run check:database:sources && \
bun run check:contracts && \
bun run host:typecheck && \
bun run check:functions && \
bun run build:example && \
bun test tests/example-declarative-rls-contract.test.ts
```
