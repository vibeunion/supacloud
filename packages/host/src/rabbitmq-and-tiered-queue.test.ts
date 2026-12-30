import { describe, expect, test } from "bun:test";
import {
  createGovernedQueueWorker,
  createRabbitMqQueuePort,
  createTieredQueuePort,
  isQueueWorkerRetrySettlement,
  resolveQueueDriverFromEnv,
  type CompiledModule,
  type QueueDriverKind,
  type QueueWorkerSettingsLike,
  type RabbitMqChannel,
  type RabbitMqMessage,
  type RabbitMqPublishOptions,
  type TieredPublishableQueuePort,
  type WorkerClaim,
  type WorkerQueueMessage,
} from "./index.js";

/**
 * Deterministic in-memory AMQP 0-9-1 broker simulating main queue, TTL/DLX retry
 * publish (`expiration` + `x-supacloud-attempt`), `ack`, and `nack` dead-lettering.
 */
function createMockAmqpBroker(queueName: string) {
  let nextDeliveryTag = 1;
  let activeConsumer: ((msg: RabbitMqMessage | null) => void) | undefined;
  const readyQueue: Array<{ content: Uint8Array; headers: Record<string, unknown> }> = [];
  const deadLettered: Array<{ payload: unknown; headers: Record<string, unknown> }> = [];
  const publishedRetries: Array<{
    exchange: string;
    routingKey: string;
    options: RabbitMqPublishOptions | undefined;
  }> = [];
  const ackedTags: number[] = [];
  let simulateBackpressureOnce = false;

  const flushToConsumer = () => {
    if (!activeConsumer) return;
    while (readyQueue.length > 0 && activeConsumer) {
      const next = readyQueue.shift()!;
      const msg: RabbitMqMessage = {
        content: next.content,
        fields: { deliveryTag: nextDeliveryTag++ },
        properties: { headers: next.headers },
      };
      activeConsumer(msg);
    }
  };

  const enqueueJson = (payload: unknown, headers: Record<string, unknown> = {}) => {
    readyQueue.push({
      content: new TextEncoder().encode(JSON.stringify(payload)),
      headers,
    });
    flushToConsumer();
  };

  const channel: RabbitMqChannel = {
    prefetch() {},
    async consume(targetQueue, onMessage) {
      expect(targetQueue).toBe(queueName);
      activeConsumer = onMessage;
      flushToConsumer();
      return { consumerTag: "ctag-1" };
    },
    ack(message) {
      ackedTags.push(message.fields.deliveryTag);
    },
    nack(message, _allUpTo, requeue) {
      const decoded = JSON.parse(new TextDecoder().decode(message.content)) as unknown;
      const rawHeaders =
        message.properties && typeof message.properties["headers"] === "object"
          ? (message.properties["headers"] as Record<string, unknown>)
          : {};
      if (requeue) {
        enqueueJson(decoded, rawHeaders);
      } else {
        deadLettered.push({ payload: decoded, headers: rawHeaders });
      }
    },
    publish(exchange, routingKey, content, options) {
      if (simulateBackpressureOnce) {
        simulateBackpressureOnce = false;
        return false;
      }
      publishedRetries.push({ exchange, routingKey, options });
      // Simulate DLX TTL expiration routing back into main queue immediately for deterministic test execution
      readyQueue.push({
        content,
        headers: { ...(options?.headers ?? {}) },
      });
      flushToConsumer();
      return true;
    },
    async cancel() {
      activeConsumer = undefined;
    },
  };

  return {
    channel,
    enqueueJson,
    deadLettered,
    publishedRetries,
    ackedTags,
    triggerBackpressureOnce() {
      simulateBackpressureOnce = true;
    },
  };
}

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
    providers: [],
    imports: [],
    exports: ["OrderSettlementJob"],
    controllers: [],
    routes: [],
    commands: [],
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

