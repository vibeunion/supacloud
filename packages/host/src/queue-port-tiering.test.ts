import { describe, expect, test } from "bun:test";
import {
  createGovernedQueueWorker,
  createTieredQueuePort,
  isQueueWorkerRetrySettlement,
  resolveQueueDriverFromEnv,
  type CompiledModule,
  type QueueDriverKind,
  type QueueWorkerSettingsLike,
  type TieredPublishableQueuePort,
  type WorkerClaim,
  type WorkerQueueMessage,
} from "./index.js";

/**
 * Deterministic in-memory PGMQ port implementing `TieredPublishableQueuePort`.
 */
function createInMemoryPgmqPort(settings: QueueWorkerSettingsLike = { max_attempts: 2, max_in_flight: 4 }) {
  let nextId = 1;
  const active: Array<{ id: string; payload: unknown; readCount: number }> = [];
  const archived: Array<{ id: string; payload: unknown; deadLetter: boolean }> = [];

  const port: TieredPublishableQueuePort<WorkerQueueMessage & { readCount: number; read_ct: number }, boolean> = {
    async send(payload: unknown): Promise<string> {
      const id = String(nextId++);
      active.push({ id, payload, readCount: 0 });
      return id;
    },
    async receive() {
      const item = active.shift();
      if (!item) return null;
      item.readCount += 1;
      // Keep leased item out of active until released; track in closure map
      leased.set(item.id, item);
      return {
        id: item.id,
        payload: item.payload,
        readCount: item.readCount,
        read_ct: item.readCount,
      };
    },
    async ack(messageId) {
      const item = leased.get(String(messageId));
      if (!item) return false;
      leased.delete(String(messageId));
      archived.push({ id: item.id, payload: item.payload, deadLetter: false });
      return true;
    },
    async fail(messageId, failure) {
      const item = leased.get(String(messageId));
      if (!item) return false;
      leased.delete(String(messageId));
      archived.push({ id: item.id, payload: item.payload, deadLetter: failure?.deadLetter ?? true });
      return true;
    },
    async release(messageId) {
      const item = leased.get(String(messageId));
      if (!item) throw new Error("PGMQ_MESSAGE_UNKNOWN");
      leased.delete(String(messageId));
      active.push(item);
    },
    async getSettings() {
      return settings;
    },
  };

  const leased = new Map<string, { id: string; payload: unknown; readCount: number }>();
  return { port, active, archived };
}

function createOrderJobModule(
  settledOrders: string[],
  transientFailuresRemaining: { count: number },
): CompiledModule {
  return {
    name: "OrderSettlementModule",
    controllers: [],
    jobs: [
      {
        className: "OrderSettlementJob",
        name: "order.settle",
        serviceKey: "OrderSettlementJob",
        scope: "application",
      },
    ],
    createServices: () => ({
      OrderSettlementJob: {
        execute: async (input: unknown) => {
          const order = input as { orderId: string; mode: "ok" | "flaky" | "poison" };
          if (order.mode === "flaky" && transientFailuresRemaining.count > 0) {
            transientFailuresRemaining.count -= 1;
            throw new Error("upstream_gateway_timeout");
          }
          if (order.mode === "poison") {
            throw new Error("invalid_currency_code");
          }
          settledOrders.push(order.orderId);
          return { settledOrderId: order.orderId };
        },
      },
    }),
  };
}

