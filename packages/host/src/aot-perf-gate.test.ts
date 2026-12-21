import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { heapStats } from "bun:jsc";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Type } from "typebox";
import { SQL } from "bun";
import {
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
  BUN_SESSION_SQL,
  createBunCommandDatabase,
  createBunReadDatabase,
  createCompiledReadQuery,
} from "@supacloud/db/bun";
import { ZENSTACK_SESSION_SQL } from "@supacloud/db-zenstack";

describe("Waves A-D Bun.js AOT high-performance specialization & zero-allocation gates", () => {
  let projectDir: string;
  let generatedAppPath: string;
  let generatedCode: string;

  beforeAll(async () => {
    projectDir = await mkdtemp(join(tmpdir(), "sc-aot-perf-waves-"));
    await mkdir(join(projectDir, "node_modules"), { recursive: true });
    await symlink(
      resolve(import.meta.dir, "../../compiler/node_modules/typebox"),
      join(projectDir, "node_modules/typebox"),
    );
    await symlink(
      resolve(import.meta.dir, "../../elysia/node_modules/elysia"),
      join(projectDir, "node_modules/elysia"),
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
import { t } from "elysia";

export const PingRes = Type.Object({
  ok: Type.Boolean(),
  service: Type.Literal("supacloud"),
  region: Type.String(),
}, { additionalProperties: false });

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
      `import {
  Body,
  Controller,
  Cookie,
  Get,
  Headers,
  Injectable,
  Module,
  Param,
  Post,
  Query,
} from "./runtime";
import {
  CreateBody,
  ItemCookies,
  ItemHeaders,
  ItemParams,
  ItemQuery,
  ItemRes,
  PingRes,
} from "./contracts";

@Injectable()
export class PerfService {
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

@Injectable({ scope: "application" })
@Controller("/perf")
export class PerfController {
  constructor(private readonly svc: PerfService) {}

  @Get("/json", { response: PingRes })
  ping() {
    return { ok: true, service: "supacloud" as const, region: "ap-northeast-1" };
  }

  @Get("/items/:id", {
    params: ItemParams,
    query: ItemQuery,
    headers: ItemHeaders,
    cookie: ItemCookies,
    response: ItemRes,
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
    response: ItemRes,
  })
  createItem(
    @Param("id") id: string,
    @Body() body: { title: string; count: number },
  ) {
    return this.svc.buildItem(id, body.title, "enterprise", body.count, 1);
  }
}

@Module({
  name: "PerfModule",
  providers: [PerfService],
  controllers: [PerfController],
})
export class PerfModule {}
`,
      "utf8",
    );

    const outDir = join(projectDir, "generated");
    const compiled = await compileProject({
      rootDir: join(projectDir, "src"),
      outDir,
      requireStaticAot: true,
    });
    expect(compiled.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    generatedAppPath = join(outDir, "application.ts");
    generatedCode = await readFile(generatedAppPath, "utf8");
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
      createCompiledModules: () => Parameters<typeof createApplication>[0]["modules"];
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
});
