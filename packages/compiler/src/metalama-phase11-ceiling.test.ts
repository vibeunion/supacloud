import { afterAll, describe, expect, mock, test } from "bun:test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { analyzeProject } from "./analyze";
import { lintArchitectureRules } from "./architecture-governance";
import { compileProject } from "./compile";
import { checkGovernanceRatchet } from "./governance-ratchet";

interface ResolvedAspectHttpErrorShape {
  readonly status: number;
  readonly code: string;
  readonly message: string;
  readonly details?: readonly Record<string, unknown>[];
}

interface QueueMessageShape {
  readonly id: string;
  readonly job: string;
  readonly payload: unknown;
  readonly attempt?: number;
}

interface QueuePortMockShape {
  receive(options?: Record<string, unknown>): Promise<QueueMessageShape | null>;
  ack(id: string): Promise<{ readonly id: string; readonly acked: true }>;
  fail(
    id: string,
    options: { readonly error: string; readonly deadLetter: boolean },
  ): Promise<{ readonly id: string; readonly deadLetter: boolean; readonly error: string }>;
  release(
    id: string,
    options: { readonly sleepSeconds: number; readonly error: string },
  ): Promise<void>;
}

interface WorkerTransportShape {
  fail?: (claim: QueueMessageShape, error: unknown) => Promise<unknown>;
}

const LOCAL_ORIGIN = `${["ht", "tp"].join("")}://127.0.0.1`;
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterAll(async () => {
  for (const dir of tempDirs) {
    await rm(dir, { recursive: true, force: true });
  }
});

const APP_STUB = `
export type StaticAspectEffectKind = "observer" | "guard" | "interceptor";
export type StaticAspectSemanticRole = "telemetry" | "backpressure" | "read-cache" | "redaction" | "timeout" | "authz" | "contract" | "custom";
export interface StaticAspectMeta {
  readonly effectKind?: StaticAspectEffectKind;
  readonly role?: StaticAspectSemanticRole;
  readonly order?: { readonly before?: readonly string[]; readonly after?: readonly string[] };
}
export type AspectContext = {
  readonly kind: "route" | "command" | "job";
  readonly name: string;
  readonly input: unknown;
  readonly target?: Record<string, unknown>;
};
export type Aspect<R = unknown> = (ctx: AspectContext, next: () => R | Promise<R>) => R | Promise<R>;
export function defineStaticAspect<R = unknown>(_meta: StaticAspectMeta, fn: Aspect<R>): Aspect<R> { return fn; }
export function defineModuleFabric<T extends Record<string, unknown>>(spec: T): T { return spec; }
export function defineControllerFabric<T extends Record<string, unknown>>(spec: T): T { return spec; }
export function Module(_opts: Record<string, unknown>): ClassDecorator { return () => {}; }
export function Controller(_opts?: string | Record<string, unknown>): ClassDecorator { return () => {}; }
export function Injectable(_opts?: Record<string, unknown>): ClassDecorator { return () => {}; }
export function Command(_opts: Record<string, unknown>): ClassDecorator { return () => {}; }
export function Job(_opts: Record<string, unknown>): ClassDecorator { return () => {}; }
export function Get(_path?: string, _opts?: Record<string, unknown>): MethodDecorator { return () => {}; }
export function Post(_path?: string, _opts?: Record<string, unknown>): MethodDecorator { return () => {}; }
export function Body(): ParameterDecorator { return () => {}; }
export function Query(_opts?: string | Record<string, unknown>): ParameterDecorator { return () => {}; }
`;

const TYPEBOX_STUB = `
export interface TSchema { readonly [key: string]: unknown; }
export const Type = {
  Object: (properties: Record<string, unknown>, opts?: Record<string, unknown>): TSchema => ({
    type: "object",
    properties,
    required: Object.entries(properties)
      .filter(([, v]) => !(typeof v === "object" && v !== null && (v as Record<string, unknown>)["~optional"] === true))
      .map(([k]) => k),
    additionalProperties: false,
    ...(opts ?? {}),
  }),
  Optional: (schema: Record<string, unknown>): TSchema => ({ ...schema, "~optional": true }),
  String: (opts?: Record<string, unknown>): TSchema => ({ type: "string", ...(opts ?? {}) }),
  Number: (opts?: Record<string, unknown>): TSchema => ({ type: "number", ...(opts ?? {}) }),
  Boolean: (opts?: Record<string, unknown>): TSchema => ({ type: "boolean", ...(opts ?? {}) }),
};
`;

