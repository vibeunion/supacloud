import { sql } from "../db";
import { logger } from "../utils/logger";
import { rustOpsdService } from "../services/rust-opsd.service";

const POLL_INTERVAL_MS = 30_000;
const RECOVERY_BATCH_SIZE = 16;
let timer: ReturnType<typeof setInterval> | null = null;
let recoveryRun: Promise<number> | null = null;

export interface FrontendReleaseRecoveryPort {
  platformSupported(): boolean;
  recoverBatch(leaseOwner: string, limit: number): Promise<number>;
  hasUnresolved(): Promise<boolean>;
}

const defaultPort: FrontendReleaseRecoveryPort = {
  platformSupported: () => process.platform === "linux" || process.platform === "darwin",
  recoverBatch: (leaseOwner, limit) =>
    rustOpsdService.frontendRelease.recoverAvailableBatch(leaseOwner, limit),
  async hasUnresolved(): Promise<boolean> {
    const rows = await sql`
      SELECT 1 FROM project_mutations
      WHERE operation = 'frontend.release.activate'
        AND status IN ('pending', 'running', 'failed_retryable', 'outcome_unknown')
      LIMIT 1
    `;
    return rows.length > 0;
  },
};

let activePort: FrontendReleaseRecoveryPort = defaultPort;

export function configureFrontendReleaseRecoveryPortForTests(
  port: Partial<FrontendReleaseRecoveryPort> | null,
): void {
  activePort = port ? { ...defaultPort, ...port } : defaultPort;
}

async function hasUnresolvedFrontendReleaseActivations(): Promise<boolean> {
  return activePort.hasUnresolved();
}

async function recoverAvailableBatch(): Promise<number> {
  return activePort.recoverBatch(
    `management-api:frontend-release-recovery:${process.pid}`,
    RECOVERY_BATCH_SIZE,
  );
}

function serializedRecoveryBatch(): Promise<number> {
  if (recoveryRun) return recoveryRun;
  const run = recoverAvailableBatch().finally(() => {
    if (recoveryRun === run) recoveryRun = null;
  });
  recoveryRun = run;
  return run;
}

async function recoverBackgroundBatch(): Promise<void> {
  try {
    await serializedRecoveryBatch();
  } catch (error: unknown) {
    logger.error("[frontend-release-recovery] recovery scan failed", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export async function recoverFrontendReleasesBeforeServe(): Promise<void> {
  if (!activePort.platformSupported()) return;
  while (await serializedRecoveryBatch() === RECOVERY_BATCH_SIZE) {
    // Drain every immediately recoverable activation before opening the listener.
  }
  if (await hasUnresolvedFrontendReleaseActivations()) {
    throw new Error("Frontend release activation remains unresolved after startup recovery");
  }
}

export function startFrontendReleaseRecoveryWorker(): void {
  if (timer || !activePort.platformSupported()) return;
  timer = setInterval(() => void recoverBackgroundBatch(), POLL_INTERVAL_MS);
}

export function stopFrontendReleaseRecoveryWorker(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
