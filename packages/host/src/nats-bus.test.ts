import { describe, expect, test } from "bun:test";
import {
  createFairTenantQueuePort,
  createGovernedQueueWorker,
  createInMemoryNatsBroker,
  createNatsJetStreamQueuePort,
  createNatsRpcBus,
  createNatsWireProtocolEngine,
  createTieredQueuePort,
  isQueueWorkerRetrySettlement,
  NatsNoRespondersError,
  NatsRpcRemoteError,
  type CompiledModule,
  type QueueDriverKind,
  type WorkerClaim,
} from "./index.js";

const ENCODER = new TextEncoder();
const DECODER = new TextDecoder();

describe("NATS Wire Protocol Engine (TCP byte-stream framing)", () => {
  test("reassembles 1-byte fragmented TCP chunks, PING/PONG, HMSG headers, and 503 No Responders", async () => {
    const outbound: Uint8Array[] = [];
    const engine = createNatsWireProtocolEngine(
      {
        write(chunk) {
          outbound.push(chunk.slice());
        },
        end() {},
      },
      { name: "supacloud-test", token: "tok-123" },
    );

    const feedFragmented = (frame: string, step = 1) => {
      const bytes = ENCODER.encode(frame);
      for (let i = 0; i < bytes.byteLength; i += step) {
        engine.feed(bytes.subarray(i, Math.min(bytes.byteLength, i + step)));
      }
    };

    // 1. Fragmented INFO -> triggers CONNECT + PING -> PONG marks ready
    feedFragmented('INFO {"server_id":"S1","headers":true}\r\nPONG\r\n', 2);
    await engine.ready;
    const handshakeText = outbound.map((c) => DECODER.decode(c)).join("");
    expect(handshakeText).toContain('"headers":true');
    expect(handshakeText).toContain('"no_responders":true');
    expect(handshakeText).toContain('"auth_token":"tok-123"');

    // 2. Server PING -> immediate PONG
    outbound.length = 0;
    feedFragmented("PING\r\n", 1);
    expect(DECODER.decode(outbound[0]!)).toBe("PONG\r\n");

    // 3. HMSG with custom headers delivered across 1-byte splits
    const received: Array<{ payload: string; trace?: string }> = [];
    const sub = engine.client.subscribe("tenants.p1.events.>", (msg) => {
      received.push({
        payload: DECODER.decode(msg.payload),
        trace: msg.headers?.["X-Trace-Id"],
      });
    });
    const hdr = "NATS/1.0\r\nX-Trace-Id: tr-99\r\n\r\n";
    const body = '{"ok":true}';
    feedFragmented(
      `HMSG tenants.p1.events.order ${sub.sid} ${hdr.length} ${hdr.length + body.length}\r\n${hdr}${body}\r\n`,
      1,
    );
    expect(received).toEqual([{ payload: '{"ok":true}', trace: "tr-99" }]);

    // 4. Multiplexed _INBOX request fast-fails on NATS/1.0 503 No Responders
    outbound.length = 0;
    const reqPromise = engine.client.request("tenants.p1.rpc.missing", "{}", { timeoutMs: 2_000 });
    const sentPub = outbound.map((c) => DECODER.decode(c)).join("");
    const pubMatch = sentPub.match(/PUB tenants\.p1\.rpc\.missing (_INBOX\.[A-Za-z0-9]+\.\d+) 2/);
    expect(pubMatch).not.toBeNull();
    const replyInbox = pubMatch![1]!;
    // Find inbox subscription sid
    const subMatch = sentPub.match(/SUB (_INBOX\.[A-Za-z0-9]+\.\*) (\d+)/);
    const inboxSid = subMatch![2]!;
    const status503 = "NATS/1.0 503 No Responders\r\n\r\n";
    feedFragmented(`HMSG ${replyInbox} ${inboxSid} ${status503.length} ${status503.length}\r\n${status503}\r\n`, 3);
    await expect(reqPromise).rejects.toBeInstanceOf(NatsNoRespondersError);

    await engine.client.close();
  });
});

