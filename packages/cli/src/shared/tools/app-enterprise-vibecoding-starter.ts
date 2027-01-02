import starterMetadata from "./starter-metadata.json" with { type: "json" };
import { liteBridgeFiles, type StarterSdkDependencies } from "./app-starter-templates";

const {
    compiler: compilerMetadata,
    app: appMetadata,
    host: hostMetadata,
    commands: commandsMetadata,
    contracts: contractsMetadata,
    db: dbMetadata,
    dbZenstack: dbZenstackMetadata,
    modelTooling: modelToolingMetadata,
} = starterMetadata.packages;

const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

export const ENTERPRISE_VIBECODING_ZMODEL = `datasource db {
  provider = "postgresql"
  url = env("DATABASE_URL")
}

plugin policy {
  provider = "@zenstackhq/plugin-policy"
}

type Principal {
  id String
  tenantId String
  @@auth()
}

enum ClaimStatus {
  draft
  manager_review
  approved
  rejected
}

/// @ui.i18n("zh-CN:费用报销单, en-US:Expense Claim")
model ExpenseClaim {
  id String @id
  tenantId String @map("tenant_id")
  ownerId String @map("owner_id")
  /// @ui.i18n("zh-CN:报销标题, en-US:Claim Title")
  title String
  /// @ui.i18n("zh-CN:报销金额, en-US:Claim Amount")
  amount Float
  /// @pii.mask("email")
  /// @ui.i18n("zh-CN:收款人邮箱, en-US:Payee Email")
  payeeEmail String @map("payee_email")
  status ClaimStatus @default(draft)
  version Int @default(1)
  updatedAt DateTime @default(now()) @updatedAt @map("updated_at")
  deletedAt DateTime? @map("deleted_at")

  @@index([tenantId])
  @@index([deletedAt])
  @@map("expense_claims")
  @@meta("supacloud:optimisticLock", "true")
  @@meta("supacloud:audit", "true")
  @@meta("supacloud:transitions", "status: draft->manager_review, manager_review->approved|rejected")
  @@meta("supacloud:outbox", "queue=expense_events;events=insert,update")
  @@meta("supacloud:softDelete", "deletedAt")
  @@meta("supacloud:approval", "key=expense-claim-approval;version=v1;initial=draft;terminal=approved|rejected;transitions=draft:SUBMIT->manager_review@allow,manager_review:APPROVE->approved@isManager,manager_review:REJECT->rejected@isManager")
  @@allow("read,create,update", auth() != null && tenantId == auth().tenantId)
}
`;

export const ENTERPRISE_VIBECODING_CONTRACTS = `import { t } from "@supacloud/host";

export const ExpenseListResponse = t.Array(
  t.Object({
    id: t.String(),
    title: t.String(),
  }),
);

export const ExpenseSubmitBody = t.Object({
  id: t.String(),
  title: t.String(),
  amount: t.Number(),
});

export const ExpenseSubmitResponse = t.Object({
  ok: t.Boolean(),
});
`;

