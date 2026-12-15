/**
 * Data-plane governance helpers for `web-console`:
 * 1. Transactional Outbox backlog & DLQ replay SQL/summary builder (`supacloud_outbox_events` + `supacloud_outbox_deliveries`)
 * 2. Soft-Delete recycle-bin inspection & audited `restore_<table>` SQL planner
 * 3. `.supacloud/contract-snapshot.json` breaking-change preflight analyzer
 */

const SAFE_PG_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;
const SAFE_BIGINT_ID_RE = /^[1-9][0-9]{0,18}$/;

function assertPgIdent(value: string, label: string): string {
	const trimmed = value.trim();
	if (!SAFE_PG_IDENT_RE.test(trimmed)) {
		throw new Error(`Invalid PostgreSQL identifier for ${label}: ${value}`);
	}
	return trimmed;
}

function quotePgIdent(ident: string): string {
	return `"${ident.replaceAll('"', '""')}"`;
}

function escapeSqlLiteral(raw: string): string {
	return raw.replaceAll("'", "''");
}

// ============================================================================
// 1. Outbox Backlog Metrics & DLQ Replay Governance
// ============================================================================

export interface OutboxQueueStatRow {
	readonly queueName: string;
	readonly pendingCount: number;
	readonly deliveredCount: number;
	readonly dlqCount: number;
	readonly oldestPendingCreatedAt: string | null;
}

export interface OutboxGovernanceSummary {
	readonly totalPending: number;
	readonly totalDelivered: number;
	readonly totalDlq: number;
	readonly maxOldestLagSeconds: number;
	readonly healthTone: "healthy" | "warning" | "critical";
	readonly queues: readonly OutboxQueueStatRow[];
}

export function summarizeOutboxBacklog(
	rows: readonly OutboxQueueStatRow[],
	nowMs: number = Date.now(),
): OutboxGovernanceSummary {
	let totalPending = 0;
	let totalDelivered = 0;
	let totalDlq = 0;
	let maxOldestLagSeconds = 0;

	for (const row of rows) {
		totalPending += Math.max(0, row.pendingCount);
		totalDelivered += Math.max(0, row.deliveredCount);
		totalDlq += Math.max(0, row.dlqCount);
		if (row.oldestPendingCreatedAt && row.pendingCount > 0) {
			const ts = Date.parse(row.oldestPendingCreatedAt);
			if (Number.isFinite(ts) && nowMs > ts) {
				const lagSec = Math.floor((nowMs - ts) / 1000);
				if (lagSec > maxOldestLagSeconds) maxOldestLagSeconds = lagSec;
			}
		}
	}

	const healthTone: "healthy" | "warning" | "critical" =
		totalDlq > 0 || maxOldestLagSeconds > 900
			? "critical"
			: totalPending > 100 || maxOldestLagSeconds > 120
				? "warning"
				: "healthy";

	return {
		totalPending,
		totalDelivered,
		totalDlq,
		maxOldestLagSeconds,
		healthTone,
		queues: [...rows].sort((a, b) => b.dlqCount - a.dlqCount || b.pendingCount - a.pendingCount),
	};
}

export function buildOutboxDlqReplaySql(options: {
	readonly queueName?: string;
	readonly eventIds?: readonly string[];
	readonly limit?: number;
}): string {
	const limit = Math.max(1, Math.min(Math.trunc(options.limit ?? 100), 1000));
	const clauses: string[] = [`"status" = 'dlq'`];

	if (options.queueName !== undefined && options.queueName.trim().length > 0) {
		const q = assertPgIdent(options.queueName, "queueName");
		clauses.push(`"queue_name" = '${escapeSqlLiteral(q)}'`);
	}

	if (options.eventIds && options.eventIds.length > 0) {
		const validatedIds = options.eventIds.map((id) => {
			const trimmed = id.trim();
			if (!SAFE_BIGINT_ID_RE.test(trimmed)) {
				throw new Error(`Invalid outbox event bigint ID: ${id}`);
			}
			return trimmed;
		});
		clauses.push(`"event_id" IN (${validatedIds.join(", ")})`);
	}

	return [
		`WITH "candidates" AS (`,
		`  SELECT "event_id"`,
		`  FROM "public"."supacloud_outbox_deliveries"`,
		`  WHERE ${clauses.join(" AND ")}`,
		`  ORDER BY "event_id" ASC`,
		`  LIMIT ${limit}`,
		`)`,
		`UPDATE "public"."supacloud_outbox_deliveries" AS d`,
		`SET "status" = 'pending',`,
		`    "attempts" = 0,`,
		`    "next_attempt_at" = CURRENT_TIMESTAMP,`,
		`    "updated_at" = CURRENT_TIMESTAMP`,
		`FROM "candidates" AS c`,
		`WHERE d."event_id" = c."event_id"`,
		`RETURNING d."event_id", d."queue_name";`,
	].join("\n");
}

