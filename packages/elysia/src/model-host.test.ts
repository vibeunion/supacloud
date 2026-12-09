import { expect, test } from "bun:test";
import { CommandError, type CommandIdentity, type DurableCommandReceipt } from "@supacloud/contracts";
import { createLiteDevHost, createLiteModelBridge, createModelHost, createModelSlicePort, isApplicationHost, assertApplicationHost, type ModelHostPrincipal } from "./index";

test("createModelHost verifies actor, re-resolves principal on bind, handles worker, and disposes", async () => {
  let disposed = false;
  let allowResolve = true;
  const host = await createModelHost({
    name: "orders-host",
    modules: [],
    database: {
      forIdentity: (principal) => ({
        commandStore: { principalId: principal.id },
        models: { order: {} },
      }),
      dispose: async () => {
        disposed = true;
      },
    },
    authority: {
      verifyHttp: async (req) => {
        const sub = req.headers.get("x-test-actor");
        return sub ? { id: sub, tenantId: "tenant-1" } : null;
      },
      verifyWorker: async (claim) => claim as { actor: { id: string; tenantId: string }; operationId: string; input: { id: string } },
      resolve: async (actor) => allowResolve ? { ...actor, permissions: ["orders:approve"] } : null,
    },
    createPorts: (bind) => ({
      orders: {
        approve: async (ctx: unknown, id: string) => {
          const bound = await bind(ctx);
          return { id, actorId: bound.identity.actorId, permissions: bound.principal.permissions };
        },
      },
    }),
    handleWorker: async (ports, claim, issueContext) => {
      return ports.orders.approve(issueContext(claim.actor), claim.input.id);
    },
  });

  // Unauthenticated context issuance fails closed
  expect(() => host.issueContext(null)).toThrow(/Verified actor required/);

  // Valid context binds principal + scoped DB
  const ctx = host.issueContext({ id: "user-1", tenantId: "tenant-1" });
  expect(await host.ports.orders.approve(ctx, "ord-1")).toEqual({
    id: "ord-1",
    actorId: "user-1",
    permissions: ["orders:approve"],
  });

  // Revoking resolve rejects even with a previously issued context
  allowResolve = false;
  await expect(host.ports.orders.approve(ctx, "ord-1")).rejects.toThrow(CommandError);

  // Worker path uses verifyWorker -> handleWorker
  allowResolve = true;
  expect(await host.worker({ actor: { id: "w-1", tenantId: "tenant-1" }, operationId: "op-1", input: { id: "ord-2" } }))
    .toEqual({ id: "ord-2", actorId: "w-1", permissions: ["orders:approve"] });

  await host.dispose();
  expect(disposed).toBe(true);
});

test("createModelHost rejects superuser/owner pool roles and disposes database", async () => {
  let disposed = false;
  await expect(createModelHost({
    name: "bad-role-host",
    modules: [],
    pool: async () => [{ rolsuper: true, rolbypassrls: false, allowed: true, owns_data: false }],
    requiredRole: "orders_app",
    database: {
      forIdentity: () => ({ commandStore: {}, models: {} }),
      dispose: async () => { disposed = true; },
    },
    authority: {
      verifyHttp: async () => null,
      resolve: async () => null,
    },
    createPorts: () => ({}),
  })).rejects.toThrow(/non-owner application login/);
  expect(disposed).toBe(true);
});

test("createLiteDevHost enforces loopback URLs and refuses production", () => {
  expect(() => createLiteDevHost({
    name: "dev-app",
    modules: [],
    liteUrl: "https://remote.example.com",
    anonKey: "anon-key",
  })).toThrow(/loopback URL/);

  const prev = process.env["APP_ENV"];
  process.env["APP_ENV"] = "production";
  try {
    expect(() => createLiteDevHost({
      name: "dev-app",
      modules: [],
      liteUrl: "http://127.0.0.1:54321",
      anonKey: "anon-key",
    })).toThrow(/local development/);
  } finally {
    if (prev === undefined) delete process.env["APP_ENV"];
    else process.env["APP_ENV"] = prev;
  }

  const app = createLiteDevHost({
    name: "dev-app",
    modules: [],
    liteUrl: "http://127.0.0.1:54321",
    anonKey: "anon-key",
  });
  expect(typeof app.handle).toBe("function");
});

