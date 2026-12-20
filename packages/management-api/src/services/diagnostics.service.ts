/**
 * Diagnostics orchestration service.
 * Runs registered checks, persists results, manages baselines.
 */
import { sql, getProjectDb } from "../db";
import { nanoid } from "nanoid";
import type {
  DiagnosticCheckResult,
  DiagnosticContext,
  DiagnosticRepairLogRow,
  DiagnosticRun,
  DiagnosticResultRow,
  DiagnosticRunSummary,
  DiagnosticScope,
} from "./diagnostics.types";
import { getAllChecks, getCheck } from "./diagnostics.registry";
import "../diagnostics/checks/index";
import { isRecord } from "../utils/record";

function stringField(row: Record<string, unknown>, key: string): string {
  const value = row[key];
  if (typeof value !== "string") throw new TypeError(`Missing diagnostic field: ${key}`);
  return value;
}

function nullableStringField(row: Record<string, unknown>, key: string): string | null {
  const value = row[key];
  if (value === null || value === undefined) return null;
  return stringField(row, key);
}

function runScope(value: unknown): DiagnosticScope {
  if (value === "project" || value === "platform") return value;
  throw new TypeError("Invalid diagnostic run scope");
}

function nullableRunScope(value: unknown): DiagnosticScope | null {
  if (value === null || value === undefined) return null;
  return runScope(value);
}

function booleanField(row: Record<string, unknown>, key: string): boolean {
  const value = row[key];
  if (typeof value !== "boolean") throw new TypeError(`Missing diagnostic boolean field: ${key}`);
  return value;
}

function runStatus(value: unknown): DiagnosticRun["status"] {
  if (value === "running" || value === "completed" || value === "failed") return value;
  throw new TypeError("Invalid diagnostic run status");
}

function resultStatus(value: unknown): DiagnosticResultRow["status"] {
  if (value === "pass" || value === "drift" || value === "missing" || value === "tampered"
    || value === "unreachable" || value === "degraded" || value === "error") return value;
  throw new TypeError("Invalid diagnostic result status");
}

function diagnosticDate(value: unknown): Date {
  if (!(value instanceof Date) && typeof value !== "string" && typeof value !== "number") {
    throw new TypeError("Invalid diagnostic timestamp");
  }
  const date = new Date(value instanceof Date ? value.getTime() : value);
  if (!Number.isFinite(date.getTime())) throw new TypeError("Invalid diagnostic timestamp");
  return date;
}

function diagnosticMetadata(value: unknown): Record<string, unknown> | null {
  if (value === null || value === undefined) return null;
  if (!isRecord(value)) throw new TypeError("Invalid diagnostic metadata");
  return value;
}

function diagnosticSummary(input: unknown): DiagnosticRunSummary | null {
  const value: unknown = typeof input === "string" ? JSON.parse(input) : input;
  if (value === null || value === undefined) return null;
  if (!isRecord(value)) throw new TypeError("Invalid diagnostic summary");
  const count = (key: keyof DiagnosticRunSummary): number => {
    const item = value[key];
    if (typeof item !== "number" || !Number.isSafeInteger(item) || item < 0) throw new TypeError(`Invalid diagnostic count: ${key}`);
    return item;
  };
  return {
    total: count("total"), pass: count("pass"), drift: count("drift"), missing: count("missing"),
    tampered: count("tampered"), unreachable: count("unreachable"), degraded: count("degraded"), error: count("error"),
  };
}

// --- Run orchestration ---

