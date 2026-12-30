import { describe, expect, test } from "bun:test";
import {
  createFederatedPgmqQueuePort,
  createMicroBatchPgmqProducer,
  PGMQ_SQL,
  type PgmqSqlExecutor,
} from "@supacloud/db/bun";
import {
  createFairTenantQueuePort,
  createGovernedQueueWorker,
  createTieredQueuePort,
  isQueueWorkerRetrySettlement,
  resolveQueueDriverFromEnv,
  WorkerReceiptUnconfirmedError,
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
    for (const driver of ["nats", "nats-jetstream", "jetstream"]) {
      expect(resolveQueueDriverFromEnv({ SUPACLOUD_QUEUE_DRIVER: driver })).toBe("nats");
    }
    for (const driver of ["rabbitmq", "amqp", "unknown"]) {
      expect(() => resolveQueueDriverFromEnv({ SUPACLOUD_QUEUE_DRIVER: driver })).toThrow(
        'expected "pgmq", "federated-pgmq", or "nats"',
      );
    }
  });

  test("does not publish to the local queue when the selected pool is missing", async () => {
    const local = createInMemoryPgmqPort();
    const tiered = createTieredQueuePort({ pgmq: local.port, driver: "federated-pgmq" });
    await expect(tiered.send("order")).rejects.toThrow("TIERED_QUEUE_DRIVER_UNCONFIGURED");
    expect(local.active).toHaveLength(0);
  });

  test("continues on the new pool during local downtime and retries the lazy drain factory", async () => {
    const local = createInMemoryPgmqPort();
    const pool = createInMemoryPgmqPort();
    let attempts = 0;
    const tiered = createTieredQueuePort({
      driver: "federated-pgmq",
      pgmq: async () => {
        if (++attempts === 1) throw new Error("offline");
        return local.port;
      },
      federatedPgmq: pool.port,
      fallbackDrainIdleCheckMs: 0,
    });
    await local.port.send!("backlog");
    await tiered.send("first");
    await tiered.send("second");
    expect((await tiered.receive())?.payload).toBe("first");
    expect((await tiered.receive())?.payload).toBe("second");
    expect((await tiered.receive())?.payload).toBe("backlog");
    expect(attempts).toBe(2);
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
      // A continuous federated backlog must not starve the old local queue.
      expect((await governed.worker.runOnce())?.claimId).toBe("pgmq:2");
      const retry = await governed.transport.claim(signal);
      expect(retry?.attempt).toBe(2);
      expect((await governed.worker.processClaim(retry!)).status).toBe("acknowledged");

      const poison = await governed.worker.runOnce();
      expect(poison?.claimId).toBe("federated-pgmq:cellB:1");
      expect(isQueueWorkerRetrySettlement(poison?.receipt)).toBe(true);
      expect((await governed.worker.runOnce())?.status).toBe("failed");
      expect(await governed.worker.runOnce()).toBeNull();

      expect(settled).toEqual(["single-1", "single-backlog", "fed-cellA-1"]);
      expect(singlePgmq.archived.map((item) => item.id)).toEqual(["1", "2"]);
      expect(cellA.archived.map((item) => item.deadLetter)).toEqual([false]);
      expect(cellB.archived.map((item) => item.deadLetter)).toEqual([true]);
    } finally {
      await governed.worker.stop();
      await tiered.close();
    }
  });

  test("reserves permits before concurrent reads, ignores payload identity and refunds on failed settlement", async () => {
    const a = createInMemoryPgmqPort();
    const b = createInMemoryPgmqPort();
    for (let i = 0; i < 3; i++) {
      await a.port.send!({ tenantId: "b" });
      await b.port.send!({ tenantId: "a" });
    }
    const fair = createFairTenantQueuePort({
      maxInFlight: 3,
      tenants: [
        { tenantId: "a", queue: { ...a.port, ack: async () => false }, maxInFlight: 1 },
        { tenantId: "b", queue: b.port, maxInFlight: 2 },
      ],
    });
    const claims = await Promise.all(Array.from({ length: 20 }, () => fair.receive()));
    expect(claims.filter(Boolean).map((m) => m!.tenantId)).toEqual(["a", "b", "b"]);
    expect(a.active).toHaveLength(2);
    expect(b.active).toHaveLength(1);
    expect(await fair.ack(claims[0]!.id)).toBe(false);
    await expect(Promise.resolve(fair.ack(claims[0]!.id))).rejects.toThrow("UNKNOWN_LEASE");
    expect((await fair.receive())?.tenantId).toBe("a");
    await fair.fail(claims[1]!.id, { deadLetter: true });
    expect(b.archived[0]?.id).toBe("1");
    expect(a.archived).toHaveLength(0);
  });

  test("settles identical application IDs against their respective tenant leases", async () => {
    const a = createInMemoryPgmqPort();
    const b = createInMemoryPgmqPort();
    await a.port.send!({ orderId: "same", mode: "ok" });
    await b.port.send!({ orderId: "same", mode: "poison" });
    const queue = createFairTenantQueuePort({
      maxInFlight: 2,
      tenants: [
        { tenantId: "a", queue: a.port, maxInFlight: 1 },
        { tenantId: "b", queue: b.port, maxInFlight: 1 },
      ],
    });
    const { worker, transport } = await createGovernedQueueWorker({
      queue, modules: [createOrderJobModule([], { count: 0 })], pollIntervalMs: 60_000,
      retry: { maxAttempts: 1 },
      decodeClaim: (m): WorkerClaim => ({ id: "same", jobName: "order.settle", input: m.payload }),
      messageId: (c) => c.id,
    });
    const signal = new AbortController().signal;
    const first = await transport.claim(signal);
    const second = await transport.claim(signal);
    await worker.start();
    try {
      await worker.processClaim(first!);
      await worker.processClaim(second!);
      expect(a.archived[0]?.deadLetter).toBe(false);
      expect(b.archived[0]?.deadLetter).toBe(true);
    } finally {
      await worker.stop();
    }
  });

  test("honors weight and token budgets without multiplying small quotas by the replica count", async () => {
    const a = createInMemoryPgmqPort();
    const b = createInMemoryPgmqPort();
    for (let i = 0; i < 8; i++) {
      await a.port.send!(i);
      await b.port.send!(i);
    }
    const tenants = [
      { tenantId: "a", queue: a.port, maxInFlight: 1, weight: 2, rateLimitPerMinute: 1, burst: 2 },
      { tenantId: "b", queue: b.port, maxInFlight: 1 },
    ];
    const fair = createFairTenantQueuePort({ maxInFlight: 2, tenants });
    const order: string[] = [];
    for (let i = 0; i < 5; i++) {
      const claim = (await fair.receive())!;
      order.push(claim.tenantId);
      await fair.ack(claim.id);
    }
    expect(order).toEqual(["a", "a", "b", "b", "b"]);
    const replicas = [0, 1, 2].map((index) => createFairTenantQueuePort({
      tenants: [tenants[0]!], maxInFlight: 5, replica: { index, count: 3 },
    }));
    const settings = await Promise.all(replicas.map((port) => port.getSettings()));
    expect(settings.map((cfg) => cfg.max_in_flight)).toEqual([2, 2, 1]);
    expect((await Promise.all(replicas.map((port) => port.receive()))).filter(Boolean)).toHaveLength(1);
  });

  test("dead-letters malformed claims and never treats a negative acknowledgement as success", async () => {
    const local = createInMemoryPgmqPort();
    const queue = createFairTenantQueuePort({
      maxInFlight: 1,
      tenants: [{ tenantId: "a", queue: { ...local.port, ack: () => false }, maxInFlight: 1 }],
    });
    const { worker, transport } = await createGovernedQueueWorker({
      queue, modules: [createOrderJobModule([], { count: 0 })], pollIntervalMs: 60_000,
      decodeClaim: (m): WorkerClaim => ({ id: m.id, jobName: m.payload ? "order.settle" : "", input: m.payload }),
      messageId: (c) => c.id,
    });
    const signal = new AbortController().signal;
    await local.port.send!(null);
    await local.port.send!({ orderId: "a", mode: "ok" });
    await expect(transport.claim(signal)).rejects.toThrow("identity");
    expect(local.archived[0]?.deadLetter).toBe(true);
    const claim = await transport.claim(signal);
    await worker.start();
    try {
      await expect(worker.processClaim(claim!)).rejects.toBeInstanceOf(WorkerReceiptUnconfirmedError);
    } finally {
      await worker.stop();
    }
  });

  test("bounds queued and flushing JSON by bytes and count and rejects incomplete batch receipts", async () => {
    let finish!: (ids: string[]) => void;
    const producer = createMicroBatchPgmqProducer({
      sendBatch: () => new Promise<string[]>((resolve) => { finish = resolve; }),
    }, { maxPending: 2, maxBatchSize: 2, maxPendingBytes: 6 });
    const first = producer.enqueue("a");
    await expect(producer.enqueue("ab")).rejects.toThrow("BACKPRESSURE");
    const second = producer.enqueue("b");
    await Promise.resolve();
    await expect(producer.enqueue(1)).rejects.toThrow("BACKPRESSURE");
    expect(producer.stats()).toMatchObject({ pendingBytes: 6, pendingCount: 2, rejectedCount: 2 });
    finish(["1"]);
    expect((await Promise.allSettled([first, second])).map((r) => r.status)).toEqual(["rejected", "rejected"]);
    await producer.close();
    expect(producer.stats()).toMatchObject({ pendingBytes: 0, pendingCount: 0 });
  });

  test("never replays ambiguous writes and pins keyed retries even when a cell is quarantined", async () => {
    const calls: string[] = [];
    let failure: string | undefined = "ETIMEDOUT";
    const cell = (id: string): PgmqSqlExecutor => ({
      async unsafe<T>(text: string, params?: unknown[]): Promise<T> {
        calls.push(id);
        if (failure) throw Object.assign(new Error(failure), { code: failure });
        if (text === PGMQ_SQL.readBatch) {
          expect(params?.[2]).toBe(1);
          return [] as T;
        }
        expect(text).toBe(PGMQ_SQL.sendIdempotent);
        expect(params?.[2]).toBe("mqtt:event-1");
        return [{ msg_id: "42" }] as T;
      },
    });
    const cells = [{ id: "z", sql: cell("z") }, { id: "a", sql: cell("a") }];
    const fed = createFederatedPgmqQueuePort({ queueName: "orders", cells });
    const port = createTieredQueuePort({ driver: "federated-pgmq", federatedPgmq: fed });
    await expect(port.send(1)).rejects.toThrow("ETIMEDOUT");
    await expect(fed.sendBatch([1])).rejects.toThrow("ETIMEDOUT");
    expect(calls).toEqual(["z", "a"]);
    failure = "ECONNREFUSED";
    const options = { jobKey: "mqtt:event-1" };
    await expect(port.send(1, 0, options)).rejects.toThrow("ECONNREFUSED");
    expect(calls).toHaveLength(3);
    failure = undefined;
    const expected = `${calls[2]}:42`;
    expect(await port.send(1, 0, options)).toBe(expected);
    const reordered = createFederatedPgmqQueuePort({ queueName: "orders", cells: cells.reverse() });
    expect(await reordered.send(1, 0, options)).toBe(expected);
    const fair = createFairTenantQueuePort({
      maxInFlight: 1, tenants: [{ tenantId: "a", queue: reordered, maxInFlight: 1 }],
    });
    await fair.receive();
    expect(calls.slice(-2)).toEqual(["a", "z"]);
  });
});