test("createLiteDevHost fails closed by default and allows explicit GET publicPaths only", async () => {
  const healthModule = {
    name: "health",
    createServices: () => ({
      controller: {
        health: () => ({ ok: true }),
        other: () => ({ ok: true }),
      },
    }),
    registerRoutes(register: (controller: unknown, route: unknown, fullPath: string) => void) {
      const ctrl = this.controllers[0]!;
      register(ctrl, ctrl.routes[0]!, "/health");
      register(ctrl, ctrl.routes[1]!, "/private");
    },
    controllers: [
      {
        path: "",
        serviceKey: "controller",
        scope: "application" as const,
        routes: [
          { method: "GET" as const, path: "/health", handler: "health", effect: false as const },
          { method: "GET" as const, path: "/private", handler: "other", effect: false as const },
        ],
      },
    ],
    commands: [],
  };

  const closedApp = createLiteDevHost({
    name: "closed-dev",
    modules: [healthModule],
    liteUrl: "http://127.0.0.1:54321",
    anonKey: "anon-key",
  });
  expect((await closedApp.handle(new Request("http://127.0.0.1:3000/health"))).status).toBe(401);

  const openHealthApp = createLiteDevHost({
    name: "health-dev",
    modules: [healthModule],
    liteUrl: "http://127.0.0.1:54321",
    anonKey: "anon-key",
    publicPaths: ["/health"],
  });
  expect((await openHealthApp.handle(new Request("http://127.0.0.1:3000/health"))).status).toBe(200);
  expect((await openHealthApp.handle(new Request("http://127.0.0.1:3000/private"))).status).toBe(401);
});

