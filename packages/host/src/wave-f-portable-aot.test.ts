import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  COMPILER_CODEGEN_TEMPLATE_EPOCH,
  SPLINTER_DIAGNOSTIC_CODES,
  compileProject,
  computeCompilerEnvDigest,
  createDependencyGraphCache,
  ensureCompilerEnvCache,
  lintRlsIndexes,
  lintSplinterRules,
  verifySelfContainedZeroEvalBundle,
} from "@supacloud/compiler";
import { createApplication as createElysiaApplication } from "../../elysia/src/index";
import {
  createApplication as createHostApplication,
  createBunNativeRouter,
  type BunServerTimeoutLike,
} from "./index";

const LOCAL_ORIGIN = ["http", "://", "127.0.0.1"].join("");
function linkProjectDependencies(projectDir: string): void {
  const dependencies = resolve(import.meta.dir, "../node_modules");
  const nodeModules = join(projectDir, "node_modules");
  mkdirSync(join(nodeModules, "@supacloud"), { recursive: true });
  for (const name of readdirSync(dependencies)) {
    if (name === "@supacloud") continue;
    symlinkSync(join(dependencies, name), join(nodeModules, name), "dir");
  }
  for (const name of readdirSync(join(dependencies, "@supacloud"))) {
    if (name === "host") continue;
    symlinkSync(join(dependencies, "@supacloud", name), join(nodeModules, "@supacloud", name), "dir");
  }
  symlinkSync(resolve(import.meta.dir, ".."), join(nodeModules, "@supacloud", "host"), "dir");
}