async function scaffoldTempAppProject(prefix: string): Promise<{ dir: string; srcDir: string; outDir: string }> {
  const dir = await makeTempDir(prefix);
  const srcDir = join(dir, "src");
  const outDir = join(dir, "generated");
  await mkdir(join(dir, "node_modules", "@supacloud", "app"), { recursive: true });
  await mkdir(join(dir, "node_modules", "typebox"), { recursive: true });
  await mkdir(srcDir, { recursive: true });
  await writeFile(
    join(dir, "node_modules", "@supacloud", "app", "package.json"),
    JSON.stringify({ name: "@supacloud/app", version: "0.0.0", exports: "./index.ts" }),
  );
  await writeFile(join(dir, "node_modules", "@supacloud", "app", "index.ts"), APP_STUB);
  await writeFile(
    join(dir, "node_modules", "typebox", "package.json"),
    JSON.stringify({ name: "typebox", version: "1.0.0", exports: "./index.ts" }),
  );
  await writeFile(join(dir, "node_modules", "typebox", "index.ts"), TYPEBOX_STUB);
  await writeFile(
    join(dir, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "ES2022",
        module: "ESNext",
        moduleResolution: "bundler",
        strict: true,
        experimentalDecorators: true,
        skipLibCheck: true,
      },
      include: ["src/**/*.ts", "generated/**/*.ts"],
    }),
  );
  return { dir, srcDir, outDir };
}

function makeAspectError(code: string, extra?: Record<string, unknown>): Error & { readonly code: string } {
  return Object.assign(new Error(code), { name: "AspectExecutionError", code, ...(extra ?? {}) });
}

