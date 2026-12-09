import { Type } from "typebox";
import { expect, test } from "bun:test";
import type { CommandStore, OperationReference, StoredCommand } from "./store";
import {
  createInMemoryModelCommandStore,
  DecoratedModelCommand,
  defineModelCommand,
  ModelCommand,
  type ModelCommandExecutionContext,
  type ModelCommandPrincipal,
} from "./model-command";

interface OrderDb {
  orders: {
    approve(id: string): { id: string; state: "approved" };
  };
}

interface OrderTx {
  db: OrderDb;
  lock: (keys: readonly string[]) => Promise<void>;
}

function createFixture() {
  let records = new Map<string, StoredCommand>();
  let approveCalls = 0;
  let audits: Array<{ event: string; details: unknown }> = [];
  const key = (ref: OperationReference) =>
    JSON.stringify([ref.tenantId, ref.actorId, ref.command, ref.operationId]);

  const store: CommandStore<OrderTx> = {
    async transaction(run) {
      const pending = structuredClone(records);
      const pendingAudits = [...audits];
      let callsInTx = 0;
      const tx: OrderTx = {
        db: {
          orders: {
            approve(id: string) {
              callsInTx++;
              return { id, state: "approved" };
            },
          },
        },
        lock: async () => {},
      };
      const value = await run({
        transaction: tx,
        lock: async () => {},
        read: async (ref) => pending.get(key(ref)) ?? null,
        insert: async (record) => { pending.set(key(record.receipt), record); },
        confirm: async () => { throw new Error("Not transactional"); },
        markUnknown: async () => { throw new Error("Not transactional"); },
        audit: async (_ref, event, details) => { pendingAudits.push({ event, details }); },
        completeAudit: async () => { throw new Error("Not transactional"); },
      });
      records = pending;
      approveCalls += callsInTx;
      audits = pendingAudits;
      return value;
    },
  };
  return { store, stats: () => ({ approveCalls, audits, recordCount: records.size }) };
}

const Input = Type.Object({ id: Type.String({ minLength: 1 }) }, { additionalProperties: false });
const Result = Type.Object({ id: Type.String(), state: Type.Literal("approved") }, { additionalProperties: false });

class ApproveOrderCommand extends ModelCommand<typeof Input, typeof Result, OrderDb, ModelCommandPrincipal, OrderTx> {
  readonly name = "orders.approve";
  readonly input = Input;
  readonly result = Result;
  readonly auditEvent = "orders.approved";
  override readonly permission = "orders:approve";

  protected override auditDetails(input: { id: string }, result: { id: string; state: "approved" }) {
    return { id: input.id, state: result.state };
  }

  async run(ctx: { db: OrderDb; principal: ModelCommandPrincipal }, input: { id: string }) {
    return ctx.db.orders.approve(input.id);
  }
}

test("ModelCommand enforces actor, tenant, and permission, supports replay, and revokes replay when permission is removed", async () => {
  const f = createFixture();
  const identity = { tenantId: "t1", actorId: "u1" };
  const allowedPrincipal: ModelCommandPrincipal = { id: "u1", tenantId: "t1", permissions: ["orders:approve"] };

  const cmd = new ApproveOrderCommand(f.store, allowedPrincipal);
  const receipt = await cmd.execute(identity, "op-1", { id: "ord-1" });
  expect(receipt).toMatchObject({ status: "confirmed", audit: "complete", result: { id: "ord-1", state: "approved" } });
  expect(f.stats().approveCalls).toBe(1);
  expect(f.stats().audits).toEqual([{ event: "orders.approved", details: { id: "ord-1", state: "approved" } }]);

  // Replay with same permission returns cached receipt without re-running handler
  const replay = await cmd.execute(identity, "op-1", { id: "ord-1" });
  expect(replay).toEqual(receipt);
  expect(f.stats().approveCalls).toBe(1);

  // Revoked permission must reject even on replay of same idempotency key
  const revokedCmd = new ApproveOrderCommand(f.store, { id: "u1", tenantId: "t1", permissions: [] });
  await expect(revokedCmd.execute(identity, "op-1", { id: "ord-1" })).rejects.toMatchObject({ code: "COMMAND_REJECTED" });

  // Cross-tenant or cross-actor identity must reject
  await expect(cmd.execute({ tenantId: "t2", actorId: "u1" }, "op-2", { id: "ord-1" }))
    .rejects.toMatchObject({ code: "COMMAND_REJECTED" });
});

