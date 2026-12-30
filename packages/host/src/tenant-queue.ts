import type {
  GovernedWorkerQueuePort,
  QueueWorkerSettingsLike,
  WorkerQueueMessage,
  WorkerQueueReceiveOptions,
} from "./worker.js";

export interface TenantQueueBinding {
  /** Supplied by the trusted host, never taken from a message payload. */
  readonly tenantId: string;
  readonly queue: GovernedWorkerQueuePort;
  readonly maxInFlight: number;
  readonly weight?: number;
  readonly rateLimitPerMinute?: number;
  readonly burst?: number;
}

export interface TenantQueueOptions {
  readonly tenants: readonly TenantQueueBinding[];
  readonly maxInFlight: number;
  readonly settings?: Omit<QueueWorkerSettingsLike, "max_in_flight" | "rate_limit_per_minute">;
  /** Stable, unique zero-based slot in a fixed-size worker deployment. */
  readonly replica?: { readonly index: number; readonly count: number };
}

export interface TenantQueueMessage extends WorkerQueueMessage {
  readonly id: string;
  readonly tenantId: string;
  readonly rawId: string | number;
  readonly readCount?: number;
  readonly read_ct?: number;
}

function limit(value: number, max: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new TypeError(`Invalid tenant queue ${label}`);
  }
  return value;
}

/** Divide integer budgets without rounding every replica up to one permit. */
function share(total: number, count: number, index: number): number {
  return Math.floor(total / count) + Number(index < total % count);
}

/**
 * Multiplex independent tenant queues into one governed worker. A slot is reserved
 * before the first await, including concurrent claim calls. No cross-tenant prefetch.
 */
export function createFairTenantQueuePort(
  options: TenantQueueOptions,
): GovernedWorkerQueuePort<TenantQueueMessage> {
  const global = limit(options.maxInFlight, 1000, "maxInFlight");
  const { count, index } = options.replica ?? { count: 1, index: 0 };
  limit(count, global, "replica count");
  limit(index + 1, count, "replica index");
  const capacity = share(global, count, index);
  const seen = new Set<string>();
  const lanes = options.tenants.flatMap((tenant) => {
    const { tenantId, queue, rateLimitPerMinute: rate } = tenant;
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(tenantId) || seen.has(tenantId)) {
      throw new TypeError("Invalid or duplicate tenant queue binding");
    }
    seen.add(tenantId);
    const max = limit(tenant.maxInFlight, global, "maxInFlight");
    const weight = limit(tenant.weight ?? 1, 100, "weight");
    if (rate !== undefined) limit(rate, 1_000_000, "rateLimitPerMinute");
    const burst = limit(tenant.burst ?? max, 1_000_000, "burst");
    // Rotate ownership for small quotas so all single-slot tenants don't land on replica 0.
    let offset = 0;
    for (const c of tenantId) offset = (offset * 31 + c.charCodeAt(0)) % count;
    const slot = (index + offset) % count;
    const owners = Math.min(count, max, rate === undefined ? max : burst);
    if (slot >= owners) return [];
    const ceiling = share(burst, owners, slot);
    return [{
      tenantId, queue, weight, max: share(max, owners, slot), busy: 0,
      refill: (rate ?? 0) / owners / 60_000,
      ceiling, tokens: ceiling, updatedAt: performance.now(),
    }];
  });
  if (!seen.size) throw new TypeError("Tenant queue requires at least one binding");
  const leases = new Map<string, { lane: typeof lanes[number]; rawId: string | number }>();
  let busy = 0;
  let cursor = 0;
  let turns = 0;
  let sequence = 0;

  const settle = async (
    id: string | number,
    operation: (queue: GovernedWorkerQueuePort, rawId: string | number) => unknown,
  ) => {
    const lease = leases.get(String(id));
    if (!lease) throw new Error("TENANT_QUEUE_UNKNOWN_LEASE");
    leases.delete(String(id));
    try {
      return await operation(lease.lane.queue, lease.rawId);
    } finally {
      lease.lane.busy--;
      busy--;
    }
  };

  return {
    getSettings: () => ({ ...options.settings, max_in_flight: capacity }),
    async receive(receive?: WorkerQueueReceiveOptions) {
      let failure: unknown;
      for (let checked = 0; checked < lanes.length && busy < capacity; checked++) {
        const lane = lanes[cursor]!;
        const advance = () => {
          turns = 0;
          cursor = (cursor + 1) % lanes.length;
        };
        if (lane.refill) {
          const now = performance.now();
          lane.tokens = Math.min(lane.ceiling, lane.tokens + (now - lane.updatedAt) * lane.refill);
          lane.updatedAt = now;
        }
        if (lane.busy >= lane.max || (lane.refill && lane.tokens < 1)) {
          advance();
          continue;
        }
        if (++turns === lane.weight) advance();
        busy++;
        lane.busy++;
        if (lane.refill) lane.tokens--;
        let claimed = false;
        try {
          const message = await lane.queue.receive({ ...receive, maxPrefetch: 1 });
          if (message !== null) {
            const id = `${lane.tenantId}:${++sequence}:${message.id}`;
            leases.set(id, { lane, rawId: message.id });
            claimed = true;
            return { ...message, tenantId: lane.tenantId, id, rawId: message.id };
          }
        } catch (error) {
          failure = error;
        } finally {
          if (!claimed) {
            busy--;
            lane.busy--;
            if (lane.refill) lane.tokens = Math.min(lane.ceiling, lane.tokens + 1);
            if (lanes[cursor] === lane) advance();
          }
        }
      }
      if (failure !== undefined) throw failure;
      return null;
    },
    ack: (id) => settle(id, (queue, rawId) => queue.ack(rawId)),
    fail: (id, error) => settle(id, (queue, rawId) => queue.fail(rawId, error)),
    release: (id, retry) => settle(id, (queue, rawId) => queue.release(rawId, retry)),
  };
}
