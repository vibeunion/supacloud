import { expect, test } from "bun:test";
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
            method: "createOrder",
            commandName: "orders.create",
          },
        ],
        jobs: [
          {
            className: "OrderJobs",
            method: "sendReceipt",
            jobName: "orders.receipt",
            mode: "task",
            idempotency: "required",
            schemaKind: "declared",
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