export const ENTERPRISE_VIBECODING_EXPENSES_MODULE = `import { Effect } from "effect";
import {
  Body,
  Command,
  Controller,
  Get,
  Job,
  Module,
  Post,
  Schedule,
} from "@supacloud/app/core";
import {
  ExpenseListResponse,
  ExpenseSubmitBody,
  ExpenseSubmitResponse,
} from "./contracts";

@Command({
  name: "expense.submit",
  permission: "expenses:write",
  rpc: "submit_expense_claim",
  audit: "expense_claim.submitted",
  idempotency: "required",
  transaction: "required",
  tenantScope: "required",
})
export class SubmitExpenseCommand {
  execute(input: { readonly id: string; readonly title: string; readonly amount: number }): {
    readonly id: string;
    readonly status: "manager_review";
  } {
    return { id: input.id, status: "manager_review" };
  }
}

@Controller("/expenses")
export class ExpenseController {
  @Get("/", {
    permission: "expenses:read",
    tags: ["expense_claims"],
    responses: { 200: ExpenseListResponse },
    effect: { required: true, dependencies: [], errors: [], retry: "none" },
  })
  listExpenses(): Effect.Effect<readonly { readonly id: string; readonly title: string }[], never, never> {
    return Effect.succeed([]);
  }

  @Post("/submit", {
    permission: "expenses:write",
    command: SubmitExpenseCommand,
    invalidateTags: ["expense_claims"],
    body: ExpenseSubmitBody,
    responses: { 200: ExpenseSubmitResponse },
    effect: { required: true, dependencies: [], errors: [], retry: "none" },
  })
  submitExpense(
    @Body() _body: { readonly id: string; readonly title: string; readonly amount: number },
  ): Effect.Effect<{ readonly ok: boolean }, never, never> {
    return Effect.succeed({ ok: true });
  }
}

@Job({
  name: "expenses.sla_sweep",
  maxAttempts: 4,
  timeoutSec: 120,
  idempotency: "required",
})
@Schedule({
  cron: "*/15 * * * *",
  overlapPolicy: "skip",
})
export class SweepExpenseApprovalSlaJob {
  execute(): { readonly swept: number } {
    return { swept: 0 };
  }
}

@Module({
  name: "expenses",
  tags: ["type:feature"],
  controllers: [ExpenseController],
  commands: [SubmitExpenseCommand],
  jobs: [SweepExpenseApprovalSlaJob],
})
export class ExpensesModule {}

`;

export const ENTERPRISE_VIBECODING_ROOT_MODULE = `import { Module } from "@supacloud/app/core";
import { ExpensesModule } from "./features/expenses/expenses.module";

@Module({
  name: "application-root",
  tags: ["type:app"],
  imports: [ExpensesModule],
})
export class AppModule {}
`;

