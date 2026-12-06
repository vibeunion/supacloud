import { expect, test } from "bun:test";
import { lintArchitectureRules, lintEnvContract } from "./architecture-governance";
import type { ApplicationGraph } from "./types";

const sampleGraph: ApplicationGraph = {
  modules: [
    {
      name: "billing",
      className: "BillingModule",
      file: "src/billing/billing.module.ts",
      line: 1,
      imports: [],
      exports: [],
      providers: [{ token: "BillingRepo", tokenKind: "class", kind: "class", scope: "request", deps: [], exported: false, file: "src/billing/billing.repo.ts", line: 1 }],
      controllers: [
        {
          className: "BillingController",
          path: "/billing",
          scope: "request",
          deps: [],
          file: "src/billing/billing.controller.ts",
          importPath: "./billing/billing.controller",
          routes: [],
        },
      ],
      commands: [
        {
          className: "ChargeCommand",
          name: "billing.charge",
          transaction: "required",
          idempotency: "none",
        },
      ],
      jobs: [],
      queries: [],
      aspects: [],
    },
  ],
  externalTokens: [],
  diagnostics: [],
};

test("lintArchitectureRules flags forbidden cross-module imports, missing command governance, and controller write SQL", () => {
  const diags = lintArchitectureRules({
    graph: sampleGraph,
    rules: [
      { id: "no-orders-internal", kind: "forbid-import", fromModules: ["billing"], forbidPattern: "\\.\\./orders/internal" },
      { id: "strict-commands", kind: "require-command-governance", requirePermission: true, requireAudit: true, requireIdempotency: true, requireAspects: ["otelAspect"] },
      { id: "cqrs-controllers", kind: "forbid-controller-write-sql" },
    ],
    sourceFiles: [
      {
        file: "src/billing/billing.repo.ts",
        content: `import { raw } from "../orders/internal/db";\nexport class BillingRepo {}`,
      },
      {
        file: "src/billing/billing.controller.ts",
        content: `export class BillingController { post() { return db.query("INSERT INTO public.charges VALUES ($1)", [1]); } }`,
      },
    ],
  });

  expect(diags.some((d) => d.errorCode === "SC4201")).toBe(true);
  expect(diags.some((d) => d.errorCode === "SC4202" && d.message.includes("permission"))).toBe(true);
  expect(diags.some((d) => d.errorCode === "SC4202" && d.message.includes("audit"))).toBe(true);
  expect(diags.some((d) => d.errorCode === "SC4202" && d.message.includes("otelAspect"))).toBe(true);
  expect(diags.some((d) => d.errorCode === "SC4203")).toBe(true);
});

test("lintEnvContract enforces undeclared env warning, secret-in-client error, and required/pattern checks", () => {
  const diags = lintEnvContract({
    envSchema: {
      STRIPE_SECRET_KEY: { required: true, secret: true, pattern: "^sk_(test|live)_" },
      LOG_LEVEL: { enum: ["info", "warn", "error"] },
    },
    sourceFiles: [
      {
        file: "src/client/checkout.client.ts",
        content: `export const k = process.env.STRIPE_SECRET_KEY;\nexport const extra = Bun.env.UNDECLARED_FLAG;`,
      },
    ],
    providedEnv: {
      STRIPE_SECRET_KEY: "bad_prefix",
      LOG_LEVEL: "debug",
    },
  });

  expect(diags.some((d) => d.errorCode === "SC4213")).toBe(true);
  expect(diags.some((d) => d.errorCode === "SC4210")).toBe(true);
  expect(diags.some((d) => d.errorCode === "SC4212" && d.message.includes("STRIPE_SECRET_KEY"))).toBe(true);
  expect(diags.some((d) => d.errorCode === "SC4212" && d.message.includes("LOG_LEVEL"))).toBe(true);
});
