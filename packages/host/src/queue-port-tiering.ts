import type {
  GovernedWorkerQueuePort,
  QueueWorkerSettingsLike,
  WorkerQueueFailureOptions,
  WorkerQueueMessage,
  WorkerQueueReceiveOptions,
  WorkerQueueReleaseOptions,
} from "./worker.js";

export type QueueDriverKind = "pgmq" | "rabbitmq";

/**
 * Resolves the active queue backend driver from environment variables
 * (`SUPACLOUD_QUEUE_DRIVER` by default), defaulting to `"pgmq"` when unset.
 */
export function resolveQueueDriverFromEnv(
  env?: Readonly<Record<string, string | undefined>>,
  envKey = "SUPACLOUD_QUEUE_DRIVER",
): QueueDriverKind {
  const source = env ?? (typeof process === "undefined" ? {} : process.env);
  const raw = source[envKey]?.trim().toLowerCase();
  if (!raw || raw === "pgmq" || raw === "postgres" || raw === "postgresql") {
    return "pgmq";
  }
  if (raw === "rabbitmq" || raw === "amqp") {
    return "rabbitmq";
  }
  throw new TypeError(
    `Invalid ${envKey} value "${source[envKey]}": expected "pgmq" or "rabbitmq"`,
  );
}

export interface TieredWorkerQueueMessage extends WorkerQueueMessage {
  readonly id: string;
  readonly rawId: string | number;
  readonly driver: QueueDriverKind;
  readonly payload: unknown;
  readonly read_ct?: number;
  readonly readCount?: number;
}

export interface TieredPublishableQueuePort<
  TMessage extends WorkerQueueMessage = WorkerQueueMessage,
  TReceipt = unknown,
> extends GovernedWorkerQueuePort<TMessage, TReceipt> {
  send?(payload: unknown, delaySec?: number): Promise<unknown>;
  close?(): Promise<void> | void;
}

export type TieredQueuePortSource<
  TMessage extends WorkerQueueMessage = WorkerQueueMessage,
  TReceipt = unknown,
> =
  | TieredPublishableQueuePort<TMessage, TReceipt>
  | (() =>
      | TieredPublishableQueuePort<TMessage, TReceipt>
      | Promise<TieredPublishableQueuePort<TMessage, TReceipt>>);

export interface TieredQueuePortOptions {
  /**
   * Active driver selector (`"pgmq"` or `"rabbitmq"`). Accepts a static string
   * or a dynamic getter function for live control-plane / feature-flag cutover
   * without restarting `@Job` workers. Defaults to `resolveQueueDriverFromEnv()`.
   */
  readonly driver?: QueueDriverKind | (() => QueueDriverKind | Promise<QueueDriverKind>);
  /** PostgreSQL PGMQ governed queue port (or lazy factory). */
  readonly pgmq?: TieredQueuePortSource;
  /** RabbitMQ governed queue port (or lazy factory). */
  readonly rabbitmq?: TieredQueuePortSource;
  /**
   * When `true` (the default) and the active driver switches from `"pgmq"` to
   * `"rabbitmq"`, `receive()` continues draining any residual `"pgmq"` backlog
   * whenever `"rabbitmq"` has no immediate message, backing off for
   * `fallbackDrainIdleCheckMs` once `"pgmq"` observes an empty queue.
   */
  readonly drainFallbackOnCutover?: boolean;
  /**
   * Cooldown in milliseconds before re-probing `"pgmq"` after an empty drain read
   * while `"rabbitmq"` is active. Defaults to `5000` ms (`0..300000`).
   */
  readonly fallbackDrainIdleCheckMs?: number;
}

export interface TieredQueuePort
  extends GovernedWorkerQueuePort<TieredWorkerQueueMessage, unknown> {
  /** Resolves the currently active primary driver (`"pgmq"` or `"rabbitmq"`). */
  activeDriver(): Promise<QueueDriverKind>;
  /**
   * Publishes a message to the currently active primary driver (`"pgmq"` or `"rabbitmq"`),
   * enabling zero-code-change producer cutover alongside `@Job` consumers.
   */
  send(payload: unknown, delaySec?: number): Promise<unknown>;
  /** Closes any initialized underlying queue ports. */
  close(): Promise<void>;
}

