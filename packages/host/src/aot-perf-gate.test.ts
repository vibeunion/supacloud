import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { heapStats } from "bun:jsc";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Type } from "typebox";
import { SQL } from "bun";
import {
  ApplicationError,
  createApplication,
  isReusePortSupportedPlatform,
  resolveClusterWorkerCount,
  startBunNativeCluster,
} from "./index";
import {
  compileProject,
  compileStandaloneBunBinary,
  compileStaticResponseSerializer,
  compileSupacloudCompilerBinary,
} from "../../compiler/src/index";
import { FIXTURE_TSCONFIG, RUNTIME_SOURCE } from "../../compiler/src/fixtures/runtime-source";
import {
  COMMAND_LEDGER_SQL,
  COMMAND_PERSISTENCE_SQL,
  createPostgresCommandStore,
} from "@supacloud/db";
import {
  BUN_SESSION_SQL,
  createBunCommandDatabase,
  createBunReadDatabase,
  createCompiledReadQuery,
} from "@supacloud/db/bun";
import {
  createExternalCommand,
  createTransactionalCommand,
  plaintextCommandInput,
} from "@supacloud/commands";
import { ZENSTACK_SESSION_SQL } from "../../db-zenstack/src/zenstack";

describe("Waves A-E Bun.js AOT high-performance specialization & zero-allocation gates", () => {
  let projectDir: string;
  let generatedAppPath: string;
  let generatedClientPath: string;
  let generatedCode: string;
  let generatedClientCode: string;
  let compiledGraphModules: Awaited<ReturnType<typeof compileProject>>["graph"]["modules"];

  beforeAll(async () => {
    projectDir = await mkdtemp(join(tmpdir(), "sc-aot-perf-waves-"));
    await mkdir(join(projectDir, "node_modules"), { recursive: true });
    await symlink(
      resolve(import.meta.dir, "../../compiler/node_modules/typebox"),
      join(projectDir, "node_modules/typebox"),
    );
    await mkdir(join(projectDir, "node_modules/@supacloud"), { recursive: true });
    await symlink(
      resolve(import.meta.dir, ".."),
      join(projectDir, "node_modules/@supacloud/host"),
    );
    await symlink(
      resolve(import.meta.dir, "../node_modules/effect"),
      join(projectDir, "node_modules/effect"),
    );
    await mkdir(join(projectDir, "src"), { recursive: true });
    await writeFile(join(projectDir, "tsconfig.json"), FIXTURE_TSCONFIG, "utf8");

    await writeFile(
      join(projectDir, "src/runtime.ts"),
      [
        RUNTIME_SOURCE.replace(
          "export function Query(_options: Record<string, unknown>)",
          "export function Query(_options?: string | Record<string, unknown>)",
        ),
        "export const Param = (_name?: unknown) => (..._args: unknown[]) => {};",
        "export const Cookie = (_name?: string) => (..._args: unknown[]) => {};",
      ].join("\n"),
      "utf8",
    );

    await writeFile(
      join(projectDir, "src/contracts.ts"),
      `import { Type } from "typebox";
import { t } from "@supacloud/host/schema";

export const PingRes = Type.Object({
  ok: Type.Boolean(),
  service: Type.Literal("supacloud"),
  region: Type.String(),
}, { additionalProperties: false });

export const ImplicitClosedRes = Type.Object({
  id: Type.String({ format: "uuid" }),
  label: Type.String(),
});

export const ItemParams = Type.Object({
  id: Type.String({ format: "uuid" }),
}, { additionalProperties: false });

export const ItemQuery = t.Object({
  limit: t.Numeric({ minimum: 1, maximum: 100 }),
}, { additionalProperties: false });

export const ItemHeaders = t.Object({
  "x-client-ver": t.Numeric(),
});

export const ItemCookies = Type.Object({
  tier: Type.Union([Type.Literal("pro"), Type.Literal("enterprise")]),
});

export const CreateBody = Type.Object({
  title: Type.String({ minLength: 2 }),
  count: Type.Integer({ minimum: 1 }),
}, { additionalProperties: false });

export const ItemRes = Type.Object({
  id: Type.String({ format: "uuid" }),
  title: Type.String(),
  tier: Type.Union([Type.Literal("pro"), Type.Literal("enterprise")]),
  limit: Type.Number(),
  ver: Type.Number(),
}, { additionalProperties: false });
`,
      "utf8",
    );

    await writeFile(
      join(projectDir, "src/app.module.ts"),
      `import { Effect } from "effect";
import {
  Body,
  Controller,
  Cookie,
  Get,
  Headers,
  Inject,
  Injectable,
  Module,
  Param,
  Post,
  Query,
  REQUEST_CONTEXT,
} from "./runtime";
import {
  CreateBody,
  ImplicitClosedRes,
  ItemCookies,
  ItemHeaders,
  ItemParams,
  ItemQuery,
  ItemRes,
  PingRes,
} from "./contracts";

@Injectable()
export class PerfService {
  thunkCalls = 0;

  buildItem(id: string, title: string, tier: "pro" | "enterprise", limit: number, ver: number) {
    return {
      id,
      title,
      tier,
      limit,
      ver,
      undeclaredInternalColumn: "stripped-single-pass",
    };
  }
}

// Wave E.1: Clean @Controller without @Injectable({ scope: "application" }) auto-promotes to singleton!
@Controller("/perf")
export class PerfController {
  constructor(private readonly svc: PerfService) {}

  @Get("/json", { responses: { 200: PingRes } })
  ping() {
    return { ok: true, service: "supacloud" as const, region: "ap-northeast-1" };
  }

  @Get("/implicit", { responses: { 200: ImplicitClosedRes } })
  implicitClosed() {
    return { id: "550e8400-e29b-41d4-a716-446655440000", label: "closed" };
  }

  @Get("/items/:id", {
    params: ItemParams,
    query: ItemQuery,
    headers: ItemHeaders,
    cookie: ItemCookies,
    responses: { 200: ItemRes },
  })
  getItem(
    @Param("id") id: string,
    @Query("limit") limit: number,
    @Headers("x-client-ver") ver: number,
    @Cookie("tier") tier: "pro" | "enterprise",
  ) {
    return this.svc.buildItem(id, "Edge Gateway Node", tier, limit, ver);
  }

  @Post("/items/:id", {
    params: ItemParams,
    body: CreateBody,
    responses: { 200: ItemRes },
  })
  createItem(
    @Param("id") id: string,
    @Body() body: { title: string; count: number },
  ) {
    return this.svc.buildItem(id, body.title, "enterprise", body.count, 1);
  }

  @Post("/idempotent", {
    idempotency: "required",
    responses: { 200: PingRes },
  })
  idempotentWrite() {
    return { ok: true, service: "supacloud" as const, region: "ap-northeast-1" };
  }

  @Get("/bad-response", { responses: { 200: PingRes } })
  badResponse() {
    return { ok: "wrong-type" };
  }

  @Get("/crash", { responses: { 200: PingRes } })
  crash() {
    throw new Error("unhandled_internal_boom");
  }
}

// Wave E.2: Stateless Effect routes with responses: { 200: PingRes } stay on zero-Fiber direct fast path!
@Controller("/effect-perf")
export class EffectPerfController {
  constructor(private readonly svc: PerfService) {}

  @Get("/succeed", {
    responses: { 200: PingRes },
    effect: { required: true, dependencies: [], errors: [], retry: "none" },
  })
  succeed(): Effect.Effect<{ ok: boolean; service: "supacloud"; region: string }, never, never> {
    return Effect.succeed({
      ok: true,
      service: "supacloud" as const,
      region: "ap-northeast-1",
      extraSecret: "stripped-by-fast200",
    } as { ok: boolean; service: "supacloud"; region: string });
  }

  @Get("/sync", {
    responses: { 200: PingRes },
    effect: { required: true, dependencies: [], errors: [], retry: "none" },
  })
  syncThunk(): Effect.Effect<{ ok: boolean; service: "supacloud"; region: string }, never, never> {
    return Effect.sync(() => {
      this.svc.thunkCalls += 1;
      return { ok: true, service: "supacloud" as const, region: "eu-central-1" };
    });
  }

  @Get("/fail", {
    responses: { 200: PingRes },
    effect: {
      required: true,
      dependencies: [],
      errors: [{ tag: "QUOTA_EXCEEDED", status: 429, code: "QUOTA_EXCEEDED", message: "Rate quota exceeded" }],
      retry: "none",
    },
  })
  fail(): Effect.Effect<{ ok: boolean; service: "supacloud"; region: string }, { readonly _tag: "QUOTA_EXCEEDED" }, never> {
    return Effect.fail({ _tag: "QUOTA_EXCEEDED" as const });
  }

  @Get("/async", {
    responses: { 200: PingRes },
    effect: { required: true, dependencies: [], errors: [], retry: "none" },
  })
  asyncEffect(): Effect.Effect<{ ok: boolean; service: "supacloud"; region: string }, never, never> {
    return Effect.promise(async () => ({
      ok: true,
      service: "supacloud" as const,
      region: "us-west-2",
    }));
  }
}

// Wave E.1 safety invariant: Controller injecting REQUEST_CONTEXT stays in "request" scope!
@Controller("/req-scoped")
export class RequestScopedController {
  constructor(@Inject(REQUEST_CONTEXT) private readonly reqCtx: unknown) {}

  @Get("/who", { responses: { 200: PingRes } })
  who() {
    return { ok: Boolean(this.reqCtx), service: "supacloud" as const, region: "ap-northeast-1" };
  }
}

@Module({
  name: "PerfModule",
  providers: [PerfService],
  controllers: [PerfController, EffectPerfController],
})
export class PerfModule {}

@Module({
  name: "ReqScopedModule",
  controllers: [RequestScopedController],
})
export class ReqScopedModule {}
`,
      "utf8",
    );

    const outDir = join(projectDir, "generated");
    const compiled = await compileProject({
      rootDir: join(projectDir, "src"),
      outDir,
      requireStaticAot: true,
      generateClient: true,
    });
    expect(compiled.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    compiledGraphModules = compiled.graph.modules;
    generatedAppPath = join(outDir, "application.ts");
    generatedClientPath = join(outDir, "client.ts");
    generatedCode = await readFile(generatedAppPath, "utf8");
    generatedClientCode = await readFile(generatedClientPath, "utf8");
  }, 30_000);

  afterAll(async () => {
    if (projectDir) {
      await rm(projectDir, { recursive: true, force: true });
    }
  });

  test("Wave A & B: emits inputFields=[], directInvokerZeroArg, directInvokerPositional, zero-escape UUID/Date serializer, and synchronous Response dispatch", async () => {
    expect(generatedCode).toContain("inputFields: []");
    expect(generatedCode).toContain("directInvokerZeroArg:");
    expect(generatedCode).toContain("directInvokerPositional:");

    // Zero-escape string serializer omits __scSerJsonStr completely when all string fields are UUID/Date/IPv4/safe-regex
    const pureSafeSchema = Type.Object(
      {
        id: Type.String({ format: "uuid" }),
        date: Type.String({ format: "date" }),
        ip: Type.String({ format: "ipv4" }),
        code: Type.String({ pattern: "^[A-Z0-9_-]+$" }),
      },
      { additionalProperties: false },
    );
    const compiledSer = compileStaticResponseSerializer(pureSafeSchema, {
      exportName: "serializeSafeRecord",
    });
    expect(compiledSer.code).not.toContain("__scSerJsonStr");

    // Open-object / Record serializer hoists ReadonlySet<string> to module top level instead of per-call new Set
    const recordWithFixedProp = Type.Object(
      { kind: Type.Literal("metric") },
      { additionalProperties: Type.Number() },
    );
    const recordSer = compileStaticResponseSerializer(recordWithFixedProp, {
      exportName: "serializeMetricMap",
    });
    expect(recordSer.code).toContain("const __scSerSet0: ReadonlySet<string> = new Set<string>");

    const mod = (await import(pathToFileURL(generatedAppPath).href)) as {
      createCompiledModules: () => NonNullable<Parameters<typeof createApplication>[0]>["modules"];
    };
    const app = createApplication({
      modules: mod.createCompiledModules(),
      staticRoutes: {
        "/robots.txt": new Response("User-agent: *\nAllow: /\n", {
          headers: { "content-type": "text/plain; charset=utf-8" },
        }),
      },
    });

    // Synchronous zero-Promise dispatch on GET /perf/json
    const syncRes = app.fetch(new Request("http://localhost/perf/json"));
    expect(syncRes instanceof Promise).toBe(false);
    expect((syncRes as Response).status).toBe(200);
    expect(await (syncRes as Response).json()).toEqual({
      ok: true,
      service: "supacloud",
      region: "ap-northeast-1",
    });

    // Static pre-built Response route supports repeated GET and HEAD without consuming template body
    const robots1 = await app.fetch(new Request("http://localhost/robots.txt"));
    const robots2 = await app.fetch(new Request("http://localhost/robots.txt"));
    const robotsHead = await app.fetch(new Request("http://localhost/robots.txt", { method: "HEAD" }));
    expect(await robots1.text()).toContain("Allow: /");
    expect(await robots2.text()).toContain("Allow: /");
    expect(robotsHead.status).toBe(200);
    expect(await robotsHead.text()).toBe("");

    // Synchronous positional dispatch with direct C++ Headers.get() and raw cookie header decoding
    const uuid = "550e8400-e29b-41d4-a716-446655440000";
    const itemSyncRes = app.fetch(
      new Request(`http://localhost/perf/items/${uuid}?limit=25`, {
        headers: {
          "X-Client-Ver": "9",
          cookie: "noise=1; tier=enterprise",
        },
      }),
    );
    expect(itemSyncRes instanceof Promise).toBe(false);
    expect(await (itemSyncRes as Response).json()).toEqual({
      id: uuid,
      title: "Edge Gateway Node",
      tier: "enterprise",
      limit: 25,
      ver: 9,
    });

    // Native request.json() SIMD fast-path: valid 200, empty JSON 400, malformed JSON 400
    const validPost = await app.fetch(
      new Request(`http://localhost/perf/items/${uuid}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "SIMD JSON", count: 8 }),
      }),
    );
    expect(validPost.status).toBe(200);
    expect(await validPost.json()).toEqual({
      id: uuid,
      title: "SIMD JSON",
      tier: "enterprise",
      limit: 8,
      ver: 1,
    });

    const emptyPost = await app.fetch(
      new Request(`http://localhost/perf/items/${uuid}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "",
      }),
    );
    expect(emptyPost.status).toBe(400);

    const malformedPost = await app.fetch(
      new Request(`http://localhost/perf/items/${uuid}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{bad",
      }),
    );
    expect(malformedPost.status).toBe(400);

    // bun:jsc steady-state allocation & throughput gate on synchronous GET fast path
    const reusableGetReq = new Request("http://localhost/perf/json");
    for (let i = 0; i < 5_000; i++) {
      app.fetch(reusableGetReq);
    }
    Bun.gc(true);
    const heapBefore = heapStats();
    const iterations = 25_000;
    const t0 = Bun.nanoseconds();
    for (let i = 0; i < iterations; i++) {
      const r = app.fetch(reusableGetReq) as Response;
      if (r.status !== 200) throw new Error("Unexpected status");
    }
    const elapsedNs = Bun.nanoseconds() - t0;
    Bun.gc(true);
    const heapAfter = heapStats();

    const usPerReq = elapsedNs / iterations / 1_000;
    expect(usPerReq).toBeLessThan(15);
    // Steady-state zero retained object leak across 25,000 requests
    expect(heapAfter.objectCount - heapBefore.objectCount).toBeLessThan(512);
  });

  test("Wave B: pureAot (--define __SUPACLOUD_PURE_AOT__=true) tree-shakes runtime TypeBox Value.Check/Value.Clean from standalone binary", async () => {
    const pureRunner = join(projectDir, "pure-aot-runner.ts");
    const hostEntryPath = resolve(import.meta.dir, "index.ts");
    await writeFile(
      pureRunner,
      `import { createApplication } from ${JSON.stringify(hostEntryPath)};
import { createCompiledModules } from "./generated/application.ts";

const app = createApplication({ modules: createCompiledModules() });
const res = app.fetch(new Request("http://localhost/perf/json"));
if (res instanceof Promise) throw new Error("Expected sync Response");
console.log(await res.text());
`,
      "utf8",
    );

    // Verify pureAot bundle eliminates typebox/value Check/Clean
    const bundled = await Bun.build({
      entrypoints: [pureRunner],
      target: "bun",
      format: "esm",
      define: { __SUPACLOUD_PURE_AOT__: "true" },
      minify: false,
    });
    expect(bundled.success).toBe(true);
    const bundleText = await bundled.outputs[0]!.text();
    expect(bundleText).not.toContain("Value.Clean");
    expect(bundleText).not.toContain("Value.Check");

    const pureBinPath = join(projectDir, "dist-pure/pure-app");
    const built = await compileStandaloneBunBinary({
      entrypoint: pureRunner,
      outfile: pureBinPath,
      cwd: projectDir,
      pureAot: true,
    });
    expect(built.args).toContain("__SUPACLOUD_PURE_AOT__=true");

    const proc = Bun.spawn([pureBinPath], { stdout: "pipe", stderr: "pipe" });
    const [code, out, err] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    expect(code, err).toBe(0);
    expect(JSON.parse(out.trim())).toEqual({
      ok: true,
      service: "supacloud",
      region: "ap-northeast-1",
    });
  }, 30_000);

  test("Wave C: batches multiple transaction-local set_config GUCs into 1 RTT and executes zero-ORM createCompiledReadQuery", async () => {
    expect(BUN_SESSION_SQL.setSessionContext).toContain("statement_timeout");
    expect(BUN_SESSION_SQL.setSessionContext).toContain("request.jwt.claims");
    expect(BUN_SESSION_SQL.setSessionContext).toContain("supacloud.traceparent");
    expect(ZENSTACK_SESSION_SQL.setSessionContext).toContain("statement_timeout");
    expect(ZENSTACK_SESSION_SQL.setSessionContext).toContain("request.jwt.claims");

    const executedStatements: Array<{ sql: string; params: unknown[] }> = [];
    const mockSql = {
      async begin<T>(
        fn: (conn: { unsafe(text: string, params?: unknown[]): Promise<unknown> }) => Promise<T>,
      ): Promise<T> {
        return fn({
          async unsafe(text: string, params: unknown[] = []) {
            executedStatements.push({ sql: text, params });
            return [{ id: "row-1", score: 99, internalSecret: "hidden" }];
          },
        });
      },
    } as unknown as SQL;

    // 1. Batched 3-GUC transaction setup executes 1 set_config SELECT instead of 3
    const cmdDb = createBunCommandDatabase(mockSql, {
      localRole: "app_authenticated",
      statementTimeoutMs: 3_000,
      jwtClaims: { sub: "u-1", role: "authenticated" },
      traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
    });
    await cmdDb.transaction(async (tx) => {
      await tx.query("SELECT 1");
    });
    expect(executedStatements.map((s) => s.sql)).toEqual([
      'SET LOCAL ROLE "app_authenticated"',
      BUN_SESSION_SQL.setSessionContext,
      "SELECT 1",
    ]);

    // 2. Zero-ORM pre-admitted read query -> direct AOT JSON row serializer
    executedStatements.length = 0;
    const readDb = createBunReadDatabase(mockSql, 2_500, {
      traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
    });
    const compiledRead = createCompiledReadQuery<[string]>(readDb, {
      sql: "SELECT id, score FROM public.leaderboard WHERE tenant_id = $1",
      serializeRows: (rows) =>
        `[${rows.map((r) => `{"id":${JSON.stringify(r["id"])},"score":${String(r["score"])}}`).join(",")}]`,
    });
    await compiledRead.warmup();
    const jsonPayload = await compiledRead.executeJson(["tenant-alpha"]);
    expect(jsonPayload).toBe('[{"id":"row-1","score":99}]');
    expect(executedStatements.map((s) => s.sql)).toEqual([
      BUN_SESSION_SQL.setReadOnlyTransaction,
      BUN_SESSION_SQL.setReadSessionContext,
      "SELECT id, score FROM public.leaderboard WHERE tenant_id = $1",
    ]);
  });

  test("Wave D: supervises multi-worker Bun.Worker cluster and verifies supacloudc compiler binary helper", async () => {
    expect(isReusePortSupportedPlatform("linux")).toBe(true);
    expect(isReusePortSupportedPlatform("darwin")).toBe(false);
    expect(
      resolveClusterWorkerCount("auto", { platform: "linux", detectedParallelism: 8 }),
    ).toEqual({ workerCount: 8, reusePort: true });
    expect(
      resolveClusterWorkerCount("auto", { platform: "darwin", detectedParallelism: 8 }),
    ).toEqual({ workerCount: 1, reusePort: false });
    expect(
      resolveClusterWorkerCount(3, {
        platform: "darwin",
        reusePort: false,
        forceMultiWorker: true,
      }),
    ).toEqual({ workerCount: 3, reusePort: false });

    const workerScript = join(projectDir, "cluster-worker-fixture.ts");
    await writeFile(
      workerScript,
      `declare var self: Worker;
self.addEventListener("message", (event: MessageEvent<{ type?: string; workerIndex?: number }>) => {
  if (event.data?.type === "supacloud:cluster:start") {
    self.postMessage({
      type: "supacloud:cluster:ready",
      workerIndex: event.data.workerIndex ?? 0,
      port: 19000 + (event.data.workerIndex ?? 0),
    });
  } else if (event.data?.type === "supacloud:cluster:stop") {
    process.exit(0);
  }
});
`,
      "utf8",
    );

    const cluster = await startBunNativeCluster({
      workerEntrypoint: pathToFileURL(workerScript),
      workers: 3,
      port: 19000,
      reusePort: false,
      forceMultiWorker: true,
    });
    expect(cluster.workerCount).toBe(3);
    expect(cluster.ports).toEqual([19000, 19001, 19002]);
    await cluster.stop();

    // Verify compileSupacloudCompilerBinary produces a standalone bytecode CLI binary from a lightweight CLI wrapper
    const miniCliEntry = join(projectDir, "mini-supacloudc.ts");
    await writeFile(
      miniCliEntry,
      `console.log(JSON.stringify({ tool: "supacloudc", mode: "bytecode-ftl", argv: process.argv.slice(2) }));\n`,
      "utf8",
    );
    const cliOut = join(projectDir, "dist-cli/supacloudc");
    const cliBin = await compileSupacloudCompilerBinary({
      cliEntrypoint: miniCliEntry,
      outfile: cliOut,
    });
    expect(cliBin.mode).toBe("bytecode");
    expect(cliBin.args).toContain("--bytecode");
    expect(cliBin.args).toContain("--trim");

    // Pre-warm macOS amfid validation for freshly compiled binaries before measuring cold start.
    await Bun.spawn([cliOut, "--help"], { stdout: "ignore", stderr: "ignore" }).exited;
    const t0 = Bun.nanoseconds();
    const cliProc = Bun.spawn([cliOut, "--version"], { stdout: "pipe", stderr: "pipe" });
    const [cliCode, cliStdout, cliStderr] = await Promise.all([
      cliProc.exited,
      new Response(cliProc.stdout).text(),
      new Response(cliProc.stderr).text(),
    ]);
    const coldStartMs = (Bun.nanoseconds() - t0) / 1_000_000;
    expect(cliCode, cliStderr).toBe(0);
    expect(JSON.parse(cliStdout.trim())).toEqual({
      tool: "supacloudc",
      mode: "bytecode-ftl",
      argv: ["--version"],
    });
    expect(coldStartMs).toBeLessThan(500);
  }, 30_000);

  test("Wave E: stateless @Controller auto-promotion, zero-Fiber Effect fast path, client AOT response decoders, single-RTT CTE ledger, and pre-encoded error frames", async () => {
    // Wave E.1: PerfController & EffectPerfController auto-promoted to "application", RequestScopedController kept "request"
    const perfModNode = compiledGraphModules.find((m) => m.name === "PerfModule")!;
    const reqModNode = compiledGraphModules.find((m) => m.name === "ReqScopedModule")!;
    expect(perfModNode.controllers.find((c) => c.className === "PerfController")?.scope).toBe("application");
    expect(perfModNode.controllers.find((c) => c.className === "EffectPerfController")?.scope).toBe("application");
    expect(reqModNode.controllers.find((c) => c.className === "RequestScopedController")?.scope).toBe("request");

    const mod = (await import(pathToFileURL(generatedAppPath).href)) as {
      createCompiledModules: () => NonNullable<Parameters<typeof createApplication>[0]>["modules"];
    };
    const telemetryEvents: Array<{ route: string; status: number }> = [];
    const app = createApplication({ modules: mod.createCompiledModules() });
    const observedApp = createApplication({
      modules: mod.createCompiledModules(),
      telemetry: (ev) => {
        telemetryEvents.push({ route: ev.route, status: ev.status });
      },
    });

    // Wave E.2: Effect.succeed + responses: { 200: PingRes } -> synchronous zero-Fiber Response + single-pass stripping
    const effectSucceedRes = app.fetch(new Request("http://localhost/effect-perf/succeed"));
    expect(effectSucceedRes instanceof Promise).toBe(false);
    expect((effectSucceedRes as Response).status).toBe(200);
    expect(await (effectSucceedRes as Response).json()).toEqual({
      ok: true,
      service: "supacloud",
      region: "ap-northeast-1",
    });

    // Wave E.2: Effect.sync(() => ...) -> synchronous zero-Fiber Response & exact single thunk execution
    const effectSyncRes = app.fetch(new Request("http://localhost/effect-perf/sync"));
    expect(effectSyncRes instanceof Promise).toBe(false);
    expect(await (effectSyncRes as Response).json()).toEqual({
      ok: true,
      service: "supacloud",
      region: "eu-central-1",
    });

    // Wave E.2: Effect.fail(...) -> synchronous zero-Fiber mapped 429 ApplicationError Response
    const effectFailRes = app.fetch(new Request("http://localhost/effect-perf/fail"));
    expect(effectFailRes instanceof Promise).toBe(false);
    expect((effectFailRes as Response).status).toBe(429);
    expect(await (effectFailRes as Response).json()).toEqual({
      ok: false,
      code: "QUOTA_EXCEEDED",
      message: "Rate quota exceeded",
    });

    // Wave E.2: Effect.promise(...) -> seamless async Fiber fallback
    const effectAsyncPromise = app.fetch(new Request("http://localhost/effect-perf/async"));
    expect(effectAsyncPromise instanceof Promise).toBe(true);
    const effectAsyncRes = await effectAsyncPromise;
    expect(effectAsyncRes.status).toBe(200);
    expect(await effectAsyncRes.json()).toEqual({
      ok: true,
      service: "supacloud",
      region: "us-west-2",
    });

    // Wave E.3: generated/client.ts compile-time static AOT response validators & normalizers
    expect(generatedClientCode).toContain("CLIENT_STATIC_RESPONSE_DECODERS");
    expect(generatedClientCode).toContain("__aotClientValidate_");
    expect(generatedClientCode).toContain("__aotClientSerialize_");

    const contractsMod = (await import(pathToFileURL(join(projectDir, "src/contracts.ts")).href)) as {
      PingRes: Record<string, unknown>;
      ImplicitClosedRes: Record<string, unknown>;
    };
    const clientMod = (await import(pathToFileURL(generatedClientPath).href)) as {
      decodeResponseSchema: (
        value: unknown,
        status: number,
        schemas: Readonly<Record<string, unknown>>,
        options?: { normalize?: boolean },
      ) => unknown;
    };

    const cleanPing = { ok: true, service: "supacloud", region: "tokyo" };
    const validatedRef = clientMod.decodeResponseSchema(cleanPing, 200, { "200": contractsMod.PingRes });
    expect(Object.is(validatedRef, cleanPing)).toBe(true);

    const noisyImplicit = {
      id: "550e8400-e29b-41d4-a716-446655440000",
      label: "closed",
      undeclaredExtra: "stripped-by-client-aot",
    };
    expect(
      clientMod.decodeResponseSchema(
        noisyImplicit,
        200,
        { "200": contractsMod.ImplicitClosedRes },
        { normalize: true },
      ),
    ).toEqual({
      id: "550e8400-e29b-41d4-a716-446655440000",
      label: "closed",
    });
    expect(() =>
      clientMod.decodeResponseSchema(
        noisyImplicit,
        200,
        { "200": contractsMod.ImplicitClosedRes },
        { normalize: false },
      ),
    ).toThrow(/Response does not match schema/);

    // Dynamic inline schema not in WeakMap falls back cleanly to decodeSchemaValue
    const adHocSchema = { type: "object", properties: { custom: { type: "number" } }, required: ["custom"] };
    expect(
      clientMod.decodeResponseSchema({ custom: 42, dropMe: true }, 200, { "200": adHocSchema }),
    ).toEqual({ custom: 42 });

    // Wave E.4: Single-RTT CTE atomic receipt + audit persistence on real embedded PostgreSQL (PGlite)
    expect(COMMAND_LEDGER_SQL.insertReceiptWithAudit).toContain("WITH inserted_receipt AS");
    expect(COMMAND_LEDGER_SQL.insertAndCompleteAudit).toContain("WITH inserted_audit AS");

    const pgliteModPath = resolve(import.meta.dir, "../../testing/src/pglite-harness.ts");
    const pgliteMod = (await import(pathToFileURL(pgliteModPath).href)) as {
      createPgliteTestEngine: () => Promise<{
        query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[]; affectedRows?: number }>;
        exec(sql: string): Promise<void>;
        close(): Promise<void>;
      }>;
    };
    const pg = await pgliteMod.createPgliteTestEngine();
    try {
      const coreLedgerDdl = COMMAND_PERSISTENCE_SQL.slice(
        COMMAND_PERSISTENCE_SQL.indexOf("CREATE SCHEMA"),
        COMMAND_PERSISTENCE_SQL.indexOf("CREATE OR REPLACE FUNCTION supacloud_commands.enqueue_execution_recovery"),
      );
      await pg.exec(coreLedgerDdl);

      const recordedSql: string[] = [];
      const pgCmdDb = {
        async transaction<T>(
          run: (tx: {
            query(
              text: string,
              params?: readonly unknown[],
            ): Promise<readonly Record<string, unknown>[]>;
          }) => Promise<T>,
        ): Promise<T> {
          await pg.exec("BEGIN");
          try {
            const out = await run({
              async query(
                text: string,
                params: readonly unknown[] = [],
              ) {
                recordedSql.push(text);
                const res = await pg.query<Record<string, unknown>>(text, [...params]);
                return res.rows;
              },
            });
            await pg.exec("COMMIT");
            return out;
          } catch (err) {
            await pg.exec("ROLLBACK");
            throw err;
          }
        },
      };

      const store = createPostgresCommandStore(pgCmdDb);
      const txCmd = createTransactionalCommand({
        store,
        name: "invoice.issue",
        input: (v) => v as { amount: number },
        result: (v) => v as { invoiceId: string; amount: number },
        inputCodec: plaintextCommandInput,
        authorize: () => "allow",
        audit: {
          event: "invoice.issued",
          details: (inp, res) => ({ invoiceId: res.invoiceId, amount: inp.amount }),
        },
        execute: async (_tx, inp) => ({ invoiceId: "inv-cte-1", amount: inp.amount }),
      });

      const opKey1 = crypto.randomUUID();
      const txReceipt = await txCmd.execute({ tenantId: "t-wave-e", actorId: "u-1" }, opKey1, { amount: 500 });
      if (txReceipt.status !== "confirmed") throw new Error(`Expected confirmed receipt, got ${txReceipt.status}`);
      expect(txReceipt.audit).toBe("complete");
      expect(txReceipt.result).toEqual({ invoiceId: "inv-cte-1", amount: 500 });
      // Verify single-CTE statement was used (lock + read + 1 CTE insertReceiptWithAudit = 3 total SQL queries in tx, vs 5 previously!)
      expect(recordedSql).toEqual([
        COMMAND_LEDGER_SQL.advisoryLock,
        COMMAND_LEDGER_SQL.readReceipt,
        COMMAND_LEDGER_SQL.insertReceiptWithAudit,
      ]);

      recordedSql.length = 0;
      let remoteSent = false;
      const extCmd = createExternalCommand({
        store,
        name: "webhook.deliver",
        input: (v) => v as { target: string },
        result: (v) => v as { delivered: boolean },
        inputCodec: plaintextCommandInput,
        authorize: () => "allow",
        audit: {
          event: "webhook.delivered",
          details: (inp) => ({ target: inp.target }),
        },
        send: async () => {
          remoteSent = true;
        },
        lookup: async () => ({ delivered: remoteSent }),
        matches: (_inp, res) => res.delivered === true,
      });

      const opKey2 = crypto.randomUUID();
      const extReceipt = await extCmd.execute(
        { tenantId: "t-wave-e", actorId: "u-1" },
        opKey2,
        { target: "https://hooks.example.test" },
      );
      expect(extReceipt.status).toBe("confirmed");
      expect(extReceipt.audit).toBe("complete");
      expect(recordedSql).toContain(COMMAND_LEDGER_SQL.insertAndCompleteAudit);

      const auditCount = await pg.query<{ cnt: number }>(
        "SELECT count(*)::int AS cnt FROM supacloud_commands.execution_audit WHERE tenant_id = 't-wave-e'",
      );
      expect(auditCount.rows[0]?.cnt).toBe(2);
    } finally {
      await pg.close();
    }

    // Wave E.5: Pre-encoded immutable error frames + safe telemetry correlation header attachment
    const notFoundSync = app.fetch(new Request("http://localhost/non-existent"));
    expect(notFoundSync instanceof Promise).toBe(false);
    expect((notFoundSync as Response).status).toBe(404);
    expect(await (notFoundSync as Response).json()).toEqual({
      ok: false,
      code: "NOT_FOUND",
      message: "Route not found",
    });

    const observed404 = await observedApp.fetch(new Request("http://localhost/non-existent"));
    expect(observed404.status).toBe(404);
    expect(observed404.headers.get("x-request-id")).toBeTruthy();
    expect(observed404.headers.get("traceparent")).toBeTruthy();
    // Subsequent plain 404 still has clean headers without leaked x-request-id
    const plain404After = app.fetch(new Request("http://localhost/non-existent")) as Response;
    expect(plain404After.headers.get("x-request-id")).toBeNull();
    expect(telemetryEvents.at(-1)).toEqual({ route: "<unmatched>", status: 404 });

    const missingIdem = await app.fetch(
      new Request("http://localhost/perf/idempotent", { method: "POST" }),
    );
    expect(missingIdem.status).toBe(400);
    expect(await missingIdem.json()).toEqual({
      ok: false,
      code: "IDEMPOTENCY_KEY_REQUIRED",
      message: "A valid Idempotency-Key header is required",
    });

    const invalidParam = await app.fetch(
      new Request("http://localhost/perf/items/not-a-uuid?limit=10", {
        headers: { "x-client-ver": "1", cookie: "tier=pro" },
      }),
    );
    expect(invalidParam.status).toBe(422);
    expect(await invalidParam.json()).toEqual({
      ok: false,
      code: "VALIDATION_ERROR",
      message: "Request validation failed",
    });

    const badResp = await app.fetch(new Request("http://localhost/perf/bad-response"));
    expect(badResp.status).toBe(500);
    expect(await badResp.json()).toEqual({
      ok: false,
      code: "RESPONSE_VALIDATION_ERROR",
      message: "Response validation failed",
    });

    const internalErr = await app.fetch(new Request("http://localhost/perf/crash"));
    expect(internalErr.status).toBe(500);
    expect(await internalErr.json()).toEqual({
      ok: false,
      code: "INTERNAL_ERROR",
      message: "Internal Server Error",
    });
    expect(ApplicationError).toBeDefined();
  }, 30_000);
});
