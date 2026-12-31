import { createHash } from "node:crypto";
import { validateJobKey, validateQueueName } from "./job-policy.js";
import {
  resolveNativeWakeupChannel,
  signalNativeWakeup,
  type NativeSupervisorClientConfig,
  type NativeWakeupSignalResponse,
} from "./native.js";

export interface PgmqWakeupTransport {
  /** Use pg_notify parameters and safely quoted LISTEN identifiers. */
  notify(channel: string, payload: string): Promise<void>;
  /** Own connection cleanup, honor cancellation, and retain polling as a fallback. */
  wait(channel: string, signal: AbortSignal): Promise<void>;
}

export interface NativePgmqWakeupOptions {
  readonly projectRef: string;
  /** Optional default region tag (`ap-southeast-1`, `eu-central-1`, ...) for mesh wakeup affinity. */
  readonly preferredRegion?: string;
  /** When true (default), transport-level supervisor errors do not fail PG `pg_notify`. */
  readonly bestEffortSupervisor?: boolean;
}

/**
 * Computes a deterministic region-isolated PGMQ physical queue identifier for strict
 * data-residency workloads without altering upstream `pgmq.q_*` table schemas.
 * When `region` is unset or `'local'`, returns the validated `baseQueueName` unchanged.
 */
export function regionalPgmqQueueName(baseQueueName: string, region?: string | null): string {
  const base = validateQueueName(baseQueueName);
  const trimmed = region?.trim().toLowerCase() ?? "";
  if (!trimmed || trimmed === "local") {
    return base;
  }
  if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(trimmed)) {
    throw new Error("WORKER_REGION_INVALID");
  }
  const suffix = trimmed.replace(/-/g, "_");
  return validateQueueName(`${base}__r_${suffix}`);
}

export function pgmqWakeupChannel(queueName: string): string {
  // 63 ASCII bytes: bounded by PostgreSQL's default 63-byte identifier limit.
  // Always hash, so long-name hashes cannot collide with the short-name namespace.
  return `supacloud_pgmq_${createHash("sha256").update(validateQueueName(queueName)).digest("hex").slice(0, 48)}`;
}

export function createPgmqWakeup(transport: PgmqWakeupTransport, queueName: string) {
  if (!transport || typeof transport.notify !== "function" || typeof transport.wait !== "function") {
    throw new Error("WORKER_WAKEUP_TRANSPORT_INVALID");
  }
  const channel = pgmqWakeupChannel(queueName);
  const notify = transport.notify.bind(transport);
  const wait = transport.wait.bind(transport);
  return {
    channel,
    async signal(jobKey?: string): Promise<void> {
      await notify(channel, jobKey === undefined ? "" : validateJobKey(jobKey));
    },
    async wait(signal: AbortSignal): Promise<void> {
      signal.throwIfAborted();
      await wait(channel, signal);
      signal.throwIfAborted();
    },
  };
}

/**
 * Dual-path PGMQ wakeup coordinator: emits PostgreSQL `pg_notify` and simultaneously
 * registers coalesced immediate-rewake + same-region `PeerMeshNode` signals in `supacloud-worker-supervisor`.
 */
export function createNativePgmqWakeup(
  transport: PgmqWakeupTransport,
  queueName: string,
  supervisor: NativeSupervisorClientConfig,
  options: NativePgmqWakeupOptions,
) {
  const base = createPgmqWakeup(transport, queueName);
  const bestEffort = options.bestEffortSupervisor !== false;
  const defaultRegion = options.preferredRegion?.trim().toLowerCase() || undefined;

  return {
    channel: base.channel,
    async verifyChannel(): Promise<string> {
      const resolved = await resolveNativeWakeupChannel(supervisor, queueName);
      if (resolved.channel !== base.channel) {
        throw new Error("WORKER_WAKEUP_CHANNEL_MISMATCH");
      }
      return resolved.channel;
    },
    async signal(
      jobKey?: string,
      preferredRegion?: string,
    ): Promise<NativeWakeupSignalResponse | null> {
      const validatedKey = jobKey === undefined ? undefined : validateJobKey(jobKey);
      const effectiveRegion = preferredRegion?.trim().toLowerCase() || defaultRegion;
      await base.signal(validatedKey);
      try {
        return await signalNativeWakeup(supervisor, {
          projectRef: options.projectRef,
          queueName,
          ...(validatedKey !== undefined ? { jobKey: validatedKey } : {}),
          ...(effectiveRegion !== undefined ? { preferredRegion: effectiveRegion } : {}),
        });
      } catch (err) {
        if (!bestEffort) {
          throw err;
        }
        return null;
      }
    },
    wait: base.wait,
  };
}
