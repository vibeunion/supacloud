import {
  evaluateNativePollInterval,
  type NativePollEvaluateResponse,
  type NativeSupervisorClientConfig,
} from "./native.js";
import { pgmqWakeupChannel } from "./wakeup.js";

export interface AdaptivePollingOptions {
  minIntervalMs?: number;
  maxIntervalMs?: number;
  idleBackoffFactor?: number;
  regionAffinityDeferMs?: number;
}

export type AdaptivePollInterval = (messageCount?: number) => number;

export interface NativeAdaptivePollerBinding {
  readonly projectRef: string;
  readonly queueName: string;
  readonly preferredRegion?: string;
  readonly workerRegion?: string;
}

export interface NativeAdaptivePollerOptions extends AdaptivePollingOptions {
  readonly fallbackOnError?: boolean;
}

export interface NativeAdaptivePoller {
  currentIntervalMs(): number;
  next(messageCount?: number): Promise<NativePollEvaluateResponse>;
}

/**
 * Returns a stateful interval policy for the patched pgflow poller. A busy
 * queue immediately returns to the minimum interval; empty polls back off
 * multiplicatively until the configured ceiling.
 */
export function adaptivePollInterval(options: AdaptivePollingOptions = {}): AdaptivePollInterval {
  const min = options.minIntervalMs ?? 25;
  const max = options.maxIntervalMs ?? 1000;
  const factor = options.idleBackoffFactor ?? 1.5;
  const defer = options.regionAffinityDeferMs ?? 300;
  if (
    !Number.isSafeInteger(min) ||
    !Number.isSafeInteger(max) ||
    !Number.isSafeInteger(defer) ||
    min < 1 ||
    max < min ||
    defer < 0 ||
    defer > 60_000 ||
    !Number.isFinite(factor) ||
    factor < 1 ||
    factor > 4
  ) {
    throw new Error("WORKER_POLLING_INVALID");
  }
  let current = min;
  return (messageCount) => {
    if (messageCount === undefined) return current;
    current =
      messageCount > 0 ? min : Math.min(max, Math.max(min, Math.ceil(current * factor)));
    return current;
  };
}

/**
 * Delegates adaptive poll-interval calculation and coalesced `pg_notify` + `PeerMeshNode`
 * regional wakeup draining to `supacloud-worker-supervisor` (`/v1/polling/evaluate`), with
 * optional fallback to the local deterministic interval state machine.
 */
export function createNativeAdaptivePoller(
  supervisor: NativeSupervisorClientConfig,
  binding: NativeAdaptivePollerBinding,
  options: NativeAdaptivePollerOptions = {},
): NativeAdaptivePoller {
  const minIntervalMs = options.minIntervalMs ?? 25;
  const maxIntervalMs = options.maxIntervalMs ?? 1000;
  const idleBackoffFactor = options.idleBackoffFactor ?? 1.5;
  const regionAffinityDeferMs = options.regionAffinityDeferMs;
  const localFallback = adaptivePollInterval({
    minIntervalMs,
    maxIntervalMs,
    idleBackoffFactor,
    ...(regionAffinityDeferMs !== undefined ? { regionAffinityDeferMs } : {}),
  });
  const wakeupChannel = pgmqWakeupChannel(binding.queueName);
  const normPref = binding.preferredRegion?.trim().toLowerCase() || undefined;
  const normWorker = binding.workerRegion?.trim().toLowerCase() || undefined;
  let latestIntervalMs = minIntervalMs;
  let localEmptyPolls = 0;

  return {
    currentIntervalMs(): number {
      return latestIntervalMs;
    },
    async next(messageCount?: number): Promise<NativePollEvaluateResponse> {
      try {
        const res = await evaluateNativePollInterval(supervisor, {
          projectRef: binding.projectRef,
          queueName: binding.queueName,
          policy: {
            minIntervalMs,
            maxIntervalMs,
            idleBackoffFactor,
            ...(regionAffinityDeferMs !== undefined ? { regionAffinityDeferMs } : {}),
          },
          ...(messageCount !== undefined ? { messageCount } : {}),
          ...(normPref !== undefined ? { preferredRegion: normPref } : {}),
          ...(normWorker !== undefined ? { workerRegion: normWorker } : {}),
        });
        latestIntervalMs = res.currentIntervalMs;
        localEmptyPolls = res.consecutiveEmptyPolls;
        return res;
      } catch (err) {
        if (!options.fallbackOnError) {
          throw err;
        }
        latestIntervalMs = localFallback(messageCount);
        if (messageCount !== undefined) {
          localEmptyPolls = messageCount > 0 ? 0 : localEmptyPolls + 1;
        }
        const deferFloor = regionAffinityDeferMs ?? 300;
        const shouldDefer =
          Boolean(normPref && normWorker && normPref !== "local" && normPref !== normWorker) &&
          deferFloor > 0 &&
          (messageCount ?? 0) === 0;
        const recommendedSleepMs = shouldDefer
          ? Math.max(latestIntervalMs, Math.min(maxIntervalMs, Math.max(minIntervalMs, deferFloor)))
          : latestIntervalMs;
        return {
          projectRef: binding.projectRef,
          queueName: binding.queueName,
          wakeupChannel,
          currentIntervalMs: latestIntervalMs,
          recommendedSleepMs,
          immediateRewake: false,
          coalescedWakeupsDrained: 0,
          consecutiveEmptyPolls: localEmptyPolls,
          lastWakeupJobKey: null,
          ...(normPref !== undefined ? { preferredRegion: normPref } : {}),
          ...(normWorker !== undefined ? { workerRegion: normWorker } : {}),
          ...(shouldDefer ? { regionAffinityDeferred: true } : {}),
        };
      }
    },
  };
}