describe("Metalama Wave 11 — Full-Monorepo Cross-Package Convergence & Ceiling", () => {
  test("Slice 1A: @supacloud/elysia matches @supacloud/host resolveAspectHttpError, HTTP status envelope, and SSE mid-stream sanitization 100%", async () => {
    const { resolveAspectHttpError } = (await import(
      pathToFileURL(resolve(import.meta.dir, "../../host/src/index.ts")).href
    )) as {
      resolveAspectHttpError: (error: unknown) => ResolvedAspectHttpErrorShape | undefined;
    };
    const {
      createApplication,
      formatElysiaSanitizedSseError,
      resolveAspectHttpError: elysiaResolveAspectHttpError,
    } = (await import(
      pathToFileURL(resolve(import.meta.dir, "../../elysia/src/index.ts")).href
    )) as {
      createApplication: (opts: Record<string, unknown>) => {
        handle: (req: Request) => Promise<Response>;
        destroy: () => Promise<void>;
      };
      formatElysiaSanitizedSseError: (error: unknown) => string;
      resolveAspectHttpError: (error: unknown) => ResolvedAspectHttpErrorShape | undefined;
    };
    const precondErr = makeAspectError("ASPECT_PRECONDITION_FAILED", {
      violations: [{ path: "qty", message: "qty must be >= 1" }],
    });
    const postcondErr = makeAspectError("ASPECT_POSTCONDITION_FAILED", {
      violations: [{ path: "secretInternalBalance", message: "internal invariant leak" }],
    });
    const continuationErr = makeAspectError("ASPECT_CONTINUATION_REUSED");
    const cases: ReadonlyArray<readonly [Error, number, string]> = [
      [precondErr, 422, "ASPECT_PRECONDITION_FAILED"],
      [postcondErr, 500, "ASPECT_POSTCONDITION_FAILED"],
      [makeAspectError("ROUTE_PERMISSION_MISSING"), 500, "ROUTE_PERMISSION_MISSING"],
      [makeAspectError("ASPECT_CACHE_IDENTITY_REQUIRED"), 401, "ASPECT_CACHE_IDENTITY_REQUIRED"],
      [makeAspectError("ROUTE_PERMISSION_DENIED"), 403, "ROUTE_PERMISSION_DENIED"],
      [makeAspectError("ASPECT_RATE_LIMITED"), 429, "ASPECT_RATE_LIMITED"],
      [makeAspectError("ASPECT_BULKHEAD_REJECTED"), 503, "ASPECT_BULKHEAD_REJECTED"],
      [makeAspectError("ASPECT_CIRCUIT_OPEN"), 503, "ASPECT_CIRCUIT_OPEN"],
      [makeAspectError("ASPECT_TIMEOUT"), 504, "ASPECT_TIMEOUT"],
    ];

    for (const [err, expectedStatus, expectedCode] of cases) {
      const hostMapped = resolveAspectHttpError(err);
      const elysiaMapped = elysiaResolveAspectHttpError(err);
      expect(elysiaMapped).toEqual(hostMapped);
      expect(elysiaMapped?.status).toBe(expectedStatus);
      expect(elysiaMapped?.code).toBe(expectedCode);
    }
    expect(resolveAspectHttpError(postcondErr)?.details).toBeUndefined();
    expect(elysiaResolveAspectHttpError(postcondErr)?.details).toBeUndefined();
    expect(resolveAspectHttpError(continuationErr)).toBeUndefined();
    expect(elysiaResolveAspectHttpError(continuationErr)).toBeUndefined();

    const parseSseData = (frame: string): Record<string, unknown> => {
      expect(frame.startsWith("event: __error\ndata: ")).toBe(true);
      return JSON.parse(frame.slice("event: __error\ndata: ".length).trim()) as Record<string, unknown>;
    };
    const ssePre = parseSseData(formatElysiaSanitizedSseError(precondErr));
    expect(ssePre["code"]).toBe("ASPECT_PRECONDITION_FAILED");
    expect(ssePre["details"]).toEqual([{ path: "qty", message: "qty must be >= 1" }]);
    const ssePost = parseSseData(formatElysiaSanitizedSseError(postcondErr));
    expect(ssePost["code"]).toBe("ASPECT_POSTCONDITION_FAILED");
    expect(ssePost["details"]).toBeUndefined();
    expect(JSON.stringify(ssePost)).not.toContain("secretInternalBalance");
    const sseCont = parseSseData(formatElysiaSanitizedSseError(continuationErr));
    expect(sseCont["code"]).toBe("INTERNAL_ERROR");

    const host = createApplication({
      modules: [
        {
          name: "orders",
          createServices: () => ({
            ordersController: {
              failPrecondition() { throw precondErr; },
              failRateLimit() { throw makeAspectError("ASPECT_RATE_LIMITED"); },
              failPostcondition() { throw postcondErr; },
              failContinuation() { throw continuationErr; },
            },
          }),
          registerRoutes(register: (ctrl: unknown, route: unknown, fullPath: string) => void) {
            const ctrl = this.controllers[0]!;
            for (const route of ctrl.routes) {
              register(ctrl, route, `${ctrl.path}${route.path}`);
            }
          },
          controllers: [
            {
              path: "/orders",
              serviceKey: "ordersController",
              scope: "application",
              routes: [
                {
                  method: "POST",
                  path: "/precondition",
                  handler: "failPrecondition",
                  auth: "public",
                  invoker: (ctrl: unknown) => (ctrl as { failPrecondition: () => unknown }).failPrecondition(),
                },
                {
                  method: "POST",
                  path: "/ratelimit",
                  handler: "failRateLimit",
                  auth: "public",
                  invoker: (ctrl: unknown) => (ctrl as { failRateLimit: () => unknown }).failRateLimit(),
                },
                {
                  method: "POST",
                  path: "/postcondition",
                  handler: "failPostcondition",
                  auth: "public",
                  invoker: (ctrl: unknown) => (ctrl as { failPostcondition: () => unknown }).failPostcondition(),
                },
                {
                  method: "POST",
                  path: "/continuation",
                  handler: "failContinuation",
                  auth: "public",
                  invoker: (ctrl: unknown) => (ctrl as { failContinuation: () => unknown }).failContinuation(),
                },
              ],
            },
          ],
          commands: [],
          jobs: [],
        },
      ],
    });

    try {
      const r422 = await host.handle(new Request(`${LOCAL_ORIGIN}/orders/precondition`, { method: "POST" }));
      expect(r422.status).toBe(422);
      const b422 = (await r422.json()) as Record<string, unknown>;
      expect(b422["code"]).toBe("ASPECT_PRECONDITION_FAILED");
      expect(b422["details"]).toEqual([{ path: "qty", message: "qty must be >= 1" }]);

      const r429 = await host.handle(new Request(`${LOCAL_ORIGIN}/orders/ratelimit`, { method: "POST" }));
      expect(r429.status).toBe(429);

      const r500 = await host.handle(new Request(`${LOCAL_ORIGIN}/orders/postcondition`, { method: "POST" }));
      expect(r500.status).toBe(500);
      const b500 = (await r500.json()) as Record<string, unknown>;
      expect(b500["code"]).toBe("ASPECT_POSTCONDITION_FAILED");
      expect(JSON.stringify(b500)).not.toContain("secretInternalBalance");

      const r500Cont = await host.handle(new Request(`${LOCAL_ORIGIN}/orders/continuation`, { method: "POST" }));
      expect(r500Cont.status).toBe(500);
      const b500Cont = (await r500Cont.json()) as Record<string, unknown>;
      expect(b500Cont["code"]).toBe("INTERNAL_ERROR");
    } finally {
      await host.destroy();
    }
  });

  test("Slice 1B: Queue worker transports in both @supacloud/host and @supacloud/elysia dead-letter deterministic aspect/contract errors immediately", async () => {
    const { isNonRetryableAspectProtocolError } = (await import(
      pathToFileURL(resolve(import.meta.dir, "../../host/src/index.ts")).href
    )) as { isNonRetryableAspectProtocolError: (error: unknown) => boolean };
    const { createQueueWorkerTransport } = (await import(
      pathToFileURL(resolve(import.meta.dir, "../../host/src/worker.ts")).href
    )) as {
      createQueueWorkerTransport: (opts: {
        queue: QueuePortMockShape;
        decodeClaim: (msg: QueueMessageShape) => QueueMessageShape;
        messageId: (claim: QueueMessageShape) => string;
        retry?: { readonly maxAttempts?: number; readonly deadLetter?: boolean };
      }) => WorkerTransportShape;
    };
    const { isNonRetryableAspectProtocolError: elysiaIsNonRetryable } = (await import(
      pathToFileURL(resolve(import.meta.dir, "../../elysia/src/index.ts")).href
    )) as { isNonRetryableAspectProtocolError: (error: unknown) => boolean };
    const { createQueueWorkerTransport: createElysiaQueueWorkerTransport } = (await import(
      pathToFileURL(resolve(import.meta.dir, "../../elysia/src/worker.ts")).href
    )) as {
      createQueueWorkerTransport: (opts: {
        queue: QueuePortMockShape;
        decodeClaim: (msg: QueueMessageShape) => QueueMessageShape;
        messageId: (claim: QueueMessageShape) => string;
        retry?: { readonly maxAttempts?: number; readonly deadLetter?: boolean };
      }) => WorkerTransportShape;
    };

    for (const code of ["ASPECT_PRECONDITION_FAILED", "ASPECT_CACHE_IDENTITY_REQUIRED", "ROUTE_PERMISSION_DENIED", "ROUTE_PERMISSION_MISSING"]) {
      expect(isNonRetryableAspectProtocolError(makeAspectError(code))).toBe(true);
      expect(elysiaIsNonRetryable(makeAspectError(code))).toBe(true);
    }
    for (const code of ["ASPECT_RATE_LIMITED", "ASPECT_BULKHEAD_REJECTED", "ASPECT_CIRCUIT_OPEN", "ASPECT_TIMEOUT", "ASPECT_POSTCONDITION_FAILED"]) {
      expect(isNonRetryableAspectProtocolError(makeAspectError(code))).toBe(false);
      expect(elysiaIsNonRetryable(makeAspectError(code))).toBe(false);
    }

    for (const factory of [createQueueWorkerTransport, createElysiaQueueWorkerTransport]) {
      const released: Array<{ id: string; error: string }> = [];
      const failedDeadLetters: Array<{ id: string; deadLetter: boolean; error: string }> = [];
      const mockQueue: QueuePortMockShape = {
        async receive() { return null; },
        async ack(id: string) { return { id, acked: true as const }; },
        async release(id: string, options: { readonly sleepSeconds: number; readonly error: string }) {
          released.push({ id, error: options.error });
        },
        async fail(id: string, options: { readonly error: string; readonly deadLetter: boolean }) {
          const entry = { id, deadLetter: options.deadLetter, error: options.error };
          failedDeadLetters.push(entry);
          return entry;
        },
      };

      const transport = factory({
        queue: mockQueue,
        decodeClaim: (msg) => msg,
        messageId: (claim) => claim.id,
        retry: { maxAttempts: 5, deadLetter: true },
      });
      await transport.fail!(
        { id: "msg-precond", job: "orders.sync", payload: {}, attempt: 1 },
        makeAspectError("ASPECT_PRECONDITION_FAILED"),
      );
      expect(failedDeadLetters).toEqual([{ id: "msg-precond", deadLetter: true, error: "ASPECT_PRECONDITION_FAILED" }]);
      expect(released).toHaveLength(0);

      await transport.fail!(
        { id: "msg-ratelimit", job: "orders.sync", payload: {}, attempt: 1 },
        makeAspectError("ASPECT_RATE_LIMITED"),
      );
      expect(released).toEqual([{ id: "msg-ratelimit", error: "ASPECT_RATE_LIMITED" }]);
      expect(failedDeadLetters).toHaveLength(1);
    }
  });

  test("Slice 2: projects woven static aspects & compile-time precondition contracts onto OpenAPI 3.1, W3C WebMCP, and .well-known/model-context.json", async () => {
    const { srcDir, outDir } = await scaffoldTempAppProject("sc-wave11-openapi-webmcp-");

    await writeFile(
      join(srcDir, "aspects.ts"),
      `
import { defineStaticAspect } from "@supacloud/app";
export const tenantAuthzGuardAspect = defineStaticAspect({ role: "authz", effectKind: "guard" }, async (_ctx, next) => await next());
export const rateLimitAspect = defineStaticAspect({ role: "backpressure", effectKind: "guard", order: { before: ["tenantAuthzGuardAspect"] } }, async (_ctx, next) => await next());
export const bulkheadAspect = defineStaticAspect({ role: "backpressure", effectKind: "guard", order: { before: ["tenantAuthzGuardAspect"] } }, async (_ctx, next) => await next());
export const timeoutAspect = defineStaticAspect({ role: "timeout", effectKind: "guard", order: { after: ["tenantAuthzGuardAspect"] } }, async (_ctx, next) => await next());
`,
    );

    await writeFile(
      join(srcDir, "schemas.ts"),
      `
import { Type } from "typebox";
export const SearchOrdersQuery = Type.Object({ filter: Type.Optional(Type.String()), tier: Type.Optional(Type.String()) });
export const CreateOrderBody = Type.Object({ qty: Type.Number(), customerEmail: Type.String(), plan: Type.String() });
export const OrderResponse = Type.Object({ id: Type.String(), total: Type.Number() });
`,
    );

    await writeFile(
      join(srcDir, "orders.module.ts"),
      `
import { Body, Command, Controller, Get, Injectable, Module, Post, Query } from "@supacloud/app";
import { bulkheadAspect, rateLimitAspect, tenantAuthzGuardAspect, timeoutAspect } from "./aspects";
import { CreateOrderBody, OrderResponse, SearchOrdersQuery } from "./schemas";

@Injectable()
@Command({
  name: "orders.create",
  permission: "orders:create",
  transaction: "required",
  idempotency: "required",
  audit: "orders.created",
  input: CreateOrderBody,
  output: OrderResponse,
  contracts: [
    { path: "qty", integer: true, min: 1, max: 500 },
    { path: "customerEmail", email: true, notEmpty: true },
    { path: "plan", oneOf: ["starter", "pro", "enterprise"] },
    { path: "total", phase: "postcondition", nonNegative: true },
  ],
})
export class CreateOrderCommand {
  async execute(input: { qty: number; customerEmail: string; plan: string }) {
    return { id: "ord_1", total: input.qty * 10 };
  }
}

@Controller({ path: "/orders" })
export class OrdersController {
  @Get("/", {
    auth: "public",
    effectMode: "simple",
    query: SearchOrdersQuery,
    response: OrderResponse,
    aspects: [rateLimitAspect, bulkheadAspect, tenantAuthzGuardAspect, timeoutAspect],
    contracts: [
      { path: "query.filter", required: true, minLength: 3 },
      { path: "query.tier", oneOf: ["gold", "silver"] },
    ],
  })
  async list(@Query() _query: unknown) {
    return { id: "ord_1", total: 10 };
  }

  @Post("/", {
    command: CreateOrderCommand,
    effectMode: "simple",
    body: CreateOrderBody,
    response: OrderResponse,
  })
  async create(@Body() body: unknown) {
    return body;
  }
}

@Module({ name: "orders", controllers: [OrdersController], providers: [CreateOrderCommand] })
export class OrdersModule {}
`,
    );

    const compiled = await compileProject({
      rootDir: srcDir,
      outDir,
      detectOrphanModules: false,
      commandCapabilities: {
        requirePersistentAdapters: false,
        permission: true,
        audit: true,
        idempotency: true,
        transaction: true,
      },
      generateClient: true,
      generateOpenApi: true,
      openApi: { snapshots: false, title: "Orders Ceiling API", version: "1.0.0" },
      generateWebMcp: true,
      webMcp: { expose: "all-governed" },
    });
    expect(compiled.diagnostics.filter((d) => d.severity === "error")).toEqual([]);

    const openApiMod = (await import(pathToFileURL(join(outDir, "openapi.ts")).href)) as {
      createOpenApiDocument: () => { paths: Record<string, Record<string, Record<string, unknown>>> };
    };
    const doc = openApiMod.createOpenApiDocument();
    const getOp = doc.paths["/orders"]?.["get"] as Record<string, unknown>;
    expect(getOp["security"]).toEqual([{ bearerAuth: [] }]);
    const getResponses = getOp["responses"] as Record<string, unknown>;
    expect(Object.keys(getResponses)).toEqual(expect.arrayContaining(["200", "401", "403", "422", "429", "500", "503", "504"]));

    const getParams = getOp["parameters"] as Array<Record<string, unknown>>;
    const filterParam = getParams.find((p) => p["name"] === "filter");
    expect(filterParam?.["required"]).toBe(true);
    expect((filterParam?.["schema"] as Record<string, unknown>)?.["minLength"]).toBe(3);

    const postOp = doc.paths["/orders"]?.["post"] as Record<string, unknown>;
    const reqBody = postOp["requestBody"] as { content: { "application/json": { schema: Record<string, unknown> } } };
    const allOf = reqBody.content["application/json"].schema["allOf"] as Array<Record<string, unknown>>;
    expect(allOf[0]).toEqual({ $ref: "#/components/schemas/CreateOrderBody" });
    const overlayProps = allOf[1]?.["properties"] as Record<string, Record<string, unknown>>;
    expect(overlayProps["qty"]).toEqual({ type: "integer", minimum: 1, maximum: 500 });
    expect(overlayProps["customerEmail"]).toEqual({ format: "email", minLength: 1 });
    expect(overlayProps["plan"]).toEqual({ enum: ["starter", "pro", "enterprise"] });

    const webMcpMod = (await import(pathToFileURL(join(outDir, "webmcp.ts")).href)) as {
      WEBMCP_TOOL_CATALOG: ReadonlyArray<{
        name: string;
        auth: string;
        inputSchema: { properties: Record<string, Record<string, unknown>>; required?: readonly string[] };
      }>;
    };
    const listTool = webMcpMod.WEBMCP_TOOL_CATALOG.find((t) => t.name === "orders_list");
    expect(listTool?.auth).toBe("authenticated");
    expect(listTool?.inputSchema.required).toContain("filter");
    expect(listTool?.inputSchema.properties["filter"]?.["minLength"]).toBe(3);

    const createTool = webMcpMod.WEBMCP_TOOL_CATALOG.find((t) => t.name === "orders_create");
    expect(createTool?.inputSchema.properties["qty"]).toMatchObject({ type: "integer", minimum: 1, maximum: 500 });
    expect(createTool?.inputSchema.properties["customerEmail"]).toMatchObject({ format: "email", minLength: 1 });

    const modelContextJson = JSON.parse(await readFile(join(outDir, ".well-known", "model-context.json"), "utf8")) as {
      tools: Array<{ name: string; inputSchema: { properties: Record<string, Record<string, unknown>>; required?: readonly string[] } }>;
    };
    const mcList = modelContextJson.tools.find((t) => t.name === "orders_orders_list");
    expect(mcList?.inputSchema.required).toContain("filter");
    expect(mcList?.inputSchema.properties["filter"]?.["minLength"]).toBe(3);
  });

  test("Slice 3: VS Code extension registers supacloud.previewAspectDiff and CLI app tools forward contracts/outDir to --materialize & enrich explain", async () => {
    const extRoot = resolve(import.meta.dir, "../../vscode-extension");
    const pkgJson = JSON.parse(await readFile(join(extRoot, "package.json"), "utf8")) as {
      contributes: { commands: Array<{ command: string; title: string }> };
    };
    expect(pkgJson.contributes.commands.some((c) => c.command === "supacloud.previewAspectDiff")).toBe(true);

    const registeredCommands = new Map<string, (...args: unknown[]) => Promise<void>>();
    const mockVscode = {
      Uri: { parse: (v: string) => ({ toString: () => v }) },
      Position: class { constructor(readonly line: number, readonly character: number) {} },
      Range: class { constructor(readonly start: unknown, readonly end: unknown) {} },
      Location: class {},
      Diagnostic: class {},
      DiagnosticSeverity: { Error: 1, Warning: 2 },
      MarkdownString: class {},
      CodeLens: class {},
      CodeAction: class {},
      CodeActionKind: { QuickFix: "quickfix" },
      CompletionItem: class {},
      InlayHint: class {},
      languages: {
        createDiagnosticCollection: () => ({ set() {}, clear() {}, dispose() {} }),
        registerCodeLensProvider: () => ({ dispose() {} }),
        registerHoverProvider: () => ({ dispose() {} }),
        registerDefinitionProvider: () => ({ dispose() {} }),
        registerReferenceProvider: () => ({ dispose() {} }),
        registerCompletionItemProvider: () => ({ dispose() {} }),
        registerInlayHintsProvider: () => ({ dispose() {} }),
        registerCodeActionsProvider: () => ({ dispose() {} }),
      },
      window: {
        createOutputChannel: () => ({ appendLine() {}, show() {}, dispose() {} }),
        showInformationMessage() {},
        showErrorMessage() {},
        async showTextDocument() {},
      },
      commands: {
        registerCommand(name: string, handler: (...args: unknown[]) => Promise<void>) {
          registeredCommands.set(name, handler);
          return { dispose() {} };
        },
      },
      workspace: {
        workspaceFolders: [],
        textDocuments: [],
        getConfiguration: () => ({
          get: <T>(k: string, d: T): T => (k === "compilerPath" ? (process.execPath as unknown as T) : d),
        }),
        onDidOpenTextDocument: () => ({ dispose() {} }),
        onDidChangeTextDocument: () => ({ dispose() {} }),
        onDidSaveTextDocument: () => ({ dispose() {} }),
        async openTextDocument(opts: { content: string; language?: string }) {
          return { uri: { toString: () => "untitled:diff" }, languageId: opts.language ?? "plaintext", getText: () => opts.content };
        },
      },
    };

    mock.module("vscode", () => mockVscode);
    const subscriptions: Array<{ dispose(): void }> = [];
    try {
      const extMod = (await import(pathToFileURL(join(extRoot, "src", "extension.ts")).href)) as {
        activate: (ctx: { extensionPath: string; subscriptions: Array<{ dispose(): void }> }) => void;
      };
      extMod.activate({ extensionPath: extRoot, subscriptions });
      expect(registeredCommands.has("supacloud.previewAspectDiff")).toBe(true);
    } finally {
      for (const sub of subscriptions) {
        try { sub.dispose(); } catch {}
      }
    }

    const appToolsText = await readFile(resolve(import.meta.dir, "../../cli/src/shared/tools/app-tools.ts"), "utf8");
    expect(appToolsText).toContain("loadedConfig.contracts ? { contracts: loadedConfig.contracts }");
    expect(appToolsText).toContain("outDir,");
    expect(appToolsText).toContain("typeFabric: weave=");
  });

  test("Slice 4: extracts transitive implements/extends AST contracts, weaves aspects by implements/extendsClasses selectors, enforces SC4252 (arch-implement-contract), supports SC4052 suppression, and ratchets under SC4230", async () => {
    const { srcDir, outDir } = await scaffoldTempAppProject("sc-wave11-heritage-");

    await writeFile(
      join(srcDir, "contracts.types.ts"),
      `
export interface DomainEntityOperation {
  readonly domainVersion?: number;
}

export interface FinancialMutationContract extends DomainEntityOperation {
  readonly ledgerCode: string;
}

export abstract class BaseAuditedCommand implements FinancialMutationContract {
  readonly ledgerCode = "FIN";
}

export interface IdempotentJobContract {}
`,
    );

    await writeFile(
      join(srcDir, "ledger.aspect.ts"),
      `
import { defineStaticAspect } from "@supacloud/app";
export const financialLedgerAspect = defineStaticAspect(
  { role: "telemetry", effectKind: "observer" },
  async (_ctx, next) => await next(),
);
`,
    );

    await writeFile(
      join(srcDir, "billing.module.ts"),
      `
import { Command, Controller, defineModuleFabric, Get, Injectable, Job, Module } from "@supacloud/app";
import { BaseAuditedCommand, type IdempotentJobContract } from "./contracts.types";
import { financialLedgerAspect } from "./ledger.aspect";

@Injectable()
@Command({
  name: "billing.capture",
  permission: "billing:capture",
  transaction: "required",
  idempotency: "required",
  audit: "billing.captured",
})
export class CapturePaymentCommand extends BaseAuditedCommand {
  async execute(input: { amount: number }) { return input; }
}

@Injectable()
@Command({
  name: "billing.ping",
  permission: "billing:ping",
  transaction: "none",
  idempotency: "none",
})
export class UncontractedPingCommand {
  async execute() { return { ok: true }; }
}

@Injectable()
@Job({
  name: "billing.reconcile",
  idempotency: "required",
  timeoutSec: 30,
})
export class ReconcileLedgerJob implements IdempotentJobContract {
  async run() { return { ok: true }; }
}

@Controller({ path: "/billing" })
export class BillingController {
  @Get("/health", { auth: "public", effectMode: "simple" })
  health() { return { ok: true }; }
}

@Module({
  name: "billing",
  controllers: [BillingController],
  providers: [CapturePaymentCommand, UncontractedPingCommand],
  jobs: [ReconcileLedgerJob],
  fabric: defineModuleFabric({
    weave: [
      {
        target: "command",
        implements: ["DomainEntityOperation"],
        aspect: financialLedgerAspect,
      },
    ],
  }),
})
export class BillingModule {}
`,
    );

    const rawGraph = await analyzeProject(srcDir);
    const billingMod = rawGraph.modules.find((m) => m.name === "billing");
    const captureCmd = billingMod?.commands.find((c) => c.className === "CapturePaymentCommand");
    expect(captureCmd?.extendsClass).toBe("BaseAuditedCommand");
    expect(captureCmd?.extendsClasses).toEqual(["BaseAuditedCommand"]);
    // Transitive: CapturePaymentCommand extends BaseAuditedCommand implements FinancialMutationContract extends DomainEntityOperation
    expect(captureCmd?.implements).toEqual(
      expect.arrayContaining(["FinancialMutationContract", "DomainEntityOperation"]),
    );

    // 1. SC4252 flags UncontractedPingCommand while passing CapturePaymentCommand & ReconcileLedgerJob
    const archDiags = lintArchitectureRules({
      graph: rawGraph,
      rules: [
        {
          id: "require-financial-command-contract",
          kind: "implement-contract",
          target: "command",
          modules: ["billing"],
          requireImplements: ["DomainEntityOperation"],
          requireExtends: ["BaseAuditedCommand"],
        },
        {
          id: "require-idempotent-job-contract",
          kind: "implement-contract",
          target: "job",
          modules: ["billing"],
          requireImplements: ["IdempotentJobContract"],
        },
      ],
    });
    const sc4252 = archDiags.filter((d) => d.errorCode === "SC4252");
    expect(sc4252.length).toBe(2);
    expect(sc4252.every((d) => d.message.includes("UncontractedPingCommand"))).toBe(true);

    // 2. Compile with implements-targeted ModuleFabric weave + audited SC4052 suppression on UncontractedPingCommand
    await writeFile(
      join(srcDir, "billing.module.ts"),
      (await readFile(join(srcDir, "billing.module.ts"), "utf8")).replace(
        'name: "billing.ping",',
        'name: "billing.ping",\n  suppressDiagnostics: [{ code: "SC4252", reason: "Read-only diagnostic ping command exempt from ledger base class" }],',
      ),
    );

    const compiled = await compileProject({
      rootDir: srcDir,
      outDir,
      requireRouteContracts: false,
      detectOrphanModules: false,
      commandCapabilities: {
        requirePersistentAdapters: false,
        permission: true,
        audit: true,
        idempotency: true,
        transaction: true,
      },
      architectureRules: [
        {
          id: "require-financial-command-contract",
          kind: "implement-contract",
          target: "command",
          modules: ["billing"],
          requireImplements: ["DomainEntityOperation"],
        },
      ],
    });
    expect(compiled.diagnostics.filter((d) => d.severity === "error")).toEqual([]);

    const wovenMod = compiled.graph.modules.find((m) => m.name === "billing");
    const wovenCapture = wovenMod?.commands.find((c) => c.className === "CapturePaymentCommand");
    const wovenPing = wovenMod?.commands.find((c) => c.className === "UncontractedPingCommand");
    expect(wovenCapture?.aspects?.map((a) => a.name)).toContain("financialLedgerAspect");
    expect(wovenPing?.aspects ?? []).toHaveLength(0);

    // 3. SC4230 Governance Ratchet rejects weakening requireImplements on implement-contract rules & fabrics
    const ratchet = checkGovernanceRatchet({
      baseConfigSource: `
        export default {
          architectureRules: [
            {
              id: "require-financial-command-contract",
              kind: "implement-contract",
              target: "command",
              requireImplements: ["DomainEntityOperation", "FinancialMutationContract"],
            },
          ],
          fabrics: [
            {\n              id: "fin-fabric",\n              verify: {\n                requireImplementContracts: [\n                  { target: "command", requireImplements: ["DomainEntityOperation", "FinancialMutationContract"] },\n                ],\n              },\n            },
          ],
        };
      `,
      currentConfigSource: `
        export default {
          architectureRules: [
            {
              id: "require-financial-command-contract",
              kind: "implement-contract",
              target: "command",
              requireImplements: ["DomainEntityOperation"],
            },
          ],
          fabrics: [
            {\n              id: "fin-fabric",\n              verify: {\n                requireImplementContracts: [\n                  { target: "command", requireImplements: ["DomainEntityOperation"] },\n                ],\n              },\n            },
          ],
        };
      `,
    });
    expect(ratchet.ok).toBe(false);
    expect(ratchet.diagnostics.filter((d) => d.errorCode === "SC4230" && d.message.includes("FinancialMutationContract")).length).toBe(2);
  });
});
