import { auditSinkService } from "../services/audit-sink.service";
import { complianceLifecycleService } from "../services/compliance-lifecycle.service";
import { inboundEmailService } from "../services/inbound-email.service";
import { inboundWebhookService } from "../services/inbound-webhook.service";
import { mediaSecurityPipelineService } from "../services/media-security-pipeline.service";
import { notificationDeliveryService } from "../services/notification-delivery.service";
import { realtimeCrdtService } from "../services/realtime-crdt.service";
import {
  type AutoOpsMaintenanceSweepResult,
  systemAutoOpsService,
} from "../services/system-auto-ops.service";
import { tabularTransferService } from "../services/tabular-transfer.service";
import { userConnectionsService } from "../services/user-connections.service";
import { logger } from "../utils/logger";

export interface PlatformJobsWorkerTickResult {
  media_processed: number;
  tabular_processed: number;
  webhooks_dispatched: number;
  lifecycle_swept_projects: number;
  audit_sinks_exported: number;
  escalations_triggered?: number;
  connections_refreshed?: number;
  crdt_rooms_compacted?: number;
  inbound_emails_dispatched?: number;
  auto_ops_gc_deleted?: number;
  auto_ops_certs_renewed?: number;
}

export interface PlatformJobsWorkerDeps {
  processMediaBatch?: (limit: number) => Promise<number>;
  processTabularBatch?: (limit: number) => Promise<number>;
  dispatchWebhookBatch?: (limit: number) => Promise<number>;
  dispatchInboundEmailBatch?: (limit: number) => Promise<number>;
  processEscalations?: (limit: number) => Promise<{ checked: number; triggered: number; cancelled: number }>;
  runLifecycleSweep?: () => Promise<{ projects_swept: number }>;
  flushAuditSinks?: () => Promise<{ events_exported: number }>;
  refreshConnections?: () => Promise<{ checked: number; refreshed: number }>;
  compactCrdtRooms?: () => Promise<{ rooms_compacted: number }>;
  runAutoOpsSweep?: () => Promise<AutoOpsMaintenanceSweepResult>;
  pollIntervalMs?: number;
  slowSweepIntervalMs?: number;
  autoOpsSweepIntervalMs?: number;
}

const DEFAULT_POLL_MS = Math.max(
  1_500,
  Number.parseInt(process.env.PLATFORM_JOBS_POLL_MS || "5000", 10) || 5_000,
);
const DEFAULT_SLOW_SWEEP_MS = Math.max(
  10_000,
  Number.parseInt(process.env.PLATFORM_SWEEP_INTERVAL_MS || "300000", 10) || 300_000,
);
const DEFAULT_AUTO_OPS_SWEEP_MS = Math.max(
  60_000,
  Number.parseInt(process.env.PLATFORM_AUTO_OPS_SWEEP_INTERVAL_MS || "1800000", 10) || 1_800_000,
);

export class PlatformJobsWorker {
  private readonly deps: PlatformJobsWorkerDeps;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private isTicking = false;
  private lastSlowSweepAt = 0;
  private lastAutoOpsSweepAt = 0;

  constructor(deps: PlatformJobsWorkerDeps = {}) {
    this.deps = deps;
  }

  private async defaultProcessMediaBatch(limit: number): Promise<number> {
    const jobs = await mediaSecurityPipelineService.claimNextQueuedJobs(limit);
    if (jobs.length === 0) return 0;
    const settled = await Promise.allSettled(
      jobs.map((job) => mediaSecurityPipelineService.processJob(job.project_ref, job.id)),
    );
    return settled.filter((r) => r.status === "fulfilled").length;
  }

  private async defaultProcessTabularBatch(limit: number): Promise<number> {
    const jobs = await tabularTransferService.claimNextQueuedJobs(limit);
    if (jobs.length === 0) return 0;
    const settled = await Promise.allSettled(
      jobs.map((job) => tabularTransferService.processQueuedJob(job)),
    );
    return settled.filter((r) => r.status === "fulfilled").length;
  }

  private async defaultDispatchWebhookBatch(limit: number): Promise<number> {
    const events = await inboundWebhookService.claimQueuedEvents(limit);
    if (events.length === 0) return 0;
    const settled = await Promise.allSettled(
      events.map((ev) => inboundWebhookService.dispatchQueuedEvent(ev)),
    );
    return settled.filter((r) => r.status === "fulfilled" && r.value.dispatched).length;
  }

  private async defaultDispatchInboundEmailBatch(limit: number): Promise<number> {
    const emails = await inboundEmailService.claimQueuedEmails(limit);
    if (emails.length === 0) return 0;
    const settled = await Promise.allSettled(
      emails.map((email) => inboundEmailService.dispatchQueuedEmail(email)),
    );
    return settled.filter((r) => r.status === "fulfilled" && r.value.dispatched).length;
  }

