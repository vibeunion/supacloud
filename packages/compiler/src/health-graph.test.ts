import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkProject, compileProject } from "./compile";
import { GOOD_PROJECT_FILES } from "./fixtures/good-project";
import { writeFixtureProject } from "./fixtures/helpers";
import { buildHealthCheckGraph, renderHealthGraphModule } from "./health-graph";
import type { ApplicationGraph } from "./types";

test("buildHealthCheckGraph synthesizes deterministic sorted critical and non-critical health indicators", () => {
  const graph: ApplicationGraph = {
    resources: [
      { name: "avatars", kind: "bucket", className: "AvatarsBucket", file: "src/app.ts", line: 10, importPath: "./app" },
      { name: "primary_db", kind: "database", className: "PrimaryDb", file: "src/app.ts", line: 5, importPath: "./app" },
    ],
    resourceUses: [
      { module: "OrdersModule", resource: "primary_db", resourceClass: "PrimaryDb", operations: ["write", "read"] },
      { module: "OrdersModule", resource: "avatars", resourceClass: "AvatarsBucket", operations: ["read"] },
    ],
    externalTokens: [],
    modules: [
      {
        name: "OrdersModule",
        className: "OrdersModule",
        file: "src/orders.module.ts",
        line: 1,
        imports: [],
        providers: [],
        controllers: [],
        commands: [
          {
            className: "OrderCommands",
            name: "orders.create",
            transaction: "required",
            idempotency: "required",
          },
        ],
        jobs: [
          {
            className: "OrderJobs",
            name: "orders.receipt",
            serviceKey: "orderJobs",
            scope: "job",
            mode: "task",
            idempotency: "required",
          },
        ],
        queries: [],
        exports: [],
      },
    ],
  };

  const health = buildHealthCheckGraph(graph, { defaultTimeoutMs: 2500 });
  expect(health.livePath).toBe("/health/live");
  expect(health.readyPath).toBe("/health/ready");
  expect(health.indicators.map((i) => i.id)).toEqual([
    "bucket:avatars",
    "command-ledger:primary",
    "database:primary_db",
    "queue:default",
  ]);
  expect(health.indicators.find((i) => i.id === "bucket:avatars")?.critical).toBe(false);
  expect(health.indicators.find((i) => i.id === "database:primary_db")?.operations).toEqual(["read", "write"]);
  expect(health.indicators.find((i) => i.id === "command-ledger:primary")?.critical).toBe(true);
  expect(health.indicators.find((i) => i.id === "queue:default")?.critical).toBe(true);

  const rendered = renderHealthGraphModule(health);
  expect(rendered).toContain("export const HEALTH_CHECK_GRAPH =");
  expect(rendered).toContain('"database:primary_db"');
});

test("compileProject & checkProject wire generateHealth (health.ts) and piiRedactors (pii.ts) with drift and diagnostic gates", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "supacloud-health-pii-"));
  const outDir = join(rootDir, "generated");
  try {
    await writeFixtureProject(rootDir, GOOD_PROJECT_FILES);

    const compiled = await compileProject({
      rootDir,
      outDir,
      generateHealth: true,
      piiRedactors: [
        {
          name: "UserView",
          fields: [{ path: "email", strategy: "mask_email" }],
          knownPaths: ["id", "email"],
        },
        {
          name: "OrderView",
          fields: [{ path: "buyer.phone", strategy: "mask_phone" }],
          knownPaths: ["id", "buyer.phone"],
        },
      ],
    });
    expect(compiled.diagnostics.filter((d) => d.errorCode !== "SC9001")).toEqual([]);
    expect(compiled.written).toContain(join(outDir, "health.ts"));
    expect(compiled.written).toContain(join(outDir, "pii.ts"));

    const healthCode = await readFile(join(outDir, "health.ts"), "utf8");
    expect(healthCode).toContain("export const HEALTH_CHECK_GRAPH =");
    const piiCode = await readFile(join(outDir, "pii.ts"), "utf8");
    expect(piiCode).toContain("export function redactUserView");
    expect(piiCode).toContain("export function redactOrderView");
    // Helpers should appear only once even when multiple redactors are generated
    expect(piiCode.match(/function __maskEmail/g)).toHaveLength(1);

    const checkClean = await checkProject({
      rootDir,
      outDir,
      generateHealth: true,
      piiRedactors: [
        { name: "UserView", fields: [{ path: "email", strategy: "mask_email" }], knownPaths: ["id", "email"] },
        { name: "OrderView", fields: [{ path: "buyer.phone", strategy: "mask_phone" }], knownPaths: ["id", "buyer.phone"] },
      ],
    });
    expect(checkClean.upToDate).toBe(true);

    await writeFile(join(outDir, "health.ts"), "// tampered\n", "utf8");
    const checkDrift = await checkProject({
      rootDir,
      outDir,
      generateHealth: true,
    });
    expect(checkDrift.upToDate).toBe(false);
    expect(checkDrift.mismatches.some((m) => m.startsWith("health.ts:"))).toBe(true);

    const invalidPii = await compileProject({
      rootDir,
      outDir,
      piiRedactors: [
        {
          name: "BrokenView",
          fields: [{ path: "unknownField", strategy: "redact" }],
          knownPaths: ["id"],
        },
      ],
    });
    expect(invalidPii.diagnostics.some((d) => d.errorCode === "SC6012")).toBe(true);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
}, 30_000);
