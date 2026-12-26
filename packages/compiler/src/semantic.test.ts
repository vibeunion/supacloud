import { describe, expect, test } from "bun:test";
import {
  computeContractStageSignature,
  createSemanticLens,
  createSemanticSnapshot,
  diagnoseSemanticConflicts,
  diffSemanticSnapshots,
  parseSemanticSnapshot,
} from "./semantic";
import type { ApplicationGraph } from "./types";

const graph = (overrides: Partial<ApplicationGraph> = {}): ApplicationGraph => ({
  externalTokens: [],
  modules: [{
    name: "orders", className: "OrdersModule", file: "orders.module.ts", line: 7,
    imports: [], providers: [], controllers: [{
      className: "OrdersController", path: "/orders", scope: "request", deps: [], file: "orders.controller.ts", importPath: "./orders.controller",
      routes: [{ method: "POST", path: "/:id/approve", handler: "approve", permission: "orders.approve", command: "Approve",
        contract: { body: "domain", response: "native-json" }, schemaKinds: { body: "declared", response: "declared" },
        effect: { required: true, retry: "none", errors: [{ tag: "denied", status: 403, code: "DENIED" }] } }],
    }],
    commands: [{ name: "orders.approve", className: "Approve", permission: "orders.approve", transaction: "required", idempotency: "required" }],
    jobs: [], queries: [], exports: [],
  }],
  ...overrides,
});

