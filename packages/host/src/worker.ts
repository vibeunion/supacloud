import { PendingWorkRegistry } from "@supacloud/app/pending-work";
import { executeBunNativeJob as executeJob } from "./bun-native.js";
import { isNonRetryableAspectProtocolError } from "./command-errors.js";
import type { CompiledJob, CompiledModule, JobExecutor } from "./runtime-core.js";
import type { ExecutionObserver } from "./execution.js";

export type WorkerState = "idle" | "starting" | "running" | "stopping" | "stopped";

/** The transport-specific claim is mapped to this small execution contract. */
export interface WorkerClaim {
  id: string;
  jobName: string;
  input: unknown;
  attempt?: number;
  requestContext?: unknown;
}

export interface WorkerReceiptContext {
  readonly jobId: string;
  readonly jobName: string;
  readonly attempt: number;
  readonly signal: AbortSignal;
}

export type WorkerAcknowledge<TClaim, TReceipt> = (
  claim: TClaim,
  output: unknown,
  context: WorkerReceiptContext,
) => TReceipt | Promise<TReceipt>;

export type WorkerFail<TClaim, TReceipt> = (
  claim: TClaim,
  error: unknown,
  context: WorkerReceiptContext,
) => TReceipt | Promise<TReceipt>;

/** Minimal queue message shape shared by the public SupaCloud queue client. */
export interface WorkerQueueMessage {
  id: string | number;
  payload: unknown;
}

export interface WorkerQueueReceiveOptions {
  visibilityTimeoutSec?: number;
  sleepSeconds?: number;
  sleep_seconds?: number;
}

export interface WorkerQueueFailureOptions {
  error?: string;
  deadLetter?: boolean;
}

export interface WorkerQueueReleaseOptions {
  sleepSeconds?: number;
  sleep_seconds?: number;
  delayMs?: number;
  error?: string;
}

/** Minimal AMQP 0-9-1 publish options used for delayed retry (`release()`). */
export interface RabbitMqPublishOptions {
  readonly persistent?: boolean;
  readonly contentType?: string;
  readonly expiration?: string;
  readonly headers?: Readonly<Record<string, unknown>>;
  readonly messageId?: string;
  readonly correlationId?: string;
  readonly timestamp?: number;
}

/** Minimal AMQP 0-9-1 channel shape; keeps RabbitMQ optional at package level. */
export interface RabbitMqChannel {
  prefetch(count: number): Promise<void> | void;
  consume(queue: string, onMessage: (message: RabbitMqMessage | null) => void, options?: { noAck?: boolean }):
    Promise<{ consumerTag: string }>;
  ack(message: RabbitMqMessage): void;
  nack(message: RabbitMqMessage, allUpTo?: boolean, requeue?: boolean): void;
  cancel(consumerTag: string): Promise<void> | void;
  publish?(
    exchange: string,
    routingKey: string,
    content: Uint8Array,
    options?: RabbitMqPublishOptions,
  ): boolean | Promise<boolean>;
}

export interface RabbitMqMessage {
  content: Uint8Array;
  fields: { deliveryTag: number; redelivered?: boolean };
  properties?: Readonly<Record<string, unknown>>;
}

export interface RabbitMqWorkerQueueMessage extends WorkerQueueMessage {
  readonly id: string;
  readonly payload: unknown;
  readonly read_ct: number;
  readonly readCount: number;
}

export interface RabbitMqReleaseSettlement {
  readonly outcome: "released" | "requeued";
  readonly messageId: string;
  readonly attempt: number;
  readonly delayMs: number;
}

export interface RabbitMqQueuePortOptions {
  queue: string;
  channel: RabbitMqChannel;
  prefetch?: number;
  receiveTimeoutMs?: number;
  /**
   * Optional AMQP exchange used for delayed retry (`release()`).
   * Defaults to `""` (default exchange) routed to `retryRoutingKey ?? "${queue}.retry"`
   * when `delayMs > 0`, or `queue` when `delayMs === 0`.
   */
  retryExchange?: string;
  /**
   * Optional routing key for delayed retry (`release()`).
   */
  retryRoutingKey?: string;
  /**
   * Governed worker settings exposed via `getSettings()` so `createGovernedQueueWorker`
   * runs identically across PGMQ and RabbitMQ without changing `@Job` application code.
   */
  settings?: QueueWorkerSettingsLike | (() => QueueWorkerSettingsLike | Promise<QueueWorkerSettingsLike>);
}

function extractRabbitMqAttempt(message: RabbitMqMessage): number {
  const props = message.properties;
  const headersRaw = props && typeof props === "object" ? props["headers"] : undefined;
  const headers = headersRaw && typeof headersRaw === "object" && !Array.isArray(headersRaw)
    ? (headersRaw as Readonly<Record<string, unknown>>)
    : undefined;
  if (headers) {
    const explicit = headers["x-supacloud-attempt"];
    if (typeof explicit === "number" && Number.isSafeInteger(explicit) && explicit >= 1) {
      return explicit;
    }
    if (typeof explicit === "string" && /^[1-9][0-9]*$/.test(explicit)) {
      const parsed = Number(explicit);
      if (Number.isSafeInteger(parsed) && parsed >= 1) return parsed;
    }
    const xDeath = headers["x-death"];
    if (Array.isArray(xDeath)) {
      let deaths = 0;
      for (const entry of xDeath) {
        if (entry && typeof entry === "object" && "count" in entry) {
          const count = (entry as { count?: unknown }).count;
          if (typeof count === "number" && Number.isSafeInteger(count) && count > 0) {
            deaths += count;
          }
        }
      }
      if (deaths > 0) return deaths + 1;
    }
  }
  return message.fields.redelivered === true ? 2 : 1;
}

function resolveRabbitMqReleaseDelayMs(options: WorkerQueueReleaseOptions | undefined): number {
  if (options?.delayMs !== undefined) {
    if (!Number.isSafeInteger(options.delayMs) || options.delayMs < 0 || options.delayMs > 86_400_000) {
      throw new TypeError("RabbitMQ release delayMs must be an integer between 0 and 86400000");
    }
    return options.delayMs;
  }
  const sec = options?.sleepSeconds ?? options?.sleep_seconds ?? 0;
  if (!Number.isSafeInteger(sec) || sec < 0 || sec > 86_400) {
    throw new TypeError("RabbitMQ release sleepSeconds must be an integer between 0 and 86400");
  }
  return sec * 1_000;
}

