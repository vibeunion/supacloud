import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  ApplicationError,
  assertApplicationHost,
  createApplication,
  createBunNativeRouter,
  createHttpPolicySuite,
  createLiteDevHost,
  createMemorySandbox,
  createModelHost,
  createSchemaDecoder,
  createWorker,
  isApplicationHost,
  SchemaContractError,
  status,
  t,
  validatedJsonResponse,
  type CompiledModule,
  type UnwrapSchema,
} from "./index";

describe("@supacloud/host zero-Elysia standalone host", () => {
  test("schema builder t.* supports TypeBox primitives and HTTP string coercions without Elysia", () => {
    const QuerySchema = t.Object({
      page: t.Numeric({ minimum: 1 }),
      limit: t.IntegerString({ minimum: 1, maximum: 100 }),
      active: t.BooleanString(),
      tags: t.ArrayString(t.String()),
      filter: t.ObjectString({ role: t.UnionEnum(["admin", "member"] as const) }),
      note: t.Nullable(t.String()),
      code: t.RegExp(/^[A-Z]{2}-\d+$/u),
    });

    type DecodedQuery = UnwrapSchema<typeof QuerySchema>;
    const decode = createSchemaDecoder(QuerySchema, { coerce: true, normalize: true });
    const parsed: DecodedQuery = decode({
      page: "3",
      limit: "25",
      active: "true",
      tags: '["aot","bun"]',
      filter: '{"role":"admin"}',
      note: null,
      code: "SC-42",
      extraIgnored: "stripped",
    });

    expect(parsed).toEqual({
      page: 3,
      limit: 25,
      active: true,
      tags: ["aot", "bun"],
      filter: { role: "admin" },
      note: null,
      code: "SC-42",
    });

    const strictDecode = createSchemaDecoder(t.Object({ id: t.String() }), { normalize: false });
    expect(() => strictDecode({ id: "1", extra: true })).toThrow(SchemaContractError);
  });

  test("createApplication conforms to CreatedApplicationHost (.handle, .fetch, .initialize, .destroy)", async () => {
    const ItemResponse = t.Object({
      id: t.String(),
      page: t.Number(),
    });
    const mod: CompiledModule = {
      name: "items",
      createServices: () => ({
        itemsController: {
          getItem(req: { params?: Record<string, unknown>; query?: Record<string, unknown> }) {
            return {
              id: String(req.params?.["id"] ?? ""),
              page: Number(req.query?.["page"] ?? 1),
            };
          },
        },
      }),
      controllers: [
        {
          path: "/items",
          serviceKey: "itemsController",
          scope: "application",
          routes: [
            {
              method: "GET" as const,
              path: "/:id",
              handler: "getItem",
              params: t.Object({ id: t.String() }),
              query: t.Object({ page: t.Numeric({ default: 1 }) }),
              responses: { 200: ItemResponse },
              data: {
                httpPolicies: [{ name: "bodyLimit", options: { maxBytes: 4096 } }],
              },
            },
          ],
        },
      ],
      registerRoutes(register) {
        const ctrl = this.controllers[0];
        const route = ctrl?.routes[0];
        if (!ctrl || !route) return;
        register(ctrl, route, "/items/:id");
      },
    };

    const app = createApplication({
      name: "host-smoke",
      modules: [mod],
      ...createHttpPolicySuite({ auth: { issuer: "https://auth.test", audience: "supacloud", clientId: "client-1", projectId: "proj-1", jwksUrl: "https://auth.test/.well-known/jwks.json", resolveAccess: async () => ({ projectId: "proj-1", tenantId: "t1", permissions: [] }) } }),
      documentation: {
        openApi: {
          document: { openapi: "3.1.0", info: { title: "Host Smoke", version: "1.0.0" }, paths: {} },
        },
      },
    });

    expect(isApplicationHost(app)).toBe(true);
    expect(assertApplicationHost(app)).toBe(app);

    await app.initialize();
    expect(app.initialized).toBe(true);

    const res = await app.handle(new Request("http://127.0.0.1/items/abc?page=4"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: "abc", page: 4 });

    const docRes = await app.handle(new Request("http://127.0.0.1/openapi.json"));
    expect(docRes.status).toBe(200);

    await app.destroy();
    expect(app.destroyed).toBe(true);
  });

  test("createMemorySandbox, createModelHost, createLiteDevHost, createBunNativeRouter, and createWorker operate without Elysia", async () => {
    const router = createBunNativeRouter();
    router.get("/ping/:name", (ctx) => ({
      pong: ctx.params.name,
    }), {
      params: t.Object({ name: t.String() }),
      validators: {
        params: (v): boolean => typeof v === "object" && v !== null && "name" in v && typeof v.name === "string",
      },
    });
    const pingRes = await router.fetch(new Request("http://127.0.0.1/ping/host"));
    expect(pingRes.status).toBe(200);
    expect(await pingRes.json()).toEqual({ pong: "host" });

    const sandbox = createMemorySandbox({
      identity: { authenticated: true, subject: "user-1", accessToken: "tok" },
    });
    const notFound = await sandbox.request("/missing");
    expect(notFound.status).toBe(404);

    const modelHost = await createModelHost({
      name: "model-smoke",
      modules: [],
      database: {
        forIdentity: () => ({ commandStore: {}, models: {} }),
        dispose: async () => {},
      },
      authority: {
        verifyHttp: async () => ({ id: "u1", tenantId: "t1" }),
        resolve: async (actor) => ({ ...actor, permissions: ["items:read"] }),
      },
      createPorts: () => ({}),
      verifyRole: false,
    });
    expect(isApplicationHost(modelHost.app)).toBe(true);
    await modelHost.dispose();

    const liteHost = createLiteDevHost({
      name: "lite-smoke",
      modules: [],
      liteUrl: "http://127.0.0.1:54321",
      anonKey: "anon",
      publicPaths: ["/health"],
    });
    expect(isApplicationHost(liteHost)).toBe(true);

    let executedPayload: unknown = null;
    const jobModule: CompiledModule = {
      name: "jobs",
      createServices: () => ({
        echoJob: {
          run(input: unknown) {
            executedPayload = input;
            return { ok: true };
          },
        },
      }),
      controllers: [],
      jobs: [
        {
          className: "EchoJob",
          name: "echo.run",
          serviceKey: "echoJob",
          scope: "application",
        },
      ],
    };
    let claimed = false;
    const worker = createWorker({
      modules: [jobModule],
      workerId: "w1",
      pollIntervalMs: 5,
      transport: {
        claim: async () => {
          if (claimed) return null;
          claimed = true;
          return { id: "j1", jobName: "echo.run", input: { hello: "world" } };
        },
        ack: async () => {},
        fail: async () => {},
      },
    });
    await worker.start();
    await Bun.sleep(25);
    await worker.stop();
    expect(executedPayload).toEqual({ hello: "world" });

    const st = status(201, { created: true });
    expect(st.status).toBe(201);
    const jsonRes = validatedJsonResponse(
      (v): v is { ok: boolean } => typeof v === "object" && v !== null && "ok" in v,
      { ok: true },
      { status: 201 },
    );
    expect(jsonRes.status).toBe(201);
    expect(new ApplicationError("bad", { status: 400, code: "BAD" }).status).toBe(400);
  });

  test("built dist artifacts contain zero elysia, exact-mirror, or new Function references", () => {
    const distDir = join(import.meta.dir, "../dist");
    for (const entry of ["index.js", "router.js", "schema.js"]) {
      const content = readFileSync(join(distDir, entry), "utf8");
      expect(content).not.toMatch(/from\s+["']elysia(?:\/|["'])/u);
      expect(content).not.toMatch(/require\(["']elysia(?:\/|["'])/u);
      expect(content).not.toContain("exact-mirror");
      expect(content).not.toContain("new Function(");
    }
  });
});