// ============================================================================
// 2. Soft-Delete Recycle Inspection & Audited Restore SQL Builders
// ============================================================================

export function buildSoftDeleteRecycleInspectionSql(options: {
	readonly schema?: string;
	readonly table: string;
	readonly deletedAtColumn?: string;
	readonly limit?: number;
}): string {
	const schema = assertPgIdent(options.schema ?? "public", "schema");
	const table = assertPgIdent(options.table, "table");
	const deletedCol = assertPgIdent(options.deletedAtColumn ?? "deleted_at", "deletedAtColumn");
	const limit = Math.max(1, Math.min(Math.trunc(options.limit ?? 50), 500));

	return [
		`BEGIN;`,
		`SELECT pg_catalog.set_config('supacloud.include_deleted', 'on', true);`,
		`SELECT * FROM ${quotePgIdent(schema)}.${quotePgIdent(table)}`,
		`WHERE ${quotePgIdent(deletedCol)} IS NOT NULL`,
		`ORDER BY ${quotePgIdent(deletedCol)} DESC`,
		`LIMIT ${limit};`,
		`COMMIT;`,
	].join("\n");
}

export function buildSoftDeleteRestoreSql(options: {
	readonly schema?: string;
	readonly table: string;
	readonly recordId: string;
}): string {
	const schema = assertPgIdent(options.schema ?? "public", "schema");
	const table = assertPgIdent(options.table, "table");
	const trimmedId = options.recordId.trim();
	if (!trimmedId || trimmedId.length > 256) {
		throw new Error("Invalid recordId for soft-delete restore");
	}
	const rpcName = assertPgIdent(`restore_${table}`, "restoreRpc");
	return `SELECT ${quotePgIdent(schema)}.${quotePgIdent(rpcName)}('${escapeSqlLiteral(trimmedId)}');`;
}

// ============================================================================
// 3. Contract Snapshot Breaking-Change Preflight Analyzer
// ============================================================================

export interface ContractSnapshotModelField {
	readonly name: string;
	readonly type: string;
	readonly optional?: boolean;
}

export interface ContractSnapshotModel {
	readonly name: string;
	readonly table: string;
	readonly fields: readonly ContractSnapshotModelField[];
}

export interface ContractSnapshotRoute {
	readonly method: string;
	readonly path: string;
	readonly permission?: string | null;
}

export interface ContractSnapshotCommand {
	readonly name: string;
	readonly permission?: string | null;
	readonly idempotency?: "required" | "none";
}

export interface ContractSnapshotDocument {
	readonly models?: readonly ContractSnapshotModel[];
	readonly routes?: readonly ContractSnapshotRoute[];
	readonly commands?: readonly ContractSnapshotCommand[];
}

export interface ContractPreflightFinding {
	readonly severity: "breaking" | "additive";
	readonly category: "model" | "field" | "route" | "command";
	readonly subject: string;
	readonly summaryKey: string;
	readonly detail: string;
}

export interface ContractPreflightReport {
	readonly safeToPromote: boolean;
	readonly breakingCount: number;
	readonly additiveCount: number;
	readonly findings: readonly ContractPreflightFinding[];
}