describe("Governed RabbitMQ queue port & zero-code-change createTieredQueuePort", () => {
  test("createGovernedQueueWorker runs unchanged @Job over createRabbitMqQueuePort with TTL/DLX retry release and dead-lettering", async () => {
    const broker = createMockAmqpBroker("orders_high_qps");
    const rabbitPort = createRabbitMqQueuePort({
      queue: "orders_high_qps",
      channel: broker.channel,
      prefetch: 8,
      receiveTimeoutMs: 15,
      settings: { max_attempts: 2, max_in_flight: 8 },
    });

    const settled: string[] = [];
    const flakyCounter = { count: 1 };
    const module = createOrderJobModule(settled, flakyCounter);

    const governed = await createGovernedQueueWorker({
      queue: rabbitPort,
      modules: [module],
      retry: { maxAttempts: 2, delaySeconds: 3, deadLetter: true },
      pollIntervalMs: 60_000,
      decodeClaim: (msg): WorkerClaim => ({
        id: String(msg.id),
        jobName: "order.settle",
        input: msg.payload,
        ...(msg.readCount !== undefined ? { attempt: msg.readCount } : {}),
      }),
      messageId: (claim) => claim.id,
    });

    expect(governed.governance.concurrency).toBe(8);
    expect(governed.governance.retry.maxAttempts).toBe(2);

    await governed.worker.start();
    try {
      // 1. Flaky order fails on attempt 1 -> released with expiration="3000" & x-supacloud-attempt=2 -> succeeds on attempt 2
      // 2. Poison order fails attempt 1 (retry) -> fails attempt 2 -> nack(requeue=false) to DLQ
      broker.enqueueJson({ orderId: "ord-101", mode: "flaky" });
      broker.enqueueJson({ orderId: "ord-poison", mode: "poison" });

      const deadline = Date.now() + 2_000;
      while ((settled.length < 1 || broker.deadLettered.length < 1) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }

      expect(settled).toEqual(["ord-101"]);
      expect(broker.publishedRetries).toHaveLength(2);
      expect(broker.publishedRetries[0]?.routingKey).toBe("orders_high_qps.retry");
      expect(broker.publishedRetries[0]?.options?.expiration).toBe("3000");
      expect(broker.publishedRetries[0]?.options?.headers?.["x-supacloud-attempt"]).toBe(2);
      expect(broker.publishedRetries[0]?.options?.headers?.["x-supacloud-last-error"]).toContain(
        "upstream_gateway_timeout",
      );

      expect(broker.deadLettered).toHaveLength(1);
      expect((broker.deadLettered[0]?.payload as { orderId: string }).orderId).toBe("ord-poison");
      expect(broker.deadLettered[0]?.headers?.["x-supacloud-attempt"]).toBe(2);
    } finally {
      await governed.worker.stop();
      await rabbitPort.close();
    }
  });

  test("publish backpressure during release preserves unacked delivery instead of losing the message", async () => {
    const broker = createMockAmqpBroker("backpressure_q");
    const rabbitPort = createRabbitMqQueuePort({
      queue: "backpressure_q",
      channel: broker.channel,
      receiveTimeoutMs: 25,
    });

    broker.enqueueJson({ orderId: "ord-bp", mode: "ok" });
    const leased = await rabbitPort.receive();
    expect(leased?.id).toBe("1");

    broker.triggerBackpressureOnce();
    await expect(rabbitPort.release("1", { sleepSeconds: 5 })).rejects.toThrow(
      "RABBITMQ_RETRY_PUBLISH_BACKPRESSURE",
    );
    expect(broker.ackedTags).toHaveLength(0);

    // Subsequent release succeeds and acknowledges the original delivery tag
    const released = await rabbitPort.release("1", { sleepSeconds: 5 });
    expect(released.outcome).toBe("released");
    expect(broker.ackedTags).toEqual([1]);
    await rabbitPort.close();
  });

  test("createTieredQueuePort switches @Job seamlessly from pgmq to rabbitmq and drains residual pgmq backlog without ID collision", async () => {
    expect(resolveQueueDriverFromEnv({})).toBe("pgmq");
    expect(resolveQueueDriverFromEnv({ SUPACLOUD_QUEUE_DRIVER: "rabbitmq" })).toBe("rabbitmq");
    expect(() => resolveQueueDriverFromEnv({ SUPACLOUD_QUEUE_DRIVER: "yugabytedb" })).toThrow(TypeError);

    let activeDriver: QueueDriverKind = "pgmq";
    const pgmq = createInMemoryPgmqPort({ max_attempts: 2, max_in_flight: 4 });
    const broker = createMockAmqpBroker("tiered_orders");
    let rabbitInitCount = 0;

    const tiered = createTieredQueuePort({
      driver: () => activeDriver,
      pgmq: pgmq.port,
      rabbitmq: () => {
        rabbitInitCount += 1;
        return {
          ...createRabbitMqQueuePort({
            queue: "tiered_orders",
            channel: broker.channel,
            prefetch: 4,
            receiveTimeoutMs: 20,
            settings: { max_attempts: 2, max_in_flight: 4 },
          }),
          async send(payload: unknown) {
            broker.enqueueJson(payload);
            return { queued: true };
          },
        };
      },
      drainFallbackOnCutover: true,
      fallbackDrainIdleCheckMs: 50,
    });

    const settled: string[] = [];
    const module = createOrderJobModule(settled, { count: 1 });
    // Exact same application @Job worker wiring across both drivers!
    const governed = await createGovernedQueueWorker({
      queue: tiered,
      modules: [module],
      retry: { maxAttempts: 2, delaySeconds: 0, deadLetter: true },
      pollIntervalMs: 5_000,
      decodeClaim: (msg): WorkerClaim => ({
        id: msg.id,
        jobName: "order.settle",
        input: msg.payload,
        ...(msg.readCount !== undefined ? { attempt: msg.readCount } : {}),
      }),
      messageId: (claim) => claim.id,
    });

    // While on PGMQ, RabbitMQ lazy factory is not even initialized
    expect(rabbitInitCount).toBe(0);

    const signal = new AbortController().signal;
    await governed.worker.start();
    try {
      // Enqueue two messages on PGMQ before cutover
      await tiered.send({ orderId: "pgmq-before-cutover-1", mode: "ok" });
      await tiered.send({ orderId: "pgmq-backlog-2", mode: "ok" });

      // Lease the first PGMQ message ("pgmq:1") BEFORE switching driver, leaving it in-flight during cutover!
      const inFlightPgmqClaim = await governed.transport.claim(signal);
      expect(inFlightPgmqClaim?.id).toBe("pgmq:1");

      // Live cutover to RabbitMQ (zero @Job code changes!)
      activeDriver = "rabbitmq";
      expect(await tiered.activeDriver()).toBe("rabbitmq");

      // Producer now sends directly to RabbitMQ (deliveryTag = 1 -> "rabbitmq:1", zero collision with "pgmq:1"!)
      await tiered.send({ orderId: "rabbit-after-cutover-1", mode: "flaky" });

      const rabbitClaim1 = await governed.transport.claim(signal);
      expect(rabbitClaim1?.id).toBe("rabbitmq:1");

      // Settle both concurrently leased claims ("pgmq:1" and "rabbitmq:1") safely to their respective backends
      const pgmqRes1 = await governed.worker.processClaim(inFlightPgmqClaim!);
      expect(pgmqRes1.status).toBe("acknowledged");

      const rabbitRes1 = await governed.worker.processClaim(rabbitClaim1!);
      expect(rabbitRes1.status).toBe("failed");
      expect(isQueueWorkerRetrySettlement(rabbitRes1.receipt)).toBe(true);

      // Next receive processes RabbitMQ retry first, then automatically drains residual PGMQ backlog ("pgmq-backlog-2")!
      const rabbitClaim2 = await governed.transport.claim(signal);
      expect(rabbitClaim2?.attempt).toBe(2);
      const rabbitRes2 = await governed.worker.processClaim(rabbitClaim2!);
      expect(rabbitRes2.status).toBe("acknowledged");

      const drainedPgmqClaim = await governed.transport.claim(signal);
      expect(drainedPgmqClaim?.id).toBe("pgmq:2");
      const drainedRes = await governed.worker.processClaim(drainedPgmqClaim!);
      expect(drainedRes.status).toBe("acknowledged");

      expect(settled).toEqual([
        "pgmq-before-cutover-1",
        "rabbit-after-cutover-1",
        "pgmq-backlog-2",
      ]);
      expect(rabbitInitCount).toBe(1);
    } finally {
      await governed.worker.stop();
      await tiered.close();
    }
  });

  test("createTieredQueuePort scales seamlessly from single-node pgmq to multi-cell federated-pgmq while draining single-node backlog", async () => {
    expect(resolveQueueDriverFromEnv({ SUPACLOUD_QUEUE_DRIVER: "federated-pgmq" })).toBe(
      "federated-pgmq",
    );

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

    const tiered = createTieredQueuePort({
      driver: () => activeDriver,
      pgmq: singlePgmq.port,
      federatedPgmq: federatedPool,
      drainFallbackOnCutover: true,
      fallbackDrainIdleCheckMs: 50,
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
    await governed.worker.start();
    try {
      await tiered.send({ orderId: "legacy-single-pg-1", mode: "ok" });
      activeDriver = "federated-pgmq";
      await tiered.send({ orderId: "fed-cellA-1", mode: "flaky" });
      await tiered.send({ orderId: "fed-cellB-1", mode: "ok" });

      for (let step = 0; step < 5; step += 1) {
        const claim = await governed.transport.claim(signal);
        if (!claim) break;
        await governed.worker.processClaim(claim);
      }
      expect(settled.sort()).toEqual(["fed-cellA-1", "fed-cellB-1", "legacy-single-pg-1"]);
    } finally {
      await governed.worker.stop();
      await tiered.close();
    }
  });
});