test("createModelSlicePort binds list, detail, create, and approve onto createModelHost", async () => {
  interface ItemRow {
    readonly id: string;
    readonly tenantId: string;
    readonly title: string;
    readonly state: "draft" | "approved";
  }
  const rows: ItemRow[] = [
    { id: "it-1", tenantId: "tenant-1", title: "Alpha", state: "draft" },
    { id: "it-other", tenantId: "tenant-2", title: "OtherTenant", state: "draft" },
  ];

  class StubCreateCmd {
    constructor(
      private readonly _store: { readonly principalId: string },
      private readonly _principal: ModelHostPrincipal,
    ) {}
    async execute(
      identity: CommandIdentity,
      idempotencyKey: string,
      input: { readonly id: string; readonly title: string },
    ): Promise<DurableCommandReceipt<{ outcome: "applied"; item: ItemRow }>> {
      const item: ItemRow = { id: input.id, tenantId: identity.tenantId, title: input.title, state: "draft" };
      rows.push(item);
      return {
        tenantId: identity.tenantId,
        actorId: identity.actorId,
        command: "items.create",
        operationId: idempotencyKey,
        dispatchKey: idempotencyKey,
        status: "confirmed",
        audit: "complete",
        result: { outcome: "applied", item },
      };
    }
  }

  class StubApproveCmd {
    constructor(
      private readonly _store: { readonly principalId: string },
      private readonly _principal: ModelHostPrincipal,
    ) {}
    async execute(
      identity: CommandIdentity,
      idempotencyKey: string,
      input: { readonly id: string },
    ): Promise<DurableCommandReceipt<{ outcome: "applied"; item: ItemRow }>> {
      const item: ItemRow = { id: input.id, tenantId: identity.tenantId, title: "Alpha", state: "approved" };
      return {
        tenantId: identity.tenantId,
        actorId: identity.actorId,
        command: "items.approve",
        operationId: idempotencyKey,
        dispatchKey: idempotencyKey,
        status: "confirmed",
        audit: "complete",
        result: { outcome: "applied", item },
      };
    }
  }

  class StubUpdateCmd {
    constructor(
      private readonly _store: { readonly principalId: string },
      private readonly _principal: ModelHostPrincipal,
    ) {}
    async execute(
      identity: CommandIdentity,
      idempotencyKey: string,
      input: { readonly id: string; readonly title: string },
    ): Promise<DurableCommandReceipt<{ outcome: "applied"; item: ItemRow }>> {
      const item: ItemRow = { id: input.id, tenantId: identity.tenantId, title: input.title, state: "draft" };
      return {
        tenantId: identity.tenantId,
        actorId: identity.actorId,
        command: "items.update",
        operationId: idempotencyKey,
        dispatchKey: idempotencyKey,
        status: "confirmed",
        audit: "complete",
        result: { outcome: "applied", item },
      };
    }
  }

  class StubDeleteCmd {
    constructor(
      private readonly _store: { readonly principalId: string },
      private readonly _principal: ModelHostPrincipal,
    ) {}
    async execute(
      identity: CommandIdentity,
      idempotencyKey: string,
      input: { readonly id: string },
    ): Promise<DurableCommandReceipt<{ outcome: "applied"; item: ItemRow }>> {
      const item: ItemRow = { id: input.id, tenantId: identity.tenantId, title: "Deleted", state: "draft" };
      return {
        tenantId: identity.tenantId,
        actorId: identity.actorId,
        command: "items.delete",
        operationId: idempotencyKey,
        dispatchKey: idempotencyKey,
        status: "confirmed",
        audit: "complete",
        result: { outcome: "applied", item },
      };
    }
  }

  const host = await createModelHost({
    name: "slice-host",
    modules: [],
    database: {
      forIdentity: (principal) => ({
        commandStore: { principalId: principal.id },
        models: {
          item: {
            findMany: async ({ where }: { readonly where?: Record<string, unknown> } = {}) =>
              rows.filter((r) => !where || r.tenantId === where["tenantId"]),
            findFirst: async ({ where }: { readonly where?: Record<string, unknown> } = {}) =>
              rows.find((r) => !where || (r.tenantId === where["tenantId"] && r.id === where["id"])) ?? null,
          },
        },
      }),
      dispose: async () => {},
    },
    authority: {
      verifyHttp: async () => null,
      resolve: async (actor) => ({ ...actor, permissions: ["items:approve"] }),
    },
    createPorts: (bind) => ({
      items: createModelSlicePort<
        ItemRow,
        { id: string; title: string },
        { id: string },
        { outcome: "applied"; item: ItemRow },
        ModelHostPrincipal,
        { id: string; title: string },
        { id: string }
      >({
        bind,
        model: "item",
        commands: {
          create: StubCreateCmd,
          update: StubUpdateCmd,
          remove: StubDeleteCmd,
          approve: StubApproveCmd,
        },
      }),
    }),
  });

  const ctx = host.issueContext({ id: "user-1", tenantId: "tenant-1" });
  const listed = await host.ports.items.list(ctx);
  expect(listed.map((r) => r.id)).toEqual(["it-1"]);
  expect(await host.ports.items.detail(ctx, "it-other")).toBeNull();
  const created = await host.ports.items.create(ctx, "op-c1", { id: "it-2", title: "Beta" });
  expect(created.status).toBe("confirmed");
  expect(created.result.item.id).toBe("it-2");
  const updated = await host.ports.items.update(ctx, "op-u1", { id: "it-2", title: "Gamma" });
  expect(updated.result.item.title).toBe("Gamma");
  const removed = await host.ports.items.remove(ctx, "op-d1", { id: "it-2" });
  expect(removed.command).toBe("items.delete");
  const approved = await host.ports.items.approve(ctx, "op-a1", { id: "it-2" });
  expect(approved.result.item.state).toBe("approved");

  const protoHost = await createModelHost({
    name: "proto-host",
    modules: [],
    database: {
      forIdentity: () => ({ commandStore: {}, models: {} }),
      dispose: async () => {},
    },
    authority: {
      verifyHttp: async () => null,
      resolve: async (actor) => ({ ...actor, permissions: [] }),
    },
    createPorts: (bind) => ({
      items: createModelSlicePort({ bind, model: "constructor" }),
    }),
  });
  const protoCtx = protoHost.issueContext({ id: "user-1", tenantId: "tenant-1" });
  await expect(protoHost.ports.items.list(protoCtx)).rejects.toThrow(CommandError);
});

