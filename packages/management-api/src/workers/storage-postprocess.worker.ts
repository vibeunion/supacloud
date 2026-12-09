import { storagePostprocessService } from "../services/storage-postprocess.service";
import { logger } from "../utils/logger";

const POLL_INTERVAL_MS = Math.max(
  1_000,
  Number.parseInt(process.env.STORAGE_POSTPROCESS_POLL_MS || "3000", 10) || 3_000,
);

let pollTimer: ReturnType<typeof setInterval> | null = null;
let isTicking = false;

async function tickStoragePostprocess(): Promise<void> {
  if (isTicking) return;
  isTicking = true;
  try {
    const jobs = await storagePostprocessService.claimNextJobs(4);
    if (jobs.length === 0) return;
    await Promise.allSettled(
      jobs.map((job) => storagePostprocessService.processJob(job)),
    );
  } catch (error: unknown) {
    logger.debug("[StoragePostprocessWorker] Poll tick suppressed error", {
      error: error instanceof Error ? error.message : String(error),
    });
  } finally {
    isTicking = false;
  }
}

export function startStoragePostprocessWorker(): void {
  if (pollTimer) return;
  pollTimer = setInterval(() => {
    void tickStoragePostprocess();
  }, POLL_INTERVAL_MS);
  if (typeof pollTimer.unref === "function") {
    pollTimer.unref();
  }
  logger.info(`[StoragePostprocessWorker] Started (poll=${POLL_INTERVAL_MS}ms)`);
}

export function stopStoragePostprocessWorker(): void {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
    logger.info("[StoragePostprocessWorker] Stopped");
  }
}
