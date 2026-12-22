import { describe, expect, test } from "bun:test";
import {
  createGovernedQueueWorker,
  createQueueWorkerGovernance,
  createQueueWorkerTransport,
  createRabbitMqQueuePort,
  createWorker,
  isQueueWorkerRetrySettlement,
  WorkerRegistrationError,
  WorkerReceiptUnconfirmedError,
  type CompiledModule,
  type QueueWorkerSettlement,
  type RabbitMqChannel,
  type RabbitMqMessage,
  type WorkerClaim,
  type WorkerQueuePort,
  type WorkerTransport,
} from "./index";

type Claim = { id: string; job: string; payload: unknown };
type Receipt = { kind: "ack" | "fail"; value: unknown };

function moduleWithJobs(name: string, jobs: readonly string[], run?: (input: unknown) => unknown | Promise<unknown>): CompiledModule {
  const services: Record<string, unknown> = {};
  for (const job of jobs) {
    services[job] = { run: run ?? ((input: unknown) => ({ job, input })) };
  }
  return {
    name,
    createServices: () => services,
    controllers: [],
    jobs: jobs.map(job => ({
      className: `${job}Job`, name: job, serviceKey: job, scope: "application" as const,
    })),
  };
}

function transport(overrides: Partial<WorkerTransport<Claim, Receipt>> = {}): WorkerTransport<Claim, Receipt> {
  return {
    claim: async () => null,
    ack: async (_claim, output) => ({ kind: "ack", value: output }),
    fail: async (_claim, error) => ({ kind: "fail", value: error }),
    ...overrides,
  };
}

function mapClaim(claim: Claim): WorkerClaim {
  return { id: claim.id, jobName: claim.job, input: claim.payload };
}

