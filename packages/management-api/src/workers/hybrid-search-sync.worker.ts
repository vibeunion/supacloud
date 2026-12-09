import { sql } from "../db";
import { hybridSearchService } from "../services/hybrid-search.service";
import { logger } from "../utils/logger";

const POLL_INTERVAL_MS = Math.max(
  1_000,
  Number.parseInt(process.env.HYBRID_SEARCH_SYNC_POLL_MS || "5000", 10) || 5_000,
);

let pollTimer: ReturnType<typeof setInterval> | null = null;
let isTicking = false;

async function tickHybridSearchSync(): Promise<void> {
  if (isTicking) return;
  isTicking = true;
  try {
    const projects = await sql`
      SELECT ref
      FROM projects
      WHERE status != 'deleted'
        AND COALESCE((config->>'hybrid_search_enabled')::boolean, FALSE) = TRUE
      LIMIT 50
    ` as Array<{ ref: string }>;

    if (projects.length === 0) return;
    await Promise.allSettled(
      projects.map((p) => hybridSearchService.syncBatchForProject(p.ref, { batchSize: 16 })),
    );
  } catch (error: unknown) {
    logger.debug("[HybridSearchSyncWorker] Poll tick suppressed error", {
      error: error instanceof Error ? error.message : String(error),
    });
  } finally {
    isTicking = false;
  }
}

export function startHybridSearchSyncWorker(): void {
  if (pollTimer) return;
  pollTimer = setInterval(() => {
    void tickHybridSearchSync();
  }, POLL_INTERVAL_MS);
  if (typeof pollTimer.unref === "function") {
    pollTimer.unref();
  }
  logger.info(`[HybridSearchSyncWorker] Started (poll=${POLL_INTERVAL_MS}ms)`);
}

export function stopHybridSearchSyncWorker(): void {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
    logger.info("[HybridSearchSyncWorker] Stopped");
  }
}
