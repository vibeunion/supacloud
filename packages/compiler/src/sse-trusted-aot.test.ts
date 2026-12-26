import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { compileProject } from "./compile";
import { FIXTURE_TSCONFIG } from "./fixtures/runtime-source";
import { inspectAotCoverage } from "./route-schema-aot";
import { scanGeneratedArtifacts } from "./type-safety";

async function linkFixtureNodeModules(project: string): Promise<void> {
  await mkdir(join(project, "node_modules/@supacloud"), { recursive: true });
  await symlink(resolve(import.meta.dir, "../../host"), join(project, "node_modules/@supacloud/host"));
  await symlink(resolve(import.meta.dir, "../../app"), join(project, "node_modules/@supacloud/app"));
  await symlink(resolve(import.meta.dir, "../../contracts"), join(project, "node_modules/@supacloud/contracts"));
  await symlink(resolve(import.meta.dir, "../node_modules/typebox"), join(project, "node_modules/typebox"));
  await symlink(resolve(import.meta.dir, "../node_modules/@types"), join(project, "node_modules/@types"));
  await symlink(resolve(import.meta.dir, "../node_modules/bun-types"), join(project, "node_modules/bun-types"));
}

describe("Strongly-typed SSE contracts & trusted-json AOT response serialization", () => {
  test("compiles sse: EventChunkSchema end-to-end across application.ts, client.ts, openapi.ts, and bun-native with early-break cancellation and request-scope lifecycle", async () => {
    const project = await mkdtemp(join(tmpdir(), "compiler-sse-trusted-e2e-"));
    try {
      await linkFixtureNodeModules(project);
      await mkdir(join(project, "src"), { recursive: true });
      await writeFile(
        join(project, "package.json"),
        JSON.stringify({ name: "sse-trusted-e2e", private: true, type: "module" }),
        "utf8",
      );
      await writeFile(
        join(project, "tsconfig.json"),
        FIXTURE_TSCONFIG.replace('"strict": true', '"strict": true, "skipLibCheck": true, "types": ["bun"]'),
        "utf8",
      );
      await writeFile(
        join(project, "src/runtime.ts"),
        [
          "export function Module(_o?: unknown): ClassDecorator { return () => {}; }",
          "export function Injectable(_o?: unknown): ClassDecorator { return () => {}; }",
          "export function Controller(_p?: string, _o?: unknown): ClassDecorator { return () => {}; }",
          "export function Get(_p?: string, _o?: unknown): MethodDecorator { return () => {}; }",
          "export function Post(_p?: string, _o?: unknown): MethodDecorator { return () => {}; }",
          "export function Body(): ParameterDecorator { return () => {}; }",
          "export function Query(_o?: unknown): ParameterDecorator { return () => {}; }",
        ].join("\n"),
        "utf8",
      );
      await writeFile(
        join(project, "src/contracts.ts"),
        [
          'import { Type } from "typebox";',
          "",
          "export const StreamQuery = Type.Object({",
          "  topic: Type.String({ minLength: 1 }),",
          "}, { additionalProperties: false });",
          "",
          "export const RunPromptBody = Type.Object({",
          "  prompt: Type.String({ minLength: 1 }),",
          "  count: Type.Integer({ minimum: 1, maximum: 10 }),",
          "}, { additionalProperties: false });",
          "",
          "export const AgentEventChunk = Type.Object({",
          "  seq: Type.Integer({ minimum: 0 }),",
          '  kind: Type.Union([Type.Literal("delta"), Type.Literal("done")]),',
          "  text: Type.String(),",
          "}, { additionalProperties: false });",
          "",
          "export const TrustedOrderItem = Type.Object({",
          '  id: Type.String({ format: "uuid" }),',
          "  code: Type.String({ minLength: 2, maxLength: 32 }),",
          "  cents: Type.Integer({ minimum: 0 }),",
          "}, { additionalProperties: false });",
          "",
          "export const TrustedOrdersResponse = Type.Object({",
          "  total: Type.Integer({ minimum: 0 }),",
          "  items: Type.Array(TrustedOrderItem),",
          "}, { additionalProperties: false });",
        ].join("\n"),
        "utf8",
      );
      await writeFile(
        join(project, "src/agent.module.ts"),
        [
          'import { Body, Controller, Get, Injectable, Module, Post, Query } from "./runtime";',
          'import { AgentEventChunk, RunPromptBody, StreamQuery, TrustedOrdersResponse } from "./contracts";',
          "",
          "export const lifecycleTracker = {",
          "  generatorFinallyCount: 0,",
          "  scopedDestroyedCount: 0,",
          "  scopedAliveDuringYield: false,",
          "  forceNanOnTrusted: false,",
          "  forceInvalidSseChunk: false,",
          "};",
          "",
          '@Injectable({ scope: "request" })',
          "export class ScopedStreamState {",
          "  alive = true;",
          "  onDestroy(): void {",
          "    this.alive = false;",
          "    lifecycleTracker.scopedDestroyedCount += 1;",
          "  }",
          "}",
          "",
          '@Injectable({ scope: "application" })',
          '@Controller("/agent")',
          "export class AgentController {",
          '  @Get("/events", { effect: false, query: StreamQuery, sse: AgentEventChunk })',
          '  async *events(@Query({ name: "topic" }) topic: string) {',
          "    try {",
          "      for (let seq = 0; seq < 5; seq += 1) {",
          "        if (lifecycleTracker.forceInvalidSseChunk && seq === 1) {",
          "          yield { seq: -999, kind: \"invalid\", text: \"bad\" };",
          "          return;",
          "        }",
          "        yield {",
          "          seq,",
          '          kind: seq === 4 ? ("done" as const) : ("delta" as const),',
          "          text: `${topic}:${seq}`,",
          '          internalSecret: "MUST_NOT_LEAK",',
          "        };",
          "      }",
          "    } finally {",
          "      lifecycleTracker.generatorFinallyCount += 1;",
          "    }",
          "  }",
          "",
          '  @Post("/run", {',
          "    body: RunPromptBody,",
          "    sse: AgentEventChunk,",
          '    contract: { response: "trusted-json" },',
          "  })",
          "  async *run(@Body() body: { prompt: string; count: number }) {",
          "    for (let i = 0; i < body.count; i += 1) {",
          "      yield {",
          "        seq: i,",
          '        kind: i + 1 === body.count ? ("done" as const) : ("delta" as const),',
          "        text: `${body.prompt}#${i}`,",
          "        _dbInternalRowId: 1000 + i,",
          "      };",
          "    }",
          "  }",
          "",
          '  @Get("/orders-fast", {',
          "    effect: false,",
          "    responses: { 200: TrustedOrdersResponse },",
          '    contract: { response: "trusted-json" },',
          "  })",
          "  listFast() {",
          "    return {",
          "      total: lifecycleTracker.forceNanOnTrusted ? Number.NaN : 2,",
          "      _sqlQueryMs: 0.42,",
          "      items: [",
          "        {",
          '          id: "550e8400-e29b-41d4-a716-446655440000",',
          '          code: "ORD-1",',
          "          cents: 1500,",
          '          _passwordHash: "secret_1",',
          "        },",
          "        {",
          '          id: "550e8400-e29b-41d4-a716-446655440001",',
          '          code: "ORD-2",',
          "          cents: 3200,",
          '          _passwordHash: "secret_2",',
          "        },",
          "      ],",
          "    };",
          "  }",
          "}",
          "",
          '@Injectable({ scope: "request" })',
          '@Controller("/scoped-agent")',
          "export class ScopedAgentController {",
          "  constructor(private readonly state: ScopedStreamState) {}",
          "",
          '  @Get("/stream", { effect: false, sse: AgentEventChunk })',
          "  async *stream() {",
          "    await Promise.resolve();",
          "    lifecycleTracker.scopedAliveDuringYield = this.state.alive;",
          '    yield { seq: 0, kind: "delta" as const, text: `alive=${String(this.state.alive)}` };',
          "    await Promise.resolve();",
          '    yield { seq: 1, kind: "done" as const, text: `alive=${String(this.state.alive)}` };',
          "  }",
          "}",
          "",
          "@Module({",
          '  name: "agent",',
          "  providers: [ScopedStreamState],",
          "  controllers: [AgentController, ScopedAgentController],",
          "})",
          "export class AgentModule {}",
        ].join("\n"),
        "utf8",
      );

      const compiled = await compileProject({
        rootDir: join(project, "src"),
        outDir: join(project, "generated"),
        hostTarget: "bun-native",
        generateClient: true,
        generateOpenApi: true,
        requireStaticAot: true,
        requireRouteContracts: true,
        strict: false,
      });
      expect(compiled.diagnostics.filter((d) => d.severity === "error")).toEqual([]);

      const coverage = inspectAotCoverage(compiled.graph);
      expect(coverage.summary.fullyStaticRoutes).toBe(4);
      expect(coverage.summary.fallbackRoutes).toBe(0);

      const appCode = await readFile(join(project, "generated/application.ts"), "utf8");
      const clientCode = await readFile(join(project, "generated/client.ts"), "utf8");
      const openApiCode = await readFile(join(project, "generated/openapi.ts"), "utf8");
      const contractsManifest = JSON.parse(
        await readFile(join(project, "generated/contracts.manifest.json"), "utf8"),
      ) as { routes: Array<{ path: string; sseSchema?: string }> };

      // Zero generated-any / TS strict compile diagnostics across all generated artifacts
      const generatedSafety = await scanGeneratedArtifacts(
        {
          "application.ts": appCode,
          "client.ts": clientCode,
          "openapi.ts": openApiCode,
        },
        false,
      );
      expect(generatedSafety).toEqual([]);

      // Verify static AOT tree-shaking & trusted-json codegen in application.ts
      expect(appCode).not.toContain("../src/contracts");
      expect(appCode).toContain("__aotSerialize_AgentEventChunk");
      expect(appCode).toContain("__aotSerializeTrusted_AgentEventChunk");
      expect(appCode).toContain("__aotSerializeTrusted_TrustedOrdersResponse");
      expect(appCode).toContain("sse: __aotSerialize_AgentEventChunk");
      expect(appCode).toContain("sse: __aotSerializeTrusted_AgentEventChunk");

      // Verify AsyncIterable<StaticDecode<typeof AgentEventChunk>> & CLIENT_STATIC_RESPONSE_DECODERS in client.ts
      expect(clientCode).toContain("export type AgentControllerEventsResponse = AsyncIterable<StaticDecode<typeof AgentEventChunk>>;");
      expect(clientCode).toContain("export type AgentControllerRunResponse = AsyncIterable<StaticDecode<typeof AgentEventChunk>>;");
      expect(clientCode).toContain("createSseAsyncIterable");
      expect(clientCode).toContain("CLIENT_STATIC_RESPONSE_DECODERS");

      // Verify contracts.manifest.json records sseSchema
      const eventsContractEntry = contractsManifest.routes.find((r) => r.path === "/agent/events");
      expect(eventsContractEntry?.sseSchema).toBe("AgentEventChunk");

      // Verify OpenAPI 3.1 emits text/event-stream with itemSchema + schema $ref
      const openApiMod = (await import(`${pathToFileURL(join(project, "generated/openapi.ts")).href}?t=${Date.now()}`)) as {
        createOpenApiDocument: () => {
          paths: Record<string, Record<string, { responses: Record<string, { content?: Record<string, Record<string, unknown>> }> }>>;
          components: { schemas: Record<string, unknown> };
        };
      };
      const openApiDoc = openApiMod.createOpenApiDocument();
      const events200 = openApiDoc.paths["/agent/events"]?.["get"]?.responses["200"];
      expect(events200?.content?.["text/event-stream"]).toEqual({
        itemSchema: { $ref: "#/components/schemas/AgentEventChunk" },
        schema: { $ref: "#/components/schemas/AgentEventChunk" },
      });
      expect(openApiDoc.components.schemas["AgentEventChunk"]).toBeDefined();

      // Spin up in-process createBunNativeApplication + generated createApiClient & createProcedureClient
      const agentSourceMod = (await import(pathToFileURL(join(project, "src/agent.module.ts")).href)) as {
        lifecycleTracker: {
          generatorFinallyCount: number;
          scopedDestroyedCount: number;
          scopedAliveDuringYield: boolean;
          forceNanOnTrusted: boolean;
          forceInvalidSseChunk: boolean;
        };
      };
      const generatedApp = (await import(`${pathToFileURL(join(project, "generated/application.ts")).href}?t=${Date.now()}`)) as {
        createCompiledModules: () => readonly unknown[];
      };
      const generatedClient = (await import(`${pathToFileURL(join(project, "generated/client.ts")).href}?t=${Date.now()}`)) as {
        ApiClientError: new (...args: unknown[]) => Error & { code: string; status: number };
        createApiClient: (cfg: {
          baseUrl?: string;
          fetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
        }) => {
          agent: {
            events: (opts: { query: { topic: string } }) => Promise<AsyncIterable<{ seq: number; kind: "delta" | "done"; text: string }>>;
            listFast: () => Promise<{ total: number; items: Array<{ id: string; code: string; cents: number }> }>;
          };
          scopedAgent: {
            stream: () => Promise<AsyncIterable<{ seq: number; kind: "delta" | "done"; text: string }>>;
          };
          procedureClient: {
            agent: {
              run: {
                mutate: (opts: { body: { prompt: string; count: number } }) => Promise<AsyncIterable<{ seq: number; kind: "delta" | "done"; text: string }>>;
              };
            };
          };
        };
      };
      const hostMod = (await import(pathToFileURL(resolve(import.meta.dir, "../../host/src/index.ts")).href)) as {
        createBunNativeApplication: (opts: {
          modules: readonly unknown[];
          requireStaticValidators?: boolean;
        }) => {
          initialize: () => Promise<void>;
          destroy: () => Promise<void>;
          fetch: (request: Request) => Response | Promise<Response>;
        };
      };

      const app = hostMod.createBunNativeApplication({
        modules: generatedApp.createCompiledModules(),
        requireStaticValidators: true,
      });
      await app.initialize();
      try {
        // Verify raw SSE headers directly on app.fetch
        const rawSseRes = await app.fetch(new Request("http://localhost/agent/events?topic=headers"));
        expect(rawSseRes.status).toBe(200);
        expect(rawSseRes.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
        expect(rawSseRes.headers.get("cache-control")).toBe("no-cache");
        expect(rawSseRes.headers.get("connection")).toBe("keep-alive");
        const rawSseText = await rawSseRes.text();
        expect(rawSseText).toContain('data: {"seq":0,"kind":"delta","text":"headers:0"}\n\n');
        expect(rawSseText).not.toContain("MUST_NOT_LEAK");
        expect(agentSourceMod.lifecycleTracker.generatorFinallyCount).toBe(1);

        const client = generatedClient.createApiClient({
          baseUrl: "http://localhost",
          fetch: (input, init) => Promise.resolve(app.fetch(new Request(input, init))),
        });

        // 1. Full stream consumption over client.agent.events
        const collected: Array<{ seq: number; kind: "delta" | "done"; text: string }> = [];
        for await (const chunk of await client.agent.events({ query: { topic: "compile" } })) {
          collected.push(chunk);
        }
        expect(collected).toEqual([
          { seq: 0, kind: "delta", text: "compile:0" },
          { seq: 1, kind: "delta", text: "compile:1" },
          { seq: 2, kind: "delta", text: "compile:2" },
          { seq: 3, kind: "delta", text: "compile:3" },
          { seq: 4, kind: "done", text: "compile:4" },
        ]);
        expect(agentSourceMod.lifecycleTracker.generatorFinallyCount).toBe(2);

        // 2. Early consumer `break` cancels stream and invokes server generator `finally`
        const partial: Array<{ seq: number; kind: "delta" | "done"; text: string }> = [];
        for await (const chunk of await client.agent.events({ query: { topic: "early" } })) {
          partial.push(chunk);
          if (chunk.seq === 1) break;
        }
        expect(partial).toHaveLength(2);
        expect(agentSourceMod.lifecycleTracker.generatorFinallyCount).toBe(3);

        // 3. procedureClient.agent.run.mutate combining `sse` + `contract: { response: "trusted-json" }`
        const runChunks: Array<{ seq: number; kind: "delta" | "done"; text: string }> = [];
        for await (const chunk of await client.procedureClient.agent.run.mutate({
          body: { prompt: "plan", count: 3 },
        })) {
          runChunks.push(chunk);
        }
        expect(runChunks).toEqual([
          { seq: 0, kind: "delta", text: "plan#0" },
          { seq: 1, kind: "delta", text: "plan#1" },
          { seq: 2, kind: "done", text: "plan#2" },
        ]);

        // 4. Request-scoped SSE route keeps request scope alive during yields and destroys after stream close
        const destroyedBeforeScopedStream = agentSourceMod.lifecycleTracker.scopedDestroyedCount;
        const scopedChunks: Array<{ seq: number; kind: "delta" | "done"; text: string }> = [];
        for await (const chunk of await client.scopedAgent.stream()) {
          scopedChunks.push(chunk);
        }
        expect(agentSourceMod.lifecycleTracker.scopedAliveDuringYield).toBe(true);
        expect(scopedChunks).toEqual([
          { seq: 0, kind: "delta", text: "alive=true" },
          { seq: 1, kind: "done", text: "alive=true" },
        ]);
        // Allow deferred microtask cleanup to settle
        await new Promise((r) => setTimeout(r, 10));
        expect(agentSourceMod.lifecycleTracker.scopedDestroyedCount).toBe(destroyedBeforeScopedStream + 1);

        // 5. Unary `contract: { response: "trusted-json" }` strips extra DB columns in O(K) and guards NaN
        const orders = await client.agent.listFast();
        expect(orders).toEqual({
          total: 2,
          items: [
            { id: "550e8400-e29b-41d4-a716-446655440000", code: "ORD-1", cents: 1500 },
            { id: "550e8400-e29b-41d4-a716-446655440001", code: "ORD-2", cents: 3200 },
          ],
        });

        agentSourceMod.lifecycleTracker.forceNanOnTrusted = true;
        const nanRes = await app.fetch(new Request("http://localhost/agent/orders-fast"));
        agentSourceMod.lifecycleTracker.forceNanOnTrusted = false;
        expect(nanRes.status).toBe(500);
        expect(await nanRes.json()).toMatchObject({ code: "RESPONSE_VALIDATION_ERROR" });

        // 6. Client W3C SSE parser handles comments, CRLF, multi-line data, [DONE] sentinel, and invalid chunk rejection
        const customWireClient = generatedClient.createApiClient({
          baseUrl: "http://localhost",
          fetch: async () =>
            new Response(
              [
                ": keep-alive ping\r\n",
                "event: token\r\n",
                "data: {\r\n",
                'data: "seq": 7, "kind": "delta", "text": "multi", "extraWire": 1\r\n',
                "data: }\r\n",
                "\r\n",
                "data: [DONE]\r\n\r\n",
                'data: {"seq":99,"kind":"done","text":"after-done"}\r\n\r\n',
              ].join(""),
              {
                status: 200,
                headers: { "content-type": "text/event-stream; charset=utf-8" },
              },
            ),
        });
        const wireEvents: Array<{ seq: number; kind: "delta" | "done"; text: string }> = [];
        for await (const ev of await customWireClient.agent.events({ query: { topic: "wire" } })) {
          wireEvents.push(ev);
        }
        expect(wireEvents).toEqual([{ seq: 7, kind: "delta", text: "multi" }]);

        const invalidChunkClient = generatedClient.createApiClient({
          baseUrl: "http://localhost",
          fetch: async () =>
            new Response('data: {"seq":"not-an-int","kind":"delta","text":"bad"}\n\n', {
              status: 200,
              headers: { "content-type": "text/event-stream" },
            }),
        });
        let caughtError: unknown;
        try {
          for await (const _ev of await invalidChunkClient.agent.events({ query: { topic: "bad" } })) {
            // Should throw on invalid chunk
          }
        } catch (err) {
          caughtError = err;
        }
        expect(caughtError).toBeInstanceOf(generatedClient.ApiClientError);
        expect((caughtError as { code?: string }).code).toBe("API_RESPONSE_INVALID");
      } finally {
        await app.destroy();
      }
    } finally {
      await rm(project, { recursive: true, force: true });
    }
  }, 60_000);

  test("diagnoses conflicting sse + response schemas (SC3026) and opaque trusted-json contracts (SC4002)", async () => {
    const project = await mkdtemp(join(tmpdir(), "compiler-sse-trusted-diag-"));
    try {
      await linkFixtureNodeModules(project);
      await mkdir(join(project, "src"), { recursive: true });
      await writeFile(
        join(project, "tsconfig.json"),
        FIXTURE_TSCONFIG.replace('"strict": true', '"strict": true, "skipLibCheck": true, "types": []'),
        "utf8",
      );
      await writeFile(
        join(project, "src/runtime.ts"),
        [
          "export function Module(_o?: unknown): ClassDecorator { return () => {}; }",
          "export function Controller(_p?: string, _o?: unknown): ClassDecorator { return () => {}; }",
          "export function Get(_p?: string, _o?: unknown): MethodDecorator { return () => {}; }",
        ].join("\n"),
        "utf8",
      );
      await writeFile(
        join(project, "src/bad.module.ts"),
        [
          'import { Type } from "typebox";',
          'import { Controller, Get, Module } from "./runtime";',
          "export const ChunkSchema = Type.Object({ text: Type.String() });",
          "export const OpaqueSchema = Type.Unknown();",
          '@Controller("/bad")',
          "export class BadController {",
          '  @Get("/conflict", { effect: false, sse: ChunkSchema, response: ChunkSchema })',
          "  conflict() { return []; }",
          "",
          '  @Get("/opaque-trusted", { effect: false, responses: { 200: OpaqueSchema }, contract: { response: "trusted-json" } })',
          "  opaqueTrusted() { return {}; }",
          "}",
          '@Module({ name: "bad", controllers: [BadController] })',
          "export class BadModule {}",
        ].join("\n"),
        "utf8",
      );

      const result = await compileProject({
        rootDir: join(project, "src"),
        outDir: join(project, "generated"),
        requireRouteContracts: true,
        strict: false,
      });
      expect(
        result.diagnostics.some(
          (d) => d.code === "conflicting-route-response-schema" && d.errorCode === "SC3026" && d.severity === "error",
        ),
      ).toBe(true);
      expect(
        result.diagnostics.some(
          (d) => d.code === "route-contract-unverified" && d.severity === "error",
        ),
      ).toBe(true);
    } finally {
      await rm(project, { recursive: true, force: true });
    }
  });
});
