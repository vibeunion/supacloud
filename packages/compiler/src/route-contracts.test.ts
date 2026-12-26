import { expect, test } from "bun:test";
import { inspectRouteContracts, validateRouteContracts } from "./route-contracts";
import type { ApplicationGraph } from "./types";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compileProject, checkProject } from "./compile";
import { compileOptionsFromConfig } from "./config";
import { createIncrementalCompiler } from "./incremental";
import { GOOD_PROJECT_FILES } from "./fixtures/good-project";
import { writeFixtureProject } from "./fixtures/helpers";

const graph: ApplicationGraph = {
  externalTokens: [],
  modules: [{
    name: "items", className: "ItemsModule", file: "items.ts", line: 1,
    imports: [], providers: [], commands: [], queries: [], exports: [],
    controllers: [{
      className: "ItemsController", path: "/items/:id", scope: "request",
      deps: [], file: "items.ts", importPath: "./items",
      routes: [{
        method: "POST", path: "", handler: "save",
        handlerParams: [{ name: "dto", kind: "body" }, { name: "filter", kind: "query" }],
      }],
    }],
  }],
};

test("lists missing declarations including inherited path and handler bindings", () => {
  expect(inspectRouteContracts(graph)[0]?.missing).toEqual(["body", "params", "query", "response"]);
  expect(validateRouteContracts(graph)[0]).toMatchObject({
    severity: "error", code: "route-contract-required", errorCode: "SC3021",
    docsUrl: "https://supacloud.dev/errors/SC3021", file: "items.ts",
  });
});

test("declared contracts have no missing-schema diagnostic without claiming runtime coverage", () => {
  const declared = structuredClone(graph);
  Object.assign(declared.modules[0]!.controllers[0]!.routes[0]!, {
    body: "Input", params: "Params", query: "Query", responses: { "200": "Result" },
  });
  expect(validateRouteContracts(declared)).toEqual([]);
  expect(inspectRouteContracts(declared)[0]).not.toHaveProperty("runtimeValidated");
});

test("binary/stream declarations require transport evidence, not a JSON schema", () => {
  for (const response of ["binary", "stream"] as const) {
    const declared = structuredClone(graph);
    Object.assign(declared.modules[0]!.controllers[0]!.routes[0]!, {
      body: "Input", params: "Params", query: "Query", contract: { response, evidence: "transport.test.ts" },
    });
    expect(validateRouteContracts(declared)).toEqual([]);
    const report = inspectRouteContracts(declared)[0]!;
    expect(report.validation).toMatchObject({ response, verified: false });
    expect(report.validation.obligations).toContain("Test transport headers, access and bytes without JSON decoding.");
  }
});

test("opaque schemas and unclassified native responses cannot satisfy strict contracts", () => {
  const declared = structuredClone(graph);
  Object.assign(declared.modules[0]!.controllers[0]!.routes[0]!, {
    body: "Input", params: "Params", query: "Query", responses: { "200": "Result" },
    schemaKinds: { body: "opaque", response: "opaque" },
  });
  expect(validateRouteContracts(declared)).toContainEqual(
    expect.objectContaining({ code: "route-contract-unverified", errorCode: "SC3022" }),
  );
  Object.assign(declared.modules[0]!.controllers[0]!.routes[0]!, {
    schemaKinds: {}, nativeResponse: true,
  });
  expect(validateRouteContracts(declared)).toContainEqual(
    expect.objectContaining({ code: "route-contract-unverified", errorCode: "SC3022" }),
  );
});

test("domain and native transports require evidence without pretending it is verified", () => {
  const declared = structuredClone(graph);
  const route = declared.modules[0]!.controllers[0]!.routes[0]!;
  Object.assign(route, {
    body: "Input", params: "Params", query: "Query", responses: { "200": "Result" },
    contract: { body: "domain", response: "native-json" },
  });
  expect(validateRouteContracts(declared)).toContainEqual(
    expect.objectContaining({ code: "route-contract-evidence-required", errorCode: "SC3023" }),
  );
  route.contract!.evidence = "boundary.test.ts";
  expect(validateRouteContracts(declared)).toEqual([]);
  expect(inspectRouteContracts(declared)[0]?.validation.verified).toBe(false);
});

