import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  renderGovernedAgentOrchestratorModule,
  validateAgentOrchestrationScript,
} from "./agent-surface";
import {
  computeTypeScriptTokenDiff,
  formatAspectAdeReviewMarkdown,
  renderAspectDiffPreview,
  renderAspectPipelineMermaid,
} from "./aspect-diff";
import { createIncrementalCompiler } from "./incremental";
import { SupaCloudLanguageServer } from "./lsp";
import { searchProjectSyntaxPattern, searchSyntaxPatternInSource } from "./syntax-pattern-search";
import { scanGeneratedArtifacts } from "./type-safety";
import type { ApplicationGraph } from "./types";

function makeSampleGraph(): ApplicationGraph {
  return {
    externalTokens: [],
    modules: [
      {
        name: "orders",
        className: "OrdersModule",
        file: "src/orders/orders.module.ts",
        line: 1,
        imports: [],
        exports: [],
        providers: [],
        queries: [],
        controllers: [
          {
            className: "OrdersController",
            file: "src/orders/orders.controller.ts",
            importPath: "./orders.controller",
            path: "/orders",
            scope: "application",
            deps: [],
            routes: [
              {
                method: "GET",
                path: "/list",
                handler: "list",
                auth: "authenticated",
                permission: "orders:read",
                aspects: [
                  {
                    name: "readCacheAspect",
                    expression: "readCacheAspect",
                    importPath: "./src/aspects",
                    binding: "policy",
                    declaredBy: "fabrics",
                    policyId: "read-cache",
                    role: "read-cache",
                    effectKind: "guard",
                  },
                ],
              },
              {
                method: "POST",
                path: "/:id/approve",
                handler: "approve",
                auth: "permission",
                permission: "orders:approve",
                command: "orders.approve",
                idempotency: "required",
              },
            ],
          },
        ],
        commands: [
          {
            name: "orders.approve",
            className: "ApproveOrderCommand",
            file: "src/orders/approve.command.ts",
            permission: "orders:approve",
            idempotency: "required",
            transaction: "required",
            audit: "orders.approved",
          },
        ],
      },
    ],
  };
}