test("isApplicationHost / assertApplicationHost validate application shape", () => {
  const app = createLiteDevHost({
    name: "shape-test",
    modules: [],
    liteUrl: "http://127.0.0.1:54321",
    anonKey: "anon-key-1234",
  });
  expect(isApplicationHost(app)).toBe(true);
  expect(assertApplicationHost(app)).toBe(app);
  expect(isApplicationHost({})).toBe(false);
  expect(() => assertApplicationHost(null)).toThrow("Application host is invalid");
});

test("createLiteModelBridge proxies model reads/commands, blocks prototype keys, and rolls back on error", async () => {
  const calls: Array<{ action: string; op?: string; kind?: string }> = [];
  const fetchMock = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    calls.push({
      action: String(body["action"]),
      ...(typeof body["op"] === "string" ? { op: body["op"] } : {}),
      ...(typeof body["kind"] === "string" ? { kind: body["kind"] } : {}),
    });
    if (body["action"] === "read") {
      return Response.json({ rows: [{ id: "1", tenantId: "t1" }], row: { id: "1", tenantId: "t1" } });
    }
    if (body["action"] === "begin") return Response.json({ txId: "tx-1" });
    if (body["action"] === "op" && body["kind"] === "ledger" && body["op"] === "lookupReceipt") {
      return Response.json({ result: { found: false } });
    }
    return Response.json({ result: { count: 1 } });
  }) as unknown as typeof fetch;

  const bridge = createLiteModelBridge({
    liteUrl: "http://127.0.0.1:54321",
    bridgeToken: "secret-bridge-token",
    fetchImpl: fetchMock,
  });
  const scoped = bridge.forIdentity({ id: "u1", tenantId: "t1", permissions: ["items:write"] });
  const modelsRecord = scoped.models as Record<string, { findMany: () => Promise<unknown[]> }>;
  expect(Object.hasOwn(modelsRecord, "item")).toBe(true);
  expect(Object.hasOwn(modelsRecord, "constructor")).toBe(false);
  expect(Object.hasOwn(modelsRecord, "__proto__")).toBe(false);
  expect(await modelsRecord["item"]!.findMany()).toHaveLength(1);

  const store = scoped.commandStore as {
    transaction<T>(run: (session: {
      transaction: { db: Record<string, { createMany: (a: unknown) => Promise<unknown> }> };
      read: (r: unknown) => Promise<unknown>;
    }) => Promise<T>): Promise<T>;
  };
  await expect(store.transaction(async (session) => {
    await session.read({ tenantId: "t1", actorId: "u1", command: "items.create", operationId: "k1" });
    await session.transaction.db["item"]!.createMany({ data: [{ id: "1" }] });
    throw new CommandError("COMMAND_REJECTED");
  })).rejects.toThrow(CommandError);
  expect(calls.map((c) => c.action)).toEqual(["read", "begin", "op", "op", "rollback"]);
});