/**
 * Adapts an AMQP consumer to the governed pull/ack/fail/release/settings port
 * used by `createGovernedQueueWorker`. Supports delayed retry via AMQP TTL/DLX
 * `expiration` + `x-supacloud-attempt` header with atomic publish-before-ack.
 */
export function createRabbitMqQueuePort(
  options: RabbitMqQueuePortOptions,
): GovernedWorkerQueuePort<RabbitMqWorkerQueueMessage> & { close(): Promise<void> } {
  if (!options.channel || typeof options.channel.consume !== "function"
    || typeof options.channel.ack !== "function" || typeof options.channel.nack !== "function"
    || !/^[A-Za-z0-9_.:-]{1,255}$/.test(options.queue)) {
    throw new TypeError("RabbitMQ queue port options are invalid");
  }
  if (options.retryExchange !== undefined && (options.retryExchange.length > 255 || /[\u0000-\u001f\u007f]/.test(options.retryExchange))) {
    throw new TypeError("RabbitMQ retryExchange is invalid");
  }
  if (options.retryRoutingKey !== undefined && !/^[A-Za-z0-9_.:-]{1,255}$/.test(options.retryRoutingKey)) {
    throw new TypeError("RabbitMQ retryRoutingKey is invalid");
  }
  const prefetch = options.prefetch ?? 1;
  const timeoutMs = options.receiveTimeoutMs ?? 1000;
  if (!Number.isSafeInteger(prefetch) || prefetch < 1 || prefetch > 4096
    || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300_000) {
    throw new TypeError("RabbitMQ queue port limits are invalid");
  }
  const defaultSettings: QueueWorkerSettingsLike = Object.freeze({
    max_in_flight: prefetch,
    max_attempts: 3,
    default_visibility_timeout_sec: Math.max(1, Math.min(1800, Math.ceil(timeoutMs / 1000))),
  });
  const buffered: Array<{ message: RabbitMqMessage; value: RabbitMqWorkerQueueMessage }> = [];
  const pending: Array<(value: RabbitMqWorkerQueueMessage | null) => void> = [];
  const deliveries = new Map<string, RabbitMqMessage>();
  let consumer: { consumerTag: string } | undefined;
  let starting: Promise<void> | undefined;
  let closing: Promise<void> | undefined;
  let closed = false;
  const deliver = (message: RabbitMqMessage | null) => {
    if (message === null) return;
    if (closed) {
      options.channel.nack(message, false, true);
      return;
    }
    const id = String(message.fields.deliveryTag);
    let payload: unknown;
    try { payload = JSON.parse(new TextDecoder().decode(message.content)); }
    catch { options.channel.nack(message, false, false); return; }
    const attempt = extractRabbitMqAttempt(message);
    const value: RabbitMqWorkerQueueMessage = {
      id,
      payload,
      read_ct: attempt,
      readCount: attempt,
    };
    deliveries.set(id, message);
    const waiter = pending.shift();
    if (waiter) waiter(value);
    else buffered.push({ message, value });
  };
  const start = async () => {
    if (closed) throw new Error("RABBITMQ_QUEUE_CLOSED");
    if (!starting) {
      starting = Promise.resolve(options.channel.prefetch(prefetch))
        .then(() => options.channel.consume(options.queue, deliver, { noAck: false }))
        .then(value => {
          if (closed) {
            return Promise.resolve(options.channel.cancel(value.consumerTag)).then(() => undefined);
          }
          consumer = value;
        });
    }
    await starting;
    if (closed) throw new Error("RABBITMQ_QUEUE_CLOSED");
  };
  const receive = async (): Promise<RabbitMqWorkerQueueMessage | null> => {
    await start();
    const item = buffered.shift();
    if (item) return item.value;
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        const index = pending.indexOf(resolve);
        if (index >= 0) pending.splice(index, 1);
        resolve(null);
      }, timeoutMs);
      pending.push(value => { clearTimeout(timer); resolve(value); });
    });
  };
  return {
    receive,
    ack(messageId) {
      const key = String(messageId);
      const message = deliveries.get(key);
      if (!message) throw new Error("RABBITMQ_DELIVERY_UNKNOWN");
      deliveries.delete(key);
      options.channel.ack(message);
    },
    fail(messageId, failure) {
      const key = String(messageId);
      const message = deliveries.get(key);
      if (!message) throw new Error("RABBITMQ_DELIVERY_UNKNOWN");
      deliveries.delete(key);
      options.channel.nack(message, false, failure?.deadLetter !== true);
    },
    async release(messageId, releaseOptions): Promise<RabbitMqReleaseSettlement> {
      const key = String(messageId);
      const message = deliveries.get(key);
      if (!message) throw new Error("RABBITMQ_DELIVERY_UNKNOWN");
      const delayMs = resolveRabbitMqReleaseDelayMs(releaseOptions);
      const nextAttempt = extractRabbitMqAttempt(message) + 1;
      if (typeof options.channel.publish === "function") {
        const props = message.properties;
        const prevHeadersRaw = props && typeof props === "object" ? props["headers"] : undefined;
        const prevHeaders = prevHeadersRaw && typeof prevHeadersRaw === "object" && !Array.isArray(prevHeadersRaw)
          ? (prevHeadersRaw as Readonly<Record<string, unknown>>)
          : {};
        const headers: Record<string, unknown> = {
          ...prevHeaders,
          "x-supacloud-attempt": nextAttempt,
          "x-supacloud-delay-ms": delayMs,
          ...(releaseOptions?.error ? { "x-supacloud-last-error": releaseOptions.error.slice(0, 1024) } : {}),
        };
        const exchange = options.retryExchange ?? "";
        const routingKey = options.retryRoutingKey
          ?? (delayMs > 0 && exchange === "" ? `${options.queue}.retry` : options.queue);
        const accepted = await options.channel.publish(exchange, routingKey, message.content, {
          persistent: true,
          contentType: "application/json",
          headers,
          ...(delayMs > 0 ? { expiration: String(delayMs) } : {}),
        });
        if (accepted === false) {
          throw new Error("RABBITMQ_RETRY_PUBLISH_BACKPRESSURE");
        }
        deliveries.delete(key);
        options.channel.ack(message);
        return {
          outcome: "released",
          messageId: key,
          attempt: nextAttempt,
          delayMs,
        };
      }
      if (delayMs > 0) {
        throw new TypeError("RabbitMQ delayed release requires channel.publish support");
      }
      deliveries.delete(key);
      options.channel.nack(message, false, true);
      return {
        outcome: "requeued",
        messageId: key,
        attempt: nextAttempt,
        delayMs: 0,
      };
    },
    async getSettings(): Promise<QueueWorkerSettingsLike> {
      if (options.settings === undefined) return defaultSettings;
      const supplied = typeof options.settings === "function" ? await options.settings() : options.settings;
      if (!supplied || typeof supplied !== "object" || Array.isArray(supplied)) {
        throw new TypeError("RabbitMQ queue worker settings must be an object");
      }
      const merged: QueueWorkerSettingsLike = {
        ...defaultSettings,
        ...supplied,
      };
      createQueueWorkerGovernance(merged);
      return Object.freeze(merged);
    },
    async close() {
      if (closing) return closing;
      closed = true;
      for (const resolve of pending.splice(0)) resolve(null);
      const inFlight = starting;
      closing = (async () => {
        try { await inFlight; } catch { /* startup failure leaves no consumer to cancel */ }
        if (consumer) await options.channel.cancel(consumer.consumerTag);
        consumer = undefined;
        starting = undefined;
      })();
      return closing;
    },
  };
}