describe("Wave F Portable AOT Architecture Suite (F.1 - F.5)", () => {
  test("Wave F.1 & F.3 & F.4: Typed Single/Discriminated SSE + NDJSON AOT, Dual-Host Parity, Standalone Client, WebMCP & 405 Allow", async () => {
    const tmpBase = process.env["TMPDIR"] || "/tmp";
    const projectDir = mkdtempSync(join(tmpBase, "sc-wave-f-e2e-"));
    const srcDir = join(projectDir, "src");
    const outDir = join(projectDir, "generated");
    const standaloneOutDir = join(projectDir, "generated-standalone");

    try {
      mkdirSync(srcDir, { recursive: true });
      linkProjectDependencies(projectDir);

      writeFileSync(
        join(srcDir, "contracts.ts"),
        `import { Type } from "typebox";

export const StreamQuery = Type.Object({
  tags: Type.Optional(Type.Array(Type.String())),
  failMidStream: Type.Optional(Type.String()),
  denyPreFlight: Type.Optional(Type.String()),
});

export const StreamHeadersSchema = Type.Object({
  "last-event-id": Type.Optional(Type.String()),
});

export const MetricTickSchema = Type.Object({
  seq: Type.Number(),
  value: Type.String(),
});

export const JobProgressSchema = Type.Object({
  percent: Type.Number(),
  step: Type.String(),
});

export const JobDoneSchema = Type.Object({
  jobId: Type.String(),
  totalItems: Type.Number(),
});

export const LogRowSchema = Type.Object({
  line: Type.Number(),
  msg: Type.String(),
  tags: Type.Array(Type.String()),
});

export const OrderParamsSchema = Type.Object({
  orderId: Type.String(),
});

export const CreateOrderBody = Type.Object({
  sku: Type.String(),
  qty: Type.Number(),
});

export const OrderResultSchema = Type.Object({
  orderId: Type.String(),
  sku: Type.String(),
  qty: Type.Number(),
});

export const DeniedResponseSchema = Type.Object({
  ok: Type.Boolean(),
  reason: Type.String(),
});
`,
      );

      writeFileSync(
        join(srcDir, "stream.module.ts"),
        `import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  Injectable,
  Module,
  Param,
  Post,
  Query,
  sseEvent,
} from "@supacloud/app";
import { ApplicationError } from "@supacloud/host";
import {
  CreateOrderBody,
  DeniedResponseSchema,
  JobDoneSchema,
  JobProgressSchema,
  LogRowSchema,
  MetricTickSchema,
  OrderParamsSchema,
  OrderResultSchema,
  StreamHeadersSchema,
  StreamQuery,
} from "./contracts";

export const destroyedScopeIds: string[] = [];
let nextScopeNum = 0;

function pause(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

@Injectable({ scope: "request" })
export class RequestLease {
  readonly id = "lease-" + String(++nextScopeNum);
  onDestroy(): void {
    destroyedScopeIds.push(this.id);
  }
}

@Controller("/streams")
@Injectable({ scope: "request" })
export class StreamController {
  constructor(private readonly lease: RequestLease) {}

  @Get("/ticks", {
    query: StreamQuery,
    headers: StreamHeadersSchema,
    sse: MetricTickSchema,
    responses: { 403: DeniedResponseSchema },
  })
  ticks(@Query() query: { tags?: string[]; failMidStream?: string; denyPreFlight?: string }, @Headers() hdrs?: Record<string, string>) {
    if (query.denyPreFlight === "yes") {
      return Response.json({ ok: false, reason: "PREFLIGHT_DENIED" }, { status: 403 });
    }
    const lastId = hdrs?.["last-event-id"];
    const resumeFrom = lastId ? Number(lastId) : 0;
    const leaseId = this.lease.id;
    async function* gen() {
      for (let i = resumeFrom + 1; i <= resumeFrom + 3; i += 1) {
        if (query.failMidStream === "public" && i === resumeFrom + 2) {
          throw new ApplicationError("Quota exceeded mid-stream", { status: 429, code: "QUOTA_EXCEEDED" });
        }
        if (query.failMidStream === "secret" && i === resumeFrom + 2) {
          throw new Error("internal-db-secret-password-leaked");
        }
        yield sseEvent("message", {
          seq: i,
          value: leaseId + ":" + (query.tags ?? []).join(","),
          internalSecretColumn: "MUST_BE_STRIPPED_BY_AOT",
        } as unknown as { seq: number; value: string }, { id: String(i) });
        await pause(4);
      }
    }
    return gen();
  }

  @Get("/jobs/:orderId", {
    params: OrderParamsSchema,
    sse: {
      progress: JobProgressSchema,
      done: JobDoneSchema,
    },
  })
  async *jobEvents(@Param("orderId") orderId: string) {
    yield sseEvent("progress", {
      percent: 50,
      step: "analyzing",
      extraDbCol: "STRIP_ME",
    } as unknown as { percent: number; step: string }, { id: "ev-1", retry: 2500 });
    yield sseEvent("done", {
      jobId: orderId,
      totalItems: 42,
      leakedSecret: "STRIP_ME_TOO",
    } as unknown as { jobId: string; totalItems: number }, { id: "ev-2" });
  }

  @Get("/logs", {
    query: StreamQuery,
    ndjson: LogRowSchema,
  })
  async *logs(@Query() query: { tags?: string[] }) {
    const tags = query.tags ?? [];
    for (let i = 1; i <= 3; i += 1) {
      yield {
        line: i,
        msg: "row-" + String(i),
        tags,
        hiddenAuditField: "STRIP_NDJSON_FIELD",
      } as unknown as { line: number; msg: string; tags: string[] };
      await pause(2);
    }
  }

  @Get("/orders/:orderId", {
    params: OrderParamsSchema,
    query: StreamQuery,
    responses: { 200: OrderResultSchema },
    title: "Read order summary",
    data: { webmcp: { description: "Fetch an order by ID" } },
    permission: "orders:read",
  })
  getOrder(@Param("orderId") orderId: string, @Query() query: { tags?: string[] }) {
    return {
      orderId,
      sku: (query.tags ?? ["default"]).join("+"),
      qty: 1,
    };
  }

  @Post("/orders/:orderId", {
    params: OrderParamsSchema,
    body: CreateOrderBody,
    responses: { 200: OrderResultSchema },
    idempotency: "required",
    permission: "orders:write",
    data: { webmcp: { name: "submit_order" } },
  })
  createOrder(@Param("orderId") orderId: string, @Body() body: { sku: string; qty: number }) {
    return {
      orderId,
      sku: body.sku,
      qty: body.qty,
    };
  }

  @Delete("/orders/:orderId", {
    params: OrderParamsSchema,
    responses: { 200: OrderResultSchema },
    permission: "orders:delete",
    data: { webmcp: true },
  })
  deleteOrder(@Param("orderId") orderId: string) {
    return {
      orderId,
      sku: "deleted",
      qty: 0,
    };
  }
}

@Module({
  name: "streams",
  providers: [RequestLease],
  controllers: [StreamController],
})
export class StreamModule {}
`,
      );

      const compiled = await compileProject({
        rootDir: srcDir,
        outDir,
        generateClient: true,
        generateWebMcp: true,
        generateOpenApi: true,
        effect: { requireRouteEffects: false },
      });
      expect(compiled.diagnostics.filter((d) => d.severity === "error")).toEqual([]);

      // Standalone client compilation (zero backend ../src or typebox imports)
      const standaloneCompiled = await compileProject({
        rootDir: srcDir,
        outDir: standaloneOutDir,
        generateClient: true,
        standaloneClientTypes: true,
        generateWebMcp: true,
        generateOpenApi: false,
        effect: { requireRouteEffects: false },
      });
      expect(standaloneCompiled.diagnostics.filter((d) => d.severity === "error")).toEqual([]);

      const standaloneClientSource = readFileSync(join(standaloneOutDir, "client.ts"), "utf8");
      expect(standaloneClientSource).not.toContain('from "typebox"');
      expect(standaloneClientSource).not.toContain("../src/");

      // Verify zero-eval bundle hygiene on self-contained Stage-1 bundle of generated application.ts
      const bundleRes = await Bun.build({
        entrypoints: [join(outDir, "application.ts")],
        target: "bun",
      });
      expect(bundleRes.success).toBe(true);
      const bundledJs = await bundleRes.outputs[0]!.text();
      const zeroEvalSummary = verifySelfContainedZeroEvalBundle(bundledJs, {
        label: "wave-f-bundle",
      });
      expect(zeroEvalSummary).toBeDefined();

      const appMod = await import(join(outDir, "application.ts"));
      const clientMod = await import(join(standaloneOutDir, "client.ts"));
      const webMcpMod = await import(join(outDir, "webmcp.ts"));
      const streamMod = await import(join(srcDir, "stream.module.ts"));

      // Repeated-key array buildRouteUrl + static HTTP query decoder round-trip
      const builtUrl = clientMod.buildRouteUrl("/streams/logs", undefined, {
        tags: ["alpha", "beta"],
      });
      expect(builtUrl).toBe("/streams/logs?tags=alpha&tags=beta");
      const logsRoute = appMod.createCompiledModules()[0]!.controllers[0]!.routes.find((r: { path: string }) => r.path === "/logs");
      expect(typeof logsRoute?.decoders?.query).toBe("function");
      expect(logsRoute.decoders.query(`${LOCAL_ORIGIN}${builtUrl}`)).toEqual({ tags: ["alpha", "beta"] });

      const timeoutCalls: number[] = [];
      const fakeServer: BunServerTimeoutLike = {
        timeout(_req, seconds) {
          timeoutCalls.push(seconds);
        },
      };

      const hostApp = createHostApplication({
        modules: appMod.createCompiledModules(),
        sseHeartbeatMs: 25,
      });
      await hostApp.initialize();

      // 405 Method Not Allowed + deterministic sorted Allow header
      const res405Static = await hostApp.fetch(new Request(`${LOCAL_ORIGIN}/streams/ticks`, { method: "PUT" }));
      expect(res405Static.status).toBe(405);
      expect(res405Static.headers.get("allow")).toBe("GET, HEAD");
      expect(await res405Static.json()).toEqual({
        ok: false,
        code: "METHOD_NOT_ALLOWED",
        message: "Method not allowed",
      });

      const res405Param = await hostApp.fetch(new Request(`${LOCAL_ORIGIN}/streams/orders/ord-9`, { method: "PATCH" }));
      expect(res405Param.status).toBe(405);
      expect(res405Param.headers.get("allow")).toBe("DELETE, GET, HEAD, POST");

      const res404Unknown = await hostApp.fetch(new Request(`${LOCAL_ORIGIN}/streams/does-not-exist`, { method: "POST" }));
      expect(res404Unknown.status).toBe(404);

      const standaloneRouter = createBunNativeRouter();
      standaloneRouter.get("/health", () => ({ ok: true }));
      standaloneRouter.post("/health", () => ({ ok: true }));
      const router405 = await standaloneRouter.fetch(new Request(`${LOCAL_ORIGIN}/health`, { method: "DELETE" }));
      expect(router405.status).toBe(405);
      expect(router405.headers.get("allow")).toBe("GET, HEAD, POST");

      // Verify server.timeout(request, 0) + SSE wire headers + `: connected` comment
      const rawTickRes = await hostApp.fetch(new Request(`${LOCAL_ORIGIN}/streams/ticks`), fakeServer);
      expect(timeoutCalls).toContain(0);
      expect(rawTickRes.headers.get("content-type")).toContain("text/event-stream");
      expect(rawTickRes.headers.get("cache-control")).toBe("no-cache");
      expect(rawTickRes.headers.get("connection")).toBe("keep-alive");
      expect(rawTickRes.headers.get("x-accel-buffering")).toBe("no");
      const rawTickText = await rawTickRes.text();
      expect(rawTickText.startsWith(": connected\n\n")).toBe(true);
      expect(rawTickText).not.toContain("MUST_BE_STRIPPED_BY_AOT");

      // Dual-host parity across @supacloud/host and @supacloud/elysia
      const elysiaApp = createElysiaApplication({
        modules: appMod.createCompiledModules(),
        sseHeartbeatMs: 25,
      });
      await elysiaApp.initialize();

      for (const [hostLabel, fetcher] of [
        ["bun-native", (input: RequestInfo | URL, init?: RequestInit) => Promise.resolve(hostApp.fetch(new Request(input, init), fakeServer))] as const,
        ["elysia", (input: RequestInfo | URL, init?: RequestInit) => Promise.resolve(elysiaApp.handle(new Request(input, init)))] as const,
      ]) {
        const client = clientMod.createApiClient({
          baseUrl: LOCAL_ORIGIN,
          fetch: fetcher,
        });

        const singleTicks: Array<{ seq: number; value: string }> = [];
        for await (const tick of client.stream.ticks({
          query: { tags: ["fast", "aot"] },
          lastEventId: "10",
        })) {
          singleTicks.push(tick);
        }
        expect(singleTicks.map((t) => t.seq), hostLabel).toEqual([11, 12, 13]);
        expect(singleTicks[0]!.value, hostLabel).toContain(":fast,aot");
        expect("internalSecretColumn" in (singleTicks[0] as Record<string, unknown>), hostLabel).toBe(false);

        const zeroArgTicks: unknown[] = [];
        for await (const tick of client.stream.ticks()) {
          zeroArgTicks.push(tick);
        }
        expect(zeroArgTicks.length, hostLabel).toBe(3);

        const jobPackets: Array<{ event: string; data: unknown; id?: string; retry?: number }> = [];
        for await (const ev of client.stream.jobEvents({ params: { orderId: "ORD-77" } })) {
          jobPackets.push(ev);
        }
        expect(jobPackets, hostLabel).toEqual([
          { event: "progress", id: "ev-1", retry: 2500, data: { percent: 50, step: "analyzing" } },
          { event: "done", id: "ev-2", data: { jobId: "ORD-77", totalItems: 42 } },
        ]);

        const ndjsonRows: Array<{ line: number; msg: string; tags: string[] }> = [];
        for await (const row of client.stream.logs({ query: { tags: ["k1", "k2"] } })) {
          ndjsonRows.push(row);
        }
        expect(ndjsonRows, hostLabel).toEqual([
          { line: 1, msg: "row-1", tags: ["k1", "k2"] },
          { line: 2, msg: "row-2", tags: ["k1", "k2"] },
          { line: 3, msg: "row-3", tags: ["k1", "k2"] },
        ]);

        let preFlightErr: unknown;
        try {
          for await (const _ of client.stream.ticks({ query: { denyPreFlight: "yes" } })) {
            // unreachable
          }
        } catch (err) {
          preFlightErr = err;
        }
        expect(preFlightErr).toBeInstanceOf(clientMod.ApiClientError);
        expect((preFlightErr as { status: number }).status, hostLabel).toBe(403);

        let publicMidErr: unknown;
        try {
          for await (const _ of client.stream.ticks({ query: { failMidStream: "public" } })) {
            // yields 1 frame then throws public error
          }
        } catch (err) {
          publicMidErr = err;
        }
        expect(publicMidErr).toBeInstanceOf(clientMod.ApiClientError);
        expect((publicMidErr as { status: number }).status, hostLabel).toBe(429);
        expect((publicMidErr as { message: string }).message, hostLabel).toBe("Quota exceeded mid-stream");

        let secretMidErr: unknown;
        try {
          for await (const _ of client.stream.ticks({ query: { failMidStream: "secret" } })) {
            // yields 1 frame then throws raw internal error
          }
        } catch (err) {
          secretMidErr = err;
        }
        expect(secretMidErr).toBeInstanceOf(clientMod.ApiClientError);
        expect((secretMidErr as { status: number }).status, hostLabel).toBe(500);
        expect((secretMidErr as { message: string }).message, hostLabel).toBe("Internal Server Error");
        expect((secretMidErr as { message: string }).message, hostLabel).not.toContain("secret-password");

        const beforeDestroyCount = streamMod.destroyedScopeIds.length;
        for await (const _ of client.stream.ticks()) {
          break;
        }
        await Bun.sleep(15);
        expect(streamMod.destroyedScopeIds.length, hostLabel).toBeGreaterThan(beforeDestroyCount);
      }

      // Split \r\n across multi-byte UTF-8 TCP chunks
      const splitSseClient = clientMod.createApiClient({
        baseUrl: LOCAL_ORIGIN,
        fetch: async () => {
          const enc = new TextEncoder();
          const fullBytes = enc.encode('event: progress\r\ndata: {"percent":88,"step":"中文🚀测试"}\r\n\r\nevent: done\r\ndata: {"jobId":"split-1","totalItems":1}\r\n\r\n');
          const stream = new ReadableStream<Uint8Array>({
            start(ctrl) {
              for (let offset = 0; offset < fullBytes.length; offset += 5) {
                ctrl.enqueue(fullBytes.slice(offset, offset + 5));
              }
              ctrl.close();
            },
          });
          return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
        },
      });
      const splitEvents: unknown[] = [];
      for await (const ev of splitSseClient.stream.jobEvents({ params: { orderId: "split-1" } })) {
        splitEvents.push(ev);
      }
      expect(splitEvents).toEqual([
        { event: "progress", data: { percent: 88, step: "中文🚀测试" } },
        { event: "done", data: { jobId: "split-1", totalItems: 1 } },
      ]);

      // Wave F.3: generated/webmcp.ts registration, permission pruning, confirmation gate & auto idempotencyKey
      const registeredTools = new Map<string, {
        name: string;
        description: string;
        inputSchema: Record<string, unknown>;
        annotations?: Record<string, unknown>;
        execute: (args: Record<string, unknown>, ctx?: { signal?: AbortSignal }) => Promise<unknown>;
      }>();
      const fakeModelContext = {
        registerTool(tool: {
          name: string;
          description: string;
          inputSchema: Record<string, unknown>;
          annotations?: Record<string, unknown>;
          execute: (args: Record<string, unknown>, ctx?: { signal?: AbortSignal }) => Promise<unknown>;
        }) {
          registeredTools.set(tool.name, tool);
          return () => {
            registeredTools.delete(tool.name);
          };
        },
      };

      const seenIdempotencyHeaders: string[] = [];
      const webMcpClient = clientMod.createApiClient({
        baseUrl: LOCAL_ORIGIN,
        fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
          const req = new Request(input, init);
          const idem = req.headers.get("idempotency-key");
          if (idem) seenIdempotencyHeaders.push(idem);
          return hostApp.fetch(req);
        },
      });

      const confirmations: string[] = [];
      const abortReg = new AbortController();
      const handle = webMcpMod.registerWebMcpTools(webMcpClient, {
        modelContext: fakeModelContext,
        isAuthenticated: () => true,
        permissions: ["orders:read", "orders:write"],
        confirm: async (req: { toolName: string }) => {
          confirmations.push(req.toolName);
          return false;
        },
        signal: abortReg.signal,
      });
      expect(handle.supported).toBe(true);
      expect(handle.registeredTools).toContain("submit_order");
      expect(registeredTools.size).toBe(2);

      const submitResRaw = await registeredTools.get("submit_order")!.execute({
        orderId: "ORD-MCP-1",
        sku: "GPU-H200",
        qty: 4,
      });
      expect(JSON.parse(String(submitResRaw))).toEqual({ orderId: "ORD-MCP-1", sku: "GPU-H200", qty: 4 });
      expect(seenIdempotencyHeaders.length).toBe(1);

      abortReg.abort();
      expect(registeredTools.size).toBe(0);

      const handleWithDelete = webMcpMod.registerWebMcpTools(webMcpClient, {
        modelContext: fakeModelContext,
        permissions: ["orders:delete"],
        confirm: async (req: { toolName: string }) => {
          confirmations.push(req.toolName);
          return false;
        },
      });
      const deleteTool = [...registeredTools.values()][0]!;
      expect(deleteTool.annotations?.["destructiveHint"]).toBe(true);
      await expect(deleteTool.execute({ orderId: "ORD-DEL-1" })).rejects.toThrow(/declined confirmation/i);
      expect(confirmations.length).toBe(1);
      handleWithDelete.dispose();

      await hostApp.destroy();
      await elysiaApp.destroy();
    } finally {
      rmSync(projectDir, { recursive: true, force: true });
    }
  });

  test("Wave F.1 & F.3: enforces compile-time diagnostics SC3051, SC3052, and SC3053", async () => {
    const tmpBase = process.env["TMPDIR"] || "/tmp";
    const projectDir = mkdtempSync(join(tmpBase, "sc-wave-f-diag-"));
    const srcDir = join(projectDir, "src");
    const outDir = join(projectDir, "generated");

    try {
      mkdirSync(srcDir, { recursive: true });
      linkProjectDependencies(projectDir);
      writeFileSync(
        join(srcDir, "bad.module.ts"),
        `import { Body, Command, Controller, Get, Module, Param, Post } from "@supacloud/app";
import { Type } from "typebox";

export const ChunkSchema = Type.Object({ ok: Type.Boolean() });
export const CollidingParams = Type.Object({ id: Type.String() });
export const CollidingBody = Type.Object({ id: Type.String(), name: Type.String() });

@Command({
  name: "bad.stream",
  permission: "bad:write",
  transaction: "required",
  idempotency: "required",
})
export class BadStreamCommand {}

@Controller("/bad")
export class BadController {
  @Post("/tx-stream", {
    command: BadStreamCommand,
    sse: ChunkSchema,
  })
  async *txStream() {
    yield { ok: true };
  }

  @Get("/both-streams", {
    sse: ChunkSchema,
    ndjson: ChunkSchema,
  })
  async *bothStreams() {
    yield { ok: true };
  }

  @Post("/collide/:id", {
    params: CollidingParams,
    body: CollidingBody,
    responses: { 200: ChunkSchema },
    data: { webmcp: true },
  })
  collide(@Param("id") _id: string, @Body() _body: { id: string; name: string }) {
    return { ok: true };
  }
}

@Module({
  name: "bad",
  commands: [BadStreamCommand],
  controllers: [BadController],
})
export class BadModule {}
`,
      );

      const res = await compileProject({
        rootDir: srcDir,
        outDir,
        allowRouteCommandBindings: true,
        generateWebMcp: true,
        effect: { requireRouteEffects: false },
      });
      const errorCodes = new Set(res.diagnostics.map((d) => d.errorCode));
      expect(errorCodes.has("SC3051")).toBe(true);
      expect(errorCodes.has("SC3052")).toBe(true);
      expect(errorCodes.has("SC3053")).toBe(true);
    } finally {
      rmSync(projectDir, { recursive: true, force: true });
    }
  });

  test("Wave F.2 & F.5: Splinter RLS lint rules (SC4234-SC4237) + backward-compatible SC4101 + compilerEnvDigest cache salt", () => {
    const splinterDiags = lintSplinterRules({
      foreignKeys: [
        {
          table: "order_items",
          columns: ["order_id", "tenant_id"],
          referencedTable: "orders",
          constraintName: "fk_order_items_order",
        },
      ],
      policies: [
        {
          table: "order_items",
          policyName: "p_read_1",
          command: "SELECT",
          permissive: true,
          roles: ["authenticated"],
          usingExpr: "tenant_id = (auth.jwt() ->> 'tenant_id')::uuid AND current_setting('app.mode', true) = 'live'",
        },
        {
          table: "order_items",
          policyName: "p_read_2",
          command: "SELECT",
          permissive: true,
          roles: ["authenticated"],
          usingExpr: "tenant_id = (SELECT (auth.jwt() ->> 'tenant_id')::uuid)",
        },
        {
          table: "order_items",
          policyName: "p_public_read",
          command: "SELECT",
          permissive: true,
          roles: ["anon"],
          usingExpr: "true",
        },
        {
          table: "order_items",
          policyName: "p_unsafe_write",
          command: "INSERT",
          permissive: true,
          roles: ["authenticated"],
          withCheckExpr: "true",
        },
      ],
      indexes: [
        { table: "order_items", columns: ["tenant_id", "status"] },
      ],
    });

    const codes = new Set(splinterDiags.map((d) => d.errorCode));
    expect(codes.has(SPLINTER_DIAGNOSTIC_CODES["database-unindexed-foreign-key"].code)).toBe(true);
    expect(codes.has(SPLINTER_DIAGNOSTIC_CODES["database-rls-auth-initplan"].code)).toBe(true);
    expect(codes.has(SPLINTER_DIAGNOSTIC_CODES["database-rls-multiple-permissive-policies"].code)).toBe(true);
    expect(codes.has(SPLINTER_DIAGNOSTIC_CODES["database-rls-policy-always-true"].code)).toBe(true);
    expect(
      splinterDiags.filter((d) => d.errorCode === "SC4237" && d.message.includes("p_public_read")),
    ).toEqual([]);

    const cleanInitPlanDiags = lintSplinterRules({
      policies: [
        {
          table: "docs",
          policyName: "docs_select",
          command: "SELECT",
          roles: ["authenticated"],
          usingExpr:
            "(deleted_at IS NULL OR (SELECT COALESCE(pg_catalog.current_setting('supacloud.include_deleted', true), '')) = 'on') AND owner_id = (SELECT auth.uid())",
        },
      ],
      indexes: [{ table: "docs", columns: ["owner_id"] }],
    });
    expect(cleanInitPlanDiags).toEqual([]);

    const legacyRlsDiags = lintRlsIndexes({
      policies: [{ table: "docs", usingExpr: "tenant_id = (SELECT auth.uid())" }],
      indexes: [],
    });
    expect(legacyRlsDiags[0]?.errorCode).toBe("SC4101");

    const cache = createDependencyGraphCache();
    expect(cache.compilerEnvDigest).toBe(computeCompilerEnvDigest());
    expect(COMPILER_CODEGEN_TEMPLATE_EPOCH.length).toBeGreaterThan(0);

    cache.fileHashes.set("src/a.ts", "hash-a");
    cache.stageCache = {
      lastStageStats: {
        reusedStages: ["permissions"],
        regeneratedStages: [],
        semanticHash: "h1",
        contractStageHash: "c1",
      },
    };

    expect(ensureCompilerEnvCache(cache, computeCompilerEnvDigest())).toBe(true);
    expect(cache.fileHashes.size).toBe(1);
    expect(cache.stageCache).toBeDefined();

    const bumpedDigest = computeCompilerEnvDigest({ codegenTemplateEpoch: "wave-f-bump-test" });
    expect(bumpedDigest).not.toBe(computeCompilerEnvDigest());
    expect(ensureCompilerEnvCache(cache, bumpedDigest)).toBe(false);
    expect(cache.fileHashes.size).toBe(0);
    expect(cache.stageCache).toBeUndefined();
    expect(cache.compilerEnvDigest).toBe(bumpedDigest);
  });
});