interface InFlightRouteEntry {
  readonly driver: QueueDriverKind;
  readonly rawId: string | number;
}

function extractAttemptFromRawMessage(message: WorkerQueueMessage): number | undefined {
  const rec = message as unknown as Readonly<Record<string, unknown>>;
  const raw = rec["read_ct"] ?? rec["readCount"];
  return typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 1
    ? raw
    : undefined;
}

function parsePrefixedMessageId(
  compositeId: string | number,
): InFlightRouteEntry | undefined {
  if (typeof compositeId !== "string") return undefined;
  if (compositeId.startsWith("pgmq:")) {
    const raw = compositeId.slice("pgmq:".length);
    return raw.length > 0 ? { driver: "pgmq", rawId: raw } : undefined;
  }
  if (compositeId.startsWith("rabbitmq:")) {
    const raw = compositeId.slice("rabbitmq:".length);
    return raw.length > 0 ? { driver: "rabbitmq", rawId: raw } : undefined;
  }
  return undefined;
}

/**
 * Wraps `"pgmq"` and `"rabbitmq"` governed queue ports behind a single
 * `GovernedWorkerQueuePort` so compiled `@Job` modules and `createGovernedQueueWorker`
 * switch smoothly between PostgreSQL PGMQ and RabbitMQ via config/env with zero
 * business code changes and collision-free in-flight backlog draining.
 */