/** Structural port implemented by `client.queue(name)` without a package dependency. */
export interface WorkerQueuePort<
  TMessage extends WorkerQueueMessage = WorkerQueueMessage,
  TReceipt = unknown,
> {
  receive(options?: WorkerQueueReceiveOptions): Promise<TMessage | null>;
  ack(messageId: string | number): TReceipt | Promise<TReceipt>;
  fail(messageId: string | number, options?: WorkerQueueFailureOptions): TReceipt | Promise<TReceipt>;
}

export interface GovernedWorkerQueuePort<
  TMessage extends WorkerQueueMessage = WorkerQueueMessage,
  TReceipt = unknown,
> extends WorkerQueuePort<TMessage, TReceipt> {
  release(messageId: string | number, options?: WorkerQueueReleaseOptions): unknown;
  getSettings(): Promise<QueueWorkerSettingsLike> | QueueWorkerSettingsLike;
}

export interface QueueWorkerTransportOptions<
  TMessage extends WorkerQueueMessage,
  TClaim,
  TReceipt,
> {
  queue: WorkerQueuePort<TMessage, TReceipt>;
  decodeClaim: (message: TMessage) => TClaim;
  messageId: (claim: TClaim) => string | number;
  receive?: WorkerQueueReceiveOptions;
  retry?: QueueWorkerRetryPolicy | QueueWorkerRetryPolicySource;
  governance?: QueueWorkerGovernanceOptions;
}

export interface QueueWorkerGovernanceOptions {
  /** Process-local delivery pacing. This is consumer governance, not a distributed producer quota. */
  rateLimitPerMinute?: number;
}

export interface QueueWorkerGovernance {
  readonly retry: GovernedQueueWorkerRetryPolicy;
  readonly concurrency: number;
  readonly visibilityTimeoutSec?: number;
  readonly rateLimitPerMinute?: number;
}

export interface QueueWorkerSettingsLike {
  readonly max_attempts?: number;
  readonly max_in_flight?: number;
  readonly default_visibility_timeout_sec?: number;
  readonly rate_limit_per_minute?: number;
}

export interface QueueWorkerRetryPolicy {
  /** Total delivery attempts, including the first delivery. */
  maxAttempts?: number;
  /** Delay before a retry becomes visible again. Defaults to exponential backoff capped at five minutes. */
  delaySeconds?: number | ((attempt: number) => number);
  /** Terminal failures are archived/dead-lettered through the queue's fail operation. */
  deadLetter?: boolean;
}

export interface GovernedQueueWorkerRetryPolicy extends QueueWorkerRetryPolicy {
  readonly maxAttempts: number;
}

/** Settlement returned when the transport releases a claim for a later retry. */
export interface QueueWorkerRetrySettlement {
  readonly outcome: "retry";
  readonly messageId: string;
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly delaySeconds: number;
  readonly error: string;
}

export type QueueWorkerSettlement<TReceipt> = TReceipt | QueueWorkerRetrySettlement;

export function isQueueWorkerRetrySettlement(value: unknown): value is QueueWorkerRetrySettlement {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    && (value as { outcome?: unknown }).outcome === "retry";
}

export type QueueWorkerRetryPolicySource = () =>
  | QueueWorkerRetryPolicy
  | { max_attempts?: number; maxAttempts?: number }
  | Promise<QueueWorkerRetryPolicy | { max_attempts?: number; maxAttempts?: number }>;

type QueuePortWithRelease<TMessage extends WorkerQueueMessage, TReceipt> =
  WorkerQueuePort<TMessage, TReceipt> & {
    release?: (messageId: string | number, options?: WorkerQueueReleaseOptions) => unknown;
    getSettings?: () => Promise<QueueWorkerSettingsLike> | QueueWorkerSettingsLike;
  };

function governedInteger(value: unknown, min: number, max: number): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max
    ? value
    : undefined;
}

function strictGovernedInteger(value: unknown, min: number, max: number, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  const result = governedInteger(value, min, max);
  if (result === undefined) throw new TypeError(`Queue worker governance ${name} is invalid`);
  return result;
}

/** Converts SupaCloud queue settings into the process-local worker governance contract. */
export function createQueueWorkerGovernance(settings: QueueWorkerSettingsLike): QueueWorkerGovernance {
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
    throw new TypeError("Queue worker governance settings are invalid");
  }
  const maxAttempts = strictGovernedInteger(settings.max_attempts, 1, 100, 1, "max_attempts");
  const concurrency = strictGovernedInteger(settings.max_in_flight, 1, 1000, 1, "max_in_flight");
  const visibilityTimeoutSec = settings.default_visibility_timeout_sec === undefined
    ? undefined
    : strictGovernedInteger(settings.default_visibility_timeout_sec, 1, 1800, 1, "default_visibility_timeout_sec");
  const rateLimitPerMinute = settings.rate_limit_per_minute === undefined
    ? undefined
    : strictGovernedInteger(settings.rate_limit_per_minute, 1, 1_000_000, 1, "rate_limit_per_minute");
  return Object.freeze({
    retry: Object.freeze({ maxAttempts, deadLetter: true }),
    concurrency,
    ...(visibilityTimeoutSec === undefined ? {} : { visibilityTimeoutSec }),
    ...(rateLimitPerMinute === undefined ? {} : { rateLimitPerMinute }),
  });
}