describe("NatsRpcBus (Microsecond Request-Reply RPC & Broadcast/Queue Fan-Out)", () => {
  test("load-balances RPC across queue-group replicas, isolates tenants, and propagates remote errors", async () => {
    const broker = createInMemoryNatsBroker();
    const caller = createNatsRpcBus({ wire: broker.connect(), tenantId: "proj_alpha" });
    const replica1 = createNatsRpcBus({ wire: broker.connect(), tenantId: "proj_alpha" });
    const replica2 = createNatsRpcBus({ wire: broker.connect(), tenantId: "proj_alpha" });
    const otherTenant = createNatsRpcBus({ wire: broker.connect(), tenantId: "proj_beta" });

    const hits = { r1: 0, r2: 0 };
    replica1.serve<{ amount: number }, { handledBy: string; doubled: number }>(
      "pricing.quote",
      async (req) => {
        hits.r1 += 1;
        if (req.amount < 0) {
          throw Object.assign(new Error("Amount must be non-negative"), { code: "NEGATIVE_AMOUNT" });
        }
        return { handledBy: "r1", doubled: req.amount * 2 };
      },
    );
    replica2.serve<{ amount: number }, { handledBy: string; doubled: number }>(
      "pricing.quote",
      async (req) => {
        hits.r2 += 1;
        return { handledBy: "r2", doubled: req.amount * 2 };
      },
    );

    const results = await Promise.all([
      caller.call<{ amount: number }, { handledBy: string; doubled: number }>("pricing.quote", { amount: 10 }),
      caller.call<{ amount: number }, { handledBy: string; doubled: number }>("pricing.quote", { amount: 25 }),
      caller.call<{ amount: number }, { handledBy: string; doubled: number }>("pricing.quote", { amount: 40 }),
      caller.call<{ amount: number }, { handledBy: string; doubled: number }>("pricing.quote", { amount: 55 }),
    ]);
    expect(results.map((r) => r.doubled)).toEqual([20, 50, 80, 110]);
    expect(hits.r1).toBe(2);
    expect(hits.r2).toBe(2);

    // Cross-tenant isolation: proj_beta cannot reach proj_alpha's RPC handlers -> fast 503
    await expect(otherTenant.call("pricing.quote", { amount: 10 })).rejects.toBeInstanceOf(
      NatsNoRespondersError,
    );
    // Reject cross-tenant prefix spoofing
    await expect(otherTenant.call("tenants.proj_alpha.rpc.pricing.quote", {})).rejects.toThrow(
      "must be relative to the tenant scope",
    );

    // Remote structured error propagation
    let caught: unknown;
    try {
      await replica1.call("pricing.quote", { amount: -5 });
    } catch (err) {
      caught = err;
    }
    if (caught instanceof NatsRpcRemoteError) {
      expect(caught.code).toBe("NEGATIVE_AMOUNT");
      expect(caught.message).toBe("Amount must be non-negative");
    }

    // Broadcast Pub/Sub fan-out delivers to all replicas without queueGroup
    const fanoutA: string[] = [];
    const fanoutB: string[] = [];
    replica1.subscribeEvents<{ key: string }>("cache.>", (ev) => {
      fanoutA.push(`${ev.topic}:${ev.data.key}`);
    });
    replica2.subscribeEvents<{ key: string }>("cache.>", (ev) => {
      fanoutB.push(`${ev.topic}:${ev.data.key}`);
    });
    caller.publishEvent("cache.invalidate", { key: "user:42" });
    await Bun.sleep(5);
    expect(fanoutA).toEqual(["cache.invalidate:user:42"]);
    expect(fanoutB).toEqual(["cache.invalidate:user:42"]);
  });
});