export function createTieredQueuePort(options: TieredQueuePortOptions): TieredQueuePort {
  if (!options || typeof options !== "object" || (!options.pgmq && !options.rabbitmq)) {
    throw new TypeError("createTieredQueuePort requires at least one of pgmq or rabbitmq");
  }
  const idleCheckMs = options.fallbackDrainIdleCheckMs ?? 5_000;
  if (!Number.isSafeInteger(idleCheckMs) || idleCheckMs < 0 || idleCheckMs > 300_000) {
    throw new TypeError("TieredQueuePort fallbackDrainIdleCheckMs must be between 0 and 300000");
  }
  const drainFallback = options.drainFallbackOnCutover ?? true;
  const inFlight = new Map<string, InFlightRouteEntry>();

  let pgmqPromise: Promise<TieredPublishableQueuePort> | undefined;
  let rabbitPromise: Promise<TieredPublishableQueuePort> | undefined;
  let nextFallbackProbeAt = 0;

  const resolveDriver = async (): Promise<QueueDriverKind> => {
    const raw = typeof options.driver === "function"
      ? await options.driver()
      : options.driver ?? resolveQueueDriverFromEnv();
    if (raw !== "pgmq" && raw !== "rabbitmq") {
      throw new TypeError(`Invalid queue driver "${String(raw)}": expected "pgmq" or "rabbitmq"`);
    }
    return raw;
  };

  const getPort = async (driver: QueueDriverKind): Promise<TieredPublishableQueuePort> => {
    if (driver === "pgmq") {
      if (!options.pgmq) {
        throw new Error("TIERED_QUEUE_PGMQ_UNCONFIGURED: active driver is pgmq but pgmq port was not provided");
      }
      pgmqPromise ??= Promise.resolve(
        typeof options.pgmq === "function" ? options.pgmq() : options.pgmq,
      );
      return pgmqPromise;
    }
    if (!options.rabbitmq) {
      throw new Error("TIERED_QUEUE_RABBITMQ_UNCONFIGURED: active driver is rabbitmq but rabbitmq port was not provided");
    }
    rabbitPromise ??= Promise.resolve(
      typeof options.rabbitmq === "function" ? options.rabbitmq() : options.rabbitmq,
    );
    return rabbitPromise;
  };

  const wrapLeasedMessage = (
    driver: QueueDriverKind,
    raw: WorkerQueueMessage,
  ): TieredWorkerQueueMessage => {
    const compositeId = `${driver}:${String(raw.id)}`;
    inFlight.set(compositeId, { driver, rawId: raw.id });
    const attempt = extractAttemptFromRawMessage(raw);
    return {
      id: compositeId,
      rawId: raw.id,
      driver,
      payload: raw.payload,
      ...(attempt !== undefined ? { read_ct: attempt, readCount: attempt } : {}),
    };
  };

  const resolveSettlementTarget = async (
    messageId: string | number,
  ): Promise<{ port: TieredPublishableQueuePort; rawId: string | number; key: string }> => {
    const key = String(messageId);
    const tracked = inFlight.get(key) ?? parsePrefixedMessageId(messageId);
    if (tracked) {
      const port = await getPort(tracked.driver);
      return { port, rawId: tracked.rawId, key };
    }
    const primary = await resolveDriver();
    const port = await getPort(primary);
    return { port, rawId: messageId, key };
  };

  return {
    activeDriver: resolveDriver,
    async send(payload: unknown, delaySec?: number): Promise<unknown> {
      const driver = await resolveDriver();
      const port = await getPort(driver);
      if (typeof port.send !== "function") {
        throw new TypeError(`Configured "${driver}" queue port does not implement send()`);
      }
      return port.send(payload, delaySec);
    },
    async receive(receiveOptions?: WorkerQueueReceiveOptions): Promise<TieredWorkerQueueMessage | null> {
      const primaryDriver = await resolveDriver();
      const primaryPort = await getPort(primaryDriver);
      const primaryMsg = await primaryPort.receive(receiveOptions);
      if (primaryMsg !== null) {
        return wrapLeasedMessage(primaryDriver, primaryMsg);
      }

      const fallbackDriver: QueueDriverKind = primaryDriver === "rabbitmq" ? "pgmq" : "rabbitmq";
      const hasFallback = fallbackDriver === "pgmq" ? Boolean(options.pgmq) : Boolean(options.rabbitmq);
      if (!drainFallback || !hasFallback) {
        return null;
      }
      // Only probe fallback if it was already initialized OR primary switched to rabbitmq with pgmq configured
      if (fallbackDriver === "rabbitmq" && !rabbitPromise) {
        return null;
      }
      const now = performance.now();
      if (now < nextFallbackProbeAt) {
        return null;
      }
      const fallbackPort = await getPort(fallbackDriver);
      const drainedMsg = await fallbackPort.receive(receiveOptions);
      if (drainedMsg !== null) {
        nextFallbackProbeAt = 0;
        return wrapLeasedMessage(fallbackDriver, drainedMsg);
      }
      nextFallbackProbeAt = performance.now() + idleCheckMs;
      return null;
    },
    async ack(messageId: string | number): Promise<unknown> {
      const { port, rawId, key } = await resolveSettlementTarget(messageId);
      inFlight.delete(key);
      return port.ack(rawId);
    },
    async fail(messageId: string | number, failureOptions?: WorkerQueueFailureOptions): Promise<unknown> {
      const { port, rawId, key } = await resolveSettlementTarget(messageId);
      inFlight.delete(key);
      return port.fail(rawId, failureOptions);
    },
    async release(messageId: string | number, releaseOptions?: WorkerQueueReleaseOptions): Promise<unknown> {
      const { port, rawId, key } = await resolveSettlementTarget(messageId);
      inFlight.delete(key);
      return port.release(rawId, releaseOptions);
    },
    async getSettings(): Promise<QueueWorkerSettingsLike> {
      const driver = await resolveDriver();
      const port = await getPort(driver);
      return port.getSettings();
    },
    async close(): Promise<void> {
      const ports: TieredPublishableQueuePort[] = [];
      if (pgmqPromise) {
        try { ports.push(await pgmqPromise); } catch { /* ignore failed lazy init */ }
      }
      if (rabbitPromise) {
        try { ports.push(await rabbitPromise); } catch { /* ignore failed lazy init */ }
      }
      await Promise.all(
        ports.map((p) => (typeof p.close === "function" ? Promise.resolve(p.close()) : Promise.resolve())),
      );
    },
  };
}