function retryPolicyValue(value: unknown, key: "maxAttempts" | "max_attempts"): number | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value) || !(key in value)) return undefined;
  const number = (value as Record<string, unknown>)[key];
  return typeof number === "number" && Number.isSafeInteger(number) && number >= 1 && number <= 100
    ? number
    : undefined;
}

function retryDelaySeconds(policy: QueueWorkerRetryPolicy, attempt: number): number {
  const configured = typeof policy.delaySeconds === "function"
    ? policy.delaySeconds(attempt)
    : policy.delaySeconds;
  const fallback = Math.min(300, 2 ** Math.max(0, attempt - 1));
  const value = configured ?? fallback;
  if (!Number.isSafeInteger(value) || value < 0 || value > 86_400) {
    throw new TypeError("Queue worker retry delaySeconds is invalid");
  }
  return value;
}

function retryPolicySourceValue(value: unknown): QueueWorkerRetryPolicy {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Queue worker retry policy is invalid");
  }
  const source = value as QueueWorkerRetryPolicy & { max_attempts?: unknown };
  const hasCamel = Object.hasOwn(source, "maxAttempts");
  const hasSnake = Object.hasOwn(source, "max_attempts");
  const maxAttempts = retryPolicyValue(source, "maxAttempts") ?? retryPolicyValue(source, "max_attempts");
  if ((hasCamel || hasSnake) && maxAttempts === undefined) {
    throw new TypeError("Queue worker retry maxAttempts is invalid");
  }
  if (Object.hasOwn(source, "delaySeconds")) {
    const delay = source.delaySeconds;
    if (typeof delay === "number") retryDelaySeconds({ delaySeconds: delay }, 1);
    else if (typeof delay !== "function" && delay !== undefined) {
      throw new TypeError("Queue worker retry delaySeconds is invalid");
    }
  }
  if (Object.hasOwn(source, "deadLetter") && typeof source.deadLetter !== "boolean") {
    throw new TypeError("Queue worker retry deadLetter is invalid");
  }
  return Object.freeze({
    ...(maxAttempts === undefined ? {} : { maxAttempts }),
    ...(Object.hasOwn(source, "delaySeconds") ? { delaySeconds: source.delaySeconds } : {}),
    ...(Object.hasOwn(source, "deadLetter") ? { deadLetter: source.deadLetter } : {}),
  });
}

function workerFailureMessage(error: unknown): string {
  const message = error instanceof Error
    ? error.message
    : typeof error === "string" ? error : "Worker job failed";
  const normalized = message.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  return (normalized || "Worker job failed").slice(0, 4096);
}

function abortableDelay(milliseconds: number, signal: AbortSignal): Promise<void> {
  if (milliseconds <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      callback();
    };
    const onAbort = () => finish(() => reject(signal.reason ?? new DOMException("Aborted", "AbortError")));
    const timer = setTimeout(() => finish(resolve), milliseconds);
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
}

function createMinuteRateLimiter(
  rateLimitPerMinute: number | undefined,
): ((signal: AbortSignal) => Promise<void>) | undefined {
  if (rateLimitPerMinute === undefined) return undefined;
  if (!Number.isSafeInteger(rateLimitPerMinute) || rateLimitPerMinute < 1 || rateLimitPerMinute > 1_000_000) {
    throw new TypeError("Queue worker rateLimitPerMinute is invalid");
  }
  const intervalMs = 60_000 / rateLimitPerMinute;
  let chain: Promise<void> = Promise.resolve();
  let nextAt = 0;
  return (signal) => {
    const turn = chain.then(async () => {
      signal.throwIfAborted();
      const waitMs = Math.max(0, nextAt - performance.now());
      if (waitMs > 0) await abortableDelay(waitMs, signal);
      signal.throwIfAborted();
      nextAt = Math.max(performance.now(), nextAt) + intervalMs;
    });
    chain = turn.catch(() => undefined);
    return turn;
  };
}

/**
 * Adapts the existing SupaCloud queue client to the worker transport contract.
 * Acknowledgement and terminal failure retain the queue's platform receipt;
 * retry release is reported as explicit governance evidence instead.
 */
export function createQueueWorkerTransport<
  TMessage extends WorkerQueueMessage,
  TClaim,
  TReceipt,