test("createLiteDevHost binds createSliceDeps with lazy in-memory fallback and emits OTLP traces", async () => {
  const otlpPosted: string[] = [];
  let sliceBindCalled = false;
  const app = createLiteDevHost({
    name: "dev-slice",
    modules: [],
    liteUrl: "http://127.0.0.1:54321",
    anonKey: "anon-key",
    otlpEndpoint: "http://127.0.0.1:54321/_supacloud/v1/traces",
    publicPaths: ["/health"],
    verifyUser: async (req) => (req.headers.get("authorization") === "Bearer ok"
      ? { id: "u1", tenantId: "t1", permissions: ["items:read"] }
      : null),
    fetchImpl: (async (url: RequestInfo | URL) => {
      otlpPosted.push(String(url));
      return Response.json({ accepted: 1 });
    }) as typeof fetch,
    createSliceDeps: (bind) => ({
      items: createModelSlicePort({
        bind: async (ctx) => {
          sliceBindCalled = true;
          return bind(ctx);
        },
        model: "item",
      }),
    }),
  });
  expect(sliceBindCalled).toBe(false);
  const res = await app.handle(new Request("http://127.0.0.1:3000/nonexistent", {
    headers: { authorization: "Bearer ok" },
  }));
  expect(res.status).toBe(404);
  expect(res.headers.get("traceparent")).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
  await new Promise((r) => setTimeout(r, 20));
  expect(otlpPosted).toContain("http://127.0.0.1:54321/_supacloud/v1/traces");
});

test("createLiteDevHost expands wildcard * permissions in local dev only", async () => {
  let observedPermissions: readonly string[] = [];
  const sliceModule = {
    name: "orders",
    createServices: () => ({}),
    createRequestScope: (_services: Record<string, unknown>, ctx: unknown) => {
      const record = ctx as { readonly permissions?: readonly string[] };
      observedPermissions = record.permissions ?? [];
      return {
        orders: {
          ping: () => ({ ok: true }),
        },
      };
    },
    registerRoutes(register: (controller: unknown, route: unknown, fullPath: string) => void) {
      const ctrl = this.controllers[0]!;
      register(ctrl, ctrl.routes[0]!, "/orders");
    },
    controllers: [{
      path: "/orders",
      serviceKey: "orders",
      scope: "request" as const,
      routes: [{
        method: "GET" as const,
        path: "/",
        handler: "ping",
        effect: false as const,
      }],
    }],
    commands: [
      {
        className: "ReadOrders",
        name: "orders.read",
        permission: "orders:read",
        transaction: "none" as const,
        idempotency: "none" as const,
      },
      {
        className: "CreateOrder",
        name: "orders.create",
        permission: "orders:write",
        transaction: "required" as const,
        idempotency: "required" as const,
      },
    ],
  };

  const app = createLiteDevHost({
    name: "wildcard-dev",
    modules: [sliceModule],
    liteUrl: "http://127.0.0.1:54321",
    anonKey: "anon-key",
    declaredPermissions: ["orders:approve"],
    createSliceDeps: () => ({}),
    verifyUser: async () => ({
      id: "admin-1",
      tenantId: "tenant-a",
      permissions: ["*"],
    }),
  });
  const res = await app.handle(new Request("http://127.0.0.1:3000/orders", {
    headers: { authorization: "Bearer ok" },
  }));
  expect(res.status).toBe(200);
  expect(observedPermissions).toEqual(["orders:approve", "orders:read", "orders:write"]);
});

test("createModelSlicePort.list merges safe FK filters while preventing tenantId override", async () => {
  let observedWhere: Record<string, unknown> | undefined;
  const port = createModelSlicePort({
    bind: async () => ({
      principal: { id: "user-1", tenantId: "tenant-safe", permissions: ["orders:read"] },
      identity: { tenantId: "tenant-safe", actorId: "user-1", permissions: ["orders:read"] },
      signal: undefined,
      scoped: {
        commandStore: {},
        models: {
          orderItem: {
            findMany: async (args?: { readonly where?: Record<string, unknown> }) => {
              observedWhere = args?.where;
              return [];
            },
            findFirst: async () => null,
          },
        },
      },
    }),
    model: "orderItem",
    tenantScoped: true,
  });

  await port.list({}, { orderId: "ord-42", tenantId: "tenant-evil", ignored: undefined });
  expect(observedWhere).toEqual({ orderId: "ord-42", tenantId: "tenant-safe" });
});

