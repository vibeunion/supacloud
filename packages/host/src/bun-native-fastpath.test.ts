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

  test("preserves full business semantics across specialized zero-arg, zero-copy params, and non-materializing JSON body fast paths", async () => {
    const RequiredBodySchema = Type.Object({
      amount: Type.Number(),
      memo: Type.String(),
    });
    const OptionalBodySchema = Type.Optional(RequiredBodySchema);

    const moduleDef: BunNativeCompiledModule = {
      name: "BusinessFastPathSemanticsModule",
      createServices: () => ({
        bizController: {
          plainJson: () => ({ ok: true, items: [1, 2] }),
          emptyNoContent: () => undefined,
          textReply: () => "hello-supacloud",
          binaryReply: () => new Uint8Array([0xde, 0xad, 0xbe, 0xef]),
          customResponse: () =>
            new Response('{"created":true}', {
              status: 201,
              headers: { "content-type": "application/json", "x-biz": "order-1" },
            }),
          readSlug: (tenantId: string, slug: string) => ({ tenantId, slug }),
          submitRequired: (body: { amount: number; memo: string }) => ({ accepted: true, ...body }),
          submitOptional: (body: { amount: number; memo: string } | undefined) => ({
            hasBody: body !== undefined,
            memo: body?.memo ?? "default",
          }),
        },
      }),
      controllers: [
        {
          path: "/biz",
          serviceKey: "bizController",
          scope: "application",
          routes: [
            {
              method: "GET",
              path: "/json",
              handler: "plainJson",
              inputFields: [],
              executionMode: "direct",
              directInvoker: (c) => (c as unknown as { plainJson: () => unknown }).plainJson(),
              directInvokerZeroArg: (c, h) => h.call(c),
            },
            {
              method: "GET",
              path: "/empty",
              handler: "emptyNoContent",
              inputFields: [],
              executionMode: "direct",
              directInvoker: (c) => (c as unknown as { emptyNoContent: () => unknown }).emptyNoContent(),
              directInvokerZeroArg: (c, h) => h.call(c),
            },
            {
              method: "GET",
              path: "/text",
              handler: "textReply",
              inputFields: [],
              executionMode: "direct",
              directInvoker: (c) => (c as unknown as { textReply: () => unknown }).textReply(),
              directInvokerZeroArg: (c, h) => h.call(c),
            },
            {
              method: "GET",
              path: "/bin",
              handler: "binaryReply",
              inputFields: [],
              executionMode: "direct",
              directInvoker: (c) => (c as unknown as { binaryReply: () => unknown }).binaryReply(),
              directInvokerZeroArg: (c, h) => h.call(c),
            },
            {
              method: "GET",
              path: "/custom-res",
              handler: "customResponse",
              inputFields: [],
              executionMode: "direct",
              directInvoker: (c) => (c as unknown as { customResponse: () => unknown }).customResponse(),
              directInvokerZeroArg: (c, h) => h.call(c),
            },
            {
              method: "GET",
              path: "/tenants/:tenantId/docs/:slug",
              handler: "readSlug",
              inputFields: ["params"],
              executionMode: "direct",
              decoders: {
                params: (raw) =>
                  typeof raw["tenantId"] === "string"
                  && raw["tenantId"].length > 0
                  && typeof raw["slug"] === "string"
                  && raw["slug"].length > 0
                    ? { tenantId: raw["tenantId"], slug: raw["slug"] }
                    : undefined,
              },
              directInvoker: (c, ctx) => {
                const p = (ctx as { params: { tenantId: string; slug: string } }).params;
                return (c as unknown as { readSlug: (t: string, s: string) => unknown }).readSlug(p.tenantId, p.slug);
              },
              directInvokerPositional: (c, h, params) =>
                h.call(c, params["tenantId"], params["slug"]),
            },
            {
              method: "POST",
              path: "/submit-required",
              handler: "submitRequired",
              body: RequiredBodySchema,
              inputFields: ["body"],
              executionMode: "direct",
              validators: {
                body: (v): boolean =>
                  typeof v === "object"
                  && v !== null
                  && !Array.isArray(v)
                  && typeof (v as Record<string, unknown>)["amount"] === "number"
                  && Number.isFinite((v as Record<string, unknown>)["amount"])
                  && typeof (v as Record<string, unknown>)["memo"] === "string",
              },
              directInvoker: (c, ctx) =>
                (c as unknown as { submitRequired: (b: unknown) => unknown }).submitRequired(
                  (ctx as { body: unknown }).body,
                ),
              directInvokerPositional: (c, h, _p, _q, _hd, _ck, body) => h.call(c, body),
            },
            {
              method: "POST",
              path: "/submit-optional",
              handler: "submitOptional",
              body: OptionalBodySchema,
              inputFields: ["body"],
              executionMode: "direct",
              validators: {
                body: (v): boolean =>
                  v === undefined
                  || (typeof v === "object"
                    && v !== null
                    && !Array.isArray(v)
                    && typeof (v as Record<string, unknown>)["amount"] === "number"
                    && Number.isFinite((v as Record<string, unknown>)["amount"])
                    && typeof (v as Record<string, unknown>)["memo"] === "string"),
              },
              directInvoker: (c, ctx) =>
                (c as unknown as { submitOptional: (b: unknown) => unknown }).submitOptional(
                  (ctx as { body: unknown }).body,
                ),
              directInvokerPositional: (c, h, _p, _q, _hd, _ck, body) => h.call(c, body),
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
    await app.initialize();

    try {
      // 1. Unchecked response fast path preserves JSON, HEAD, 204 undefined, text, binary, and custom Response
      const jsonRoute = app.routes["/biz/json"]!["GET"]!;
      const jsonRes = await jsonRoute(new Request("http://localhost/biz/json"));
      expect(jsonRes.status).toBe(200);
      expect(jsonRes.headers.get("content-type")).toContain("application/json");
      expect(await jsonRes.json()).toEqual({ ok: true, items: [1, 2] });

      const headJsonRes = await app.routes["/biz/json"]!["HEAD"]!(
        new Request("http://localhost/biz/json", { method: "HEAD" }),
      );
      expect(headJsonRes.status).toBe(200);
      expect(headJsonRes.headers.get("content-type")).toContain("application/json");
      expect(await headJsonRes.text()).toBe("");

      const emptyRes = await app.fetch(new Request("http://localhost/biz/empty"));
      expect(emptyRes.status).toBe(200);
      expect(await emptyRes.text()).toBe("");

      const textRes = await app.fetch(new Request("http://localhost/biz/text"));
      expect(textRes.status).toBe(200);
      expect(textRes.headers.get("content-type")).toContain("text/plain");
      expect(await textRes.text()).toBe("hello-supacloud");

      const binRes = await app.fetch(new Request("http://localhost/biz/bin"));
      expect(binRes.status).toBe(200);
      expect(new Uint8Array(await binRes.arrayBuffer())).toEqual(new Uint8Array([0xde, 0xad, 0xbe, 0xef]));

      const customResponse = await app.fetch(new Request("http://localhost/biz/custom-res"));
      expect(customResponse.status).toBe(201);
      expect(customResponse.headers.get("x-biz")).toBe("order-1");
      expect(await customResponse.json()).toEqual({ created: true });

      const headCustomRes = await app.fetch(new Request("http://localhost/biz/custom-res", { method: "HEAD" }));
      expect(headCustomRes.status).toBe(201);
      expect(headCustomRes.headers.get("x-biz")).toBe("order-1");
      expect(await headCustomRes.text()).toBe("");

      // 2. Zero-copy readBunNativeParams handles ASCII without copying/mutating, decodes UTF-8 %, and survives malformed %
      const slugHandler = app.routes["/biz/tenants/:tenantId/docs/:slug"]!["GET"]!;
      const rawAsciiParams = Object.freeze({ tenantId: "t_prod_01", slug: "annual-report-2026" });
      const asciiRes = await slugHandler(
        Object.assign(new Request("http://localhost/biz/tenants/t_prod_01/docs/annual-report-2026"), {
          params: rawAsciiParams,
        }),
      );
      expect(asciiRes.status).toBe(200);
      expect(await asciiRes.json()).toEqual({ tenantId: "t_prod_01", slug: "annual-report-2026" });

      const utf8Res = await slugHandler(
        Object.assign(new Request("http://localhost/biz/tenants/t_1/docs/%E8%B4%A2%E6%8A%A5%2F2026"), {
          params: { tenantId: "t_1", slug: "%E8%B4%A2%E6%8A%A5%2F2026" },
        }),
      );
      expect(await utf8Res.json()).toEqual({ tenantId: "t_1", slug: "财报/2026" });

      const malformedRes = await slugHandler(
        Object.assign(new Request("http://localhost/biz/tenants/t_1/docs/%E0%A4%A"), {
          params: { tenantId: "t_1", slug: "%E0%A4%A" },
        }),
      );
      expect(malformedRes.status).toBe(200);
      expect(await malformedRes.json()).toEqual({ tenantId: "t_1", slug: "%E0%A4%A" });

      // 3. Non-materializing request.json() body path preserves required vs optional empty-body & Content-Type contracts
      const reqBodyHandler = app.routes["/biz/submit-required"]!["POST"]!;
      const optBodyHandler = app.routes["/biz/submit-optional"]!["POST"]!;

      const okJson = await reqBodyHandler(
        new Request("http://localhost/biz/submit-required", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ amount: 99, memo: "invoice" }),
        }),
      );
      expect(okJson.status).toBe(200);
      expect(await okJson.json()).toEqual({ accepted: true, amount: 99, memo: "invoice" });

      // Valid JSON without Content-Type header still parses cleanly
      const okNoHeader = await reqBodyHandler(
        new Request("http://localhost/biz/submit-required", {
          method: "POST",
          body: JSON.stringify({ amount: 12, memo: "webhook" }),
        }),
      );
      expect(okNoHeader.status).toBe(200);
      expect(await okNoHeader.json()).toEqual({ accepted: true, amount: 12, memo: "webhook" });

      // Empty body WITH application/json -> 400 PARSE_ERROR
      const emptyWithJsonHeader = await reqBodyHandler(
        new Request("http://localhost/biz/submit-required", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "",
        }),
      );
      expect(emptyWithJsonHeader.status).toBe(400);

      // Empty body WITHOUT application/json on required body -> 422 VALIDATION_ERROR
      const emptyWithoutHeaderRequired = await reqBodyHandler(
        new Request("http://localhost/biz/submit-required", { method: "POST" }),
      );
      expect(emptyWithoutHeaderRequired.status).toBe(422);

      // Empty body WITHOUT application/json on optional body -> 200 OK (body === undefined)
      const emptyWithoutHeaderOptional = await optBodyHandler(
        new Request("http://localhost/biz/submit-optional", { method: "POST" }),
      );
      expect(emptyWithoutHeaderOptional.status).toBe(200);
      expect(await emptyWithoutHeaderOptional.json()).toEqual({ hasBody: false, memo: "default" });

      // Whitespace-only or malformed JSON -> 400 PARSE_ERROR regardless of Content-Type
      const whitespaceBody = await optBodyHandler(
        new Request("http://localhost/biz/submit-optional", { method: "POST", body: "   " }),
      );
      expect(whitespaceBody.status).toBe(400);
    } finally {
      await app.destroy();
    }
  });
});