>(options: QueueWorkerTransportOptions<TMessage, TClaim, TReceipt>):
  WorkerTransport<TClaim, TReceipt, QueueWorkerSettlement<TReceipt>> {
  if (!options.queue || typeof options.queue.receive !== "function"
    || typeof options.queue.ack !== "function" || typeof options.queue.fail !== "function"
    || typeof options.decodeClaim !== "function" || typeof options.messageId !== "function") {
    throw new TypeError("Queue worker transport requires queue, decodeClaim and messageId");
  }
  const receiveOptions = options.receive === undefined ? undefined : { ...options.receive };
  const queue = options.queue as QueuePortWithRelease<TMessage, TReceipt>;
  const messagesById = new Map<string, TMessage>();
  const throttle = createMinuteRateLimiter(options.governance?.rateLimitPerMinute);
  let policyPromise: Promise<GovernedQueueWorkerRetryPolicy> | undefined;
  const resolvePolicy = (): Promise<GovernedQueueWorkerRetryPolicy> => {
    policyPromise ??= (async () => {
      const supplied = typeof options.retry === "function" ? await options.retry() : options.retry;
      const fromSettings = supplied === undefined && typeof queue.getSettings === "function"
        ? await queue.getSettings()
        : undefined;
      const base = fromSettings === undefined ? {} : retryPolicySourceValue(fromSettings);
      const override = supplied === undefined ? {} : retryPolicySourceValue(supplied);
      const merged: QueueWorkerRetryPolicy = { ...base, ...override };
      return Object.freeze({
        ...merged,
        maxAttempts: merged.maxAttempts ?? 1,
      });
    })();
    return policyPromise;
  };
  const transport: WorkerTransport<TClaim, TReceipt, QueueWorkerSettlement<TReceipt>> = {
    claim: async (signal) => {
      signal.throwIfAborted();
      if (throttle) await throttle(signal);
      signal.throwIfAborted();
      const message = await options.queue.receive(receiveOptions);
      signal.throwIfAborted();
      if (message === null) return null;
      const claim = options.decodeClaim(message);
      messagesById.set(String(options.messageId(claim)), message);
      return claim;
    },
    ack: (claim) => {
      const id = options.messageId(claim);
      messagesById.delete(String(id));
      return options.queue.ack(id);
    },
    fail: async (claim, error) => {
      const id = options.messageId(claim);
      const sourceMessage = messagesById.get(String(id));
      messagesById.delete(String(id));
      const policy = await resolvePolicy();
      const rawAttempt = typeof claim === "object" && claim !== null && "attempt" in claim
        ? (claim as { attempt?: unknown }).attempt
        : sourceMessage && typeof sourceMessage === "object" && "read_ct" in sourceMessage
          ? (sourceMessage as { read_ct?: unknown }).read_ct
          : sourceMessage && typeof sourceMessage === "object" && "readCount" in sourceMessage
            ? (sourceMessage as { readCount?: unknown }).readCount
            : undefined;
      const attempt = typeof rawAttempt === "number" && Number.isSafeInteger(rawAttempt) && rawAttempt >= 1
        ? rawAttempt
        : 1;
      const failure = workerFailureMessage(error);
      const maxAttempts = policy.maxAttempts;
      if (attempt < maxAttempts && !isNonRetryableAspectProtocolError(error)) {
        if (typeof queue.release !== "function") {
          throw new TypeError("Queue worker retry requires queue release support");
        }
        const delaySeconds = retryDelaySeconds(policy, attempt);
        await queue.release(id, {
          sleepSeconds: delaySeconds,
          error: failure,
        });
        return {
          outcome: "retry",
          messageId: String(id),
          attempt,
          maxAttempts,
          delaySeconds,
          error: failure,
        } satisfies QueueWorkerRetrySettlement;
      }
      return options.queue.fail(id, {
        error: failure,
        deadLetter: policy.deadLetter ?? true,
      });
    },
  };
  return transport;
}

/**
 * Queue/task ownership stays in the host adapter. The worker never interprets
 * an acknowledgement receipt and therefore supports platform-specific receipt
 * types unchanged. Failure settlements may additionally describe a scheduled retry.
 */
export interface WorkerTransport<TClaim = WorkerClaim, TReceipt = unknown, TFailure = TReceipt> {
  claim(signal: AbortSignal): Promise<TClaim | null>;
  /** Preferred spelling. */
  ack?: WorkerAcknowledge<TClaim, TReceipt>;
  /** Compatibility spelling for adapters that use the full verb. */
  acknowledge?: WorkerAcknowledge<TClaim, TReceipt>;
  fail: WorkerFail<TClaim, TFailure>;
}

export interface WorkerRunResult<TReceipt, TFailure = TReceipt> {
  claimId: string;
  jobName: string;
  status: "acknowledged" | "failed";
  receipt: TReceipt | TFailure;
}

export interface WorkerOptions<TClaim = WorkerClaim, TReceipt = unknown, TFailure = TReceipt> {
  modules?: readonly CompiledModule[];
  deps?: Record<string, unknown>;
  transport: WorkerTransport<TClaim, TReceipt, TFailure>;
  /** Convert a platform claim into the framework's stable execution shape. */
  mapClaim?: (claim: TClaim) => WorkerClaim;
  /** Build a request-like context for the Job. */
  requestContext?: (
    claim: WorkerClaim,
    signal: AbortSignal,
  ) => unknown | Promise<unknown>;
  workerId?: string;
  concurrency?: number;
  pollIntervalMs?: number;
  /** Maximum drain observation; timeout keeps services owned until a later stop succeeds. */
  shutdownTimeoutMs?: number;
  executor?: JobExecutor;
  onExecution?: ExecutionObserver;
  onError?: (error: unknown) => void | Promise<void>;
  /** Optional application-service cleanup owned by the host/bootstrap. */
  destroyServices?: (
    services: Record<string, unknown>,
    imported: Record<string, Record<string, unknown>>,
  ) => void | Promise<void>;
}

export interface GovernedQueueWorkerOptions<
  TMessage extends WorkerQueueMessage,
  TClaim,
  TReceipt,
> extends Omit<WorkerOptions<TClaim, TReceipt, QueueWorkerSettlement<TReceipt>>, "transport" | "concurrency"> {
  queue: GovernedWorkerQueuePort<TMessage, TReceipt>;
  decodeClaim: (message: TMessage) => TClaim;
  messageId: (claim: TClaim) => string | number;
  receive?: WorkerQueueReceiveOptions;
  retry?: QueueWorkerRetryPolicy;
  /** Explicit escape hatch; defaults to the governed queue settings. */
  concurrency?: number;
}

export interface GovernedQueueWorker<TClaim, TReceipt> {
  readonly worker: SupaCloudWorker<TClaim, TReceipt, QueueWorkerSettlement<TReceipt>>;
  readonly transport: WorkerTransport<TClaim, TReceipt, QueueWorkerSettlement<TReceipt>>;
  readonly governance: QueueWorkerGovernance;
}

export class WorkerRegistrationError extends Error {
  readonly code:
    | "WORKER_DUPLICATE_JOB"
    | "WORKER_DUPLICATE_MODULE"
    | "WORKER_INVALID_JOB"
    | "WORKER_TRANSPORT_INVALID"
    | "WORKER_NOT_STARTED";

  constructor(
    code: WorkerRegistrationError["code"],
    message: string,
  ) {
    super(message);
    this.name = "WorkerRegistrationError";
    this.code = code;
  }
}

export type WorkerReceiptOperation = "ack" | "fail";

/** A platform settlement may have applied even when its response was lost. */
export class WorkerReceiptUnconfirmedError extends Error {
  readonly code = "WORKER_RECEIPT_UNCONFIRMED" as const;
  readonly mutationMayHaveApplied = true as const;

  constructor(
    readonly operation: WorkerReceiptOperation,
    readonly claimId: string,
  ) {
    super(`Worker ${operation} receipt could not be confirmed for claim "${claimId}"`);
    this.name = "WorkerReceiptUnconfirmedError";
  }
}