describe("ADE semantic review, syntax search, incremental telemetry & governed agent toolbox", () => {
  test("computeTypeScriptTokenDiff ignores pure formatting/comments and catches semantic edits", () => {
    const before = `const x = compute(a, b); // old comment`;
    const reformatted = `
      const x = compute(
        a,
        b
      ); /* block comment */
    `;
    const diffFormatting = computeTypeScriptTokenDiff(before, reformatted);
    expect(diffFormatting.formattingOnly).toBe(true);
    expect(diffFormatting.addedTokens).toBe(0);
    expect(diffFormatting.removedTokens).toBe(0);

    const diffTrailingComma = computeTypeScriptTokenDiff("call(a, b)", "call(a, b, c)");
    expect(diffTrailingComma.formattingOnly).toBe(false);
    expect(diffTrailingComma.addedTokens).toBe(2);
    expect(diffTrailingComma.compactDiff).toContain("{+, c+}");
  });

  test("renderAspectDiffPreview produces structural changes, quoted Mermaid flowchart, and ADE Markdown", () => {
    const graph = makeSampleGraph();
    const report = renderAspectDiffPreview(graph);
    const listEntry = report.entries.find((e) => e.operation === "GET /orders/list")!;
    expect(listEntry.structuralChanges).toHaveLength(1);
    expect(listEntry.structuralChanges[0]?.changeKind).toBe("woven-implicit");
    expect(listEntry.mermaidDiagram).toStartWith("flowchart LR");
    expect(listEntry.mermaidDiagram).toContain(`caller["Caller -> route: GET /orders/list"]`);
    expect(listEntry.mermaidDiagram).toContain(`s0["read-cache: readCacheAspect [fabrics]"]`);

    const customMermaid = renderAspectPipelineMermaid({
      kind: "route",
      operation: `POST /orders/:id ("quoted")`,
      module: "orders",
      executionMode: "monomorphic-unrolled",
      structuralChanges: listEntry.structuralChanges,
    });
    expect(customMermaid).toContain(`'quoted'`);

    const md = formatAspectAdeReviewMarkdown(report);
    expect(md).toContain("```mermaid");
    expect(md).toContain("Compact Token Diff");
  });

  test("searchSyntaxPatternInSource and searchProjectSyntaxPattern match across line wraps with $(name) bindings", async () => {
    const source = `
      export class TestSuite {
        run() {
          expectValue(
            user.name,
            true,
          );
          expectValue(other, false);
        }
      }
    `;
    const matches = await searchSyntaxPatternInSource("suite.test.ts", source, "expectValue($(actual:arg), true)");
    expect(matches).toHaveLength(1);
    expect(matches[0]?.bindings["actual"]).toBe("user.name");
    expect(matches[0]?.enclosingClass).toBe("TestSuite");
    expect(matches[0]?.enclosingFunction).toBe("run");

    const dir = await mkdtemp(join(tmpdir(), "sc-syntax-search-"));
    try {
      await writeFile(join(dir, "a.ts"), source, "utf8");
      const found = await searchProjectSyntaxPattern(dir, "expectValue($(actual), true)");
      expect(found).toHaveLength(1);
      expect(found[0]?.file).toBe("a.ts");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("LSP previewAspectDiff returns adeMarkdown and previewAspectAde returns Markdown", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sc-lsp-ade-"));
    try {
      const srcDir = join(dir, "src");
      await mkdir(srcDir, { recursive: true });
      const ctrlFile = join(srcDir, "orders.controller.ts");
      await writeFile(
        ctrlFile,
        `import { Command, Controller, Module, Post } from "@supacloud/app/core";
@Command({ name: "orders.create", idempotency: "required", transaction: "required" })
export class CreateOrderCommand { execute() { return { ok: true }; } }
@Controller("/orders")
export class OrdersController {
  @Post("/", { command: CreateOrderCommand })
  create() { return { ok: true }; }
}
@Module({ name: "orders", controllers: [OrdersController], commands: [CreateOrderCommand] })
export class OrdersModule {}
`,
        "utf8",
      );
      const server = new SupaCloudLanguageServer({ rootDir: srcDir });
      const uri = pathToFileURL(ctrlFile).href;
      const lensesRes = await server.handleMessage({
        id: 1,
        method: "textDocument/codeLens",
        params: { textDocument: { uri } },
      });
      const lenses = lensesRes?.result as Array<{ command: { command: string } }>;
      expect(lenses.some((l) => l.command.command === "supacloud.previewAspectDiff")).toBe(true);

      const diffRes = await server.handleMessage({
        id: 2,
        method: "workspace/executeCommand",
        params: { command: "supacloud.previewAspectDiff", arguments: [{ subject: "orders", uri }] },
      });
      const diffPayload = diffRes?.result as { adeMarkdown?: string; diff?: string };
      expect(diffPayload.adeMarkdown).toContain("```mermaid");

      const adeRes = await server.handleMessage({
        id: 3,
        method: "workspace/executeCommand",
        params: { command: "supacloud.previewAspectAde", arguments: [{ subject: "orders", uri }] },
      });
      const adePayload = adeRes?.result as { markdown?: string };
      expect(adePayload.markdown).toContain("# ADE Semantic Aspect Review");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("renderGovernedAgentOrchestratorModule generates zero-safety-issue toolbox enforcing permissions, confirmation, idempotency, and AbortSignal", async () => {
    const graph = makeSampleGraph();
    const artifact = renderGovernedAgentOrchestratorModule(graph, {
      allowedPermissions: ["orders:read", "orders:approve"],
    });
    expect(artifact.allowedTools).toEqual(["orders_orders_approve", "orders_orders_list"]);
    expect(artifact.confirmationRequiredTools).toEqual(["orders_orders_approve"]);

    const safety = await scanGeneratedArtifacts({ "agent-toolbox.ts": artifact.code }, true);
    expect(safety).toEqual([]);

    const dir = await mkdtemp(join(tmpdir(), "sc-agent-toolbox-"));
    try {
      const modPath = join(dir, "agent-toolbox.ts");
      await writeFile(modPath, artifact.code, "utf8");
      const mod = (await import(pathToFileURL(modPath).href)) as {
        createGovernedAgentToolbox: (
          transport: (req: Record<string, unknown>) => Promise<unknown>,
          policy?: { confirmedTools?: ReadonlySet<string>; signal?: AbortSignal },
        ) => Record<string, (input?: Record<string, unknown>, callPolicy?: { confirmedTools?: ReadonlySet<string>; signal?: AbortSignal }) => Promise<unknown>>;
      };

      const called: Array<Record<string, unknown>> = [];
      const toolbox = mod.createGovernedAgentToolbox(async (req) => {
        called.push(req);
        return { ok: true };
      });

      await toolbox["orders_orders_list"]!({});
      expect(called).toHaveLength(1);

      await expect(toolbox["orders_orders_approve"]!({ idempotencyKey: "k1" })).rejects.toMatchObject({
        code: "AGENT_CONFIRMATION_REQUIRED",
      });
      await expect(
        toolbox["orders_orders_approve"]!({}, { confirmedTools: new Set(["orders_orders_approve"]) }),
      ).rejects.toMatchObject({ code: "AGENT_IDEMPOTENCY_KEY_REQUIRED" });

      const aborted = new AbortController();
      aborted.abort(new DOMException("Cancelled", "AbortError"));
      await expect(toolbox["orders_orders_list"]!({}, { signal: aborted.signal })).rejects.toThrow();

      await toolbox["orders_orders_approve"]!(
        { idempotencyKey: "idem-1" },
        { confirmedTools: new Set(["orders_orders_approve"]) },
      );
      expect(called).toHaveLength(2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("validateAgentOrchestrationScript blocks eval, host IO, db drivers, and unauthorized tools", async () => {
    const graph = makeSampleGraph();
    const { manifest } = renderGovernedAgentOrchestratorModule(graph, {
      allowedPermissions: ["orders:read"],
    });
    const badScript = `
      import { readFile } from "node:fs";
      import { client } from "@supacloud/db";
      eval("1+1");
      const fn = new Function("return 1");
      const dyn = import("./other.ts");
      Bun.spawn(["ls"]);
      const env = process.env;
      await toolbox.orders_orders_approve({ idempotencyKey: "x" });
      await toolbox.orders_orders_list({});
    `;
    const res = await validateAgentOrchestrationScript(badScript, manifest);
    expect(res.ok).toBe(false);
    const codes = new Set(res.violations.map((v) => v.code));
    expect(codes.has("FORBIDDEN_NODE_IMPORT")).toBe(true);
    expect(codes.has("FORBIDDEN_DB_IMPORT")).toBe(true);
    expect(codes.has("FORBIDDEN_EVAL")).toBe(true);
    expect(codes.has("FORBIDDEN_FUNCTION_CONSTRUCTOR")).toBe(true);
    expect(codes.has("FORBIDDEN_DYNAMIC_IMPORT")).toBe(true);
    expect(codes.has("FORBIDDEN_BUN_IO")).toBe(true);
    expect(codes.has("FORBIDDEN_PROCESS_GLOBAL")).toBe(true);
    expect(codes.has("UNKNOWN_OR_UNAUTHORIZED_TOOL")).toBe(true);
    expect(res.referencedTools).toEqual(["orders_orders_list"]);
  });

  test("createIncrementalCompiler populates timingsMs and moduleCacheHitRatio", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sc-inc-stats-"));
    try {
      const srcDir = join(dir, "src");
      await mkdir(srcDir, { recursive: true });
      await writeFile(
        join(srcDir, "app.module.ts"),
        `export class AppService {}\nexport const appModule = { name: "app", providers: [AppService] };\n`,
        "utf8",
      );
      const inc = createIncrementalCompiler();
      const first = await inc.compile({ rootDir: srcDir, outDir: join(dir, "generated"), strict: false });
      expect(first.stats.timingsMs).toBeDefined();
      expect(first.stats.timingsMs!.totalMs).toBeGreaterThanOrEqual(0);
      expect(typeof first.stats.moduleCacheHitRatio).toBe("number");

      const second = await inc.compile({ rootDir: srcDir, outDir: join(dir, "generated"), strict: false }, []);
      expect(second.stats.timingsMs).toBeDefined();
      expect(second.stats.moduleCacheHitRatio).toBeGreaterThanOrEqual(0);
      expect(second.stats.changedFiles).toEqual([]);
      expect(second.stats.cacheHit).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