test("config policy reaches compile/check and invalidates a prior incremental result", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "supacloud-route-contracts-"));
  try {
    await writeFixtureProject(rootDir, {
      ...GOOD_PROJECT_FILES,
      "src/features/case/case.controller.ts": GOOD_PROJECT_FILES["src/features/case/case.controller.ts"]!
        .replace("    responses: { 200: AcceptResult },\n", ""),
    });
    const options = compileOptionsFromConfig({
      root: ".", outDir: "generated", strict: false, requireRouteContracts: true,
    }, rootDir);
    const compiled = await compileProject({ ...options, writeOnError: false });
    expect(compiled.diagnostics.some((item) => item.code === "route-contract-required")).toBe(true);
    expect(compiled.written).toEqual([]);
    const checked = await checkProject(options);
    expect(checked.diagnostics.filter((item) => item.code === "route-contract-required"))
      .toEqual(compiled.diagnostics.filter((item) => item.code === "route-contract-required"));
    const incremental = createIncrementalCompiler();
    await incremental.compile({ ...options, requireRouteContracts: false });
    const strict = await incremental.compile(options, []);
    expect(strict.stats.cacheHit).toBe(false);
    expect(strict.diagnostics.some((item) => item.code === "route-contract-required")).toBe(true);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("incremental type gates remain mandatory with empty source change hints and disabled project options", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "supacloud-type-config-"));
  try {
    await writeFixtureProject(rootDir, {
      "tsconfig.json": JSON.stringify({ compilerOptions: { strict: true, noUncheckedIndexedAccess: false } }),
      "src/value.ts": "export const values: string[] = [];\nexport const first: string = values[0];",
    });
    const compiler = createIncrementalCompiler();
    const options = {
      rootDir: join(rootDir, "src"), outDir: join(rootDir, "generated"),
      typeSafety: { scanProductionSource: true },
    };
    expect((await compiler.compile(options)).diagnostics).toContainEqual(
      expect.objectContaining({ code: "source-typescript", errorCode: "TS2322" }),
    );
    await writeFixtureProject(rootDir, {
      "tsconfig.json": JSON.stringify({ compilerOptions: { strict: true, noUncheckedIndexedAccess: true } }),
    });
    const result = await compiler.compile(options, []);
    expect(result.stats.cacheHit).toBe(false);
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({ code: "source-typescript", errorCode: "TS2322" }),
    );
    expect(result.written).toEqual([]);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("classifies @Ndjson as ndjson-declared and discriminated @Sse with event-level obligations", () => {
  const streamingGraph: ApplicationGraph = {
    externalTokens: [],
    modules: [{
      name: "streams",
      className: "StreamsModule",
      file: "streams.ts",
      line: 1,
      imports: [],
      providers: [],
      commands: [],
      queries: [],
      exports: [],
      controllers: [{
        className: "StreamsController",
        path: "/streams",
        scope: "application",
        deps: [],
        file: "streams.ts",
        importPath: "./streams",
        routes: [
          {
            method: "GET",
            path: "/ndjson",
            handler: "streamNdjson",
            ndjson: "ChunkDto",
            schemaKinds: { ndjson: "declared" },
          },
          {
            method: "GET",
            path: "/events",
            handler: "streamEvents",
            sse: { orderCreated: "OrderDto", heartbeat: "HeartbeatDto" },
            schemaKinds: { sse: "declared" },
          },
        ],
      }],
    }],
  };

  expect(validateRouteContracts(streamingGraph)).toEqual([]);
  const reports = inspectRouteContracts(streamingGraph);
  const ndjsonReport = reports.find((r) => r.path === "/streams/ndjson");
  expect(ndjsonReport?.validation.response).toBe("ndjson-declared");
  expect(ndjsonReport?.validation.obligations).toContain(
    "Verify application/x-ndjson newline-delimited chunk framing, schema decoding, and mid-stream error termination.",
  );

  const sseReport = reports.find((r) => r.path === "/streams/events");
  expect(sseReport?.validation.response).toBe("sse-declared");
  expect(sseReport?.validation.sseEvents).toEqual(["heartbeat", "orderCreated"]);
  expect(
    sseReport?.validation.obligations.some((o) =>
      o.includes("discriminated SSE event names (heartbeat, orderCreated)"),
    ),
  ).toBe(true);
});
