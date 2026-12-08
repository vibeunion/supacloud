import { Type } from "typebox";
import { expect, test } from "bun:test";
import type { CommandStore, OperationReference, StoredCommand } from "./store";
import { defineModelCommand, ModelCommand, type ModelCommandPrincipal } from "./model-command";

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
