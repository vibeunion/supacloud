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

test("lintArchitectureRules AST catches side-effect imports, export * re-exports, and dynamic imports while ignoring comments", () => {
  const diags = lintArchitectureRules({
    graph: sampleGraph,
    rules: [
      { id: "no-forbidden", kind: "forbid-import", fromModules: ["billing"], forbidPattern: "^forbidden-pkg(?:/|$)" },
      { id: "cqrs-controllers", kind: "forbid-controller-write-sql" },
    ],
    sourceFiles: [
      {
        file: "src/billing/billing.repo.ts",
        content: [
          `// import x from "forbidden-pkg/commented";`,
          `/* import "forbidden-pkg/block-comment"; export * from "forbidden-pkg/block"; */`,
          `import "forbidden-pkg/side-effect";`,
          `export * from "forbidden-pkg/reexport";`,
          `export async function loadLazy() { return await import("forbidden-pkg/dynamic"); }`,
        ].join("\n"),
      },
      {
        file: "src/billing/billing.controller.ts",
        content: [
          `// INSERT INTO public.charges VALUES ($1)`,
          `export class BillingController { list() { return []; } }`,
        ].join("\n"),
      },
    ],
  });

  const sc4201 = diags.filter((d) => d.errorCode === "SC4201");
  expect(sc4201).toHaveLength(3);
  expect(sc4201.map((d) => d.line)).toEqual([3, 4, 5]);
  expect(sc4201.some((d) => d.message.includes("comment"))).toBe(false);
  expect(diags.some((d) => d.errorCode === "SC4203")).toBe(false);
});

test("SC4208 exempts inline type-only specifiers while catching side-effect and dynamic cross-feature deep imports", () => {
  const featureGraph: ApplicationGraph = {
    modules: [
      {
        name: "orders",
        className: "OrdersModule",
        tags: ["type:feature"],
        file: "features/orders/orders.module.ts",
        line: 1,
        imports: [],
        providers: [],
        controllers: [],
        commands: [],
        queries: [],
        exports: [],
      },
      {
        name: "billing",
        className: "BillingModule",
        tags: ["type:feature"],
        file: "features/billing/billing.module.ts",
        line: 1,
        imports: ["orders"],
        providers: [],
        controllers: [],
        commands: [],
        queries: [],
        exports: [],
      },
    ],
    externalTokens: [],
  };

  const diags = lintArchitectureRules({
    graph: featureGraph,
    rules: [{ id: "no-deep", kind: "forbid-cross-feature-deep-import", severity: "error" }],
    sourceFiles: [
      {
        file: "features/billing/billing.service.ts",
        content: [
          `// import "../orders/orders.internal";`,
          `import type { OrderRow } from "../orders/orders.internal";`,
          `import { type InternalDto } from "../orders/orders.internal";`,
          `import "../orders/orders.side-effect";`,
          `export * from "../orders/orders.reexport";`,
          `export const lazy = () => import("../orders/orders.dynamic");`,
          `export type { OrderRow, InternalDto };`,
        ].join("\n"),
      },
    ],
  });

  const sc4208 = diags.filter((d) => d.errorCode === "SC4208");
  expect(sc4208).toHaveLength(3);
  expect(sc4208.map((d) => d.line)).toEqual([4, 5, 6]);
});
