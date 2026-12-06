/**
 * Read-only inspector for the application durable command ledger:
 * `supacloud_commands.execution_receipts` and `supacloud_commands.execution_audit`.
 *
 * Strictly separate from the tenant bootstrap table `supacloud_commands.receipts`
 * (which belongs to `supacloud_workflows.runs`). Never merges or queries that table.
 */
import { getProjectDb, resolveDbName } from "../db";

export type CommandLedgerStatus = "pending" | "unknown" | "confirmed" | "rejected";

export interface CommandLedgerEntry {
  readonly tenant_id: string;
  readonly actor_id: string;
  readonly command: string;
  readonly operation_key: string;
  readonly kind: "transactional" | "external";
  readonly input_fingerprint: string;
  readonly dispatch_key: string;
  readonly status: CommandLedgerStatus;
  readonly audit_state: "pending" | "complete";
  readonly result_preview: string | null;
  readonly result_truncated: boolean;
  readonly audit_event: string | null;
  readonly audit_details_preview: string | null;
  readonly audit_truncated: boolean;
  readonly audit_created_at: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface CommandLedgerSummary {
  readonly total: number;
  readonly confirmed: number;
  readonly rejected: number;
  readonly pending: number;
  readonly unknown: number;
}

export interface CommandLedgerListResult {
  readonly installed: boolean;
  readonly project_ref: string;
  readonly summary: CommandLedgerSummary;
  readonly items: readonly CommandLedgerEntry[];
}

export interface CommandLedgerFilter {
  readonly command?: string;
  readonly status?: CommandLedgerStatus;
  readonly actor_id?: string;
  readonly tenant_id?: string;
  readonly operation_key?: string;
  readonly limit?: number;
  readonly offset?: number;
}

export interface CommandLedgerSqlLike {
  unsafe<T = Record<string, unknown>>(query: string, params?: unknown[]): Promise<T[]>;
}

const MAX_JSON_PREVIEW_CHARS = 2048;

function truncateJsonPreview(value: unknown): { preview: string | null; truncated: boolean } {
  if (value === null || value === undefined) return { preview: null, truncated: false };
  const text = typeof value === "string" ? value : JSON.stringify(value);
  if (text.length <= MAX_JSON_PREVIEW_CHARS) {
    return { preview: text, truncated: false };
  }
  return {
    preview: `${text.slice(0, MAX_JSON_PREVIEW_CHARS)}... [truncated ${text.length - MAX_JSON_PREVIEW_CHARS} chars]`,
    truncated: true,
  };
}

function emptySummary(): CommandLedgerSummary {
  return { total: 0, confirmed: 0, rejected: 0, pending: 0, unknown: 0 };
}

export async function readApplicationCommandLedger(
  projectRef: string,
  filter: CommandLedgerFilter = {},
  dbResolver?: (ref: string) => Promise<CommandLedgerSqlLike>,
): Promise<CommandLedgerListResult> {
  const db = dbResolver
    ? await dbResolver(projectRef)
    : (getProjectDb(await resolveDbName(projectRef)) as unknown as CommandLedgerSqlLike);

  const regRows = await db.unsafe<{ reg?: string | null }>(
    "SELECT to_regclass('supacloud_commands.execution_receipts')::text AS reg",
  );
  if (!regRows[0]?.reg) {
    return {
      installed: false,
      project_ref: projectRef,
      summary: emptySummary(),
      items: [],
    };
  }

  const limit = Math.min(100, Math.max(1, Math.trunc(filter.limit ?? 50)));
  const offset = Math.max(0, Math.trunc(filter.offset ?? 0));

  const conditions: string[] = [];
  const params: unknown[] = [];
  const pushParam = (value: unknown) => {
    params.push(value);
    return `$${params.length}`;
  };

  if (filter.command?.trim()) {
    conditions.push(`r.command ILIKE ${pushParam(`%${filter.command.trim()}%`)}`);
  }
  if (filter.status) {
    conditions.push(`r.status = ${pushParam(filter.status)}`);
  }
  if (filter.actor_id?.trim()) {
    conditions.push(`r.actor_id = ${pushParam(filter.actor_id.trim())}`);
  }
  if (filter.tenant_id?.trim()) {
    conditions.push(`r.tenant_id = ${pushParam(filter.tenant_id.trim())}`);
  }
  if (filter.operation_key?.trim()) {
    conditions.push(`r.operation_key ILIKE ${pushParam(`%${filter.operation_key.trim()}%`)}`);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

  const summaryRows = await db.unsafe<Record<string, unknown>>(`
    SELECT
      COUNT(*)::int AS total,
      COUNT(*) FILTER (WHERE status = 'confirmed')::int AS confirmed,
      COUNT(*) FILTER (WHERE status = 'rejected')::int AS rejected,
      COUNT(*) FILTER (WHERE status = 'pending')::int AS pending,
      COUNT(*) FILTER (WHERE status = 'unknown')::int AS unknown
    FROM supacloud_commands.execution_receipts
  `);
  const s = summaryRows[0] ?? {};
  const summary: CommandLedgerSummary = {
    total: Number(s["total"] ?? 0),
    confirmed: Number(s["confirmed"] ?? 0),
    rejected: Number(s["rejected"] ?? 0),
    pending: Number(s["pending"] ?? 0),
    unknown: Number(s["unknown"] ?? 0),
  };

  const limitParam = pushParam(limit);
  const offsetParam = pushParam(offset);

  const rows = await db.unsafe<Record<string, unknown>>(
    `
      SELECT
        r.tenant_id,
        r.actor_id,
        r.command,
        r.operation_key,
        r.kind,
        r.input_fingerprint,
        r.dispatch_key::text AS dispatch_key,
        r.status,
        r.audit_state,
        r.result,
        r.created_at::text AS created_at,
        r.updated_at::text AS updated_at,
        a.event AS audit_event,
        a.details AS audit_details,
        a.created_at::text AS audit_created_at
      FROM supacloud_commands.execution_receipts r
      LEFT JOIN supacloud_commands.execution_audit a
        ON a.tenant_id = r.tenant_id
       AND a.actor_id = r.actor_id
       AND a.command = r.command
       AND a.operation_key = r.operation_key
      ${whereClause}
      ORDER BY r.updated_at DESC, r.created_at DESC
      LIMIT ${limitParam}
      OFFSET ${offsetParam}
    `,
    params,
  );

  const items: CommandLedgerEntry[] = rows.map((row) => {
    const resultPreview = truncateJsonPreview(row["result"]);
    const auditPreview = truncateJsonPreview(row["audit_details"]);
    return {
      tenant_id: String(row["tenant_id"] ?? ""),
      actor_id: String(row["actor_id"] ?? ""),
      command: String(row["command"] ?? ""),
      operation_key: String(row["operation_key"] ?? ""),
      kind: row["kind"] === "external" ? "external" : "transactional",
      input_fingerprint: String(row["input_fingerprint"] ?? ""),
      dispatch_key: String(row["dispatch_key"] ?? ""),
      status: (row["status"] as CommandLedgerStatus) ?? "unknown",
      audit_state: row["audit_state"] === "complete" ? "complete" : "pending",
      result_preview: resultPreview.preview,
      result_truncated: resultPreview.truncated,
      audit_event: row["audit_event"] ? String(row["audit_event"]) : null,
      audit_details_preview: auditPreview.preview,
      audit_truncated: auditPreview.truncated,
      audit_created_at: row["audit_created_at"] ? String(row["audit_created_at"]) : null,
      created_at: String(row["created_at"] ?? ""),
      updated_at: String(row["updated_at"] ?? ""),
    };
  });

  return {
    installed: true,
    project_ref: projectRef,
    summary,
    items,
  };
}
