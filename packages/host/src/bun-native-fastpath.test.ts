import { describe, expect, test } from "bun:test";
import { Type } from "typebox";
import {
  createBunNativeApplication,
  type BunNativeCompiledModule,
} from "./bun-native";

describe("bun-native fast-path optimizations", () => {
  test("decouples pendingWork tracking from directEligible while enforcing capacity, stopping 503, and combined abort signal", async () => {
    let releaseFirst: (() => void) | undefined;
    let firstEntered = false;
    let capturedSignal: AbortSignal | undefined;

    const moduleDef: BunNativeCompiledModule = {
      name: "FastPathPendingWorkModule",
      createServices: () => ({
        pingController: {
          slow: () =>
            new Promise<{ ok: true }>((resolve) => {
              firstEntered = true;
              releaseFirst = () => resolve({ ok: true });
            }),
          ctxPing: ({ context }: { context: { signal: AbortSignal } }) => {
            capturedSignal = context.signal;
            return { ok: true };
          },
        },
      }),
      controllers: [
        {
          path: "/fast",
          serviceKey: "pingController",
          scope: "application",
          routes: [
            {
              method: "GET",
              path: "/slow",
              handler: "slow",
              inputFields: [],
              executionMode: "direct",
              directInvoker: (controller) => (controller as unknown as { slow: () => unknown }).slow(),
              directInvokerZeroArg: (controller, handler) => handler.call(controller),
            },
            {
              method: "GET",
              path: "/ctx",
              handler: "ctxPing",
              inputFields: ["context"],
              executionMode: "direct",
              directInvoker: (controller, ctx) =>
                (controller as unknown as { ctxPing: (c: unknown) => unknown }).ctxPing(ctx),
            },
          ],
        },
      ],
      registerRoutes(register) {
        for (const controller of this.controllers) {
          for (const route of controller.routes) {
            register(controller, route, `${controller.path}${route.path}`);
          }
        }
      },
    };

    const app = createBunNativeApplication<{ signal: AbortSignal | undefined }>({
      modules: [moduleDef],
      pendingWork: { capacity: 1, shutdownTimeoutMs: 500 },
      requestContext: (_request, _httpCtx, signal) => ({ signal }),
    });
    await app.initialize();

    // 1. Direct route with context receives a combined AbortSignal linked to pendingWork.signal
    const ctxReq = new Request("http://localhost/fast/ctx");
    const ctxRes = await app.fetch(ctxReq);
    expect(ctxRes.status).toBe(200);
    expect(await ctxRes.json()).toEqual({ ok: true });
    expect(capturedSignal).toBeDefined();
    expect(capturedSignal).not.toBe(ctxReq.signal);
    expect(capturedSignal?.aborted).toBe(false);

    // 2. Zero-arg direct route tracks in-flight pendingWork and enforces capacity=1
    const firstPromise = Promise.resolve(app.fetch(new Request("http://localhost/fast/slow")));
    expect(firstEntered).toBe(true);
    expect(app.pendingWork.snapshot().length).toBe(1);

    const overflowRes = await app.fetch(new Request("http://localhost/fast/slow"));
    expect(overflowRes.status).toBe(503);

    releaseFirst?.();
    const firstRes = await firstPromise;
    expect(firstRes.status).toBe(200);
    expect(await firstRes.json()).toEqual({ ok: true });
    expect(app.pendingWork.snapshot().length).toBe(0);

    // 3. After destroy(), pendingWork is closed -> direct route returns 503 APPLICATION_STOPPING
    await app.destroy();
    expect(app.pendingWork.closed).toBe(true);

    const afterCloseRes = await app.fetch(new Request("http://localhost/fast/slow"));
    expect(afterCloseRes.status).toBe(503);
  });

  test("copy-on-write cleanResponseValue strips undeclared keys without mutating source objects and uses Response.json fast path", async () => {
    const sourcePayload: Record<string, unknown> = {
      id: "u_1",
      name: "Alice",
      secretToken: "must-strip",
      nested: {
        role: "admin",
        internalHash: "hidden",
      },
      tags: [
        { code: "a", extra: 1 },
        { code: "b" },
      ],
    };
    const cleanPayload = {
      id: "u_2",
      name: "Bob",
      nested: { role: "member" },
      tags: [{ code: "c" }],
    };

    const UserResponseSchema = Type.Object({
      id: Type.String(),
      name: Type.String(),
      nested: Type.Object({
        role: Type.String(),
      }),
      tags: Type.Array(
        Type.Object({
          code: Type.String(),
        }),
      ),
    });

    const moduleDef: BunNativeCompiledModule = {
      name: "FastCleanModule",
      createServices: () => ({
        userController: {
          dirty: () => sourcePayload,
          clean: () => cleanPayload,
          withCustomHeader: ({ set }: { set: { headers: Record<string, string> } }) => {
            set.headers["x-custom"] = "yes";
            return cleanPayload;
          },
        },
      }),
      controllers: [
        {
          path: "/users",
          serviceKey: "userController",
          scope: "application",
          routes: [
            {
              method: "GET",
              path: "/dirty",
              handler: "dirty",
              inputFields: [],
              executionMode: "direct",
              response: UserResponseSchema,
            },
            {
              method: "GET",
              path: "/clean",
              handler: "clean",
              inputFields: [],
              executionMode: "direct",
              response: UserResponseSchema,
            },
            {
              method: "GET",
              path: "/custom",
              handler: "withCustomHeader",
              executionMode: "direct",
              directInvoker: (controller, ctx) =>
                (controller as unknown as { withCustomHeader: (c: unknown) => unknown }).withCustomHeader(ctx),
              response: UserResponseSchema,
            },
          ],
        },
      ],
      registerRoutes(register) {
        for (const controller of this.controllers) {
          for (const route of controller.routes) {
            register(controller, route, `${controller.path}${route.path}`);
          }
        }
      },
    };

    const app = createBunNativeApplication({
      modules: [moduleDef],
      normalize: true,
    });
    await app.initialize();

    try {
      const dirtyRes = await app.fetch(new Request("http://localhost/users/dirty"));
      expect(dirtyRes.status).toBe(200);
      expect(dirtyRes.headers.get("content-type")).toContain("application/json");
      expect(await dirtyRes.json()).toEqual({
        id: "u_1",
        name: "Alice",
        nested: { role: "admin" },
        tags: [{ code: "a" }, { code: "b" }],
      });
      // Original object must not be mutated
      expect(sourcePayload["secretToken"]).toBe("must-strip");
      expect((sourcePayload["nested"] as Record<string, unknown>)["internalHash"]).toBe("hidden");

      const cleanRes = await app.fetch(new Request("http://localhost/users/clean"));
      expect(cleanRes.status).toBe(200);
      expect(await cleanRes.json()).toEqual(cleanPayload);

      const customRes = await app.fetch(new Request("http://localhost/users/custom"));
      expect(customRes.status).toBe(200);
      expect(customRes.headers.get("x-custom")).toBe("yes");
      expect(await customRes.json()).toEqual(cleanPayload);
    } finally {
      await app.destroy();
    }
  });

  test("ultra-fast direct Bun.serve dispatch handles zero-arg, in-place string params (including percent-encoding), and optimistic JSON body routes identically", async () => {
    const ParamsSchema = Type.Object({ id: Type.String({ minLength: 1 }) });
    const BodySchema = Type.Object({ value: Type.Number(), label: Type.String() });

    const moduleDef: BunNativeCompiledModule = {
      name: "UltraDirectDispatchModule",
      createServices: () => ({
        benchController: {
          json: () => ({ ok: true, value: 42 }),
          params: (id: string) => ({ ok: true, id }),
          echo: (body: { value: number; label: string }) => ({ ...body, ok: true }),
        },
      }),
      controllers: [
        {
          path: "",
          serviceKey: "benchController",
          scope: "application",
          routes: [
            {
              method: "GET",
              path: "/json",
              handler: "json",
              inputFields: [],
              executionMode: "direct",
              directInvokerFast: (ctrl, handler) => handler.call(ctrl),
              directInvokerZeroArg: (ctrl, handler) => handler.call(ctrl),
            },
            {
              method: "GET",
              path: "/params/:id",
              handler: "params",
              params: ParamsSchema,
              inputFields: ["params"],
              executionMode: "direct",
              directInvokerFast: (ctrl, handler, ctx) =>
                handler.call(ctrl, (ctx as { params?: Record<string, unknown> }).params?.["id"]),
              directInvokerPositional: (ctrl, handler, params) => handler.call(ctrl, params["id"]),
              validators: {
                params: (v: unknown): boolean =>
                  typeof v === "object"
                  && v !== null
                  && !Array.isArray(v)
                  && typeof (v as Record<string, unknown>)["id"] === "string"
                  && ((v as Record<string, unknown>)["id"] as string).length >= 1,
              },
              decoders: {
                params: (raw) =>
                  typeof raw["id"] === "string" && raw["id"].length >= 1 ? { id: raw["id"] } : undefined,
              },
            },
            {
              method: "POST",
              path: "/echo",
              handler: "echo",
              body: BodySchema,
              inputFields: ["body"],
              executionMode: "direct",
              directInvokerFast: (ctrl, handler, ctx) =>
                handler.call(ctrl, (ctx as { body?: unknown }).body),
              directInvokerPositional: (ctrl, handler, _p, _q, _h, _c, body) => handler.call(ctrl, body),
              validators: {
                body: (v: unknown): boolean =>
                  typeof v === "object"
                  && v !== null
                  && !Array.isArray(v)
                  && Number.isFinite((v as Record<string, unknown>)["value"])
                  && typeof (v as Record<string, unknown>)["label"] === "string",
              },
            },
          ],
        },
      ],
      registerRoutes(register) {
        for (const controller of this.controllers) {
          for (const route of controller.routes) {
            register(controller, route, `${controller.path}${route.path}`);
          }
        }
      },
    };

    const app = createBunNativeApplication({
      modules: [moduleDef],
      requireStaticValidators: true,
    });
    const server = app.start({ hostname: "127.0.0.1", port: 0 });

    try {
      const base = `http://127.0.0.1:${String(server.port)}`;

      const jsonRes = await fetch(`${base}/json`);
      expect(jsonRes.status).toBe(200);
      expect(await jsonRes.json()).toEqual({ ok: true, value: 42 });

      const plainParamRes = await fetch(`${base}/params/benchmark`);
      expect(plainParamRes.status).toBe(200);
      expect(await plainParamRes.json()).toEqual({ ok: true, id: "benchmark" });

      const encodedParamRes = await fetch(`${base}/params/hello%20world`);
      expect(encodedParamRes.status).toBe(200);
      expect(await encodedParamRes.json()).toEqual({ ok: true, id: "hello world" });

      const validEchoRes = await fetch(`${base}/echo`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ value: 0, label: "" }),
      });
      expect(validEchoRes.status).toBe(200);
      expect(await validEchoRes.json()).toEqual({ ok: true, value: 0, label: "" });

      // Invalid schema payload -> 422
      const invalidSchemaRes = await fetch(`${base}/echo`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ value: "wrong", label: "bad" }),
      });
      expect(invalidSchemaRes.status).toBe(422);

      // Broken JSON -> 400
      const brokenJsonRes = await fetch(`${base}/echo`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{broken",
      });
      expect(brokenJsonRes.status).toBe(400);

      // Empty body with explicit application/json -> 400 PARSE
      const emptyJsonRes = await fetch(`${base}/echo`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "",
      });
      expect(emptyJsonRes.status).toBe(400);

      // Empty body without JSON content-type -> 422 VALIDATION (undefined body rejected by validator)
      const emptyPlainRes = await fetch(`${base}/echo`, {
        method: "POST",
      });
      expect(emptyPlainRes.status).toBe(422);
    } finally {
      await server.stop(true);
    }
  });
});