describe("Tiered PGMQ queues", () => {
  test("defaults to local PGMQ and rejects removed drivers instead of redirecting writes", () => {
    expect(resolveQueueDriverFromEnv({})).toBe("pgmq");
    for (const driver of ["pgmq", "postgres", "postgresql"]) {
      expect(resolveQueueDriverFromEnv({ SUPACLOUD_QUEUE_DRIVER: driver })).toBe("pgmq");
    }
    for (const driver of ["federated-pgmq", "federated_pgmq", "pgmq-federated"]) {
      expect(resolveQueueDriverFromEnv({ SUPACLOUD_QUEUE_DRIVER: driver })).toBe("federated-pgmq");
    }
    for (const driver of ["rabbitmq", "amqp", "unknown"]) {
      expect(() => resolveQueueDriverFromEnv({ SUPACLOUD_QUEUE_DRIVER: driver })).toThrow(
        'expected "pgmq" or "federated-pgmq"',
      );
    }
  });

  test("does not publish to the local queue when the selected pool is missing", async () => {
    const local = createInMemoryPgmqPort();
    const tiered = createTieredQueuePort({ pgmq: local.port, driver: "federated-pgmq" });
    await expect(tiered.send("order")).rejects.toThrow("TIERED_QUEUE_DRIVER_UNCONFIGURED");
    expect(local.active).toHaveLength(0);
  });

  test("keeps in-flight claims, retries and dead letters on their original backend across cutover", async () => {
    let activeDriver: QueueDriverKind = "pgmq";
    const singlePgmq = createInMemoryPgmqPort({ max_attempts: 2, max_in_flight: 8 });
    const cellA = createInMemoryPgmqPort({ max_attempts: 2, max_in_flight: 8 });
    const cellB = createInMemoryPgmqPort({ max_attempts: 2, max_in_flight: 8 });
    let rr = 0;

    // Simulates a 2-cell Share-Nothing Federated PG19 Queue Pool (`cellA:id` / `cellB:id`)
    const federatedPool: TieredPublishableQueuePort = {
      async send(payload: unknown) {
        const useA = rr++ % 2 === 0;
        const raw = await (useA ? cellA.port.send!(payload) : cellB.port.send!(payload));
        return `${useA ? "cellA" : "cellB"}:${String(raw)}`;
      },
      async receive() {
        const first = (await cellA.port.receive()) ?? null;
        if (first) return { ...first, id: `cellA:${String(first.id)}` };
        const second = (await cellB.port.receive()) ?? null;
        if (second) return { ...second, id: `cellB:${String(second.id)}` };
        return null;
      },
      async ack(id) {
        const [cell, raw] = String(id).split(":");
        return cell === "cellA" ? cellA.port.ack(raw!) : cellB.port.ack(raw!);
      },
      async fail(id, opts) {
        const [cell, raw] = String(id).split(":");
        return cell === "cellA" ? cellA.port.fail(raw!, opts) : cellB.port.fail(raw!, opts);
      },
      async release(id, opts) {
        const [cell, raw] = String(id).split(":");
        return cell === "cellA" ? cellA.port.release(raw!, opts) : cellB.port.release(raw!, opts);
      },
      getSettings: () => ({ max_attempts: 2, max_in_flight: 8 }),
    };

    let poolStarts = 0;
    const tiered = createTieredQueuePort({
      driver: () => activeDriver,
      pgmq: singlePgmq.port,
      federatedPgmq: () => {
        poolStarts++;
        return federatedPool;
      },
    });

    const settled: string[] = [];
    const governed = await createGovernedQueueWorker({
      queue: tiered,
      modules: [createOrderJobModule(settled, { count: 1 })],
      retry: { maxAttempts: 2, delaySeconds: 0, deadLetter: true },
      pollIntervalMs: 60_000,
      decodeClaim: (msg): WorkerClaim => ({
        id: msg.id,
        jobName: "order.settle",
        input: msg.payload,
        ...(msg.readCount !== undefined ? { attempt: msg.readCount } : {}),
      }),
      messageId: (claim) => claim.id,
    });

    const signal = new AbortController().signal;
    await tiered.send({ orderId: "single-1", mode: "ok" });
    const inFlight = await governed.transport.claim(signal);
    expect(inFlight?.id).toBe("pgmq:1");
    expect(poolStarts).toBe(0);
    await governed.worker.start();
    try {
      await tiered.send({ orderId: "single-backlog", mode: "ok" });
      activeDriver = "federated-pgmq";
      await tiered.send({ orderId: "fed-cellA-1", mode: "flaky" });
      await tiered.send({ orderId: "fed-cellB-1", mode: "poison" });
      expect(poolStarts).toBe(1);

      const flaky = await governed.transport.claim(signal);
      expect(flaky?.id).toBe("federated-pgmq:cellA:1");
      expect((await governed.worker.processClaim(inFlight!)).status).toBe("acknowledged");
      expect(isQueueWorkerRetrySettlement((await governed.worker.processClaim(flaky!)).receipt)).toBe(true);
      const retry = await governed.transport.claim(signal);
      expect(retry?.attempt).toBe(2);
      expect((await governed.worker.processClaim(retry!)).status).toBe("acknowledged");

      const poison = await governed.worker.runOnce();
      expect(poison?.claimId).toBe("federated-pgmq:cellB:1");
      expect(isQueueWorkerRetrySettlement(poison?.receipt)).toBe(true);
      expect((await governed.worker.runOnce())?.status).toBe("failed");
      expect((await governed.worker.runOnce())?.claimId).toBe("pgmq:2");
      expect(await governed.worker.runOnce()).toBeNull();

      expect(settled).toEqual(["single-1", "fed-cellA-1", "single-backlog"]);
      expect(singlePgmq.archived.map((item) => item.id)).toEqual(["1", "2"]);
      expect(cellA.archived.map((item) => item.deadLetter)).toEqual([false]);
      expect(cellB.archived.map((item) => item.deadLetter)).toEqual([true]);
    } finally {
      await governed.worker.stop();
      await tiered.close();
    }
  });
});