function safeWorkerId(value: string | undefined): string {
  const workerId = value ?? `worker-${crypto.randomUUID()}`;
  if (workerId.length === 0 || workerId.length > 256 || /[\u0000-\u001f\u007f]/.test(workerId)) {
    throw new TypeError("Worker workerId must be a safe non-empty string");
  }
  return workerId;
}

function safeDescriptorText(value: unknown, maxLength: number): value is string {
  return typeof value === "string"
    && value.trim().length > 0
    && value.length <= maxLength
    && !/[\u0000-\u001f\u007f]/.test(value);
}

function validJobScope(value: unknown): value is CompiledJob["scope"] {
  return value === "application" || value === "request" || value === "job";
}

function validJobMode(value: unknown): value is NonNullable<CompiledJob["mode"]> {
  return value === "task" || value === "workflow";
}

function validJobIdempotency(value: unknown): value is NonNullable<CompiledJob["idempotency"]> {
  return value === "required" || value === "none";
}

function validPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function safeClaim(claim: WorkerClaim): WorkerClaim {
  if (!claim || typeof claim !== "object") {
    throw new WorkerRegistrationError("WORKER_INVALID_JOB", "Worker claim is invalid");
  }
  if (typeof claim.id !== "string" || claim.id.length === 0 || claim.id.length > 512
    || /[\u0000-\u001f\u007f]/.test(claim.id)
    || typeof claim.jobName !== "string" || claim.jobName.length === 0
    || claim.jobName.length > 256 || /[\u0000-\u001f\u007f]/.test(claim.jobName)) {
    throw new WorkerRegistrationError("WORKER_INVALID_JOB", "Worker claim identity is invalid");
  }
  const attempt = claim.attempt ?? 1;
  if (!Number.isSafeInteger(attempt) || attempt < 1) {
    throw new WorkerRegistrationError("WORKER_INVALID_JOB", "Worker claim attempt is invalid");
  }
  return { ...claim, attempt };
}

function delay(milliseconds: number, signal: AbortSignal): Promise<void> {
  if (milliseconds <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      callback();
    };
    const onAbort = () => finish(() => reject(signal.reason ?? new DOMException("Aborted", "AbortError")));
    const timer = setTimeout(() => finish(resolve), milliseconds);
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
}

