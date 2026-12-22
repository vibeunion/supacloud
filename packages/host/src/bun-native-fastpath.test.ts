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
});