  async runTick(nowMs = Date.now()): Promise<PlatformJobsWorkerTickResult> {
    if (this.isTicking) {
      return {
        media_processed: 0,
        tabular_processed: 0,
        webhooks_dispatched: 0,
        lifecycle_swept_projects: 0,
        audit_sinks_exported: 0,
      };
    }
    this.isTicking = true;
    try {
      const [mediaProcessed, tabularProcessed, webhooksDispatched, inboundEmailsDispatched, escalationsRes] = await Promise.all([
        (this.deps.processMediaBatch ?? ((limit) => this.defaultProcessMediaBatch(limit)))(4).catch(() => 0),
        (this.deps.processTabularBatch ?? ((limit) => this.defaultProcessTabularBatch(limit)))(2).catch(() => 0),
        (this.deps.dispatchWebhookBatch ?? ((limit) => this.defaultDispatchWebhookBatch(limit)))(10).catch(() => 0),
        (this.deps.dispatchInboundEmailBatch ?? ((limit) => this.defaultDispatchInboundEmailBatch(limit)))(10).catch(() => 0),
        (this.deps.processEscalations
          ? this.deps.processEscalations(20)
          : notificationDeliveryService.processDueEscalations(20)
        ).catch(() => ({ checked: 0, triggered: 0, cancelled: 0 })),
      ]);

      let lifecycleSweptProjects = 0;
      let auditSinksExported = 0;
      let connectionsRefreshed = 0;
      let crdtRoomsCompacted = 0;
      const slowInterval = this.deps.slowSweepIntervalMs ?? DEFAULT_SLOW_SWEEP_MS;
      if (this.lastSlowSweepAt === 0 || nowMs - this.lastSlowSweepAt >= slowInterval) {
        this.lastSlowSweepAt = nowMs;
        const [sweepRes, auditRes, connRes, crdtRes] = await Promise.all([
          (this.deps.runLifecycleSweep
            ? this.deps.runLifecycleSweep()
            : complianceLifecycleService.runDueLifecycleSweeps()
          ).catch(() => ({ projects_swept: 0 })),
          (this.deps.flushAuditSinks
            ? this.deps.flushAuditSinks()
            : auditSinkService.flushDueSinks()
          ).catch(() => ({ events_exported: 0 })),
          (this.deps.refreshConnections
            ? this.deps.refreshConnections()
            : userConnectionsService.refreshExpiringConnections(20)
          ).catch(() => ({ checked: 0, refreshed: 0 })),
          (this.deps.compactCrdtRooms
            ? this.deps.compactCrdtRooms()
            : realtimeCrdtService.compactDueRooms(25, 20)
          ).catch(() => ({ rooms_compacted: 0 })),
        ]);
        lifecycleSweptProjects = sweepRes.projects_swept;
        auditSinksExported = auditRes.events_exported;
        connectionsRefreshed = connRes.refreshed;
        crdtRoomsCompacted = crdtRes.rooms_compacted;
      }

      let autoOpsRes: AutoOpsMaintenanceSweepResult = {
        gc_deleted: 0,
        gc_freed_bytes: 0,
        certs_renewed: 0,
        certs_failed: 0,
      };
      const autoOpsInterval = this.deps.autoOpsSweepIntervalMs ?? DEFAULT_AUTO_OPS_SWEEP_MS;
      const shouldRunDefaultAutoOps =
        this.deps.runAutoOpsSweep !== undefined ||
        (process.env.NODE_ENV !== "test" && process.env["BUN_ENV"] !== "test");
      if (
        shouldRunDefaultAutoOps &&
        (this.lastAutoOpsSweepAt === 0 || nowMs - this.lastAutoOpsSweepAt >= autoOpsInterval)
      ) {
        this.lastAutoOpsSweepAt = nowMs;
        autoOpsRes = await (
          this.deps.runAutoOpsSweep
            ? this.deps.runAutoOpsSweep()
            : systemAutoOpsService.runMaintenanceSweep()
        ).catch(() => ({
          gc_deleted: 0,
          gc_freed_bytes: 0,
          certs_renewed: 0,
          certs_failed: 0,
        }));
      }

      return {
        media_processed: mediaProcessed,
        tabular_processed: tabularProcessed,
        webhooks_dispatched: webhooksDispatched,
        lifecycle_swept_projects: lifecycleSweptProjects,
        audit_sinks_exported: auditSinksExported,
        ...(this.deps.processEscalations || escalationsRes.triggered > 0
          ? { escalations_triggered: escalationsRes.triggered }
          : {}),
        ...(this.deps.refreshConnections || connectionsRefreshed > 0
          ? { connections_refreshed: connectionsRefreshed }
          : {}),
        ...(this.deps.compactCrdtRooms || crdtRoomsCompacted > 0
          ? { crdt_rooms_compacted: crdtRoomsCompacted }
          : {}),
        ...(this.deps.dispatchInboundEmailBatch || inboundEmailsDispatched > 0
          ? { inbound_emails_dispatched: inboundEmailsDispatched }
          : {}),
        ...(this.deps.runAutoOpsSweep || autoOpsRes.gc_deleted > 0
          ? { auto_ops_gc_deleted: autoOpsRes.gc_deleted }
          : {}),
        ...(this.deps.runAutoOpsSweep || autoOpsRes.certs_renewed > 0
          ? { auto_ops_certs_renewed: autoOpsRes.certs_renewed }
          : {}),
      };
    } finally {
      this.isTicking = false;
    }
  }

  start(): void {
    if (this.pollTimer) return;
    const pollMs = this.deps.pollIntervalMs ?? DEFAULT_POLL_MS;
    this.pollTimer = setInterval(() => {
      void this.runTick().catch((error: unknown) => {
        logger.debug("[PlatformJobsWorker] Tick suppressed error", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }, pollMs);
    if (typeof this.pollTimer.unref === "function") {
      this.pollTimer.unref();
    }
    logger.info(`[PlatformJobsWorker] Started (poll=${pollMs}ms)`);
  }

  stop(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
      logger.info("[PlatformJobsWorker] Stopped");
    }
  }
}

export const platformJobsWorker = new PlatformJobsWorker();

export function startPlatformJobsWorker(): void {
  platformJobsWorker.start();
}

export function stopPlatformJobsWorker(): void {
  platformJobsWorker.stop();
}
