import { logger } from "../utils/logger";
import { normalizeProjectConfig } from "../utils/project-config";
import { normalizeScaleToZeroPolicy, ScalingService } from "../services/scaling.service";
import {
  evaluateScaleToZeroIdle,
  getProjectLastActivityMs,
  getScalingRuntimeLifecycle,
} from "../services/scale-to-zero-runtime";

const SWEEP_INTERVAL_MS = Number(process.env.SCALE_TO_ZERO_SWEEP_INTERVAL_MS || 60_000);
const INITIAL_DELAY_MS = Number(process.env.SCALE_TO_ZERO_INITIAL_DELAY_MS || 30_000);

let sweepTimer: Timer | null = null;
let initialTimer: Timer | null = null;
let sweepInFlight: Promise<{ checked: number; slept: number; skipped: number; errors: number }> | null = null;

async function performScaleToZeroSweep(): Promise<{
  checked: number;
  slept: number;
  skipped: number;
  errors: number;
}> {
  let checked = 0;
  let slept = 0;
  let skipped = 0;
  let errors = 0;

  try {
    const { sql } = await import("../db");
    const rows = await sql`
      SELECT ref, config
      FROM projects
      WHERE deleted_at IS NULL
        AND status = 'active'
        AND config->'scale_to_zero'->>'enabled' = 'true'
    ` as Array<{ ref: string; config: unknown }>;

    const lifecycle = getScalingRuntimeLifecycle();
    const nowMs = Date.now();

    for (const row of rows) {
      checked += 1;
      const ref = String(row.ref);
      try {
        const policy = normalizeScaleToZeroPolicy(normalizeProjectConfig(row.config));
        const activeDbQueries = await lifecycle.countActiveDbQueries(ref);
        const decision = evaluateScaleToZeroIdle({
          policy,
          lastMemoryActivityMs: getProjectLastActivityMs(ref),
          activeDbQueries,
          nowMs,
        });
        if (!decision.shouldSleep) {
          skipped += 1;
          continue;
        }
        await ScalingService.sleepProject(ref);
        slept += 1;
        logger.info(`[ScaleToZero] Slept idle project ${ref}`, {
          idleMs: decision.idleMs,
          timeoutMinutes: policy.idle_timeout_minutes,
        });
      } catch (error: unknown) {
        errors += 1;
        logger.warn(`[ScaleToZero] Failed idle transition for ${ref}`, {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  } catch (error: unknown) {
    errors += 1;
    logger.warn("[ScaleToZero] Sweep query failed", {
      error: error instanceof Error ? error.message : String(error),
    });
  }

  return { checked, slept, skipped, errors };
}

export function runScaleToZeroSweep() {
  if (sweepInFlight) return sweepInFlight;
  const run = performScaleToZeroSweep().finally(() => {
    if (sweepInFlight === run) sweepInFlight = null;
  });
  sweepInFlight = run;
  return run;
}

export function startScaleToZeroWorker(): void {
  if (sweepTimer) return;
  logger.info(`[ScaleToZero] Worker started (interval: ${SWEEP_INTERVAL_MS}ms)`);
  initialTimer = setTimeout(() => {
    initialTimer = null;
    void runScaleToZeroSweep();
  }, INITIAL_DELAY_MS);
  sweepTimer = setInterval(() => {
    void runScaleToZeroSweep();
  }, SWEEP_INTERVAL_MS);
}

export function stopScaleToZeroWorker(): void {
  if (initialTimer) {
    clearTimeout(initialTimer);
    initialTimer = null;
  }
  if (sweepTimer) {
    clearInterval(sweepTimer);
    sweepTimer = null;
    logger.info("[ScaleToZero] Worker stopped");
  }
}
