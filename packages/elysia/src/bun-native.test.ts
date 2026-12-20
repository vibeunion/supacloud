import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Effect } from "effect";
import { exportJWK, generateKeyPair, importJWK, SignJWT } from "jose";
import { Type } from "typebox";
import {
  ApplicationError,
  BunNativeApplicationError,
  createBunNativeApplication,
  createHttpPolicySuite,
  createMemoryHttpCacheStore,
  createMemoryHttpRateLimitStore,
  HttpPolicyConfigurationError,
  httpRequestId,
  httpTraceContext,
  type BunNativeCompiledModule,
  type BunNativeCompiledRoute,
  type BunNativeRouteRegistrar,
  type HttpTelemetryEvent,
} from "./bun-native";

describe("createBunNativeApplication (zero-Elysia native Bun.serve host)", () => {
  test("dispatches static, parameterized, wildcard, and HEAD routes without Elysia runtime", async () => {
    const controller = {
      prefix: "item:",
      health() {
        return { ok: true };
      },
      readItem(id: unknown, page: unknown) {
        return { id: `${this.prefix}${String(id)}`, page };
      },
      readWildcard(rest: unknown) {
        return { path: rest };
      },
    };

    const routes: BunNativeCompiledRoute[] = [
      {
        method: "GET",
        path: "/health",
        handler: "health",
        executionMode: "direct",
        directInvoker: (ctrl) => ctrl["health"]!(),
        directInvokerFast: (ctrl, fn) => fn.call(ctrl),
      },
      {
        method: "GET",
        path: "/items/:id",
        handler: "readItem",
        paramTransforms: { id: "number" },
        queryTransforms: { page: "number" },
        queryDefaults: { page: 1 },
        validators: {
          params: (v): boolean =>
            typeof v === "object" && v !== null && typeof (v as Record<string, unknown>)["id"] === "number"
            && Number.isInteger((v as Record<string, unknown>)["id"]) && ((v as Record<string, unknown>)["id"] as number) > 0,
          query: (v): boolean =>
            typeof v === "object" && v !== null && typeof (v as Record<string, unknown>)["page"] === "number"
            && ((v as Record<string, unknown>)["page"] as number) >= 1,
        },
        executionMode: "direct",
        directInvoker: () => {
          throw new Error("expected directInvokerFast");
        },
        directInvokerFast: (ctrl, fn, ctx) => {
          const context = ctx as { params: Record<string, unknown>; query: Record<string, unknown> };
          return fn.call(ctrl, context.params["id"], context.query["page"]);
        },
      },
      {
        method: "GET",
        path: "/files/*",
        handler: "readWildcard",
        invoker: (ctrl, req) => ctrl["readWildcard"]!(req.params?.["*"]),
      },
    ];

    const app = createBunNativeApplication({
      modules: [{
        name: "native-core",
        createServices: () => ({ controller }),
        registerRoutes(register: BunNativeRouteRegistrar) {
          for (const route of routes) {
            register(this.controllers[0]!, route, route.path);
          }
        },
        controllers: [{ path: "", serviceKey: "controller", scope: "application", routes }],
      }],
    });

    await app.initialize();
    expect(app.initialized).toBe(true);

    expect(Object.keys(app.routes)).toEqual(["/health", "/items/:id"]);

    const health = await app.fetch(new Request("http://localhost/health"));
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true });

    const headHealth = await app.fetch(new Request("http://localhost/health", { method: "HEAD" }));
    expect(headHealth.status).toBe(200);
    expect(await headHealth.text()).toBe("");

    const item = await app.fetch(new Request("http://localhost/items/42?page=3"));
    expect(item.status).toBe(200);
    expect(await item.json()).toEqual({ id: "item:42", page: 3 });

    const bunRequest = Object.assign(new Request("http://localhost/items/7"), { params: { id: "7" } });
    const viaNativeTable = await app.routes["/items/:id"]!["GET"]!(bunRequest);
    expect(viaNativeTable.status).toBe(200);
    expect(await viaNativeTable.json()).toEqual({ id: "item:7", page: 1 });

    const badParam = await app.fetch(new Request("http://localhost/items/0"));
    expect(badParam.status).toBe(422);
    expect(await badParam.json()).toMatchObject({ ok: false, code: "VALIDATION_ERROR" });

    const wildcard = await app.fetch(new Request("http://localhost/files/docs/2026/guide.pdf"));
    expect(wildcard.status).toBe(200);
    expect(await wildcard.json()).toEqual({ path: "docs/2026/guide.pdf" });

    const missing = await app.fetch(new Request("http://localhost/unknown"));
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ ok: false, code: "NOT_FOUND" });

    await app.destroy();
    expect(app.destroyed).toBe(true);
  });

  test("enforces static & TypeBox body/response contracts, 400 PARSE_ERROR, 422 VALIDATION_ERROR, and 500 RESPONSE_CONTRACT_UNDECLARED", async () => {
    const BodySchema = Type.Object({ amount: Type.Integer({ minimum: 1 }) }, { additionalProperties: false });
    const OkSchema = Type.Object({ accepted: Type.Boolean() }, { additionalProperties: false });

    const routes: BunNativeCompiledRoute[] = [
      {
        method: "POST",
        path: "/orders",
        handler: "create",
        body: BodySchema,
        responses: { 200: OkSchema },
        invoker: (_ctrl, req) => {
          const body = req.body as { amount: number };
          return body.amount === 999 ? ({ wrongShape: true } as unknown) : { accepted: true };
        },
      },
      {
        method: "POST",
        path: "/undeclared",
        handler: "undeclared",
        responses: { 201: OkSchema },
        invoker: () => ({ accepted: true }),
      },
    ];

    const app = createBunNativeApplication({
      modules: [{
        name: "contracts",
        createServices: () => ({ controller: {} }),
        registerRoutes(register: BunNativeRouteRegistrar) {
          for (const route of routes) register(this.controllers[0]!, route, route.path);
        },
        controllers: [{ path: "", serviceKey: "controller", scope: "application", routes }],
      }],
    });

    try {
      const ok = await app.fetch(new Request("http://localhost/orders", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ amount: 10 }),
      }));
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({ accepted: true });

      const malformed = await app.fetch(new Request("http://localhost/orders", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{bad-json",
      }));
      expect(malformed.status).toBe(400);
      expect(await malformed.json()).toMatchObject({ ok: false, code: "PARSE_ERROR" });

      const invalidInput = await app.fetch(new Request("http://localhost/orders", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ amount: 0 }),
      }));
      expect(invalidInput.status).toBe(422);
      expect(await invalidInput.json()).toMatchObject({ ok: false, code: "VALIDATION_ERROR" });

      const invalidOutput = await app.fetch(new Request("http://localhost/orders", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ amount: 999 }),
      }));
      expect(invalidOutput.status).toBe(500);
      expect(await invalidOutput.json()).toMatchObject({ ok: false, code: "RESPONSE_VALIDATION_ERROR" });

      const undeclared = await app.fetch(new Request("http://localhost/undeclared", { method: "POST" }));
      expect(undeclared.status).toBe(500);
      expect(await undeclared.json()).toMatchObject({ ok: false, code: "RESPONSE_CONTRACT_UNDECLARED" });
    } finally {
      await app.destroy();
    }
  });

  test("fails closed on TypeBox codecs and unregistered declarative httpPolicies", async () => {
    const QueryCodec = Type.Codec(Type.String()).Decode(Number).Encode(String);
    const codecApp = () => createBunNativeApplication({
      modules: [{
        name: "codec-route",
        createServices: () => ({ controller: { read() { return { ok: true }; } } }),
        registerRoutes(register: BunNativeRouteRegistrar) {
          register(this.controllers[0]!, this.controllers[0]!.routes[0]!, "/items");
        },
        controllers: [{
          path: "",
          serviceKey: "controller",
          scope: "application",
          routes: [{
            method: "GET",
            path: "/items",
            handler: "read",
            query: QueryCodec,
            invoker: () => ({ ok: true }),
          }],
        }],
      }],
    });
    expect(codecApp).toThrow(BunNativeApplicationError);
    try {
      codecApp();
    } catch (error) {
      expect(error).toMatchObject({ code: "ROUTE_SCHEMA_CODEC_UNSUPPORTED" });
    }

    const policyApp = () => createBunNativeApplication({
      modules: [{
        name: "policy-route",
        createServices: () => ({ controller: { read() { return { ok: true }; } } }),
        registerRoutes(register: BunNativeRouteRegistrar) {
          register(this.controllers[0]!, this.controllers[0]!.routes[0]!, "/items");
        },
        controllers: [{
          path: "",
          serviceKey: "controller",
          scope: "application",
          routes: [{
            method: "GET",
            path: "/items",
            handler: "read",
            data: { httpPolicies: [{ name: "auth" }] },
            invoker: () => ({ ok: true }),
          }],
        }],
      }],
    });
    expect(policyApp).toThrow(HttpPolicyConfigurationError);
    try {
      policyApp();
    } catch (error) {
      expect(error).toMatchObject({ code: "HTTP_POLICY_CONFIGURATION_INVALID" });
    }
  });

  test("preserves governed pipeline: request scopes, aspects, commandGovernance, Idempotency-Key, and Effect programs", async () => {
    const trace: string[] = [];
    const route: BunNativeCompiledRoute = {
      method: "POST",
      path: "/approve",
      handler: "approve",
      command: "ApproveCommand",
      idempotency: "required",
      executionMode: "direct",
      directInvoker: () => {
        throw new Error("directInvoker must not bypass command governance");
      },
      effect: {
        required: true,
        errors: [{ tag: "DomainConflict", status: 409, code: "ORDER_CONFLICT", message: "Order already approved" }],
      },
      aspects: [
        async (_ctx, next) => {
          trace.push("route-aspect:before");
          const out = await next();
          trace.push("route-aspect:after");
          return out;
        },
      ],
      invoker: (ctrl, req) => ctrl["approve"]!(req.body),
    };

    const mod: BunNativeCompiledModule = {
      name: "governed",
      createServices: () => ({}),
      createRequestScope: () => {
        trace.push("scope:create");
        return {
          controller: {
            approve(body: unknown) {
              trace.push("handler");
              const payload = body as { conflict?: boolean };
              if (payload?.conflict) {
                return Effect.fail({ _tag: "DomainConflict" });
              }
              return Effect.succeed({ status: "approved" });
            },
          },
        };
      },
      destroyRequestScope: async () => {
        trace.push("scope:destroy");
      },
      aspects: [
        async (_ctx, next) => {
          trace.push("module-aspect");
          return next();
        },
      ],
      commands: [{
        className: "ApproveCommand",
        name: "orders.approve",
        permission: "orders:approve",
        transaction: "required",
        idempotency: "required",
        audit: "orders.approved",
      }],
      registerRoutes(register) {
        register(this.controllers[0]!, route, route.path);
      },
      controllers: [{ path: "", serviceKey: "controller", scope: "request", routes: [route] }],
    };

    const app = createBunNativeApplication({
      modules: [mod],
      commandGovernance: {
        authorize: async (inv) => {
          trace.push(`authorize:${inv.command.permission}`);
          const ctx = inv.requestContext as { identity?: { authenticated?: boolean } };
          if (!ctx.identity?.authenticated) {
            throw new BunNativeApplicationError("Unauthorized", { status: 401, code: "AUTHENTICATION_REQUIRED" });
          }
        },
        idempotency: async (_inv, next) => {
          trace.push("idempotency");
          return next();
        },
        transaction: async (_inv, next) => {
          trace.push("transaction");
          return next();
        },
        audit: {
          succeeded: async () => {
            trace.push("audit:succeeded");
          },
          failed: async () => {
            trace.push("audit:failed");
          },
        },
      },
    });

    try {
      const missingKey = await app.fetch(new Request("http://localhost/approve", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-supacloud-jwt-sub": "user-1",
          authorization: "Bearer token-1",
        },
        body: JSON.stringify({ conflict: false }),
      }));
      expect(missingKey.status).toBe(400);
      expect(await missingKey.json()).toMatchObject({ code: "IDEMPOTENCY_KEY_REQUIRED" });

      trace.length = 0;
      const approved = await app.fetch(new Request("http://localhost/approve", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-supacloud-jwt-sub": "user-1",
          authorization: "Bearer token-1",
          "idempotency-key": "idem-001",
        },
        body: JSON.stringify({ conflict: false }),
      }));
      expect(approved.status).toBe(200);
      expect(await approved.json()).toEqual({ status: "approved" });
      expect(trace).toEqual([
        "scope:create",
        "authorize:orders:approve",
        "idempotency",
        "transaction",
        "module-aspect",
        "route-aspect:before",
        "handler",
        "route-aspect:after",
        "audit:succeeded",
        "scope:destroy",
      ]);

      trace.length = 0;
      const conflict = await app.fetch(new Request("http://localhost/approve", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-supacloud-jwt-sub": "user-1",
          authorization: "Bearer token-1",
          "idempotency-key": "idem-002",
        },
        body: JSON.stringify({ conflict: true }),
      }));
      expect(conflict.status).toBe(409);
      expect(await conflict.json()).toMatchObject({ ok: false, code: "ORDER_CONFLICT" });
      expect(trace).toContain("audit:failed");
      expect(trace).toContain("scope:destroy");
    } finally {
      await app.destroy();
    }
  });

  test("compiles to a zero-Elysia Bun 1.5 AOT native binary via bun build --compile --aot --trim", () => {
    const dir = mkdtempSync(join(tmpdir(), "supacloud-bun-native-aot-"));
    try {
      symlinkSync(resolve(import.meta.dir, "../node_modules"), join(dir, "node_modules"));
      const bunNativeSource = resolve(import.meta.dir, "bun-native.ts");
      const entry = join(dir, "aot-entry.ts");
      writeFileSync(
        entry,
        [
          `import { createBunNativeApplication } from ${JSON.stringify(bunNativeSource)};`,
          `const checkOrder = (value: unknown): boolean =>`,
          `  typeof value === "object" && value !== null && !Array.isArray(value)`,
          `  && typeof (value as Record<string, unknown>)["sku"] === "string"`,
          `  && typeof (value as Record<string, unknown>)["qty"] === "number"`,
          `  && Number.isInteger((value as Record<string, unknown>)["qty"])`,
          `  && ((value as Record<string, unknown>)["qty"] as number) >= 1;`,
          `const app = createBunNativeApplication({`,
          `  modules: [{`,
          `    name: "aot-native",`,
          `    createServices: () => ({`,
          `      orders: {`,
          `        create(body: unknown) { return { ok: true, received: body }; },`,
          `      },`,
          `    }),`,
          `    registerRoutes(register) {`,
          `      register(this.controllers[0]!, this.controllers[0]!.routes[0]!, "/orders");`,
          `    },`,
          `    controllers: [{`,
          `      path: "",`,
          `      serviceKey: "orders",`,
          `      scope: "application",`,
          `      routes: [{`,
          `        method: "POST",`,
          `        path: "/orders",`,
          `        handler: "create",`,
          `        validators: { body: checkOrder },`,
          `        executionMode: "direct",`,
          `        directInvoker: (ctrl, ctx) => ctrl["create"]!((ctx as { body: unknown }).body),`,
          `        directInvokerFast: (ctrl, fn, ctx) => fn.call(ctrl, (ctx as { body: unknown }).body),`,
          `      }],`,
          `    }],`,
          `  }],`,
          `});`,
          `await app.initialize();`,
          `const okRes = await app.fetch(new Request("http://localhost/orders", {`,
          `  method: "POST",`,
          `  headers: { "content-type": "application/json" },`,
          `  body: JSON.stringify({ sku: "SC-AOT", qty: 5 }),`,
          `}));`,
          `const badRes = await app.fetch(new Request("http://localhost/orders", {`,
          `  method: "POST",`,
          `  headers: { "content-type": "application/json" },`,
          `  body: JSON.stringify({ sku: "SC-AOT", qty: 0 }),`,
          `}));`,
          `if (okRes.status !== 200 || badRes.status !== 422) {`,
          `  console.error("unexpected statuses", okRes.status, badRes.status);`,
          `  process.exit(1);`,
          `}`,
          `const payload = await okRes.json() as { ok: boolean; received: { qty: number } };`,
          `await app.destroy();`,
          `console.log(JSON.stringify({ status: okRes.status, bad: badRes.status, qty: payload.received.qty }));`,
        ].join("\n"),
      );

      const bundleOut = join(dir, "bundle.js");
      const jsBuild = spawnSync(
        process.execPath,
        ["build", entry, "--target=bun", "--outfile", bundleOut],
        { cwd: dir, encoding: "utf8" },
      );
      expect(jsBuild.status, `${jsBuild.stdout}\n${jsBuild.stderr}`).toBe(0);
      const bundledText = readFileSync(bundleOut, "utf8");
      expect(bundledText).not.toContain("ElysiaAdapter");
      expect(bundledText).not.toContain("composeGeneralHandler");

      const binary = join(dir, "bun-native-aot-bin");
      const aotBuild = spawnSync(
        process.execPath,
        ["build", entry, "--compile", "--aot", "--trim", "--outfile", binary],
        { cwd: dir, encoding: "utf8" },
      );
      expect(aotBuild.status, `${aotBuild.stdout}\n${aotBuild.stderr}`).toBe(0);

      const isolated = mkdtempSync(join(tmpdir(), "supacloud-bun-native-aot-run-"));
      try {
        const run = spawnSync(binary, [], { cwd: isolated, encoding: "utf8" });
        expect(run.status, run.stderr).toBe(0);
        expect(JSON.parse(run.stdout.trim())).toEqual({ status: 200, bad: 422, qty: 5 });
      } finally {
        rmSync(isolated, { recursive: true, force: true });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("requireStaticValidators fails closed on missing static validators, allows opaque/raw routes, and matches case-insensitive 4xx/4XX selectors", async () => {
    const BodySchema = Type.Object({ name: Type.String({ minLength: 1 }) }, { additionalProperties: false });
    const ErrorSchema = Type.Object({ error: Type.String() }, { additionalProperties: false });
    const OpaqueSchema = Type.Unknown();

    expect(() =>
      createBunNativeApplication({
        requireStaticValidators: true,
        modules: [{
          name: "missing-validator",
          createServices: () => ({ ctrl: { post: () => ({ ok: true }) } }),
          registerRoutes(register) {
            register(this.controllers[0]!, this.controllers[0]!.routes[0]!, "/items");
          },
          controllers: [{
            path: "",
            serviceKey: "ctrl",
            scope: "application",
            routes: [{
              method: "POST",
              path: "/items",
              handler: "post",
              body: BodySchema,
              schemaKinds: { body: "declared" },
              invoker: (ctrl) => ctrl["post"]!(),
            }],
          }],
        }],
      }),
    ).toThrow(expect.objectContaining({ code: "ROUTE_STATIC_VALIDATOR_REQUIRED" }));

    const checkBody = (v: unknown): boolean =>
      typeof v === "object" && v !== null && typeof (v as Record<string, unknown>)["name"] === "string"
      && ((v as Record<string, unknown>)["name"] as string).length >= 1;
    const checkErr = (v: unknown): boolean =>
      typeof v === "object" && v !== null && typeof (v as Record<string, unknown>)["error"] === "string";

    const app = createBunNativeApplication({
      requireStaticValidators: true,
      modules: [{
        name: "strict-static",
        createServices: () => ({
          ctrl: {
            create(ctx: unknown) {
              const http = ctx as { body: { name: string }; set: { status?: number } };
              if (http.body.name === "fail") {
                http.set.status = 404;
                return { error: "not_found" };
              }
              return { anythingGoes: true };
            },
            raw() {
              return new Response("raw-ok");
            },
          },
        }),
        registerRoutes(register) {
          for (const route of this.controllers[0]!.routes) {
            register(this.controllers[0]!, route, route.path);
          }
        },
        controllers: [{
          path: "",
          serviceKey: "ctrl",
          scope: "application",
          routes: [
            {
              method: "POST",
              path: "/items",
              handler: "create",
              body: BodySchema,
              responses: { 200: OpaqueSchema, "4xx": ErrorSchema },
              schemaKinds: { body: "declared", response: "opaque" },
              validators: {
                body: checkBody,
                responses: { "4XX": checkErr },
              },
              invoker: (ctrl, req) => ctrl["create"]!(req.context ?? req),
            },
            {
              method: "POST",
              path: "/raw",
              handler: "raw",
              parse: "none",
              contract: { body: "domain", response: "binary", evidence: "hmac-stream" },
              nativeResponse: true,
              invoker: (ctrl) => ctrl["raw"]!(),
            },
          ],
        }],
      }],
      requestContext: (_req, httpCtx) => httpCtx,
    });

    try {
      const okRes = await app.fetch(new Request("http://localhost/items", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "widget" }),
      }));
      expect(okRes.status).toBe(200);
      expect(await okRes.json()).toEqual({ anythingGoes: true });

      const errRes = await app.fetch(new Request("http://localhost/items", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "fail" }),
      }));
      expect(errRes.status).toBe(404);
      expect(await errRes.json()).toEqual({ error: "not_found" });
    } finally {
      await app.destroy();
    }
  });

  test("rejects runtime TypeBox Codec/Transform schemas with ROUTE_SCHEMA_CODEC_UNSUPPORTED", () => {
    const CodecField = Type.Codec(Type.String())
      .Decode((value) => Number(value))
      .Encode((value) => String(value));
    const NestedCodecSchema = Type.Object({ count: CodecField });

    expect(() =>
      createBunNativeApplication({
        modules: [{
          name: "codec-guard",
          createServices: () => ({ ctrl: { run: () => ({ ok: true }) } }),
          registerRoutes(register) {
            register(this.controllers[0]!, this.controllers[0]!.routes[0]!, "/codec");
          },
          controllers: [{
            path: "",
            serviceKey: "ctrl",
            scope: "application",
            routes: [{
              method: "POST",
              path: "/codec",
              handler: "run",
              body: NestedCodecSchema,
              invoker: (ctrl) => ctrl["run"]!(),
            }],
          }],
        }],
      }),
    ).toThrow(expect.objectContaining({ code: "ROUTE_SCHEMA_CODEC_UNSUPPORTED" }));
  });

  test("executes static decoders, single-pass response serializers, broadened directInvokerFast, and executeJob natively", async () => {
    const authCalls: string[] = [];
    const app = createBunNativeApplication({
      requireStaticValidators: true,
      requestContext: (req) => ({ actor: req.headers.get("x-actor") ?? "anon" }),
      authorizeRoute: ({ auth, permission, requestContext }) => {
        const actor = (requestContext as { actor: string }).actor;
        authCalls.push(`${auth}:${permission ?? "-"}:${actor}`);
        if (actor === "blocked") {
          throw new ApplicationError("Forbidden", { status: 403, code: "FORBIDDEN" });
        }
      },
      modules: [{
        name: "fast-aot",
        createServices: () => ({
          ctrl: {
            search(id: number, q: { page: number }, sid: string, ctx: { actor: string }) {
              return { id, page: q.page, sid, actor: ctx.actor };
            },
          },
          syncJob: {
            run(input: { batch: number }) {
              return { synced: input.batch * 2 };
            },
          },
        }),
        registerRoutes(register) {
          register(this.controllers[0]!, this.controllers[0]!.routes[0]!, "/orgs/:id/search");
        },
        controllers: [{
          path: "/orgs",
          serviceKey: "ctrl",
          scope: "application",
          routes: [{
            method: "POST",
            path: "/:id/search",
            handler: "search",
            auth: "permission",
            permission: "orgs:read",
            idempotency: "required",
            inputFields: ["params", "query", "cookie", "context"],
            schemaKinds: { params: "declared", query: "declared", cookie: "declared", response: "declared" },
            responses: { 200: true },
            decoders: {
              params: (raw) => {
                const n = Number(raw["id"]);
                return Number.isInteger(n) && n >= 10 ? { id: n } : undefined;
              },
              query: (url) => {
                const idx = url.indexOf("?");
                const page = idx === -1 ? 1 : Number(new URLSearchParams(url.slice(idx + 1)).get("page") ?? "1");
                return Number.isInteger(page) && page >= 1 ? { page } : undefined;
              },
            },
            validators: {
              cookie: (c) => typeof (c as Record<string, unknown>)["sid"] === "string",
            },
            serializers: {
              responses: {
                200: (val) => {
                  const rec = val as Record<string, unknown>;
                  if (typeof rec["id"] !== "number" || typeof rec["actor"] !== "string") return undefined;
                  return JSON.stringify(rec);
                },
              },
            },
            executionMode: "direct",
            directInvokerFast: (ctrl, fn, ctx) => {
              const http = ctx as {
                params: { id: number };
                query: { page: number };
                cookie: { sid: string };
                context: { actor: string };
              };
              return fn.call(ctrl, http.params.id, http.query, http.cookie.sid, http.context);
            },
          }],
        }],
        jobs: [{
          className: "SyncJob",
          name: "orgs.sync",
          serviceKey: "syncJob",
          scope: "application",
          schemaKinds: { input: "declared", output: "declared" },
          validators: {
            input: (v) => typeof (v as Record<string, unknown>)?.["batch"] === "number" && ((v as { batch: number }).batch >= 1),
            output: (v) => typeof (v as Record<string, unknown>)?.["synced"] === "number",
          },
        }],
      }],
    });

    await app.initialize();
    try {
      const ok = await app.fetch(new Request("http://localhost/orgs/25/search?page=4", {
        method: "POST",
        headers: {
          cookie: "sid=sess-1",
          "x-actor": "alice",
          "idempotency-key": "idem-fast-1",
        },
      }));
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({ id: 25, page: 4, sid: "sess-1", actor: "alice" });
      expect(authCalls).toEqual(["permission:orgs:read:alice"]);

      const denied = await app.fetch(new Request("http://localhost/orgs/25/search", {
        method: "POST",
        headers: {
          cookie: "sid=sess-1",
          "x-actor": "blocked",
          "idempotency-key": "idem-fast-2",
        },
      }));
      expect(denied.status).toBe(403);

      const jobRes = await app.executeJob("orgs.sync", { batch: 6 });
      expect(jobRes).toEqual({ synced: 12 });

      await expect(app.executeJob("orgs.sync", { batch: 0 })).rejects.toMatchObject({
        status: 422,
        code: "JOB_INPUT_VALIDATION_ERROR",
      });
    } finally {
      await app.destroy();
    }
  });

  test("executes zero-Elysia httpPolicies (SupAuth JWT, tenant, permission, rateLimit, cache, bodyLimit), documentation, healthProbes, and telemetry natively", async () => {
    const { privateKey, publicKey } = await generateKeyPair("ES256");
    const jwk = await exportJWK(publicKey);
    const verifyKey = await importJWK(jwk, "ES256");

    const issuer = "https://auth.example.com";
    const audience = "https://api.example.com";
    const clientId = "app_native";
    const projectId = "proj_native";

    const signToken = (sub: string) =>
      new SignJWT({ role: "authenticated", client_id: clientId })
        .setProtectedHeader({ alg: "ES256" })
        .setIssuer(issuer)
        .setAudience(audience)
        .setSubject(sub)
        .setIssuedAt()
        .setExpirationTime("10m")
        .sign(privateKey);

    const aliceToken = await signToken("user_alice");
    const bobToken = await signToken("user_bob");

    const suite = createHttpPolicySuite({
      auth: {
        issuer,
        audience,
        clientId,
        projectId,
        jwksUrl: "https://auth.example.com/.well-known/jwks.json",
        keyResolver: async () => verifyKey,
        resolveAccess: async (identity) => ({
          projectId,
          tenantId: identity.subject === "user_alice" ? "tenant_a" : "tenant_b",
          permissions: identity.subject === "user_alice" ? ["reports:read", "items:write"] : ["reports:read"],
        }),
      },
      rateLimitStore: createMemoryHttpRateLimitStore(),
      cacheStore: createMemoryHttpCacheStore(),
      cacheNamespace: "v1-native",
    });

    const telemetryEvents: HttpTelemetryEvent[] = [];
    let executions = 0;

    const standardResponseSchema = {
      "~standard": {
        version: 1,
        vendor: "test",
        validate: (val: unknown) =>
          typeof (val as Record<string, unknown>)?.["accepted"] === "boolean"
            ? { value: val }
            : { issues: [{ message: "expected accepted boolean" }] },
      },
    };

    const app = createBunNativeApplication({
      requestContext: suite.requestContext,
      httpPolicies: suite.httpPolicies,
      telemetry: (ev) => {
        telemetryEvents.push(ev);
      },
      documentation: {
        openApi: { document: { openapi: "3.1.0", info: { title: "Native API", version: "1.0.0" } } },
        graphql: { schema: "type Query { ping: String! }" },
      },
      healthProbes: {
        graph: {
          indicators: [
            { id: "db.primary", kind: "database", resourceName: "primary", critical: true, timeoutMs: 200 },
          ],
        },
        probes: {
          "db.primary": () => "pg18-ready",
        },
      },
      modules: [{
        name: "policy-native",
        createServices: () => ({
          ctrl: {
            report(req: Request) {
              executions += 1;
              return {
                executions,
                seq: executions,
                reqId: httpRequestId(req),
                hasTrace: Boolean(httpTraceContext(req)?.traceId),
              };
            },
            upload() {
              return { accepted: true };
            },
          },
        }),
        registerRoutes(register) {
          for (const route of this.controllers[0]!.routes) {
            register(this.controllers[0]!, route, route.path);
          }
        },
        controllers: [{
          path: "",
          serviceKey: "ctrl",
          scope: "application",
          routes: [
            {
              method: "GET",
              path: "/tenants/:tenantId/reports",
              handler: "report",
              data: {
                httpPolicies: [
                  { name: "authenticated" },
                  { name: "tenant", options: { param: "tenantId" } },
                  { name: "permission", options: { allOf: ["reports:read"] } },
                  { name: "rateLimit", options: { limit: 2, windowMs: 60_000 } },
                  { name: "cache", options: { ttlMs: 60_000 } },
                ],
              },
              invoker: (ctrl, req) => (ctrl["report"] as (r: Request) => unknown)((req as { request: Request }).request),
            },
            {
              method: "POST",
              path: "/tenants/:tenantId/upload",
              handler: "upload",
              response: standardResponseSchema,
              data: {
                httpPolicies: [
                  { name: "authenticated" },
                  { name: "bodyLimit", options: { maxBytes: 32 } },
                ],
              },
              invoker: (ctrl) => ctrl["upload"]!(),
            },
          ],
        }],
      }],
    });

    await app.initialize();
    try {
      // Unauthenticated -> 401
      const unauth = await app.fetch(new Request("http://localhost/tenants/tenant_a/reports"));
      expect(unauth.status).toBe(401);
      expect(unauth.headers.get("x-request-id")).toBeTruthy();
      expect(unauth.headers.get("traceparent")).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/u);

      // Tenant mismatch -> 403
      const wrongTenant = await app.fetch(new Request("http://localhost/tenants/tenant_a/reports", {
        headers: { authorization: `Bearer ${bobToken}` },
      }));
      expect(wrongTenant.status).toBe(403);
      expect(await wrongTenant.json()).toMatchObject({ code: "TENANT_ACCESS_DENIED" });

      // First authorized request -> cache miss, executes handler once
      const hit1 = await app.fetch(new Request("http://localhost/tenants/tenant_a/reports", {
        headers: { authorization: `Bearer ${aliceToken}`, "x-request-id": "corr-1" },
      }));
      expect(hit1.status).toBe(200);
      expect(hit1.headers.get("x-request-id")).toBe("corr-1");
      expect(hit1.headers.get("ratelimit-limit")).toBe("2");
      expect(hit1.headers.get("ratelimit-remaining")).toBe("1");
      const json1 = await hit1.json();
      expect(json1).toEqual({ executions: 1, seq: 1, reqId: "corr-1", hasTrace: true });

      // Second authorized request -> served from private response cache without re-running handler!
      const hit2 = await app.fetch(new Request("http://localhost/tenants/tenant_a/reports", {
        headers: { authorization: `Bearer ${aliceToken}`, "x-request-id": "corr-2" },
      }));
      expect(hit2.status).toBe(200);
      expect(hit2.headers.get("x-request-id")).toBe("corr-2");
      expect(hit2.headers.get("ratelimit-remaining")).toBe("0");
      expect(await hit2.json()).toEqual(json1);
      expect(executions).toBe(1);

      // Third authorized request -> exceeds rateLimit (limit: 2) -> 429
      const hit3 = await app.fetch(new Request("http://localhost/tenants/tenant_a/reports", {
        headers: { authorization: `Bearer ${aliceToken}` },
      }));
      expect(hit3.status).toBe(429);
      expect(hit3.headers.get("retry-after")).toBeTruthy();

      // BodyLimit + Standard Schema v1 response validation
      const smallUpload = await app.fetch(new Request("http://localhost/tenants/tenant_a/upload", {
        method: "POST",
        headers: { authorization: `Bearer ${aliceToken}`, "content-type": "application/json" },
        body: JSON.stringify({ ok: 1 }),
      }));
      expect(smallUpload.status).toBe(200);
      expect(await smallUpload.json()).toEqual({ accepted: true });

      const bigUpload = await app.fetch(new Request("http://localhost/tenants/tenant_a/upload", {
        method: "POST",
        headers: { authorization: `Bearer ${aliceToken}`, "content-type": "application/json" },
        body: JSON.stringify({ oversized: "x".repeat(128) }),
      }));
      expect(bigUpload.status).toBe(413);
      expect(await bigUpload.json()).toMatchObject({ code: "PAYLOAD_TOO_LARGE" });

      // Documentation & Health Probes
      const openApiRes = await app.fetch(new Request("http://localhost/openapi.json"));
      expect(openApiRes.status).toBe(200);
      expect(await openApiRes.json()).toMatchObject({ openapi: "3.1.0" });

      const gqlRes = await app.fetch(new Request("http://localhost/graphql/schema.graphql"));
      expect(gqlRes.status).toBe(200);
      expect(await gqlRes.text()).toContain("type Query");

      const liveRes = await app.fetch(new Request("http://localhost/health/live"));
      expect(liveRes.status).toBe(200);
      expect(await liveRes.json()).toMatchObject({ status: "ok" });

      const readyRes = await app.fetch(new Request("http://localhost/health/ready"));
      expect(readyRes.status).toBe(200);
      expect(await readyRes.json()).toMatchObject({
        status: "ok",
        checks: [expect.objectContaining({ id: "db.primary", status: "up", detail: "pg18-ready" })],
      });

      // 404 telemetry records <unmatched>
      const notFound = await app.fetch(new Request("http://localhost/missing-path"));
      expect(notFound.status).toBe(404);
      expect(telemetryEvents.some((e) => e.route === "<unmatched>" && e.status === 404)).toBe(true);
      expect(telemetryEvents.some((e) => e.route === "/tenants/:tenantId/reports" && e.status === 200)).toBe(true);
    } finally {
      await app.destroy();
    }
  });
});
