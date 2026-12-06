import { Elysia } from "elysia";

export interface HealthIndicatorLike {
  readonly id: string;
  readonly kind: string;
  readonly resourceName: string;
  readonly critical: boolean;
  readonly timeoutMs: number;
}

export interface HealthCheckGraphLike {
  readonly livePath?: string;
  readonly readyPath?: string;
  readonly indicators: readonly HealthIndicatorLike[];
}

export type HealthProbeFn = () => boolean | string | undefined | void | Promise<boolean | string | undefined | void>;

export type HealthIndicatorCheckStatus = "up" | "down" | "timeout" | "unbound";

export interface HealthIndicatorCheckResult {
  readonly id: string;
  readonly kind: string;
  readonly resourceName: string;
  readonly critical: boolean;
  readonly status: HealthIndicatorCheckStatus;
  readonly durationMs: number;
  readonly detail?: string;
}

export interface HealthProbePluginOptions {
  readonly graph: HealthCheckGraphLike;
  readonly probes: Readonly<Record<string, HealthProbeFn>>;
  readonly livePath?: string;
  readonly readyPath?: string;
  readonly startedAtMs?: number;
  readonly isDraining?: () => boolean;
}

async function runSingleProbe(
  indicator: HealthIndicatorLike,
  probe: HealthProbeFn | undefined,
): Promise<HealthIndicatorCheckResult> {
  if (!probe) {
    return {
      id: indicator.id,
      kind: indicator.kind,
      resourceName: indicator.resourceName,
      critical: indicator.critical,
      status: "unbound",
      durationMs: 0,
      detail: `No health probe registered for "${indicator.id}"`,
    };
  }

  const startedAt = performance.now();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<"__PROBE_TIMEOUT__">((resolve) => {
    timer = setTimeout(() => resolve("__PROBE_TIMEOUT__"), Math.max(1, indicator.timeoutMs));
  });

  try {
    const outcome = await Promise.race([Promise.resolve().then(() => probe()), timeoutPromise]);
    const durationMs = Math.round((performance.now() - startedAt) * 100) / 100;
    if (outcome === "__PROBE_TIMEOUT__") {
      return {
        id: indicator.id,
        kind: indicator.kind,
        resourceName: indicator.resourceName,
        critical: indicator.critical,
        status: "timeout",
        durationMs,
        detail: `Probe timed out after ${indicator.timeoutMs}ms`,
      };
    }
    if (outcome === false) {
      return {
        id: indicator.id,
        kind: indicator.kind,
        resourceName: indicator.resourceName,
        critical: indicator.critical,
        status: "down",
        durationMs,
        detail: "Probe returned false",
      };
    }
    return {
      id: indicator.id,
      kind: indicator.kind,
      resourceName: indicator.resourceName,
      critical: indicator.critical,
      status: "up",
      durationMs,
      ...(typeof outcome === "string" && outcome ? { detail: outcome } : {}),
    };
  } catch (err) {
    const durationMs = Math.round((performance.now() - startedAt) * 100) / 100;
    return {
      id: indicator.id,
      kind: indicator.kind,
      resourceName: indicator.resourceName,
      critical: indicator.critical,
      status: "down",
      durationMs,
      detail: err instanceof Error ? err.message : String(err),
    };
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

/**
 * Registers Terminus-style `/health/live` (zero-I/O liveness) and `/health/ready`
 * (parallel bounded-timeout dependency probes) driven by the compile-time
 * `HealthCheckGraph`.
 */
export function createHealthProbePlugin(options: HealthProbePluginOptions) {
  const livePath = options.livePath ?? options.graph.livePath ?? "/health/live";
  const readyPath = options.readyPath ?? options.graph.readyPath ?? "/health/ready";
  const startedAtMs = options.startedAtMs ?? Date.now();

  return new Elysia({ name: "supacloud-health-probes" })
    .get(livePath, () => ({
      status: "ok" as const,
      uptimeSec: Math.max(0, Math.floor((Date.now() - startedAtMs) / 1000)),
    }))
    .get(readyPath, async ({ set }) => {
      if (options.isDraining?.()) {
        set.status = 503;
        return {
          status: "draining" as const,
          checks: [] as HealthIndicatorCheckResult[],
        };
      }

      const checks = await Promise.all(
        options.graph.indicators.map((indicator) => runSingleProbe(indicator, options.probes[indicator.id])),
      );

      const criticalDown = checks.some((c) => c.critical && c.status !== "up");
      const anyDown = checks.some((c) => c.status !== "up");
      const summaryStatus = criticalDown ? "unhealthy" : anyDown ? "degraded" : "ok";

      if (criticalDown) {
        set.status = 503;
      }

      return {
        status: summaryStatus,
        checks,
      };
    });
}