describe("SupaCloud worker", () => {
  test("maps queue settings into process-local worker governance with strict validation", () => {
    expect(createQueueWorkerGovernance({
      max_attempts: 4,
      max_in_flight: 7,
      default_visibility_timeout_sec: 90,
      rate_limit_per_minute: 120,
    })).toEqual({
      retry: { maxAttempts: 4, deadLetter: true },
      concurrency: 7,
      visibilityTimeoutSec: 90,
      rateLimitPerMinute: 120,
    });
    expect(createQueueWorkerGovernance({})).toEqual({
      retry: { maxAttempts: 1, deadLetter: true },
      concurrency: 1,
    });
    for (const settings of [
      null,
      [],
      { max_attempts: 0 },
      { max_attempts: 1.5 },
      { max_in_flight: 0 },
      { default_visibility_timeout_sec: 0 },
      { default_visibility_timeout_sec: 1801 },
      { rate_limit_per_minute: 0 },
    ]) {
      expect(() => createQueueWorkerGovernance(settings as never)).toThrow(TypeError);
    }
  });

  test("adapts RabbitMQ manual ack/nack without making AMQP a dependency", async () => {
    const messages: Array<{ content: Uint8Array; fields: { deliveryTag: number } }> = [
      { content: new TextEncoder().encode(JSON.stringify({ operationId: "op-1" })), fields: { deliveryTag: 7 } },
    ];
    const acked: number[] = [], nacked: Array<[number, boolean]> = [];
    let callback: ((message: typeof messages[number] | null) => void) | undefined;
    const channel = {
      prefetch: async () => {},
      consume: async (_queue: string, onMessage: typeof callback) => { callback = onMessage; return { consumerTag: "consumer-1" }; },
      ack: (message: typeof messages[number]) => { acked.push(message.fields.deliveryTag); },
      nack: (message: typeof messages[number], _allUpTo?: boolean, requeue?: boolean) => { nacked.push([message.fields.deliveryTag, requeue === true]); },
      cancel: async () => {},
    };
    const queue = createRabbitMqQueuePort({ queue: "reports", channel, receiveTimeoutMs: 10 });
    const received = queue.receive();
    await Bun.sleep(0);
    callback?.(messages[0]!);
    const message = await received;
    expect(message).toEqual({ id: "7", payload: { operationId: "op-1" } });
    queue.ack("7");
    expect(acked).toEqual([7]);
    const second = queue.receive();
    await Bun.sleep(0);
    callback?.(messages[0]!);
    expect(await second).toEqual({ id: "7", payload: { operationId: "op-1" } });
    queue.fail("7", { deadLetter: true });
    expect(nacked).toEqual([[7, false]]);
    await queue.close();
  });
  test("close waits for an in-flight consumer start and cancels the late consumer", async () => {
    let started!: () => void;
    let resolveConsume!: (value: { consumerTag: string }) => void;
    const startedPromise = new Promise<void>(resolve => { started = resolve; });
    const cancelled: string[] = [];
    const channel: RabbitMqChannel = {
      prefetch: async () => {},
      consume: async (_queue: string, _onMessage: (message: RabbitMqMessage | null) => void) => {
        started();
        return new Promise<{ consumerTag: string }>(resolve => { resolveConsume = resolve; });
      },
      ack: () => {},
      nack: () => {},
      cancel: async consumerTag => { cancelled.push(consumerTag); },
    };
    const queue = createRabbitMqQueuePort({ queue: "reports", channel });
    const receiving = queue.receive();
    await startedPromise;
    const closing = queue.close();
    resolveConsume({ consumerTag: "late-consumer" });
    await closing;
    await expect(receiving).rejects.toThrow("RABBITMQ_QUEUE_CLOSED");
    expect(cancelled).toEqual(["late-consumer"]);
  });
  test("registers jobs atomically and rejects duplicate modules or jobs", () => {
    const worker = createWorker({ transport: transport() });
    const first = moduleWithJobs("first", ["reports.run"]);
    worker.registerModule(first);
    expect(worker.jobNames).toEqual(["reports.run"]);

    expect(() => worker.registerModule(first)).toThrowError(WorkerRegistrationError);
    expect(() => worker.registerModule(moduleWithJobs("second", ["reports.run"]))).toThrowError(WorkerRegistrationError);
    expect(() => worker.registerModule(moduleWithJobs("broken", ["new.job", "new.job"]))).toThrowError(WorkerRegistrationError);
    expect(worker.jobNames).toEqual(["reports.run"]);
  });

  test("rejects invalid job metadata before committing the module", () => {
    const worker = createWorker({ transport: transport() });
    const source = moduleWithJobs("invalid", ["invalid.job"]);
    const job = source.jobs?.[0];
    if (!job) throw new Error("Expected a test job");
    const invalid = {
      ...source,
      jobs: [{ ...job, scope: "unsupported" as never }],
    } satisfies CompiledModule;

    expect(() => worker.registerModule(invalid)).toThrowError(WorkerRegistrationError);
    expect(worker.jobNames).toEqual([]);
  });

  test("executes a registered job and returns the platform receipt unchanged", async () => {
    const worker = createWorker<Claim, Receipt>({
      modules: [moduleWithJobs("reports", ["reports.run"])],
      transport: transport(),
      mapClaim,
      workerId: "worker-1",
    });
    await worker.start();
    try {
      const result = await worker.processClaim({ id: "claim-1", job: "reports.run", payload: { value: 7 } });
      expect(result).toMatchObject({
        claimId: "claim-1", jobName: "reports.run", status: "acknowledged",
        receipt: { kind: "ack", value: { job: "reports.run", input: { value: 7 } } },
      });
    } finally {
      await worker.stop();
    }
  });

  test("fails unknown jobs through the adapter and keeps the receipt type", async () => {
    const failures: unknown[] = [];
    const worker = createWorker<Claim, Receipt>({
      modules: [moduleWithJobs("reports", ["reports.run"])],
      transport: transport({
        fail: async (_claim, error) => { failures.push(error); return { kind: "fail", value: error }; },
      }),
      mapClaim,
    });
    await worker.start();
    try {
      const result = await worker.processClaim({ id: "claim-2", job: "missing", payload: null });
      expect(result.status).toBe("failed");
      expect(result.receipt.kind).toBe("fail");
      expect(failures[0]).toMatchObject({ code: "WORKER_INVALID_JOB" });
    } finally {
      await worker.stop();
    }
  });

  test("does not fail a claim again when acknowledgement is unconfirmed", async () => {
    let failures = 0;
    const worker = createWorker<Claim, Receipt>({
      modules: [moduleWithJobs("reports", ["reports.run"])],
      transport: transport({
        ack: async () => { throw new Error("ack response lost"); },
        fail: async (_claim, error) => {
          failures++;
          return { kind: "fail", value: error };
        },
      }),
      mapClaim,
    });
    await worker.start();
    try {
      const error = await worker.processClaim({ id: "claim-ack-uncertain", job: "reports.run", payload: null })
        .catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(WorkerReceiptUnconfirmedError);
      expect(error).toMatchObject({
        code: "WORKER_RECEIPT_UNCONFIRMED",
        operation: "ack",
        claimId: "claim-ack-uncertain",
        mutationMayHaveApplied: true,
      });
      expect(failures).toBe(0);
    } finally {
      await worker.stop();
    }
  });

  test("adapts a queue port while preserving its typed platform receipt", async () => {
    type QueueMessage = { id: string; payload: unknown };
    const receipts: string[] = [];
    let delivered = false;
    const queue: WorkerQueuePort<QueueMessage, Receipt> = {
      receive: async (options) => {
        expect(options).toEqual({ visibilityTimeoutSec: 45 });
        if (delivered) return null;
        delivered = true;
        return { id: "message-1", payload: { jobName: "reports.run", input: { value: 9 } } };
      },
      ack: async (messageId) => {
        receipts.push(`ack:${messageId}`);
        return { kind: "ack", value: messageId };
      },
      fail: async (messageId, options) => {
        receipts.push(`fail:${messageId}:${options?.error ?? ""}`);
        return { kind: "fail", value: messageId };
      },
    };
    const platformTransport = createQueueWorkerTransport<QueueMessage, Claim, Receipt>({
      queue,
      receive: { visibilityTimeoutSec: 45 },
      decodeClaim: (message) => {
        const payload = message.payload as { jobName: string; input: unknown };
        return { id: message.id, job: payload.jobName, payload: payload.input };
      },
      messageId: (claim) => claim.id,
    });
    const claim = await platformTransport.claim(new AbortController().signal);
    if (claim === null) throw new Error("Expected a queue claim");
    const worker = createWorker<Claim, Receipt, QueueWorkerSettlement<Receipt>>({
      modules: [moduleWithJobs("reports", ["reports.run"])],
      transport: platformTransport,
      mapClaim,
    });
    await worker.start();
    try {
      const result = await worker.processClaim(claim);
      expect(result).toMatchObject({ status: "acknowledged", receipt: { kind: "ack", value: "message-1" } });
      expect(receipts).toEqual(["ack:message-1"]);
    } finally {
      await worker.stop();
    }
  });

  test("governed queue transport releases early failures with an explicit retry settlement", async () => {
    type QueueMessage = { id: string; payload: unknown; read_ct: number };
    const releases: Array<{ id: string | number; sleepSeconds?: number; error?: string }> = [];
    const failures: Array<{ id: string | number; deadLetter?: boolean }> = [];
    const queue: WorkerQueuePort<QueueMessage, Receipt> & {
      release: (messageId: string | number, options?: { sleepSeconds?: number; error?: string }) => Promise<void>;
      getSettings: () => Promise<{ max_attempts: number }>;
    } = {
      receive: async () => ({ id: "message-retry", payload: {}, read_ct: 1 }),
      ack: async messageId => ({ kind: "ack", value: messageId }),
      fail: async (messageId, options) => {
        failures.push({ id: messageId, deadLetter: options?.deadLetter });
        return { kind: "fail", value: messageId };
      },
      release: async (messageId, options) => {
        releases.push({ id: messageId, sleepSeconds: options?.sleepSeconds, error: options?.error });
      },
      getSettings: async () => ({ max_attempts: 3 }),
    };
    const governed = createQueueWorkerTransport<QueueMessage, Claim, Receipt>({
      queue,
      decodeClaim: message => ({ id: message.id, job: "reports.run", payload: message.payload, attempt: message.read_ct }),
      messageId: claim => claim.id,
    });
    const claim = await governed.claim(new AbortController().signal);
    if (!claim) throw new Error("Expected a queue claim");
    const settlement = await governed.fail(claim, new Error("transient failure"), {
      jobId: claim.id, jobName: claim.job, attempt: 1, signal: new AbortController().signal,
    });
    expect(settlement).toEqual({
      outcome: "retry",
      messageId: "message-retry",
      attempt: 1,
      maxAttempts: 3,
      delaySeconds: 1,
      error: "transient failure",
    });
    expect(isQueueWorkerRetrySettlement(settlement)).toBe(true);
    expect(releases).toEqual([{ id: "message-retry", sleepSeconds: 1, error: "transient failure" }]);
    expect(failures).toEqual([]);
  });

  test("governed queue transport dead-letters terminal attempts and honors explicit policy overrides", async () => {
    type QueueMessage = { id: string; payload: unknown; read_ct: number };
    const releases: unknown[] = [];
    const failures: Array<{ id: string | number; error?: string; deadLetter?: boolean }> = [];
    const queue: WorkerQueuePort<QueueMessage, Receipt> & {
      release: (messageId: string | number, options?: { sleepSeconds?: number; error?: string }) => Promise<void>;
      getSettings: () => Promise<{ max_attempts: number }>;
    } = {
      receive: async () => ({ id: "message-terminal", payload: {}, read_ct: 2 }),
      ack: async messageId => ({ kind: "ack", value: messageId }),
      fail: async (messageId, options) => {
        failures.push({ id: messageId, error: options?.error, deadLetter: options?.deadLetter });
        return { kind: "fail", value: messageId };
      },
      release: async (messageId, options) => {
        releases.push([messageId, options]);
      },
      getSettings: async () => ({ max_attempts: 3 }),
    };
    const governed = createQueueWorkerTransport<QueueMessage, Claim, Receipt>({
      queue,
      retry: { maxAttempts: 2, delaySeconds: 7, deadLetter: true },
      decodeClaim: message => ({ id: message.id, job: "reports.run", payload: message.payload, attempt: message.read_ct }),
      messageId: claim => claim.id,
    });
    const claim = await governed.claim(new AbortController().signal);
    if (!claim) throw new Error("Expected a queue claim");
    const settlement = await governed.fail(claim, new Error("permanent failure"), {
      jobId: claim.id, jobName: claim.job, attempt: 2, signal: new AbortController().signal,
    });
    expect(settlement).toEqual({ kind: "fail", value: "message-terminal" });
    expect(releases).toEqual([]);
    expect(failures).toEqual([{ id: "message-terminal", error: "permanent failure", deadLetter: true }]);
  });

  test("governed queue transport fails closed when retry is configured without release support", async () => {
    type QueueMessage = { id: string; payload: unknown; read_ct: number };
    const failures: unknown[] = [];
    const queue: WorkerQueuePort<QueueMessage, Receipt> & {
      getSettings: () => Promise<{ max_attempts: number }>;
    } = {
      receive: async () => ({ id: "message-no-release", payload: {}, read_ct: 1 }),
      ack: async messageId => ({ kind: "ack", value: messageId }),
      fail: async (messageId, options) => {
        failures.push([messageId, options]);
        return { kind: "fail", value: messageId };
      },
      getSettings: async () => ({ max_attempts: 3 }),
    };
    const governed = createQueueWorkerTransport<QueueMessage, Claim, Receipt>({
      queue,
      decodeClaim: message => ({ id: message.id, job: "reports.run", payload: message.payload, attempt: message.read_ct }),
      messageId: claim => claim.id,
    });
    const claim = await governed.claim(new AbortController().signal);
    if (!claim) throw new Error("Expected a queue claim");
    await expect(governed.fail(claim, new Error("transient failure"), {
      jobId: claim.id, jobName: claim.job, attempt: 1, signal: new AbortController().signal,
    })).rejects.toThrow("Queue worker retry requires queue release support");
    expect(failures).toEqual([]);
  });

  test("governed queue transport composes with createWorker using a settlement failure type", async () => {
    type QueueMessage = { id: string; payload: unknown; read_ct: number };
    let delivered = false;
    const queue: WorkerQueuePort<QueueMessage, Receipt> & {
      release: (messageId: string | number, options?: { sleepSeconds?: number; error?: string }) => Promise<void>;
      getSettings: () => Promise<{ max_attempts: number }>;
    } = {
      receive: async () => {
        if (delivered) return null;
        delivered = true;
        return { id: "message-worker", payload: { jobName: "reports.run", input: { value: 3 } }, read_ct: 1 };
      },
      ack: async messageId => ({ kind: "ack", value: messageId }),
      fail: async messageId => ({ kind: "fail", value: messageId }),
      release: async () => {},
      getSettings: async () => ({ max_attempts: 3 }),
    };
    const transportWithGovernance = createQueueWorkerTransport<QueueMessage, Claim, Receipt>({
      queue,
      decodeClaim: message => {
        const payload = message.payload as { jobName: string; input: unknown };
        return { id: message.id, job: payload.jobName, payload: payload.input, attempt: message.read_ct };
      },
      messageId: claim => claim.id,
    });
    const worker = createWorker<Claim, Receipt, QueueWorkerSettlement<Receipt>>({
      modules: [moduleWithJobs("reports", ["reports.run"])],
      transport: transportWithGovernance,
      mapClaim,
    });
    const claim = await transportWithGovernance.claim(new AbortController().signal);
    if (!claim) throw new Error("Expected a queue claim");
    await worker.start();
    try {
      const result = await worker.processClaim(claim);
      expect(result).toMatchObject({ status: "acknowledged", receipt: { kind: "ack", value: "message-worker" } });
    } finally {
      await worker.stop();
    }
  });

  test("createGovernedQueueWorker assembles settings, transport and worker without starting polling", async () => {
    type QueueMessage = { id: string; payload: unknown; read_ct: number };
    const releases: Array<{ id: string | number; sleepSeconds?: number; error?: string }> = [];
    const receiveOptions: unknown[] = [];
    const queue = {
      receive: async (options?: unknown) => {
        receiveOptions.push(options);
        return { id: "message-factory", payload: { jobName: "reports.run", input: { value: 4 } }, read_ct: 1 };
      },
      ack: async (messageId: string | number) => ({ kind: "ack" as const, value: messageId }),
      fail: async (messageId: string | number) => ({ kind: "fail" as const, value: messageId }),
      release: async (messageId: string | number, options?: { sleepSeconds?: number; error?: string }) => {
        releases.push({ id: messageId, sleepSeconds: options?.sleepSeconds, error: options?.error });
      },
      getSettings: async () => ({
        max_attempts: 3,
        max_in_flight: 2,
        default_visibility_timeout_sec: 90,
        rate_limit_per_minute: 6000,
      }),
    };
    const composed = await createGovernedQueueWorker<QueueMessage, Claim, Receipt>({
      queue,
      modules: [moduleWithJobs("reports", ["reports.run"], () => { throw new Error("report backend unavailable"); })],
      decodeClaim: message => {
        const payload = message.payload as { jobName: string; input: unknown };
        return { id: message.id, job: payload.jobName, payload: payload.input, attempt: message.read_ct };
      },
      messageId: claim => claim.id,
      mapClaim,
    });
    expect(composed.governance).toEqual({
      retry: { maxAttempts: 3, deadLetter: true },
      concurrency: 2,
      visibilityTimeoutSec: 90,
      rateLimitPerMinute: 6000,
    });
    expect(composed.worker.state).toBe("idle");
    const claim = await composed.transport.claim(new AbortController().signal);
    if (!claim) throw new Error("Expected a queue claim");
    expect(receiveOptions).toEqual([{ visibilityTimeoutSec: 90 }]);
    await composed.worker.start();
    try {
      const result = await composed.worker.processClaim(claim);
      expect(result.status).toBe("failed");
      expect(result.receipt).toEqual({
        outcome: "retry",
        messageId: "message-factory",
        attempt: 1,
        maxAttempts: 3,
        delaySeconds: 1,
        error: "report backend unavailable",
      });
      expect(releases).toEqual([{ id: "message-factory", sleepSeconds: 1, error: "report backend unavailable" }]);
    } finally {
      await composed.worker.stop();
    }
  });

  test("createGovernedQueueWorker lets explicit receive options override the queue default visibility timeout", async () => {
    type QueueMessage = { id: string; payload: unknown; read_ct: number };
    const receiveOptions: unknown[] = [];
    const queue = {
      receive: async (options?: unknown) => {
        receiveOptions.push(options);
        return { id: "message-override", payload: {}, read_ct: 1 };
      },
      ack: async (messageId: string | number) => ({ kind: "ack" as const, value: messageId }),
      fail: async (messageId: string | number) => ({ kind: "fail" as const, value: messageId }),
      release: async () => {},
      getSettings: async () => ({ max_attempts: 1, max_in_flight: 1, default_visibility_timeout_sec: 90 }),
    };
    const composed = await createGovernedQueueWorker<QueueMessage, Claim, Receipt>({
      queue,
      modules: [moduleWithJobs("reports", ["reports.run"])],
      receive: { visibilityTimeoutSec: 15 },
      decodeClaim: message => ({ id: message.id, job: "reports.run", payload: message.payload, attempt: message.read_ct }),
      messageId: claim => claim.id,
      mapClaim,
    });
    const claim = await composed.transport.claim(new AbortController().signal);
    expect(claim?.id).toBe("message-override");
    expect(receiveOptions).toEqual([{ visibilityTimeoutSec: 15 }]);
  });

  test("governed queue transport rate-limits claims inside the worker process and aborts waits", async () => {
    type QueueMessage = { id: string; payload: unknown };
    const receivedAt: number[] = [];
    let index = 0;
    const queue: WorkerQueuePort<QueueMessage, unknown> = {
      receive: async () => {
        receivedAt.push(performance.now());
        index += 1;
        return { id: `rate-${index}`, payload: {} };
      },
      ack: async () => undefined,
      fail: async () => undefined,
    };
    const governed = createQueueWorkerTransport<QueueMessage, Claim, unknown>({
      queue,
      governance: { rateLimitPerMinute: 3000 },
      decodeClaim: message => ({ id: message.id, job: "reports.run", payload: message.payload }),
      messageId: claim => claim.id,
    });
    const first = await governed.claim(new AbortController().signal);
    const second = await governed.claim(new AbortController().signal);
    expect(first?.id).toBe("rate-1");
    expect(second?.id).toBe("rate-2");
    expect(receivedAt).toHaveLength(2);
    expect((receivedAt[1] ?? 0) - (receivedAt[0] ?? 0)).toBeGreaterThanOrEqual(15);
    const slow = createQueueWorkerTransport<QueueMessage, Claim, unknown>({
      queue,
      governance: { rateLimitPerMinute: 1 },
      decodeClaim: message => ({ id: message.id, job: "reports.run", payload: message.payload }),
      messageId: claim => claim.id,
    });
    await slow.claim(new AbortController().signal);
    const abort = new AbortController();
    const pending = slow.claim(abort.signal);
    abort.abort(new DOMException("stop", "AbortError"));
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    for (const governance of [{ rateLimitPerMinute: 0 }, { rateLimitPerMinute: 1.5 }]) {
      expect(() => createQueueWorkerTransport<QueueMessage, Claim, unknown>({
        queue,
        governance,
        decodeClaim: message => ({ id: message.id, job: "reports.run", payload: message.payload }),
        messageId: claim => claim.id,
      })).toThrow(TypeError);
    }
  });

  test("stops gracefully after in-flight work acknowledges", async () => {
    let started = false;
    let release!: () => void;
    const running = new Promise<void>(resolve => { release = resolve; });
    let worker: ReturnType<typeof createWorker<Claim, Receipt>> | undefined;
    const startedPromise = new Promise<void>(resolve => {
      const created = createWorker<Claim, Receipt>({
        modules: [moduleWithJobs("reports", ["reports.run"], async () => {
          started = true;
          resolve();
          await running;
          return "done";
        })],
        transport: transport({
          claim: async () => started ? null : { id: "claim-3", job: "reports.run", payload: null },
        }),
        mapClaim,
      });
      worker = created;
      void created.start();
    });
    await startedPromise;
    if (!worker) throw new Error("Expected worker");
    const stopping = worker.stop();
    expect(worker.state).toBe("stopping");
    release();
    await stopping;
    expect(worker.state).toBe("stopped");
    await expect(worker.stop()).resolves.toBeUndefined();
  });

  test("does not start polling when stop intervenes during startup", async () => {
    let claims = 0;
    let destroyed = 0;
    const module: CompiledModule = {
      ...moduleWithJobs("reports", ["reports.run"]),
      createServices: () => ({ service: { onDestroy: () => { destroyed++; } } }),
      jobs: [{ className: "ReportsJob", name: "reports.run", serviceKey: "service", scope: "application" }],
    };
    const worker = createWorker({
      modules: [module],
      transport: transport({ claim: async () => { claims++; return null; } }),
    });
    const starting = worker.start();
    const stopping = worker.stop();
    await Promise.all([starting, stopping]);
    expect(worker.state).toBe("stopped");
    expect(claims).toBe(0);
    expect(destroyed).toBe(1);
  });
});
