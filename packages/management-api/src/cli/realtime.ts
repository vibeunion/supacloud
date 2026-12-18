import { closeDb } from "../db";
import {
  realtimeService,
  type RealtimeTenantReconcileReport,
} from "../services/realtime.service";
import { logger } from "../utils/logger";

export interface ParsedRealtimeReconcileCliArgs {
  onlyMissing: boolean;
  json: boolean;
}

export function parseRealtimeReconcileCliArgs(
  args: readonly string[],
): ParsedRealtimeReconcileCliArgs {
  let onlyMissing = false;
  let json = false;

  for (const arg of args) {
    if (arg === "--only-missing") {
      onlyMissing = true;
      continue;
    }
    if (arg === "--json") {
      json = true;
      continue;
    }
    throw new Error(
      `Unknown argument '${arg}' for 'supacloud realtime reconcile'`,
    );
  }

  return { onlyMissing, json };
}

export function printRealtimeHelp(): void {
  console.log(`
    SupaCloud Realtime Tenant Reconciliation CLI

    Usage:
      supacloud realtime reconcile [options]

    Options:
      --only-missing                  Register only projects missing from the live Realtime tenant registry
      --json                          Emit machine-readable JSON report

    Examples:
      supacloud realtime reconcile
      supacloud realtime reconcile --only-missing --json
  `);
}

export async function handleRealtimeReconcile(
  args: readonly string[],
): Promise<void> {
  if (args.includes("--help") || args.includes("-h")) {
    printRealtimeHelp();
    return;
  }

  let parsed: ParsedRealtimeReconcileCliArgs;
  try {
    parsed = parseRealtimeReconcileCliArgs(args);
  } catch (error: unknown) {
    console.error(
      `Error: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  }

  const originalLog = console.log;
  if (parsed.json) {
    // Keep stdout a single JSON document; route progress logs emitted by the
    // service to stderr while the machine-readable report is being generated.
    console.log = (...args: unknown[]) => {
      console.error(...args);
    };
  }

  let report: RealtimeTenantReconcileReport;
  try {
    report = await realtimeService.reconcileTenants({
      onlyMissing: parsed.onlyMissing,
      waitForReady: true,
    });
  } catch (error: unknown) {
    console.log = originalLog;
    const message = error instanceof Error ? error.message : String(error);
    if (parsed.json) {
      console.error(message);
      originalLog(JSON.stringify({ ok: false, error: message }));
    } else {
      logger.error("[RealtimeReconcile] fatal", { error: message });
    }
    await closeDb().catch(() => undefined);
    process.exit(1);
  } finally {
    console.log = originalLog;
    await closeDb().catch(() => undefined);
  }

  if (parsed.json) {
    originalLog(JSON.stringify(report, null, 2));
  } else {
    logger.info("[RealtimeReconcile] complete", {
      total: report.total,
      created: report.created,
      updated: report.updated,
      skipped: report.skipped,
      gatewayReachable: report.gatewayReachable,
      failed: report.failed.length,
    });
  }

  if (!report.gatewayReachable || report.failed.length > 0) {
    if (!parsed.json) {
      console.error(
        JSON.stringify(
          {
            gatewayReachable: report.gatewayReachable,
            failed: report.failed,
          },
          null,
          2,
        ),
      );
    }
    process.exit(1);
  }
}