test("createMembersSlicePort and createTxCommandPort bind durable tenant_memberships and atomic tx commands", async () => {
  const { createMembersSlicePort, createTxCommandPort } = await import("./index");
  const rows: Array<Record<string, unknown>> = [
    {
      id: "mem-1",
      tenantId: "tenant-a",
      userId: "u-extra",
      email: "a@example.com",
      role: "member",
      status: "invited",
      permissions: ["orders:read"],
    },
    {
      id: "mem-b",
      tenantId: "tenant-b",
      email: "b@example.com",
      role: "admin",
      status: "active",
      permissions: ["*"],
    },
  ];
  let txCalled = false;

  const delegate = {
    async findMany(args?: { readonly where?: Record<string, unknown> }) {
      const t = args?.where?.["tenantId"];
      return rows.filter((r) => r["tenantId"] === t);
    },
    async findFirst(args?: { readonly where?: Record<string, unknown> }) {
      return rows.find((r) =>
        Object.entries(args?.where ?? {}).every(([k, v]) => r[k] === v),
      ) ?? null;
    },
    async createMany(args: { readonly data: readonly Record<string, unknown>[] }) {
      rows.push(...args.data.map((d) => ({ ...d })));
      return { count: args.data.length };
    },
    async updateMany(args: { readonly where?: Record<string, unknown>; readonly data: Record<string, unknown> }) {
      let count = 0;
      for (const r of rows) {
        const matches = Object.entries(args.where ?? {}).every(([k, v]) => r[k] === v);
        if (matches) {
          Object.assign(r, args.data);
          count++;
        }
      }
      return { count };
    },
  };

  const makeStore = () => ({
    async transaction<T>(run: (session: {
      transaction: { db: Record<string, unknown> };
      lock: () => Promise<void>;
      read: () => Promise<null>;
      insert: () => Promise<void>;
      confirm: () => Promise<void>;
      markUnknown: () => Promise<void>;
      audit: () => Promise<void>;
      completeAudit: () => Promise<void>;
    }) => Promise<T>): Promise<T> {
      txCalled = true;
      return run({
        transaction: { db: { tenantMembership: delegate } },
        async lock() {},
        async read() { return null; },
        async insert() {},
        async confirm() {},
        async markUnknown() {},
        async audit() {},
        async completeAudit() {},
      });
    },
  });

  const makeMemberCmd = (fn: (tx: {
    upsertMember: (t: string, a: string, i: { email: string; role: "member" | "admin" | "owner"; permissions: string[] }) => Promise<unknown>;
    updateRole: (t: string, a: string, i: { id: string; role: "member" | "admin" | "owner"; permissions: string[] }) => Promise<unknown>;
    revokeMember: (t: string, a: string, i: { id: string }) => Promise<unknown>;
  }, i: unknown, tenantId: string, actorId: string) => Promise<unknown>) =>
    class {
      constructor(
        private readonly store: { transaction: (run: (s: { transaction: never }) => Promise<unknown>) => Promise<unknown> },
        private readonly principal: ModelHostPrincipal,
      ) {}
      async execute(identity: CommandIdentity, idempotencyKey: string, input: unknown) {
        const result = await this.store.transaction((s) => fn(s.transaction, input, this.principal.tenantId, this.principal.id));
        return {
          tenantId: identity.tenantId,
          actorId: identity.actorId,
          command: "members.op",
          operationId: idempotencyKey,
          dispatchKey: idempotencyKey,
          status: "confirmed" as const,
          audit: "complete" as const,
          result,
        };
      }
    };

  const InviteCmd = makeMemberCmd((tx, i, tenantId, actorId) =>
    tx.upsertMember(tenantId, actorId, i as { email: string; role: "member"; permissions: string[] }),
  );
  const RoleCmd = makeMemberCmd((tx, i, tenantId, actorId) =>
    tx.updateRole(tenantId, actorId, i as { id: string; role: "admin"; permissions: string[] }),
  );
  const RevokeCmd = makeMemberCmd((tx, i, tenantId, actorId) =>
    tx.revokeMember(tenantId, actorId, i as { id: string }),
  );

  const membersPort = createMembersSlicePort({
    bind: async () => ({
      principal: { id: "admin-1", tenantId: "tenant-a", permissions: ["members:manage"] },
      identity: { tenantId: "tenant-a", actorId: "admin-1", permissions: ["members:manage"] },
      signal: undefined,
      scoped: {
        commandStore: makeStore(),
        models: { tenantMembership: delegate },
      },
    }),
    commands: {
      invite: InviteCmd as never,
      updateRole: RoleCmd as never,
      revoke: RevokeCmd as never,
    },
  });

  const listed = await membersPort.list({});
  expect(listed).toEqual([
    { id: "mem-1", tenantId: "tenant-a", email: "a@example.com", role: "member", status: "invited", permissions: ["orders:read"] },
  ]);
  const invited = await membersPort.invite({}, "inv-1", { email: "new@example.com", role: "member", permissions: ["orders:read"] });
  expect(invited.status).toBe("confirmed");
  expect(txCalled).toBe(true);
  const roleRes = await membersPort.updateRole({}, "role-1", { id: "mem-1", role: "admin", permissions: ["orders:write"] });
  expect((roleRes.result as { status: string; role: string }).role).toBe("admin");
  const revoked = await membersPort.revoke({}, "rev-1", { id: "mem-1" });
  expect((revoked.result as { status: string }).status).toBe("revoked");

  class StubTxCmd {
    constructor(_store: never, _principal: ModelHostPrincipal) {}
    async execute(identity: CommandIdentity, idempotencyKey: string, input: { readonly count: number }) {
      return {
        tenantId: identity.tenantId,
        actorId: identity.actorId,
        command: "checkout.execute",
        operationId: idempotencyKey,
        dispatchKey: idempotencyKey,
        status: "confirmed" as const,
        audit: "complete" as const,
        result: { outcome: "applied", total: input.count },
      };
    }
  }
  const txPort = createTxCommandPort<{ count: number }, { outcome: string; total: number }>({
    bind: async () => ({
      principal: { id: "user-1", tenantId: "tenant-a", permissions: ["checkout:execute"] },
      identity: { tenantId: "tenant-a", actorId: "user-1", permissions: ["checkout:execute"] },
      signal: undefined,
      scoped: { commandStore: makeStore(), models: {} },
    }),
    command: StubTxCmd as never,
  });
  const txReceipt = await txPort.execute({}, "tx-1", { count: 3 });
  expect(txReceipt.result).toEqual({ outcome: "applied", total: 3 });
});

