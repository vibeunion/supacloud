import { describe, expect, test } from "bun:test";
import { Type } from "typebox";
import {
  ApplicationError,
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

  test("isolates BunRequest.params and frozen defaults across @Context(), policies, aspects, and non-scalar positional invokers while keeping zero-alloc scalar @Param fast path", async () => {
    let scalarDecoderCalls = 0;
    let handWrittenDecoderCalls = 0;
    let undeclaredSegmentDecoderCalls = 0;
    let policySawMutableParams = false;

    const idSchema = Type.Object({ id: Type.String({ minLength: 2 }) });
    const validateId = (val: unknown): boolean =>
      typeof val === "object"
      && val !== null
      && typeof (val as Record<string, unknown>)["id"] === "string"
      && ((val as Record<string, unknown>)["id"] as string).length >= 2;

    const moduleDef: BunNativeCompiledModule = {
      name: "ParamsMutabilityBoundaryModule",
      createServices: () => ({
        ctrl: {
          scalarOnly(id: string) {
            return { ok: true, id };
          },
          omittedSchemaScalar(id: string) {
            return { ok: true, omitted: true, id };
          },
          handWrittenPositional(paramsObj: Record<string, unknown>) {
            paramsObj["mutatedByController"] = true;
            return { ok: true, id: String(paramsObj["id"]), mutated: Boolean(paramsObj["mutatedByController"]) };
          },
          undeclaredSegment(id: string) {
            return { ok: true, id };
          },
          ctxDynamic(ctx: { params: Record<string, unknown> }) {
            ctx.params["mutatedInCtx"] = "yes";
            return { ok: true, id: String(ctx.params["id"]), tag: String(ctx.params["mutatedInCtx"]) };
          },
          ctxStatic(ctx: { params: Record<string, unknown> }) {
            ctx.params["staticAdded"] = "allowed";
            return { ok: true, added: String(ctx.params["staticAdded"]) };
          },
        },
      }),
      controllers: [
        {
          path: "/boundary",
          serviceKey: "ctrl",
          scope: "application",
          routes: [
            {
              method: "GET",
              path: "/scalar/:id",
              handler: "scalarOnly",
              params: idSchema,
              inputFields: ["params"],
              positionalParamsScalarOnly: true,
              validators: { params: validateId },
              decoders: {
                params: (raw) => {
                  scalarDecoderCalls += 1;
                  return validateId(raw) ? { id: String(raw["id"]) } : undefined;
                },
              },
              directInvokerFast: (ctrl, handler, ctx) =>
                handler.call(ctrl, (ctx as { params: Record<string, unknown> }).params["id"]),
              directInvokerPositional: (ctrl, handler, params) => handler.call(ctrl, params["id"]),
            },
            {
              method: "GET",
              path: "/scalar-omitted/:id",
              handler: "omittedSchemaScalar",
              inputFields: ["params"],
              positionalParamsScalarOnly: true,
              validators: { params: validateId },
              directInvokerFast: (ctrl, handler, ctx) =>
                handler.call(ctrl, (ctx as { params: Record<string, unknown> }).params["id"]),
              directInvokerPositional: (ctrl, handler, params) => handler.call(ctrl, params["id"]),
            },
            {
              method: "GET",
              path: "/hand-written/:id",
              handler: "handWrittenPositional",
              params: idSchema,
              inputFields: ["params"],
              validators: { params: validateId },
              decoders: {
                params: (raw) => {
                  handWrittenDecoderCalls += 1;
                  return validateId(raw) ? { id: String(raw["id"]) } : undefined;
                },
              },
              directInvokerFast: (ctrl, handler, ctx) =>
                handler.call(ctrl, (ctx as { params: Record<string, unknown> }).params),
              directInvokerPositional: (ctrl, handler, params) => handler.call(ctrl, params),
            },
            {
              method: "GET",
              path: "/undeclared/:id/:extra",
              handler: "undeclaredSegment",
              params: idSchema,
              inputFields: ["params"],
              positionalParamsScalarOnly: true,
              validators: { params: validateId },
              decoders: {
                params: (raw) => {
                  undeclaredSegmentDecoderCalls += 1;
                  return validateId(raw) ? { id: String(raw["id"]) } : undefined;
                },
              },
              directInvokerFast: (ctrl, handler, ctx) =>
                handler.call(ctrl, (ctx as { params: Record<string, unknown> }).params["id"]),
              directInvokerPositional: (ctrl, handler, params) => handler.call(ctrl, params["id"]),
            },
            {
              method: "GET",
              path: "/ctx/:id",
              handler: "ctxDynamic",
              params: idSchema,
              inputFields: ["params", "context"],
              validators: { params: validateId },
              decoders: {
                params: (raw) => (validateId(raw) ? { id: String(raw["id"]) } : undefined),
              },
              directInvokerFast: (ctrl, handler, ctx) => handler.call(ctrl, ctx),
            },
            {
              method: "GET",
              path: "/ctx-static",
              handler: "ctxStatic",
              inputFields: ["context"],
              directInvokerFast: (ctrl, handler, ctx) => handler.call(ctrl, ctx),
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

    const app = createBunNativeApplication({ modules: [moduleDef] });
    await app.initialize();
    try {
      // 1. Compiler-emitted scalar @Param route validates BunRequest.params in-place (zero allocation, works on frozen BunRequest.params)
      const scalarHandler = app.routes["/boundary/scalar/:id"]!["GET"]!;
      const frozenBunParams = Object.freeze({ id: "ab_123" });
      const scalarRes = await scalarHandler(
        Object.assign(new Request("http://localhost/boundary/scalar/ab_123"), { params: frozenBunParams }),
      );
      expect(scalarRes.status).toBe(200);
      expect(await scalarRes.json()).toEqual({ ok: true, id: "ab_123" });
      expect(scalarDecoderCalls).toBe(0);

      const badScalarRes = await scalarHandler(
        Object.assign(new Request("http://localhost/boundary/scalar/x"), { params: Object.freeze({ id: "x" }) }),
      );
      expect(badScalarRes.status).toBe(422);
      expect(scalarDecoderCalls).toBe(0);

      // 2. omitRuntimeSchemas: true route with positionalParamsScalarOnly: true also validates in-place
      const omittedHandler = app.routes["/boundary/scalar-omitted/:id"]!["GET"]!;
      const omittedRes = await omittedHandler(
        Object.assign(new Request("http://localhost/boundary/scalar-omitted/om_99"), {
          params: Object.freeze({ id: "om_99" }),
        }),
      );
      expect(omittedRes.status).toBe(200);
      expect(await omittedRes.json()).toEqual({ ok: true, omitted: true, id: "om_99" });

      // 3. Hand-written directInvokerPositional without positionalParamsScalarOnly NEVER receives raw BunRequest.params
      const handWrittenHandler = app.routes["/boundary/hand-written/:id"]!["GET"]!;
      const callerParams: Record<string, string> = { id: "hw_77" };
      const hwRes = await handWrittenHandler(
        Object.assign(new Request("http://localhost/boundary/hand-written/hw_77"), { params: callerParams }),
      );
      expect(hwRes.status).toBe(200);
      expect(await hwRes.json()).toEqual({ ok: true, id: "hw_77", mutated: true });
      expect(handWrittenDecoderCalls).toBe(1);
      expect(callerParams).toEqual({ id: "hw_77" });

      // Also safe when Bun freezes request.params
      const hwFrozenRes = await handWrittenHandler(
        Object.assign(new Request("http://localhost/boundary/hand-written/hw_88"), {
          params: Object.freeze({ id: "hw_88" }),
        }),
      );
      expect(hwFrozenRes.status).toBe(200);

      // 4. Undeclared dynamic segment falls back to staticParamsDecoder instead of in-place validation
      const undeclaredHandler = app.routes["/boundary/undeclared/:id/:extra"]!["GET"]!;
      const undeclaredRes = await undeclaredHandler(
        Object.assign(new Request("http://localhost/boundary/undeclared/id_1/raw_extra"), {
          params: Object.freeze({ id: "id_1", extra: "raw_extra" }),
        }),
      );
      expect(undeclaredRes.status).toBe(200);
      expect(undeclaredSegmentDecoderCalls).toBe(1);

      // 5. @Context() on dynamic and static routes can mutate ctx.params without mutating BunRequest.params or throwing on frozen defaults
      const ctxDynHandler = app.routes["/boundary/ctx/:id"]!["GET"]!;
      const rawCtxParams: Record<string, string> = { id: "ctx_1" };
      const ctxDynRes = await ctxDynHandler(
        Object.assign(new Request("http://localhost/boundary/ctx/ctx_1"), { params: rawCtxParams }),
      );
      expect(ctxDynRes.status).toBe(200);
      expect(await ctxDynRes.json()).toEqual({ ok: true, id: "ctx_1", tag: "yes" });
      expect(rawCtxParams).toEqual({ id: "ctx_1" });

      const ctxStaticHandler = app.routes["/boundary/ctx-static"]!["GET"]!;
      const ctxStaticRes = await ctxStaticHandler(new Request("http://localhost/boundary/ctx-static"));
      expect(ctxStaticRes.status).toBe(200);
      expect(await ctxStaticRes.json()).toEqual({ ok: true, added: "allowed" });
    } finally {
      await app.destroy();
    }

    // 6. Governed HTTP policy + requestContext on a positionalParamsScalarOnly route receives isolated mutable http.params without mutating BunRequest.params
    const governedModuleDef: BunNativeCompiledModule = {
      name: "GovernedParamsBoundaryModule",
      createServices: () => ({
        ctrl: {
          scalarGov(id: string) {
            return { ok: true, id };
          },
        },
      }),
      controllers: [
        {
          path: "/gov",
          serviceKey: "ctrl",
          scope: "application",
          routes: [
            {
              method: "GET",
              path: "/scalar/:id",
              handler: "scalarGov",
              params: idSchema,
              data: { httpPolicies: [{ name: "mutate-params-policy" }] },
              inputFields: ["params"],
              positionalParamsScalarOnly: true,
              validators: { params: validateId },
              decoders: {
                params: (raw) => (validateId(raw) ? { id: String(raw["id"]) } : undefined),
              },
              directInvokerFast: (ctrl, handler, ctx) =>
                handler.call(ctrl, (ctx as { params: Record<string, unknown> }).params["id"]),
              directInvokerPositional: (ctrl, handler, params) => handler.call(ctrl, params["id"]),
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
    const governedApp = createBunNativeApplication({
      modules: [governedModuleDef],
      requestContext: (_req, http) => {
        http.params["fromRequestContext"] = "rc";
        return { ok: true };
      },
      httpPolicies: {
        "mutate-params-policy": () => ({ http }) => {
          http.params["fromPolicy"] = "pol";
          policySawMutableParams = http.params["fromRequestContext"] === "rc";
        },
      },
    });
    await governedApp.initialize();
    try {
      const rawGovParams: Record<string, string> = { id: "gov_1" };
      const govRes = await governedApp.routes["/gov/scalar/:id"]!["GET"]!(
        Object.assign(new Request("http://localhost/gov/scalar/gov_1"), { params: rawGovParams }),
      );
      expect(govRes.status).toBe(200);
      expect(policySawMutableParams).toBe(true);
      expect(rawGovParams).toEqual({ id: "gov_1" });
    } finally {
      await governedApp.destroy();
    }
  });

  test("ultraAuth positional routes dispatch requestContext as 8th arg, preserve 400 -> 422 -> 401 -> 403 -> 200 precedence, and support lazy fallback context", async () => {
    interface TestPrincipal {
      readonly userId: string;
      readonly permissions: readonly string[];
    }
    const bodySchema = Type.Object({ displayName: Type.String({ minLength: 2 }) });
    const validateBody = (v: unknown): boolean =>
      typeof v === "object"
      && v !== null
      && typeof (v as Record<string, unknown>)["displayName"] === "string"
      && ((v as Record<string, unknown>)["displayName"] as string).length >= 2;
    const validateItemParams = (v: unknown): boolean =>
      typeof v === "object"
      && v !== null
      && typeof (v as Record<string, unknown>)["id"] === "string"
      && ((v as Record<string, unknown>)["id"] as string).length >= 2;

    const authModule: BunNativeCompiledModule = {
      name: "UltraAuthFastPathModule",
      createServices: () => ({
        authCtrl: {
          me(ctx: TestPrincipal) {
            return { ok: true, userId: ctx.userId };
          },
          item(id: string, ctx: TestPrincipal) {
            return { ok: true, id, userId: ctx.userId };
          },
          updateProfile(body: { displayName: string }, ctx: TestPrincipal) {
            return { ok: true, displayName: body.displayName, userId: ctx.userId };
          },
          fallbackInspect(ctx: { headers: Record<string, string>; cookie: Record<string, string> }) {
            return { custom: ctx.headers["x-custom"] ?? "none", sid: ctx.cookie["sid"] ?? "none" };
          },
        },
      }),
      controllers: [
        {
          path: "/uauth",
          serviceKey: "authCtrl",
          scope: "application",
          routes: [
            {
              method: "GET",
              path: "/me",
              handler: "me",
              auth: "authenticated",
              executionMode: "direct",
              inputFields: ["context"],
              directInvokerFast: (ctrl, handler, ctx) =>
                handler.call(ctrl, (ctx as { context?: unknown }).context ?? ctx),
              directInvokerPositional: (ctrl, handler, _p, _q, _hd, _ck, _b, reqCtx) =>
                handler.call(ctrl, reqCtx),
            },
            {
              method: "GET",
              path: "/items/:id",
              handler: "item",
              auth: "authenticated",
              executionMode: "direct",
              inputFields: ["params", "context"],
              decoders: {
                params: (raw) => (validateItemParams(raw) ? { id: String(raw["id"]) } : undefined),
              },
              directInvokerFast: (ctrl, handler, ctx) => {
                const c = ctx as { params?: Record<string, unknown>; context?: unknown };
                return handler.call(ctrl, c.params?.["id"], c.context ?? c);
              },
              directInvokerPositional: (ctrl, handler, params, _q, _hd, _ck, _b, reqCtx) =>
                handler.call(ctrl, params["id"], reqCtx),
            },
            {
              method: "POST",
              path: "/profile",
              handler: "updateProfile",
              auth: "permission",
              permission: "profile:write",
              body: bodySchema,
              executionMode: "direct",
              inputFields: ["body", "context"],
              validators: { body: validateBody },
              directInvokerFast: (ctrl, handler, ctx) => {
                const c = ctx as { body?: unknown; context?: unknown };
                return handler.call(ctrl, c.body, c.context ?? c);
              },
              directInvokerPositional: (ctrl, handler, _p, _q, _hd, _ck, body, reqCtx) =>
                handler.call(ctrl, body, reqCtx),
            },
            {
              method: "GET",
              path: "/fallback",
              handler: "fallbackInspect",
              auth: "public",
              executionMode: "direct",
              inputFields: ["context"],
              directInvokerFast: (ctrl, handler, ctx) =>
                handler.call(ctrl, (ctx as { context?: unknown }).context ?? ctx),
              directInvokerPositional: (ctrl, handler, _p, _q, _hd, _ck, _b, reqCtx) =>
                handler.call(ctrl, reqCtx),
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
      modules: [authModule],
      requestContext: (req) => {
        if (new URL(req.url).pathname === "/uauth/fallback") return undefined;
        const auth = req.headers.get("authorization");
        if (!auth) {
          throw new ApplicationError("Missing token", { status: 401, code: "AUTHENTICATION_REQUIRED" });
        }
        if (auth === "Bearer readonly") {
          return { userId: "u_ro", permissions: ["profile:read"] };
        }
        return { userId: "u_rw", permissions: ["profile:read", "profile:write"] };
      },
      authorizeRoute: (authCtx) => {
        const principal = authCtx.requestContext as TestPrincipal | undefined;
        if (!principal) {
          throw new ApplicationError("Authentication required", { status: 401, code: "AUTHENTICATION_REQUIRED" });
        }
        if (authCtx.auth === "permission" && authCtx.permission && !principal.permissions.includes(authCtx.permission)) {
          throw new ApplicationError("Forbidden", { status: 403, code: "FORBIDDEN" });
        }
      },
    });

    await app.initialize();
    try {
      expect((await app.fetch(new Request("http://localhost/uauth/me"))).status).toBe(401);
      const meOk = await app.fetch(new Request("http://localhost/uauth/me", { headers: { authorization: "Bearer rw" } }));
      expect(meOk.status).toBe(200);
      expect(await meOk.json()).toEqual({ ok: true, userId: "u_rw" });

      expect((await app.fetch(new Request("http://localhost/uauth/items/x"))).status).toBe(422);
      expect((await app.fetch(new Request("http://localhost/uauth/items/ab"))).status).toBe(401);
      const itemOk = await app.fetch(new Request("http://localhost/uauth/items/ab", { headers: { authorization: "Bearer rw" } }));
      expect(itemOk.status).toBe(200);
      expect(await itemOk.json()).toEqual({ ok: true, id: "ab", userId: "u_rw" });

      const badJson = await app.fetch(new Request("http://localhost/uauth/profile", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{bad",
      }));
      expect(badJson.status).toBe(400);

      const badBody = await app.fetch(new Request("http://localhost/uauth/profile", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ displayName: "a" }),
      }));
      expect(badBody.status).toBe(422);

      const noAuth = await app.fetch(new Request("http://localhost/uauth/profile", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ displayName: "Ada" }),
      }));
      expect(noAuth.status).toBe(401);

      const noPerm = await app.fetch(new Request("http://localhost/uauth/profile", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer readonly" },
        body: JSON.stringify({ displayName: "Ada" }),
      }));
      expect(noPerm.status).toBe(403);

      const profOk = await app.fetch(new Request("http://localhost/uauth/profile", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer rw" },
        body: JSON.stringify({ displayName: "Ada" }),
      }));
      expect(profOk.status).toBe(200);
      expect(await profOk.json()).toEqual({ ok: true, displayName: "Ada", userId: "u_rw" });

      const fbRes = await app.fetch(new Request("http://localhost/uauth/fallback", {
        headers: { "X-Custom": "hello", cookie: "sid=s_42" },
      }));
      expect(fbRes.status).toBe(200);
      expect(await fbRes.json()).toEqual({ custom: "hello", sid: "s_42" });

      const headMeRes = await app.routes["/uauth/me"]!["HEAD"]!(
        new Request("http://localhost/uauth/me", {
          method: "HEAD",
          headers: { authorization: "Bearer rw" },
        }),
      );
      expect(headMeRes.status).toBe(200);
      expect(headMeRes.headers.get("content-type")).toContain("application/json");
      expect(await headMeRes.text()).toBe("");
    } finally {
      await app.destroy();
    }
  });

  test("parseCookieHeader and parseCookies enforce RFC 6265 first-cookie-wins, quote unwrapping before %-decoding, URIError safety, and null prototype", async () => {
    const { parseCookieHeader } = await import("./router");
    const { parseCookies } = await import("./bun-native-core");

    for (const parse of [parseCookieHeader, parseCookies]) {
      const emptyNull = parse(null);
      const emptyBlank = parse("   ");
      expect(Object.getPrototypeOf(emptyNull)).toBeNull();
      expect(Object.getPrototypeOf(emptyBlank)).toBeNull();
      expect(Object.keys(emptyNull)).toEqual([]);
      expect(Object.keys(emptyBlank)).toEqual([]);

      // Fast path (no quotes or %)
      const fast = parse("session=first; theme=dark; session=second; __proto__=safe; constructor=ok");
      expect(Object.getPrototypeOf(fast)).toBeNull();
      expect(fast["session"]).toBe("first");
      expect(fast["theme"]).toBe("dark");
      expect(fast["__proto__"]).toBe("safe");
      expect(fast["constructor"]).toBe("ok");
      expect(({} as Record<string, unknown>)["safe"]).toBeUndefined();

      // RFC 6265 quote unwrapping BEFORE percent-decoding + URIError-safe fallback + first-cookie-wins
      const complex = parse(
        'token="hello%20world"; raw=%22keep%22; token="ignored"; bad=%E0%A4%A; =nokey; noequals',
      );
      expect(Object.getPrototypeOf(complex)).toBeNull();
      expect(complex["token"]).toBe("hello world");
      expect(complex["raw"]).toBe('"keep"');
      expect(complex["bad"]).toBe("%E0%A4%A");
      expect(Object.keys(complex)).toEqual(["token", "raw", "bad"]);
    }
  });
});
