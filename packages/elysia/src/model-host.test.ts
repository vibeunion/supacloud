import { expect, test } from "bun:test";
import { CommandError, type CommandIdentity, type DurableCommandReceipt } from "@supacloud/contracts";
import { createLiteDevHost, createModelHost, createModelSlicePort, type ModelHostPrincipal } from "./model-host";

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
      items: createModelSlicePort<ItemRow, { id: string; title: string }, { id: string }, { outcome: "applied"; item: ItemRow }>({
        bind,
        model: "item",
        commands: {
          create: StubCreateCmd,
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
  const approved = await host.ports.items.approve(ctx, "op-a1", { id: "it-2" });
  expect(approved.result.item.state).toBe("approved");
});