export function enterpriseVibecodingTemplateFiles(
    name: string,
    sdkDependencies: StarterSdkDependencies,
): Record<string, string> {
    return {
        ...liteBridgeFiles(name, false),
        "zenstack/schema.zmodel": ENTERPRISE_VIBECODING_ZMODEL,
        "src/features/expenses/contracts.ts": ENTERPRISE_VIBECODING_CONTRACTS,
        "src/features/expenses/expenses.module.ts": ENTERPRISE_VIBECODING_EXPENSES_MODULE,
        "src/app.module.ts": ENTERPRISE_VIBECODING_ROOT_MODULE,
        "supacloud.config.ts": `import { defineSupacloudConfig } from "@supacloud/compiler";

export default defineSupacloudConfig({
  root: "src",
  outDir: "generated",
  zmodel: "zenstack/schema.zmodel",
  governance: "enterprise",
  databaseGovernance: { mode: "off" },
  allowRouteCommandBindings: true,
  commandCapabilities: {
    requirePersistentAdapters: true,
    permission: true,
    audit: true,
    idempotency: true,
    transaction: true,
    rpc: {
      submit_expense_claim: {
        boundary: "database",
        audit: true,
        idempotency: true,
        transaction: true,
      },
    },
  },
  envSchema: {
    OUTBOX_WEBHOOK_SECRET: { required: true },
  },
  generateFeatureManifest: true,
  generateCommandContracts: true,
  generateFactories: true,
  generateUiCatalog: true,
  generateRlsMatrixTests: true,
  generateAiDigest: true,
  generateFsm: true,
  generateDevPersonas: true,
  generateContractSnapshot: true,
  generateCacheTags: true,
  generateQueryBridge: true,
  generateOutboxEvents: true,
  generateApprovals: true,
  generateApiSmoke: true,
  generateI18n: true,
  generateOfficeContracts: true,
});
`,
        "supacloud.json": json({
            version: "1",
            default_environment: "production",
            context: {
                environments: {
                    production: {
                        secret_names: ["OUTBOX_WEBHOOK_SECRET"],
                    },
                },
            },
            storage: {
                buckets: [
                    {
                        id: "expense-receipts",
                        public: false,
                        rls: {
                            pathPattern: "{auth.tenantId}/*",
                        },
                    },
                ],
            },
            backend: {
                migrationsRoot: "supabase/migrations",
                functionsRoot: "supabase/functions",
                functions: [
                    {
                        slug: "expenses-sla_sweep",
                        entrypoint: "supabase/functions/expenses-sla_sweep/index.ts",
                        verifyJwt: false,
                        capabilities: {
                            background: true,
                            secrets: ["OUTBOX_WEBHOOK_SECRET"],
                        },
                    },
                ],
                schedules: [
                    {
                        name: "expenses.sla_sweep",
                        slug: "expenses-sla_sweep",
                        cron: "*/15 * * * *",
                        overlapPolicy: "skip",
                        method: "POST",
                        maxAttempts: 4,
                        timeoutSeconds: 120,
                    },
                ],
            },
        }),
        "supabase/functions/expenses-sla_sweep/index.ts": `export default {
  async fetch(request: Request): Promise<Response> {
    if (request.method !== "POST") {
      return Response.json({ error: "Method not allowed" }, { status: 405 });
    }
    return Response.json({ ok: true, job: "expenses.sla_sweep", swept: 0 });
  },
};
`,
        "package.json": json({
            name,
            version: "0.0.0",
            private: true,
            type: "module",
            engines: { bun: ">=1.5.0" },
            scripts: {
                compile: "supacloud app compile",
                "schema:diff": "supacloud app schema-diff --write",
                "manifest:sync": "supacloud app sync-manifest --write",
                typecheck: "tsc --noEmit",
                test: "bun test",
                check: "bun run compile && bun run typecheck && bun run test",
            },
            dependencies: {
                "@supacloud/app": `^${appMetadata.version}`,
                "@supacloud/app-svelte": "^0.16.0",
                "@supacloud/host": `^${hostMetadata.version}`,
                "@supacloud/commands": `^${commandsMetadata.version}`,
                "@supacloud/contracts": `^${contractsMetadata.version}`,
                "@supacloud/db": `^${dbMetadata.version}`,
                "@supacloud/db-zenstack": `^${dbZenstackMetadata.version}`,
                effect: "4.2.1",
                typebox: "1.4.9",
                ...sdkDependencies,
            },
            devDependencies: {
                "@supacloud/compiler": `^${compilerMetadata.version}`,
                "@supacloud/model-tooling": `^${modelToolingMetadata.version}`,
                "@types/bun": "^1.5.0",
                typescript: "7.1.2",
            },
        }),
        "tsconfig.json": json({
            compilerOptions: {
                target: "ES2022",
                module: "ESNext",
                moduleResolution: "bundler",
                strict: true,
                experimentalDecorators: true,
                skipLibCheck: true,
                noUncheckedIndexedAccess: true,
                exactOptionalPropertyTypes: true,
                noImplicitOverride: true,
                noPropertyAccessFromIndexSignature: true,
                noFallthroughCasesInSwitch: true,
                noEmit: true,
                types: ["bun"],
            },
            include: ["src/**/*.ts", "generated/**/*.ts", "supacloud.config.ts"],
        }),
        "AGENTS.md": [
            "# Enterprise Vibecoding Golden Blueprint",
            "",
            "- Treat `zenstack/schema.zmodel`, `src/**/*.module.ts`, and `supacloud.config.ts` as the single declarative source of truth.",
            "- Never hand-edit `generated/**` or `.supacloud/**`; regenerate via `supacloud app compile`, `supacloud app schema-diff --write`, and `supacloud app sync-manifest --write`.",
            "- Strictly forbid implicit/explicit `any` and TypeScript compiler error-suppression directives.",
            "",
        ].join("\n"),
        "README.md": [
            `# ${name}`,
            "",
            "Enterprise Vibecoding reference scaffold combining ZModel multi-tenant RLS, `@pii` audit/outbox masking, finite-state machine transitions, Soft-Delete RESTRICTIVE RLS, durable approvals, bilingual `zh-CN` / `en-US` i18n, PII-safe Office import/export contracts, and `@Schedule` manifest convergence.",
            "",
        ].join("\n"),
    };
}