export function analyzeContractSnapshotPreflight(
	baseline: ContractSnapshotDocument,
	candidate: ContractSnapshotDocument,
): ContractPreflightReport {
	const findings: ContractPreflightFinding[] = [];

	const baseModels = new Map((baseline.models ?? []).map((m) => [m.table, m]));
	const nextModels = new Map((candidate.models ?? []).map((m) => [m.table, m]));

	for (const [table, baseModel] of baseModels.entries()) {
		const nextModel = nextModels.get(table);
		if (!nextModel) {
			findings.push({
				severity: "breaking",
				category: "model",
				subject: table,
				summaryKey: "data_plane_governance.breaking_table_removed",
				detail: `Model ${baseModel.name} (${table}) was removed`,
			});
			continue;
		}
		const baseFields = new Map(baseModel.fields.map((f) => [f.name, f]));
		const nextFields = new Map(nextModel.fields.map((f) => [f.name, f]));

		for (const [fieldName, baseField] of baseFields.entries()) {
			const nextField = nextFields.get(fieldName);
			if (!nextField) {
				findings.push({
					severity: "breaking",
					category: "field",
					subject: `${table}.${fieldName}`,
					summaryKey: "data_plane_governance.breaking_field_removed",
					detail: `Field ${table}.${fieldName} was removed`,
				});
			} else if (baseField.type !== nextField.type) {
				findings.push({
					severity: "breaking",
					category: "field",
					subject: `${table}.${fieldName}`,
					summaryKey: "data_plane_governance.breaking_field_type_changed",
					detail: `Field ${table}.${fieldName} changed type ${baseField.type} -> ${nextField.type}`,
				});
			} else if (baseField.optional === true && nextField.optional === false) {
				findings.push({
					severity: "breaking",
					category: "field",
					subject: `${table}.${fieldName}`,
					summaryKey: "data_plane_governance.breaking_field_tightened",
					detail: `Field ${table}.${fieldName} tightened from optional to required`,
				});
			}
		}

		for (const [fieldName, nextField] of nextFields.entries()) {
			if (!baseFields.has(fieldName)) {
				findings.push({
					severity: nextField.optional === false ? "breaking" : "additive",
					category: "field",
					subject: `${table}.${fieldName}`,
					summaryKey:
						nextField.optional === false
							? "data_plane_governance.breaking_required_field_added"
							: "data_plane_governance.additive_field_added",
					detail: `Added field ${table}.${fieldName} (${nextField.type})`,
				});
			}
		}
	}

	for (const [table, nextModel] of nextModels.entries()) {
		if (!baseModels.has(table)) {
			findings.push({
				severity: "additive",
				category: "model",
				subject: table,
				summaryKey: "data_plane_governance.additive_table_added",
				detail: `Added model ${nextModel.name} (${table})`,
			});
		}
	}

	const routeKey = (r: ContractSnapshotRoute): string => `${r.method.toUpperCase()} ${r.path}`;
	const baseRoutes = new Map((baseline.routes ?? []).map((r) => [routeKey(r), r]));
	const nextRoutes = new Map((candidate.routes ?? []).map((r) => [routeKey(r), r]));

	for (const [rk] of baseRoutes.entries()) {
		if (!nextRoutes.has(rk)) {
			findings.push({
				severity: "breaking",
				category: "route",
				subject: rk,
				summaryKey: "data_plane_governance.breaking_route_removed",
				detail: `HTTP route ${rk} was removed`,
			});
		}
	}
	for (const [rk] of nextRoutes.entries()) {
		if (!baseRoutes.has(rk)) {
			findings.push({
				severity: "additive",
				category: "route",
				subject: rk,
				summaryKey: "data_plane_governance.additive_route_added",
				detail: `Added HTTP route ${rk}`,
			});
		}
	}

	const baseCmds = new Map((baseline.commands ?? []).map((c) => [c.name, c]));
	const nextCmds = new Map((candidate.commands ?? []).map((c) => [c.name, c]));

	for (const [cmdName, baseCmd] of baseCmds.entries()) {
		const nextCmd = nextCmds.get(cmdName);
		if (!nextCmd) {
			findings.push({
				severity: "breaking",
				category: "command",
				subject: cmdName,
				summaryKey: "data_plane_governance.breaking_command_removed",
				detail: `Command ${cmdName} was removed`,
			});
		} else if (baseCmd.idempotency === "required" && nextCmd.idempotency === "none") {
			findings.push({
				severity: "breaking",
				category: "command",
				subject: cmdName,
				summaryKey: "data_plane_governance.breaking_idempotency_weakened",
				detail: `Command ${cmdName} weakened idempotency from required to none`,
			});
		}
	}

	const breakingCount = findings.filter((f) => f.severity === "breaking").length;
	const additiveCount = findings.filter((f) => f.severity === "additive").length;

	return {
		safeToPromote: breakingCount === 0,
		breakingCount,
		additiveCount,
		findings,
	};
}
