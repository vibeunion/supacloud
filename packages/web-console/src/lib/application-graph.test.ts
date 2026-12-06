import { expect, test } from "bun:test";
import type { DevelopmentContext } from "./application-development";
import { buildApplicationArchitectureGraph, exportArchitectureMermaid } from "./application-graph";

const sampleContext: DevelopmentContext = {
  schema: "supacloud.application-development.v1",
  source: "current-graph",
  deploymentVerified: false,
  modules: [
    {
      name: "OrdersModule",
      className: "OrdersModule",
      file: "src/orders/orders.module.ts",
      providers: ["OrdersRepo"],
      controllers: ["OrdersController"],
      commands: ["orders.create"],
      jobs: ["orders.notify"],
      queries: [],
      resources: ["primaryDb"],
    },
  ],
  routes: [
    {
      module: "OrdersModule",
      method: "POST",
      path: "/orders",
      controller: "OrdersController",
      handler: "create",
      command: "orders.create",
      idempotency: "required",
      aspects: ["otelAspect"],
    },
  ],
  commands: [
    {
      module: "OrdersModule",
      name: "orders.create",
      permission: "orders:write",
      transaction: "required",
      idempotency: "required",
      resources: [{ resource: "primaryDb", operations: ["write"] }],
    },
  ],
  jobs: [
    {
      module: "OrdersModule",
      name: "orders.notify",
      mode: "task",
      resources: [{ resource: "mailQueue", operations: ["publish"] }],
    },
  ],
  resources: [
    { name: "primaryDb", kind: "database" },
    { name: "mailQueue", kind: "queue" },
  ],
  resourceUses: [],
  executionPlans: [
    {
      module: "OrdersModule",
      kind: "route",
      name: "POST /orders",
      command: "orders.create",
      stages: [
        "route.aspect[0]:otelAspect",
        "commandExecutor",
        "authorize",
        "idempotency",
        "transaction",
        "handler",
        "audit",
      ],
    },
  ],
  diagnostics: [],
  omitted: {
    modules: 0, providers: 0, routes: 0, commands: 0, jobs: 0,
    resources: 0, resourceUses: 0, plans: 0, diagnostics: 0,
  },
  limits: {
    outputBytes: 65_536,
    modules: 64, providers: 128, routes: 256, commands: 128, jobs: 128,
    resources: 64, resourceUses: 128, plans: 128, diagnostics: 64,
  },
};

test("buildApplicationArchitectureGraph computes layered topology, edges, and static pipeline stages", () => {
  const model = buildApplicationArchitectureGraph(sampleContext);
  expect(model.nodes).toHaveLength(6);
  const routeNode = model.nodes.find((n) => n.kind === "route");
  expect(routeNode?.stages.map((s) => s.kind)).toEqual([
    "aspect", "command", "command", "command", "command", "command", "command",
  ]);
  expect(model.edges.some((e) => e.from === "route:POST:/orders" && e.to === "command:OrdersModule.orders.create")).toBe(true);
  expect(model.edges.some((e) => e.from === "command:OrdersModule.orders.create" && e.to === "resource:primaryDb")).toBe(true);

  const mermaid = exportArchitectureMermaid(sampleContext);
  expect(mermaid).toContain("flowchart LR");
  expect(mermaid).toContain("POST /orders");
});