test("ModelCommand runs aspect pipeline and defineModelCommand provides functional parity", async () => {
  const f = createFixture();
  const events: string[] = [];
  const command = defineModelCommand<typeof Input, typeof Result, OrderDb>({
    store: f.store,
    principal: { id: "u1", tenantId: "t1", permissions: ["orders:approve"] },
    name: "orders.approve",
    input: Input,
    result: Result,
    auditEvent: "orders.approved",
    permission: "orders:approve",
    pipeline: async (ctx, next) => {
      events.push(`before:${ctx.name}`);
      const out = await next();
      events.push(`after:${ctx.name}`);
      return out;
    },
    run: async (ctx, input) => ctx.db.orders.approve(input.id),
  });

  const receipt = await command.execute({ tenantId: "t1", actorId: "u1" }, "op-2", { id: "ord-2" });
  if (receipt.status !== "confirmed") throw new Error(`expected confirmed receipt, received ${receipt.status}`);
  expect(receipt.result).toEqual({ id: "ord-2", state: "approved" });
  expect(events).toEqual(["before:orders.approve", "after:orders.approve"]);

  await expect(command.executeUnknown({ tenantId: "t1", actorId: "u1" }, "op-3", { id: "" }))
    .rejects.toMatchObject({ code: "COMMAND_INPUT_INVALID" });
});

test("createInMemoryModelCommandStore supports increment, skipDuplicates, replay, and atomic rollback", async () => {
  interface ItemRow extends Record<string, unknown> {
    readonly id: string;
    readonly title: string;
    readonly version: number;
  }
  interface ItemDb {
    readonly item: {
      createMany(args: { readonly data: readonly Record<string, unknown>[]; readonly skipDuplicates?: boolean }): Promise<{ readonly count: number }>;
      updateMany(args: { readonly where: Record<string, unknown>; readonly data: Record<string, unknown> }): Promise<{ readonly count: number }>;
    };
  }
  interface ItemTx {
    readonly db: ItemDb;
  }

  const CreateOrFailSchema = Type.Object({ id: Type.String({ minLength: 1 }), failAfterWrite: Type.Boolean() }, { additionalProperties: false });
  const OutSchema = Type.Object({ outcome: Type.Union([Type.Literal("applied"), Type.Literal("duplicate")]) }, { additionalProperties: false });

  class CreateItemCmd extends ModelCommand<typeof CreateOrFailSchema, typeof OutSchema, ItemDb, ModelCommandPrincipal, ItemTx> {
    readonly name = "items.create";
    readonly input = CreateOrFailSchema;
    readonly result = OutSchema;
    readonly auditEvent = "items.created";
    override readonly permission = "items:write";

    async run(ctx: ModelCommandExecutionContext<ItemDb, ModelCommandPrincipal>, input: { id: string; failAfterWrite: boolean }) {
      const inserted = await ctx.db.item.createMany({
        data: [{ id: input.id, title: "Item " + input.id }],
        skipDuplicates: true,
      });
      if (inserted.count === 0) return { outcome: "duplicate" as const };
      await ctx.db.item.updateMany({ where: { id: input.id }, data: { version: { increment: 1 } } });
      if (input.failAfterWrite) {
        throw new Error("boom inside tx");
      }
      return { outcome: "applied" as const };
    }
  }

  const mem = createInMemoryModelCommandStore<ItemTx, ItemRow>({
    model: "item",
    defaults: { id: "default", title: "", version: 1 },
  });
  const cmd = new CreateItemCmd(mem.store, { id: "u1", tenantId: "t1", permissions: ["items:write"] });
  const identity = { tenantId: "t1", actorId: "u1" };

  // Failed transaction must roll back BOTH row insertion and command receipt
  await expect(cmd.execute(identity, "op-fail", { id: "i-rollback", failAfterWrite: true }))
    .rejects.toMatchObject({ code: "COMMAND_OUTCOME_UNKNOWN" });
  expect(mem.rows()).toEqual([]);

  const ok = await cmd.execute(identity, "op-1", { id: "i-1", failAfterWrite: false });
  expect(ok.status).toBe("confirmed");
  expect(mem.rows()).toEqual([{ id: "i-1", title: "Item i-1", version: 2 }]);

  // Replay with same operationId returns stored receipt
  expect(await cmd.execute(identity, "op-1", { id: "i-1", failAfterWrite: false })).toEqual(ok);

  // skipDuplicates avoids overwriting existing row
  const dup = await cmd.execute(identity, "op-2", { id: "i-1", failAfterWrite: false });
  expect(dup).toMatchObject({ status: "confirmed", result: { outcome: "duplicate" } });
  expect(mem.rows()).toHaveLength(1);
});