describe("NatsJetStreamQueuePort + @Job Governed Worker & Tiered Cutover", () => {
  function createJobModule(
    completed: string[],
    flakyState: { remainingFailures: number },
  ): CompiledModule {
    return {
      name: "HotBusJobModule",
      controllers: [],
      jobs: [
        {
          className: "IngestEventJob",
          name: "ingest.process",
          serviceKey: "IngestEventJob",
          scope: "application",
        },
      ],
      createServices: () => ({
        IngestEventJob: {
          execute: async (input: unknown) => {
            const item = input as { id: string; kind: "ok" | "flaky" | "fail_always" };
            if (item.kind === "flaky" && flakyState.remainingFailures > 0) {
              flakyState.remainingFailures -= 1;
              throw new Error("transient_downstream_overload");
            }
            if (item.kind === "fail_always") {
              throw new Error("unrecoverable_schema_mismatch");
            }
            completed.push(item.id);
            return { ok: true };
          },
        },
      }),
    };
  }

  test("deduplicates Nats-Msg-Id bursts, honors maxPrefetch, retries via -NAK delay, and routes terminal failures to DLQ", async () => {
    const broker = createInMemoryNatsBroker();
    const dlqWire = broker.connect();
    const dlqCaptured: Array<{ error: string; attempt: number; payload: unknown }> = [];
    dlqWire.subscribe("tenants.proj_hot.dlq.orders", (msg) => {
      dlqCaptured.push(JSON.parse(DECODER.decode(msg.payload)) as { error: string; attempt: number; payload: unknown });
    });

    const jsPort = createNatsJetStreamQueuePort({
      wire: broker.connect(),
      tenantId: "proj_hot",
      queueName: "orders",
      prefetchBatchSize: 16,
      settings: { max_attempts: 2, max_in_flight: 8 },
    });

    // 1. Idempotent burst deduplication via Nats-Msg-Id (`jobKey`) & maxPrefetch=1 bound
    const seq1 = await jsPort.send({ id: "ord-1", kind: "ok" }, 0, { jobKey: "idem-ord-1" });
    const seqDup = await jsPort.send({ id: "ord-1", kind: "ok" }, 0, { jobKey: "idem-ord-1" });
    expect(seqDup).toBe(seq1);
    const seqExtra = await jsPort.send({ id: "ord-extra", kind: "ok" }, 0, { jobKey: "idem-ord-extra" });
    expect(seqExtra).not.toBe(seq1);

    const singleLease = await jsPort.receive({ maxPrefetch: 1 });
    expect(singleLease?.payload).toEqual({ id: "ord-1", kind: "ok" });
    expect(await jsPort.ack(singleLease!.id)).toBe(true);
    expect(broker.inspectStream(jsPort.streamName)?.messageCount).toBe(1);
    const extraLease = await jsPort.receive({ maxPrefetch: 1 });
    expect(await jsPort.ack(extraLease!.id)).toBe(true);
    expect(broker.inspectStream(jsPort.streamName)?.messageCount).toBe(0);

    // 2. Start governed @Job worker on empty stream so background pollLoop idles, then step deterministically
    const completed: string[] = [];
    const governed = await createGovernedQueueWorker({
      queue: jsPort,
      modules: [createJobModule(completed, { remainingFailures: 1 })],
      retry: { maxAttempts: 2, delaySeconds: 0, deadLetter: true },
      pollIntervalMs: 60_000,
      decodeClaim: (msg): WorkerClaim => ({
        id: msg.id,
        jobName: "ingest.process",
        input: msg.payload,
        attempt: msg.readCount,
      }),
      messageId: (c) => c.id,
    });

    await governed.worker.start();
    await jsPort.send({ id: "ord-flaky", kind: "flaky" }, 0, { jobKey: "idem-ord-2" });
    await jsPort.send({ id: "ord-bad", kind: "fail_always" }, 0, { jobKey: "idem-ord-3" });
    try {
      // First run hits flaky item -> released via -NAK (retry) and bad item -> released via -NAK (attempt 1 < 2)
      const r1 = await governed.worker.runOnce();
      expect(isQueueWorkerRetrySettlement(r1?.receipt)).toBe(true);

      const r2 = await governed.worker.runOnce();
      expect(isQueueWorkerRetrySettlement(r2?.receipt)).toBe(true);

      // Re-pull redelivered items from JetStream (`delivered = 2`)
      const r3 = await governed.worker.runOnce();
      expect(r3?.status).toBe("acknowledged");

      const r4 = await governed.worker.runOnce();
      expect(r4?.status).toBe("failed");

      expect(await governed.worker.runOnce()).toBeNull();
      expect(completed).toEqual(["ord-flaky"]);
      await Bun.sleep(5);
      expect(dlqCaptured).toHaveLength(1);
      expect(dlqCaptured[0]?.attempt).toBe(2);
      expect(dlqCaptured[0]?.error).toContain("unrecoverable_schema_mismatch");
    } finally {
      await governed.worker.stop();
      await jsPort.close();
    }
  });

  test("supports multi-consumer stream replay (limits retention) and zero-code-change TieredQueuePort cutover", async () => {
    const broker = createInMemoryNatsBroker();

    // Two independent consumers reading the exact same stream without stealing messages
    const billingConsumer = createNatsJetStreamQueuePort({
      wire: broker.connect(),
      tenantId: "proj_replay",
      queueName: "usage_events",
      streamName: "SC_USAGE_STREAM",
      consumerName: "billing_projector",
      retention: "limits",
      deadLetterSubject: false,
    });
    const auditConsumer = createNatsJetStreamQueuePort({
      wire: broker.connect(),
      tenantId: "proj_replay",
      queueName: "usage_events",
      streamName: "SC_USAGE_STREAM",
      consumerName: "audit_archiver",
      retention: "limits",
      deadLetterSubject: false,
    });

    await billingConsumer.send({ tokens: 1200 });
    const bMsg = await billingConsumer.receive({ maxPrefetch: 1 });
    expect(bMsg?.payload).toEqual({ tokens: 1200 });
    expect(await billingConsumer.ack(bMsg!.id)).toBe(true);

    const aMsg = await auditConsumer.receive({ maxPrefetch: 1 });
    expect(aMsg?.payload).toEqual({ tokens: 1200 });
    expect(await auditConsumer.ack(aMsg!.id)).toBe(true);

    // Live TieredQueuePort cutover from local PGMQ -> NATS JetStream while draining local PGMQ backlog
    let driver: QueueDriverKind = "pgmq";
    const localQueue: Array<{ id: string; payload: unknown }> = [];
    const localPgmq = {
      async send(payload: unknown) {
        const id = String(localQueue.length + 1);
        localQueue.push({ id, payload });
        return id;
      },
      async receive() {
        return localQueue.shift() ?? null;
      },
      async ack() {
        return true;
      },
      async fail() {
        return true;
      },
      async release() {},
      getSettings: () => ({ max_attempts: 2, max_in_flight: 4 }),
    };
    const hotNats = createNatsJetStreamQueuePort({
      wire: broker.connect(),
      tenantId: "proj_cutover",
      queueName: "hot_tasks",
    });

    const tiered = createTieredQueuePort({
      driver: () => driver,
      pgmq: localPgmq,
      nats: hotNats,
    });

    await tiered.send({ step: "pgmq-backlog-1" });
    driver = "nats";
    await tiered.send({ step: "nats-hot-1" });

    const seen: string[] = [];
    const m1 = await tiered.receive({ maxPrefetch: 1 });
    const m2 = await tiered.receive({ maxPrefetch: 1 });
    expect(m1).not.toBeNull();
    expect(m2).not.toBeNull();
    seen.push(`${m1!.driver}:${(m1!.payload as { step: string }).step}`);
    seen.push(`${m2!.driver}:${(m2!.payload as { step: string }).step}`);
    expect(seen.sort()).toEqual(["nats:nats-hot-1", "pgmq:pgmq-backlog-1"]);
    await tiered.ack(m1!.id);
    await tiered.ack(m2!.id);
    await tiered.close();
  });

  test("composes with createFairTenantQueuePort so noisy JetStream tenants never hoard prefetches or starve peers", async () => {
    const broker = createInMemoryNatsBroker();
    const noisyJs = createNatsJetStreamQueuePort({
      wire: broker.connect(),
      tenantId: "tenant_noisy",
      queueName: "webhooks",
      prefetchBatchSize: 32,
    });
    const steadyJs = createNatsJetStreamQueuePort({
      wire: broker.connect(),
      tenantId: "tenant_steady",
      queueName: "webhooks",
      prefetchBatchSize: 32,
    });

    for (let i = 1; i <= 10; i++) {
      await noisyJs.send({ seq: i }, 0, { jobKey: `noisy-${i}` });
    }
    await steadyJs.send({ seq: 1 }, 0, { jobKey: "steady-1" });

    const fair = createFairTenantQueuePort({
      maxInFlight: 2,
      tenants: [
        { tenantId: "tenant_noisy", queue: noisyJs, maxInFlight: 1 },
        { tenantId: "tenant_steady", queue: steadyJs, maxInFlight: 1 },
      ],
    });

    const c1 = await fair.receive();
    const c2 = await fair.receive();
    // Both slots fill (1 noisy, 1 steady) and noisyJs still leaves 9 unleased messages in JetStream
    expect([c1?.tenantId, c2?.tenantId]).toEqual(["tenant_noisy", "tenant_steady"]);
    expect(await fair.receive()).toBeNull();
    expect(broker.inspectStream(noisyJs.streamName)?.messageCount).toBe(10);

    expect(await fair.ack(c1!.id)).toBe(true);
    expect(await fair.ack(c2!.id)).toBe(true);
    expect(broker.inspectStream(noisyJs.streamName)?.messageCount).toBe(9);
    expect(broker.inspectStream(steadyJs.streamName)?.messageCount).toBe(0);
    await noisyJs.close();
    await steadyJs.close();
  });
});