test("createModelSlicePort.list translates q, sortBy, sortDir, limit, offset cleanly while guarding tenantId", async () => {
  const recorded: Array<Record<string, unknown> | undefined> = [];
  const port = createModelSlicePort({
    bind: async () => ({
      principal: { id: "u-1", tenantId: "tenant-1", permissions: ["orders:read"] },
      identity: { tenantId: "tenant-1", actorId: "u-1" },
      signal: undefined,
      scoped: {
        commandStore: {},
        models: {
          order: {
            findMany: async (args?: Record<string, unknown>) => {
              recorded.push(args);
              return [];
            },
            findFirst: async () => null,
          },
        },
      },
    }),
    model: "order",
    searchFields: ["title", "notes"],
    sortableFields: ["title", "createdAt"],
  });

  await port.list({}, {
    q: "alpha",
    sortBy: "title",
    sortDir: "desc",
    limit: "10",
    offset: "20",
    customerId: "cust-1",
    tenantId: "forged-tenant",
  });
  expect(recorded[0]).toEqual({
    where: {
      customerId: "cust-1",
      tenantId: "tenant-1",
      OR: [
        { title: { contains: "alpha", mode: "insensitive" } },
        { notes: { contains: "alpha", mode: "insensitive" } },
      ],
    },
    orderBy: { title: "desc" },
    take: 10,
    skip: 20,
  });

  // Disallowed sortBy column is ignored and extreme limits are clamped
  await port.list({}, { sortBy: "secretCol", limit: "9999", offset: "-5" });
  expect(recorded[1]).toEqual({
    where: { tenantId: "tenant-1" },
    take: 200,
    skip: 0,
  });
});