export async function runDiagnostics(
  scope: DiagnosticScope,
  projectRef?: string,
  checkIds?: string[],
): Promise<DiagnosticRun> {
  const runId = nanoid(16);
  const run: DiagnosticRun = {
    id: runId,
    scope,
    projectRef: projectRef ?? null,
    status: "running",
    startedAt: new Date(),
    completedAt: null,
    summary: null,
  };

  await persistRun(run);

  const candidates = getAllChecks().filter((c) => {
    if (c.scope !== scope) return false;
    if (scope === "project" && !projectRef) return false;
    if (checkIds && checkIds.length > 0 && !checkIds.includes(c.id)) return false;
    return true;
  });

  const context = await buildContext(scope, projectRef);
  const results: DiagnosticCheckResult[] = [];

  for (const check of candidates) {
    try {
      const result = await check.run(context);
      if (result) {
        results.push(result);
      }
    } catch (err: unknown) {
      results.push({
        checkId: check.id,
        status: "error",
        message: `Check execution failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  const summary = summarizeResults(results);
  run.summary = summary;
  run.completedAt = new Date();
  run.status = "completed";

  await persistRun(run);
  await persistResults(runId, results);

  return run;
}

export async function getRun(runId: string): Promise<DiagnosticRun | null> {
  const rows = await sql`
    SELECT id, scope, project_ref, status, started_at, completed_at, summary
    FROM diagnostic_runs WHERE id = ${runId}
  `;
  if (!rows.length) return null;
  return mapRunRow(rows[0]);
}

export async function listRuns(opts: {
  scope?: DiagnosticScope;
  projectRef?: string;
  limit?: number;
}): Promise<DiagnosticRun[]> {
  const limit = Math.min(opts.limit ?? 20, 100);
  let rows;
  if (opts.scope && opts.projectRef) {
    rows = await sql`
      SELECT id, scope, project_ref, status, started_at, completed_at, summary
      FROM diagnostic_runs
      WHERE scope = ${opts.scope} AND project_ref = ${opts.projectRef}
      ORDER BY started_at DESC LIMIT ${limit}
    `;
  } else if (opts.projectRef) {
    rows = await sql`
      SELECT id, scope, project_ref, status, started_at, completed_at, summary
      FROM diagnostic_runs
      WHERE project_ref = ${opts.projectRef}
      ORDER BY started_at DESC LIMIT ${limit}
    `;
  } else {
    rows = await sql`
      SELECT id, scope, project_ref, status, started_at, completed_at, summary
      FROM diagnostic_runs
      ORDER BY started_at DESC LIMIT ${limit}
    `;
  }
  return rows.map(mapRunRow);
}

export async function getRunResults(runId: string): Promise<DiagnosticResultRow[]> {
  const rows = await sql`
    SELECT id, run_id, check_id, status, message, detail, repair_preview, repair_command, metadata, created_at
    FROM diagnostic_results
    WHERE run_id = ${runId}
    ORDER BY created_at ASC
  `;
  return rows.map((r: Record<string, unknown>) => ({
    id: stringField(r, "id"),
    runId: stringField(r, "run_id"),
    checkId: stringField(r, "check_id"),
    status: resultStatus(r["status"]),
    message: stringField(r, "message"),
    detail: nullableStringField(r, "detail"),
    repairPreview: nullableStringField(r, "repair_preview"),
    repairCommand: nullableStringField(r, "repair_command"),
    metadata: diagnosticMetadata(r["metadata"]),
    createdAt: diagnosticDate(r["created_at"]),
  }));
}

function mapRepairLogRow(r: Record<string, unknown>): DiagnosticRepairLogRow {
  return {
    id: stringField(r, "id"),
    resultId: stringField(r, "result_id"),
    runId: nullableStringField(r, "run_id"),
    scope: nullableRunScope(r["scope"]),
    projectRef: nullableStringField(r, "project_ref"),
    checkId: stringField(r, "check_id"),
    success: booleanField(r, "success"),
    message: stringField(r, "message"),
    appliedCommand: nullableStringField(r, "applied_command"),
    createdAt: diagnosticDate(r["created_at"]),
  };
}

export async function getRunRepairLogs(runId: string): Promise<DiagnosticRepairLogRow[]> {
  const rows = await sql`
    SELECT
      l.id::text AS id,
      l.result_id,
      r.run_id,
      dr.scope,
      dr.project_ref,
      l.check_id,
      l.success,
      l.message,
      l.applied_command,
      l.created_at
    FROM diagnostic_repair_logs l
    INNER JOIN diagnostic_results r ON r.id = l.result_id
    LEFT JOIN diagnostic_runs dr ON dr.id = r.run_id
    WHERE r.run_id = ${runId}
    ORDER BY l.created_at DESC, l.id DESC
  `;
  return rows.map(mapRepairLogRow);
}

export async function getResultRepairLogs(
  resultId: string,
  scopeFilter?: { scope: DiagnosticScope; projectRef?: string },
): Promise<DiagnosticRepairLogRow[]> {
  const rows = scopeFilter
    ? await sql`
        SELECT
          l.id::text AS id,
          l.result_id,
          r.run_id,
          dr.scope,
          dr.project_ref,
          l.check_id,
          l.success,
          l.message,
          l.applied_command,
          l.created_at
        FROM diagnostic_repair_logs l
        INNER JOIN diagnostic_results r ON r.id = l.result_id
        INNER JOIN diagnostic_runs dr ON dr.id = r.run_id
        WHERE l.result_id = ${resultId}
          AND dr.scope = ${scopeFilter.scope}
          AND (${scopeFilter.projectRef ?? null}::text IS NULL OR dr.project_ref = ${scopeFilter.projectRef ?? null})
        ORDER BY l.created_at DESC, l.id DESC
      `
    : await sql`
        SELECT
          l.id::text AS id,
          l.result_id,
          r.run_id,
          dr.scope,
          dr.project_ref,
          l.check_id,
          l.success,
          l.message,
          l.applied_command,
          l.created_at
        FROM diagnostic_repair_logs l
        LEFT JOIN diagnostic_results r ON r.id = l.result_id
        LEFT JOIN diagnostic_runs dr ON dr.id = r.run_id
        WHERE l.result_id = ${resultId}
        ORDER BY l.created_at DESC, l.id DESC
      `;
  return rows.map(mapRepairLogRow);
}

export async function listRepairLogs(opts: {
  scope?: DiagnosticScope;
  projectRef?: string;
  runId?: string;
  resultId?: string;
  checkId?: string;
  limit?: number;
}): Promise<DiagnosticRepairLogRow[]> {
  const rawLimit = opts.limit ?? 20;
  const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(Math.trunc(rawLimit), 100)) : 20;
  const scope = opts.scope ?? null;
  const projectRef = opts.projectRef ?? null;
  const runId = opts.runId ?? null;
  const resultId = opts.resultId ?? null;
  const checkId = opts.checkId ?? null;

  const rows = await sql`
    SELECT
      l.id::text AS id,
      l.result_id,
      r.run_id,
      dr.scope,
      dr.project_ref,
      l.check_id,
      l.success,
      l.message,
      l.applied_command,
      l.created_at
    FROM diagnostic_repair_logs l
    LEFT JOIN diagnostic_results r ON r.id = l.result_id
    LEFT JOIN diagnostic_runs dr ON dr.id = r.run_id
    WHERE (${scope}::text IS NULL OR dr.scope = ${scope})
      AND (${projectRef}::text IS NULL OR dr.project_ref = ${projectRef})
      AND (${runId}::text IS NULL OR r.run_id = ${runId})
      AND (${resultId}::text IS NULL OR l.result_id = ${resultId})
      AND (${checkId}::text IS NULL OR l.check_id = ${checkId})
    ORDER BY l.created_at DESC, l.id DESC
    LIMIT ${limit}
  `;
  return rows.map(mapRepairLogRow);
}

export async function executeRepair(
  resultId: string,
): Promise<{ success: boolean; message: string }> {
  const [row] = await sql`
    SELECT r.id, r.check_id, r.run_id, r.status, r.repair_command
    FROM diagnostic_results r
    WHERE r.id = ${resultId}
  `;
  if (!row) return { success: false, message: "Result not found" };

  const check = getCheck(row.check_id as string);
  if (!check?.repair) {
    return { success: false, message: "Check does not support repair" };
  }
  if (row.status === "pass") {
    return { success: false, message: "Result is already passing" };
  }

  const [runRow] = await sql`
    SELECT project_ref, scope FROM diagnostic_runs WHERE id = ${row.run_id as string}
  `;
  const context = await buildContext(
    (runRow?.scope === "project" ? "project" : "platform"),
    runRow?.project_ref ? String(runRow.project_ref) : undefined,
  );

  const repairResult = await check.repair(context);

  // Persist repair log
  await sql`
    INSERT INTO diagnostic_repair_logs (result_id, check_id, success, message, applied_command)
    VALUES (${resultId}, ${row.check_id as string}, ${repairResult.success}, ${repairResult.message}, ${repairResult.appliedCommand ?? null})
  `;

  return { success: repairResult.success, message: repairResult.message };
}

// --- Baseline management ---

export async function snapshotBaseline(
  scope: DiagnosticScope,
  projectRef?: string,
): Promise<{ count: number }> {
  const context = await buildContext(scope, projectRef);
  let count = 0;

  for (const check of getAllChecks()) {
    if (check.scope !== scope) continue;
    // Baseline snapshot: run check and store the "expected" state
    // For schema/function checks this captures current hash as the baseline
    try {
      const result = await check.run(context);
      if (!result) continue;

      const expectedStatus = result.metadata?.hash ? "pass" : result.status;

      await sql`
        INSERT INTO diagnostic_baselines (check_id, scope, project_ref, expected_status, expected_hash, snapshot_at)
        VALUES (
          ${check.id}, ${scope}, ${projectRef ?? ""},
          ${expectedStatus}, ${result.metadata?.hash ?? null}, NOW()
        )
        ON CONFLICT (check_id, scope, project_ref) DO UPDATE SET
          expected_status = ${expectedStatus},
          expected_hash = ${result.metadata?.hash ?? null},
          snapshot_at = NOW()
      `;
      count++;
    } catch {
      // Skip checks that fail during baseline
    }
  }

  return { count };
}

// --- Internal helpers ---

async function buildContext(scope: DiagnosticScope, projectRef?: string): Promise<DiagnosticContext> {
  return {
    metaDb: sql,
    scope,
    getProjectDb: (dbName: string) => getProjectDb(dbName),
    projectRef,
    getBaselineHash: async (checkId: string) => {
      const [row] = await sql`
        SELECT expected_hash
        FROM diagnostic_baselines
        WHERE check_id = ${checkId}
          AND scope = ${scope}
          AND project_ref = ${projectRef ?? ""}
        LIMIT 1
      `;
      return row?.expected_hash ? String(row.expected_hash) : null;
    },
    cache: new Map(),
  };
}

function summarizeResults(results: DiagnosticCheckResult[]): DiagnosticRunSummary {
  const summary: DiagnosticRunSummary = {
    total: results.length,
    pass: 0, drift: 0, missing: 0, tampered: 0,
    unreachable: 0, degraded: 0, error: 0,
  };
  for (const r of results) {
    switch (r.status) {
      case "pass": summary.pass++; break;
      case "drift": summary.drift++; break;
      case "missing": summary.missing++; break;
      case "tampered": summary.tampered++; break;
      case "unreachable": summary.unreachable++; break;
      case "degraded": summary.degraded++; break;
      case "error": summary.error++; break;
    }
  }
  return summary;
}

async function persistRun(run: DiagnosticRun): Promise<void> {
  await sql`
    INSERT INTO diagnostic_runs (id, scope, project_ref, status, started_at, completed_at, summary)
    VALUES (${run.id}, ${run.scope}, ${run.projectRef}, ${run.status}, ${run.startedAt}, ${run.completedAt}, ${run.summary ? JSON.stringify(run.summary) : null})
    ON CONFLICT (id) DO UPDATE SET
      status = ${run.status},
      completed_at = ${run.completedAt},
      summary = ${run.summary ? JSON.stringify(run.summary) : null}
  `;
}

async function persistResults(runId: string, results: DiagnosticCheckResult[]): Promise<void> {
  for (const r of results) {
    await sql`
      INSERT INTO diagnostic_results (id, run_id, check_id, status, message, detail, repair_preview, repair_command, metadata)
      VALUES (${nanoid(16)}, ${runId}, ${r.checkId}, ${r.status}, ${r.message}, ${r.detail ?? null}, ${r.repairPreview ?? null}, ${r.repairCommand ?? null}, ${r.metadata ? JSON.stringify(r.metadata) : null})
    `;
  }
}

function mapRunRow(r: Record<string, unknown>): DiagnosticRun {
  return {
    id: stringField(r, "id"),
    scope: runScope(r["scope"]),
    projectRef: nullableStringField(r, "project_ref"),
    status: runStatus(r["status"]),
    startedAt: diagnosticDate(r["started_at"]),
    completedAt: r["completed_at"] === null || r["completed_at"] === undefined
      ? null : diagnosticDate(r["completed_at"]),
    summary: diagnosticSummary(r["summary"]),
  };
}