async function destroyServiceValues(services: Record<string, unknown>): Promise<void> {
  const errors: unknown[] = [];
  const seen = new Set<unknown>();
  for (const value of Object.values(services).reverse()) {
    if (seen.has(value) || !value || typeof value !== "object") continue;
    seen.add(value);
    const candidate = value as { onDestroy?: unknown; ngOnDestroy?: unknown };
    const hook = typeof candidate.onDestroy === "function"
      ? candidate.onDestroy
      : typeof candidate.ngOnDestroy === "function" ? candidate.ngOnDestroy : undefined;
    if (!hook) continue;
    try {
      await Reflect.apply(hook, value, []);
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length > 0) throw new AggregateError(errors, "Worker service destruction failed");
}

/**
 * Registers compiler-emitted Jobs and drives an existing claim/receipt
 * transport. It deliberately does not implement queue leasing, retries, or
 * DLQ policy; those are properties of the platform adapter.
 */
export class SupaCloudWorker<TClaim = WorkerClaim, TReceipt = unknown, TFailure = TReceipt> {
  private readonly registry = new Map<string, { module: CompiledModule; job: CompiledJob }>();
  private readonly modules: CompiledModule[] = [];
  private readonly moduleServices = new Map<string, Record<string, unknown>>();
  private readonly deps: Record<string, unknown>;
  private readonly transport: WorkerTransport<TClaim, TReceipt, TFailure>;
  private readonly mapClaim: (claim: TClaim) => WorkerClaim;
  private readonly requestContextFactory: NonNullable<WorkerOptions<TClaim, TReceipt, TFailure>["requestContext"]>;
  private readonly workerId: string;
  private readonly concurrency: number;
  private readonly pollIntervalMs: number;
  private readonly shutdownTimeoutMs: number;
  private work = new PendingWorkRegistry();
  get pendingWork(): PendingWorkRegistry { return this.work; }
  private readonly executor: JobExecutor | undefined;
  private readonly observer: ExecutionObserver | undefined;
  private readonly onError: ((error: unknown) => void | Promise<void>) | undefined;
  private readonly destroyServices: WorkerOptions<TClaim, TReceipt, TFailure>["destroyServices"] | undefined;
  private stateValue: WorkerState = "idle";
  private claimController: AbortController | undefined;
  private loopPromise: Promise<void> | undefined;
  private startPromise: Promise<void> | undefined;
  private stopPromise: Promise<void> | undefined;
  private stopRequested = false;
  private readonly inFlight = new Set<Promise<unknown>>();
  private services: Record<string, unknown> = {};
  private imported: Record<string, Record<string, unknown>> = {};

  constructor(options: WorkerOptions<TClaim, TReceipt, TFailure>) {
    if (!options.transport || typeof options.transport.claim !== "function"
      || typeof options.transport.fail !== "function"
      || (typeof options.transport.ack !== "function" && typeof options.transport.acknowledge !== "function")) {
      throw new WorkerRegistrationError("WORKER_TRANSPORT_INVALID", "Worker transport must provide claim, ack and fail");
    }
    this.transport = options.transport;
    this.deps = options.deps ?? {};
    this.workerId = safeWorkerId(options.workerId);
    this.mapClaim = options.mapClaim ?? ((claim) => claim as unknown as WorkerClaim);
    this.requestContextFactory = options.requestContext ?? ((claim, signal) => ({
      workerId: this.workerId,
      jobId: claim.id,
      jobName: claim.jobName,
      attempt: claim.attempt,
      signal,
    }));
    this.concurrency = this.capturePositiveInteger(options.concurrency, 1, 1000, "concurrency");
    this.pollIntervalMs = this.captureNonNegativeInteger(options.pollIntervalMs, 1000, 300_000, "pollIntervalMs");
    this.shutdownTimeoutMs = this.captureNonNegativeInteger(options.shutdownTimeoutMs, 5000, 2_147_483_647, "shutdownTimeoutMs");
    this.executor = options.executor;
    this.observer = options.onExecution;
    this.onError = options.onError;
    this.destroyServices = options.destroyServices;
    for (const module of options.modules ?? []) this.registerModule(module);
  }

  get state(): WorkerState {
    return this.stateValue;
  }

  get id(): string {
    return this.workerId;
  }

  get jobNames(): readonly string[] {
    return Object.freeze([...this.registry.keys()]);
  }

  get jobs(): readonly CompiledJob[] {
    return Object.freeze([...this.registry.values()].map((entry) => entry.job));
  }

  /** Register a compiled module before the worker starts. */
  registerModule(module: CompiledModule): void {
    if (this.stateValue !== "idle" && this.stateValue !== "stopped") {
      throw new WorkerRegistrationError("WORKER_INVALID_JOB", "Jobs cannot be registered while the worker is active");
    }
    if (!module || typeof module !== "object" || typeof module.name !== "string"
      || module.name.length === 0 || module.name.length > 256
      || /[\u0000-\u001f\u007f]/.test(module.name)
      || typeof module.createServices !== "function"
      || (module.jobs !== undefined && !Array.isArray(module.jobs))) {
      throw new WorkerRegistrationError("WORKER_INVALID_JOB", "A registered module is invalid");
    }
    if (this.modules.some((candidate) => candidate.name === module.name)) {
      throw new WorkerRegistrationError("WORKER_DUPLICATE_MODULE", `Module "${module.name}" is registered more than once`);
    }
    const jobs = module.jobs ?? [];
    const names = new Set<string>();
    for (const job of jobs) {
      if (!job || typeof job !== "object"
        || !safeDescriptorText(job.className, 256)
        || !safeDescriptorText(job.name, 256)
        || !safeDescriptorText(job.serviceKey, 256)
        || !validJobScope(job.scope)
        || (job.mode !== undefined && !validJobMode(job.mode))
        || (job.idempotency !== undefined && !validJobIdempotency(job.idempotency))
        || (job.timeoutSec !== undefined && !validPositiveInteger(job.timeoutSec))
        || (job.maxAttempts !== undefined && !validPositiveInteger(job.maxAttempts))) {
        throw new WorkerRegistrationError(
          "WORKER_INVALID_JOB",
          "A registered Job has invalid identity or execution metadata",
        );
      }
      if (this.registry.has(job.name) || names.has(job.name)) {
        throw new WorkerRegistrationError("WORKER_DUPLICATE_JOB", `Job "${job.name}" is registered more than once`);
      }
      names.add(job.name);
    }
    this.modules.push(module);
    for (const job of jobs) this.registry.set(job.name, { module, job });
  }

  /** Alias useful for hosts that register generated modules incrementally. */
  register(module: CompiledModule): void {
    this.registerModule(module);
  }

  async start(): Promise<void> {
    if (this.stateValue === "running") return;
    if (this.stateValue === "starting" && this.startPromise) return this.startPromise;
    if (this.stateValue === "stopping") await this.stop();

    this.stopRequested = false;
    if (this.work.closed) this.work = new PendingWorkRegistry();
    this.stateValue = "starting";
    const startPromise = this.work.run({ name: "worker.startup", kind: "startup" }, () => Promise.resolve().then(() => this.initialize())).then(async () => {
      if (this.stopRequested || this.stateValue !== "starting") {
        await this.releaseServices();
        return;
      }
      this.claimController = new AbortController();
      this.stateValue = "running";
      this.loopPromise = this.pollLoop(this.claimController.signal);
    }).catch(async (error: unknown) => {
      this.stateValue = "stopped";
      await this.releaseServices();
      throw error;
    });
    this.startPromise = startPromise;
    return startPromise;
  }

  async stop(): Promise<void> {
    if (this.stateValue === "idle" || this.stateValue === "stopped") return;
    if (this.stopPromise) return this.stopPromise;
    this.stopRequested = true;
    this.stateValue = "stopping";
    this.work.close();
    const startPromise = this.startPromise;
    this.stopPromise = Promise.resolve().then(async () => {
      this.claimController?.abort(new DOMException("Worker stopped", "AbortError"));
      this.work.dispose();
      await this.work.waitForIdle({ timeoutMs: this.shutdownTimeoutMs });
      await startPromise?.catch(() => undefined);
      await this.loopPromise?.catch((error: unknown) => this.reportError(error));
      await Promise.allSettled([...this.inFlight]);
      await this.releaseServices();
      this.stateValue = "stopped";
      this.claimController = undefined;
      this.loopPromise = undefined;
      this.startPromise = undefined;
      this.stopPromise = undefined;
    }).catch(error => { this.stopPromise = undefined; throw error; });
    return this.stopPromise;
  }

  /** Claim and process one item, primarily useful for deterministic hosts/tests. */
  async runOnce(): Promise<WorkerRunResult<TReceipt, TFailure> | null> {
    if (this.stateValue !== "running") {
      throw new WorkerRegistrationError("WORKER_NOT_STARTED", "Worker must be started before runOnce");
    }
    const controller = this.claimController;
    if (!controller) throw new WorkerRegistrationError("WORKER_NOT_STARTED", "Worker claim lifecycle is unavailable");
    controller.signal.throwIfAborted();
    return this.work.run({ name: "worker.claim", kind: "job" }, async signal => {
      const claim = await this.transport.claim(controller.signal);
      return claim === null ? null : this.executeClaim(claim, signal);
    });
  }

  /** Process a host-provided claim without performing another claim operation. */
  async processClaim(rawClaim: TClaim): Promise<WorkerRunResult<TReceipt, TFailure>> {
    return this.work.run({ name: "worker.job", kind: "job" }, signal => this.executeClaim(rawClaim, signal));
  }

  private async executeClaim(rawClaim: TClaim, signal: AbortSignal): Promise<WorkerRunResult<TReceipt, TFailure>> {
    const claim = safeClaim(this.mapClaim(rawClaim));
    const entry = this.registry.get(claim.jobName);
    const context: WorkerReceiptContext = Object.freeze({
      jobId: claim.id,
      jobName: claim.jobName,
      attempt: claim.attempt ?? 1,
      // Confirmation remains usable even when shutdown cancels the handler.
      signal: new AbortController().signal,
    });
    if (!entry) {
      const receipt = await this.failClaim(rawClaim, claim, new WorkerRegistrationError(
        "WORKER_INVALID_JOB", `Job "${claim.jobName}" is not registered`,
      ), context);
      return { claimId: claim.id, jobName: claim.jobName, status: "failed", receipt };
    }

    let output: unknown;
    try {
      if (this.stateValue !== "running" && this.stateValue !== "stopping") {
        throw new WorkerRegistrationError("WORKER_NOT_STARTED", "Worker is not active");
      }
      const requestContext = claim.requestContext ?? await this.requestContextFactory(claim, signal);
      const moduleServices = this.moduleServices.get(entry.module.name);
      if (!moduleServices) throw new WorkerRegistrationError("WORKER_NOT_STARTED", "Worker services are unavailable");
      output = await executeJob(
        entry.module,
        moduleServices,
        entry.job,
        claim.input,
        requestContext,
        this.imported,
        this.executor,
        this.observer,
      );
    } catch (error) {
      const receipt = await this.failClaim(rawClaim, claim, error, context);
      return { claimId: claim.id, jobName: claim.jobName, status: "failed", receipt };
    }

    const acknowledge = this.transport.ack ?? this.transport.acknowledge;
    if (!acknowledge) throw new WorkerRegistrationError("WORKER_TRANSPORT_INVALID", "Worker acknowledgement is unavailable");
    try {
      const receipt = await acknowledge(rawClaim, output, context);
      return { claimId: claim.id, jobName: claim.jobName, status: "acknowledged", receipt };
    } catch {
      throw new WorkerReceiptUnconfirmedError("ack", claim.id);
    }
  }

  private async failClaim(
    rawClaim: TClaim,
    claim: WorkerClaim,
    error: unknown,
    context: WorkerReceiptContext,
  ): Promise<TFailure> {
    try {
      return await this.transport.fail(rawClaim, error, context);
    } catch {
      throw new WorkerReceiptUnconfirmedError("fail", claim.id);
    }
  }

  private async initialize(): Promise<void> {
    this.services = {};
    this.imported = {};
    this.moduleServices.clear();
    for (const module of this.modules) {
      const services = module.createServices(this.deps, this.imported);
      this.moduleServices.set(module.name, services);
      this.services = { ...this.services, ...services };
      this.imported[module.name] = services;
    }
  }

  private async releaseServices(): Promise<void> {
    const services = this.services;
    const imported = this.imported;
    this.services = {};
    this.imported = {};
    this.moduleServices.clear();
    if (Object.keys(services).length === 0) return;
    try {
      if (this.destroyServices) await this.destroyServices(services, imported);
      else await destroyServiceValues(services);
    } catch (error) {
      await this.reportError(error);
    }
  }

  private async pollLoop(signal: AbortSignal): Promise<void> {
    while (!signal.aborted && this.stateValue === "running") {
      if (this.inFlight.size >= this.concurrency) {
        await Promise.race(this.inFlight).catch((error: unknown) => this.reportError(error));
        continue;
      }
      const complete = this.work.add({ name: "worker.claim", kind: "job" });
      let claim: TClaim | null;
      try {
        claim = await this.transport.claim(signal);
      } catch (error) {
        complete();
        if (signal.aborted) break;
        await this.reportError(error);
        await delay(this.pollIntervalMs, signal).catch(() => undefined);
        continue;
      }
      if (claim === null) {
        complete();
        await delay(this.pollIntervalMs, signal).catch(() => undefined);
        continue;
      }
      const execution = this.executeClaim(claim, this.work.signal)
        .catch((error: unknown) => this.reportError(error)).finally(complete);
      this.inFlight.add(execution);
      void execution.finally(() => this.inFlight.delete(execution));
    }
  }

  private async reportError(error: unknown): Promise<void> {
    try {
      await this.onError?.(error);
    } catch {
      // Error observers must not stop claim processing or shutdown.
    }
  }

  private capturePositiveInteger(value: number | undefined, fallback: number, max: number, name: string): number {
    const result = value ?? fallback;
    if (!Number.isSafeInteger(result) || result < 1 || result > max) throw new TypeError(`Worker ${name} is invalid`);
    return result;
  }

  private captureNonNegativeInteger(value: number | undefined, fallback: number, max: number, name: string): number {
    const result = value ?? fallback;
    if (!Number.isSafeInteger(result) || result < 0 || result > max) throw new TypeError(`Worker ${name} is invalid`);
    return result;
  }
}

export function createWorker<TClaim = WorkerClaim, TReceipt = unknown, TFailure = TReceipt>(
  options: WorkerOptions<TClaim, TReceipt, TFailure>,
): SupaCloudWorker<TClaim, TReceipt, TFailure> {
  return new SupaCloudWorker(options);
}

/**
 * Composes the documented SupaCloud queue worker path: management queue settings
 * become process-local retry, pacing and concurrency governance. This does not
 * start polling and is not a managed platform worker service.
 */
export async function createGovernedQueueWorker<
  TMessage extends WorkerQueueMessage,
  TClaim,
  TReceipt,
>(options: GovernedQueueWorkerOptions<TMessage, TClaim, TReceipt>):
  Promise<GovernedQueueWorker<TClaim, TReceipt>> {
  if (!options.queue || typeof options.queue.release !== "function" || typeof options.queue.getSettings !== "function") {
    throw new TypeError("Governed queue worker requires queue release and settings support");
  }
  const settings = await options.queue.getSettings();
  const governance = createQueueWorkerGovernance(settings);
  const retry = options.retry === undefined
    ? governance.retry
    : Object.freeze({ ...governance.retry, ...retryPolicySourceValue(options.retry) });
  const concurrency = options.concurrency ?? governance.concurrency;
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 1000) {
    throw new TypeError("Governed queue worker concurrency is invalid");
  }
  const transport = createQueueWorkerTransport<TMessage, TClaim, TReceipt>({
    queue: options.queue,
    decodeClaim: options.decodeClaim,
    messageId: options.messageId,
    receive: {
      ...(governance.visibilityTimeoutSec === undefined
        ? {}
        : { visibilityTimeoutSec: governance.visibilityTimeoutSec }),
      ...options.receive,
    },
    retry,
    ...(governance.rateLimitPerMinute === undefined
      ? {}
      : { governance: { rateLimitPerMinute: governance.rateLimitPerMinute } }),
  });
  const {
    queue: _queue,
    decodeClaim: _decodeClaim,
    messageId: _messageId,
    receive: _receive,
    retry: _retry,
    concurrency: _concurrency,
    ...workerOptions
  } = options;
  const worker = createWorker<TClaim, TReceipt, QueueWorkerSettlement<TReceipt>>({
    ...workerOptions,
    concurrency,
    transport,
  });
  return Object.freeze({ worker, transport, governance });
}