test("DecoratedModelCommand derives name, auditEvent, and permission from supacloud:command metadata and fails closed when missing", async () => {
  const { store, stats } = createFixture();
  const LocalInput = Type.Object({ id: Type.String({ minLength: 1 }) }, { additionalProperties: false });
  const LocalResult = Type.Object({ id: Type.String(), state: Type.Literal("approved") }, { additionalProperties: false });

  class ApproveSlim extends DecoratedModelCommand<typeof LocalInput, typeof LocalResult, OrderDb> {
    readonly input = LocalInput;
    readonly result = LocalResult;

    async run(ctx: ModelCommandExecutionContext<OrderDb>, input: { id: string }) {
      return ctx.db.orders.approve(input.id);
    }
  }
  Object.defineProperty(ApproveSlim, "supacloud:command", {
    value: {
      name: "orders.approve.slim",
      permission: "orders:approve",
      audit: "orders.approved.slim",
      transaction: "required",
      idempotency: "required",
    },
    configurable: true,
    writable: true,
  });

  const denied = new ApproveSlim(store, { id: "u1", tenantId: "t1", permissions: ["orders:read"] });
  await expect(denied.execute({ tenantId: "t1", actorId: "u1" }, "op-slim-deny", { id: "o-1" }))
    .rejects.toMatchObject({ code: "COMMAND_REJECTED" });
  expect(stats().approveCalls).toBe(0);

  const allowed = new ApproveSlim(store, { id: "u1", tenantId: "t1", permissions: ["orders:approve"] });
  expect(allowed.name).toBe("orders.approve.slim");
  expect(allowed.auditEvent).toBe("orders.approved.slim");
  expect(allowed.permission).toBe("orders:approve");

  const receipt = await allowed.execute({ tenantId: "t1", actorId: "u1" }, "op-slim-ok", { id: "o-1" });
  expect(receipt).toMatchObject({ status: "confirmed", result: { id: "o-1", state: "approved" } });
  expect(stats().audits).toEqual([{ event: "orders.approved.slim", details: {} }]);

  class UndecoratedCmd extends DecoratedModelCommand<typeof LocalInput, typeof LocalResult, OrderDb> {
    readonly input = LocalInput;
    readonly result = LocalResult;
    async run(ctx: ModelCommandExecutionContext<OrderDb>, input: { id: string }) {
      return ctx.db.orders.approve(input.id);
    }
  }
  const broken = new UndecoratedCmd(store, { id: "u1", tenantId: "t1", permissions: ["orders:approve"] });
  expect(() => broken.name).toThrow("missing @Command");

  class MissingAuditCmd extends DecoratedModelCommand<typeof LocalInput, typeof LocalResult, OrderDb> {
    readonly input = LocalInput;
    readonly result = LocalResult;
    async run(ctx: ModelCommandExecutionContext<OrderDb>, input: { id: string }) {
      return ctx.db.orders.approve(input.id);
    }
  }
  Object.defineProperty(MissingAuditCmd, "supacloud:command", {
    value: { name: "orders.missing_audit", permission: "orders:approve" },
    configurable: true,
  });
  const missingAudit = new MissingAuditCmd(store, { id: "u1", tenantId: "t1", permissions: ["orders:approve"] });
  expect(() => missingAudit.auditEvent).toThrow("non-empty audit event");
});