describe("semantic identity", () => {
  test("keeps source and semantic hashes separate and ignores source locations", () => {
    const first = createSemanticSnapshot(graph(), { sourceHashes: { "orders.module.ts": "a" } });
    const moved = createSemanticSnapshot({ ...graph(), modules: [{ ...graph().modules[0]!, line: 99 }] }, { sourceHashes: { "orders.module.ts": "a" } });
    expect(first.sourceHash).toBe(moved.sourceHash);
    expect(first.semanticHash).toBe(moved.semanticHash);
    expect(first.nodes.find(node => node.id === "module:orders")?.sourceHash).toBe("a");
  });

  test("classifies governance changes as semantic breaking changes", () => {
    const before = createSemanticSnapshot(graph());
    const after = createSemanticSnapshot({ ...graph(), modules: [{ ...graph().modules[0]!, commands: [{ ...graph().modules[0]!.commands[0]!, idempotency: "none" }] }] });
    const diff = diffSemanticSnapshots(before, after);
    expect(diff.changes.some(change => change.category === "command" && change.risk === "breaking" && change.reasons.includes("idempotency"))).toBe(true);
    expect(diff.requiresRegeneration).toBe(true);
  });

  test("detects permission and effect conflicts before generation", () => {
    const conflicted = graph({ modules: [{ ...graph().modules[0]!, controllers: [{ ...graph().modules[0]!.controllers[0]!, routes: [{
      ...graph().modules[0]!.controllers[0]!.routes[0]!, permission: "orders.read",
      effect: { required: true, retry: "explicit", maxAttempts: 1, errors: [{ tag: "unknown", status: 500, code: "UNKNOWN", retryable: true, outcomeUnknown: true }] },
    }] }] }] });
    const conflicts = diagnoseSemanticConflicts(conflicted);
    expect(conflicts.map(conflict => conflict.code)).toEqual(expect.arrayContaining(["command-policy-conflict", "effect-policy-conflict"]));
  });

  test("detects incompatible migration fingerprints", () => {
    const base = createSemanticSnapshot(graph(), { delivery: { migrations: [{ version: "1", name: "orders", executor: "project-migration", sha256: "a" }] } });
    const current = createSemanticSnapshot(graph(), { delivery: { migrations: [{ version: "1", name: "orders", executor: "project-migration", sha256: "b" }] } });
    const diff = diffSemanticSnapshots(base, current);
    expect(diff.changes.some(change => change.category === "migration")).toBe(true);
    expect(diff.conflicts.some(conflict => conflict.code === "migration-fingerprint-conflict")).toBe(true);
    expect(current.migrations?.[0]?.hash).not.toBe(base.migrations?.[0]?.hash);
  });

  test("lens scopes nodes without creating a second source of truth", () => {
    const lens = createSemanticLens(graph(), "orders");
    expect(lens.readOnly).toBe(true);
    expect(lens.nodes.every(node => node.module === "orders" || node.kind === "permission")).toBe(true);
    expect(lens.snapshot.schema).toBe("supacloud.semantic.v1");
  });

  test("ignores declaration order in unordered collections", () => {
    const base = graph();
    const module = base.modules[0]!;
    const route = module.controllers[0]!.routes[0]!;
    const errors = [
      { tag: "conflict", status: 409, code: "CONFLICT" },
      { tag: "unavailable", status: 503, code: "UNAVAILABLE" },
    ];
    const withErrors = (entries: typeof errors) => createSemanticSnapshot({ ...base, modules: [{ ...module,
      controllers: [{ ...module.controllers[0]!, routes: [{ ...route, effect: { required: true, retry: "none", errors: entries } }] }] }] });
    expect(withErrors(errors).semanticHash).toBe(withErrors([...errors].reverse()).semanticHash);

    const command = module.commands[0]!;
    const uses = [
      { resource: "db", operations: ["write" as const] },
      { resource: "queue", operations: ["publish" as const] },
    ];
    const withUses = (entries: typeof uses) => createSemanticSnapshot({ ...base, modules: [{ ...module,
      commands: [{ ...command, uses: entries }] }] });
    expect(withUses(uses).semanticHash).toBe(withUses([...uses].reverse()).semanticHash);
  });

  test("migration identity follows the ledger entry, not input position", () => {
    const base = graph();
    const first = { executor: "project-migration", version: "1", name: "orders", path: "migrations/1.sql", sha256: "a" };
    const second = { executor: "project-migration", version: "2", name: "refunds", path: "migrations/2.sql", sha256: "b" };
    const forward = createSemanticSnapshot(base, { delivery: { migrations: [first, second] } });
    const reversed = createSemanticSnapshot(base, { delivery: { migrations: [second, first] } });
    expect(forward.semanticHash).toBe(reversed.semanticHash);
    expect(forward.migrations?.map(item => item.id).sort()).toEqual(reversed.migrations?.map(item => item.id).sort());
  });

  test("routes Effect conflicts through the compiler validator", () => {
    const base = graph();
    const module = base.modules[0]!;
    const route = module.controllers[0]!.routes[0]!;
    const withEffect = (effect: NonNullable<typeof route.effect>) => diagnoseSemanticConflicts({ ...base, modules: [{ ...module,
      controllers: [{ ...module.controllers[0]!, routes: [{ ...route, effect }] }] }] });
    // The compiler accepts one bounded attempt; the lens must not invent a stricter rule.
    expect(withEffect({ required: true, retry: "explicit", maxAttempts: 1,
      errors: [{ tag: "unavailable", status: 503, code: "UNAVAILABLE", retryable: true }] })).toEqual([]);
    expect(withEffect({ required: true, retry: "explicit", maxAttempts: 2,
      errors: [{ tag: "unknown", status: 503, code: "UNKNOWN", retryable: true, outcomeUnknown: true }] })
      .map(conflict => conflict.code)).toContain("effect-policy-conflict");
  });

  test("diagnoses command and route conflicts from a persisted snapshot", () => {
    const base = graph();
    const module = base.modules[0]!;
    const controller = module.controllers[0]!;
    const route = controller.routes[0]!;
    const snapshot = createSemanticSnapshot({ ...base, modules: [
      { ...module, controllers: [{ ...controller, routes: [{ ...route, permission: "orders.read" }, { ...route, handler: "approveAgain" }] }] },
      { ...module, name: "refunds", className: "RefundsModule", file: "refunds.module.ts", commands: [],
        controllers: [{ ...controller, className: "RefundsController", routes: [{ ...route, permission: "orders.read" }] }] },
    ] });
    const codes = diagnoseSemanticConflicts(snapshot).map(conflict => conflict.code);
    expect(codes).toContain("route-contract-conflict");
    expect(codes).toContain("command-policy-conflict");
    expect(diffSemanticSnapshots(snapshot, snapshot).ok).toBe(false);
  });

  test("compact lens output omits graph values unless detail is requested", () => {
    const compact = createSemanticLens(graph(), "orders");
    expect(compact.nodes.every(node => node.value === undefined)).toBe(true);
    expect(compact.snapshot.nodes.every(node => node.value === undefined)).toBe(true);
    const detailed = createSemanticLens(graph(), "orders", { detail: true });
    expect(detailed.nodes.some(node => node.value !== undefined)).toBe(true);
    expect(detailed.nodes.map(node => node.id)).toEqual(compact.nodes.map(node => node.id));
  });

  test("rejects snapshots from another policy or with invalid nodes", () => {
    const snapshot = createSemanticSnapshot(graph());
    const parsed = parseSemanticSnapshot(JSON.parse(JSON.stringify(snapshot)) as unknown);
    expect(parsed.semanticHash).toBe(snapshot.semanticHash);
    expect(parsed.nodes).toHaveLength(snapshot.nodes.length);
    expect(() => parseSemanticSnapshot({ ...snapshot, policyVersion: "semantic-governance-v0" })).toThrow(/Unsupported/);
    expect(() => parseSemanticSnapshot({ ...snapshot, nodes: [{ ...snapshot.nodes[0]!, kind: "unknown" }] })).toThrow(/nodes/);
    // A persisted `lens` document wraps the snapshot; the diff accepts both forms.
    expect(parseSemanticSnapshot({ schema: "supacloud.semantic-lens.v1", snapshot }).semanticHash).toBe(snapshot.semanticHash);
  });

  test("tracks in-place routeSchemas structural edits on contract nodes while preserving bare graph compatibility", () => {
    const baseMod = graph().modules[0]!;
    const baseCtrl = baseMod.controllers[0]!;
    const baseRoute = baseCtrl.routes[0]!;

    const bareGraph = graph({
      modules: [{
        ...baseMod,
        controllers: [{
          ...baseCtrl,
          schemaImports: { ApproveResponse: "./contracts" },
          routes: [{ ...baseRoute, responses: { "200": "ApproveResponse" } }],
        }],
      }],
    });
    const bareSnapshot = createSemanticSnapshot(bareGraph);
    const bareContractNode = bareSnapshot.nodes.find(n => n.kind === "contract");
    expect(bareContractNode?.value).not.toHaveProperty("schemaDigests");

    const v1Graph: ApplicationGraph = {
      ...bareGraph,
      routeSchemas: {
        "contracts:ApproveResponse": {
          type: "object",
          properties: { ok: { type: "boolean" } },
          required: ["ok"],
        },
      },
    };
    const v2Graph: ApplicationGraph = {
      ...bareGraph,
      routeSchemas: {
        "contracts:ApproveResponse": {
          type: "object",
          properties: { ok: { type: "boolean" }, receiptId: { type: "string" } },
          required: ["ok", "receiptId"],
        },
      },
    };

    const snap1 = createSemanticSnapshot(v1Graph);
    const snap2 = createSemanticSnapshot(v2Graph);
    expect(snap1.semanticHash).not.toBe(snap2.semanticHash);
    expect(computeContractStageSignature(v1Graph)).not.toBe(computeContractStageSignature(v2Graph));

    const diff = diffSemanticSnapshots(snap1, snap2);
    expect(diff.requiresRegeneration).toBe(true);
    const contractChange = diff.changes.find(c => c.category === "contract");
    expect(contractChange).toBeDefined();
    expect(contractChange?.risk).toBe("breaking");
    expect(contractChange?.reasons).toContain("schemaDigests.responses.200");
  });

  test("tracks job schemaDigests and keeps computeContractStageSignature invariant under DI wiring changes", () => {
    const baseMod = graph().modules[0]!;
    const jobBase: ApplicationGraph = graph({
      modules: [{
        ...baseMod,
        providers: [{
          token: "OrderService",
          tokenKind: "class",
          kind: "class",
          useClass: "OrderService",
          scope: "application",
          deps: [],
          exported: false,
          file: "order.service.ts",
          line: 1,
        }],
        jobs: [{
          name: "orders.sync",
          className: "SyncOrdersJob",
          serviceKey: "syncOrdersJob",
          scope: "job",
          input: "SyncInput",
          schemaKinds: { input: "declared" },
          schemaImports: { SyncInput: "./job-contracts" },
        }],
      }],
      routeSchemas: {
        "job-contracts:SyncInput": {
          type: "object",
          properties: { batchSize: { type: "integer" } },
        },
      },
    });

    const jobSchemaEdited: ApplicationGraph = {
      ...jobBase,
      routeSchemas: {
        "job-contracts:SyncInput": {
          type: "object",
          properties: { batchSize: { type: "integer" }, dryRun: { type: "boolean" } },
        },
      },
    };
    const jobSnap1 = createSemanticSnapshot(jobBase);
    const jobSnap2 = createSemanticSnapshot(jobSchemaEdited);
    expect(jobSnap1.semanticHash).not.toBe(jobSnap2.semanticHash);
    expect(computeContractStageSignature(jobBase)).not.toBe(computeContractStageSignature(jobSchemaEdited));
    const jobDiff = diffSemanticSnapshots(jobSnap1, jobSnap2);
    expect(jobDiff.changes.some(c => c.category === "job" && c.risk === "breaking" && c.reasons.includes("schemaDigests.input"))).toBe(true);

    // Mutate only internal DI provider & controller constructor dependencies
    const diEdited: ApplicationGraph = {
      ...jobBase,
      modules: [{
        ...jobBase.modules[0]!,
        providers: [
          ...jobBase.modules[0]!.providers,
          {
            token: "AuditHelper",
            tokenKind: "class",
            kind: "class",
            useClass: "AuditHelper",
            scope: "application",
            deps: ["OrderService"],
            exported: false,
            file: "audit.helper.ts",
            line: 5,
          },
        ],
        controllers: [{
          ...jobBase.modules[0]!.controllers[0]!,
          deps: ["OrderService", "AuditHelper"],
        }],
      }],
    };
    expect(computeContractStageSignature(jobBase)).toBe(computeContractStageSignature(diEdited));
    expect(createSemanticSnapshot(jobBase).semanticHash).not.toBe(createSemanticSnapshot(diEdited).semanticHash);
  });

  test("preserves woven aspect execution order in semantic hashes", () => {
    const base = graph();
    const mod = base.modules[0]!;
    const ctrl = mod.controllers[0]!;
    const route = ctrl.routes[0]!;
    const orderedA: ApplicationGraph = {
      ...base,
      modules: [{
        ...mod,
        controllers: [{
          ...ctrl,
          routes: [{
            ...route,
            aspects: [
              { name: "outerAspect", expression: "outerAspect" },
              { name: "innerAspect", expression: "innerAspect" },
            ],
          }],
        }],
      }],
    };
    const orderedB: ApplicationGraph = {
      ...base,
      modules: [{
        ...mod,
        controllers: [{
          ...ctrl,
          routes: [{
            ...route,
            aspects: [
              { name: "innerAspect", expression: "innerAspect" },
              { name: "outerAspect", expression: "outerAspect" },
            ],
          }],
        }],
      }],
    };
    const snapA = createSemanticSnapshot(orderedA);
    const snapB = createSemanticSnapshot(orderedB);
    expect(snapA.semanticHash).not.toBe(snapB.semanticHash);
    const diff = diffSemanticSnapshots(snapA, snapB);
    expect(diff.changes.some((c) => c.category === "route" && c.reasons.includes("aspects"))).toBe(true);
  });
});
