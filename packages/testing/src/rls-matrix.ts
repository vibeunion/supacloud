/**
 * Declarative multi-role RLS matrix runner and assertions.
 *
 * Executes every `(table, roleContext, operation)` probe inside its own isolated
 * `withRollbackTransaction` so PostgreSQL `SET LOCAL ROLE` and `request.jwt.claims`
 * never leak across probes or leave persisted test state.
 */
import { withRollbackTransaction, type SqlExecutor } from "./db";
import type { DataCatalogModelLike } from "./factory";

const PG_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;

function assertIdentifier(value: string, label: string): string {
  if (!PG_IDENTIFIER.test(value)) {
    throw new TypeError(`Invalid PostgreSQL ${label}: ${JSON.stringify(value)}`);
  }
  return `"${value}"`;
}

export type RlsOperation = "select" | "insert" | "update" | "delete";
export type RlsExpectedOutcome = "allow" | "deny" | "empty";
export type RlsActualOutcome = "allowed" | "denied" | "filtered_empty";

export interface RlsRoleContext {
  readonly label: string;
  readonly role: string;
  readonly jwtClaims?: Record<string, unknown>;
}

export interface RlsProbeStatement {
  readonly sql: string;
  readonly params?: unknown[];
}

export interface RlsTableProbeSpec {
  readonly schema?: string;
  readonly table: string;
  /** Optional setup SQL run before setting role/claims (runs inside the same rollback tx). */
  readonly seedSql?: RlsProbeStatement;
  readonly probes: Partial<Record<RlsOperation, RlsProbeStatement | ((ctx: RlsRoleContext) => RlsProbeStatement)>>;
  /** Expected outcome keyed by `roleContext.label` and operation. */
  readonly expectations: Record<string, Partial<Record<RlsOperation, RlsExpectedOutcome>>>;
}

export interface RlsMatrixSpec {
  readonly roles: readonly RlsRoleContext[];
  readonly tables: readonly RlsTableProbeSpec[];
}

export interface RlsMatrixCellResult {
  readonly schema: string;
  readonly table: string;
  readonly roleLabel: string;
  readonly role: string;
  readonly operation: RlsOperation;
  readonly expected: RlsExpectedOutcome;
  readonly actual: RlsActualOutcome;
  readonly passed: boolean;
  readonly rowCount: number;
  readonly error?: string;
}

export interface RlsMatrixReport {
  readonly passed: boolean;
  readonly total: number;
  readonly failedCount: number;
  readonly results: readonly RlsMatrixCellResult[];
}

const ALL_OPERATIONS: readonly RlsOperation[] = ["select", "insert", "update", "delete"];

function matchesExpected(expected: RlsExpectedOutcome, actual: RlsActualOutcome): boolean {
  if (expected === "allow") return actual === "allowed";
  if (expected === "empty") return actual === "filtered_empty";
  return actual === "denied" || actual === "filtered_empty";
}

function defaultSelectProbe(schema: string, table: string): RlsProbeStatement {
  const qSchema = assertIdentifier(schema, "schema");
  const qTable = assertIdentifier(table, "table");
  return { sql: `SELECT * FROM ${qSchema}.${qTable} LIMIT 5` };
}

export async function runRlsMatrix(
  executor: SqlExecutor,
  spec: RlsMatrixSpec,
): Promise<RlsMatrixReport> {
  const results: RlsMatrixCellResult[] = [];

  for (const tableSpec of spec.tables) {
    const schema = tableSpec.schema ?? "public";
    assertIdentifier(schema, "schema");
    assertIdentifier(tableSpec.table, "table");

    for (const roleContext of spec.roles) {
      const tableExpectations = tableSpec.expectations[roleContext.label] ?? {};
      for (const operation of ALL_OPERATIONS) {
        const expected = tableExpectations[operation];
        if (!expected) continue;

        const probeEntry = tableSpec.probes[operation];
        const statement = typeof probeEntry === "function"
          ? probeEntry(roleContext)
          : probeEntry ?? (operation === "select" ? defaultSelectProbe(schema, tableSpec.table) : undefined);

        if (!statement) {
          throw new Error(
            `runRlsMatrix: missing probe statement for ${schema}.${tableSpec.table} (${operation})`,
          );
        }

        let actual: RlsActualOutcome = "denied";
        let rowCount = 0;
        let errMessage: string | undefined;

        await withRollbackTransaction(executor, async (tx) => {
          if (tableSpec.seedSql) {
            await tx.query("SAVEPOINT rls_seed");
            await tx.query(tableSpec.seedSql.sql, tableSpec.seedSql.params);
          }
          await tx.query(`SET LOCAL ROLE ${assertIdentifier(roleContext.role, "role")}`);
          if (roleContext.jwtClaims !== undefined) {
            await tx.query(
              "SELECT set_config('request.jwt.claims', $1, true)",
              [JSON.stringify(roleContext.jwtClaims)],
            );
          }
          try {
            const rows = await tx.query(statement.sql, statement.params);
            rowCount = Array.isArray(rows) ? rows.length : 0;
            actual = rowCount > 0 ? "allowed" : "filtered_empty";
          } catch (error) {
            actual = "denied";
            errMessage = error instanceof Error ? error.message : String(error);
          }
        });

        results.push({
          schema,
          table: tableSpec.table,
          roleLabel: roleContext.label,
          role: roleContext.role,
          operation,
          expected,
          actual,
          passed: matchesExpected(expected, actual),
          rowCount,
          ...(errMessage !== undefined ? { error: errMessage } : {}),
        });
      }
    }
  }

  const failedCount = results.filter((entry) => !entry.passed).length;
  return {
    passed: failedCount === 0,
    total: results.length,
    failedCount,
    results,
  };
}

export function formatRlsMatrixFailures(report: RlsMatrixReport): string {
  const failures = report.results.filter((entry) => !entry.passed);
  if (failures.length === 0) return "All RLS matrix probes passed.";
  return failures
    .map(
      (entry) =>
        `- ${entry.schema}.${entry.table} [${entry.roleLabel} (${entry.role})] ${entry.operation.toUpperCase()}: expected=${entry.expected}, actual=${entry.actual} (rows=${entry.rowCount})${entry.error ? ` — ${entry.error}` : ""}`,
    )
    .join("\n");
}

export async function assertRlsMatrix(
  executor: SqlExecutor,
  spec: RlsMatrixSpec,
): Promise<RlsMatrixReport> {
  const report = await runRlsMatrix(executor, spec);
  if (!report.passed) {
    throw new Error(`RLS matrix assertion failed (${report.failedCount}/${report.total}):\n${formatRlsMatrixFailures(report)}`);
  }
  return report;
}

export interface DataCatalogLike {
  readonly models: ReadonlyArray<DataCatalogModelLike & { readonly ignored?: boolean }>;
}

/**
 * Derives a default multi-role SELECT matrix spec directly from a `DataCatalogDocument`.
 * Callers supply role contexts and per-table expectations/custom write probes.
 */
export function buildRlsMatrixFromCatalog(
  catalog: DataCatalogLike,
  roles: readonly RlsRoleContext[],
  options: {
    defaultExpectationsByRole?: Record<string, Partial<Record<RlsOperation, RlsExpectedOutcome>>>;
    overridesByTable?: Record<string, Omit<Partial<RlsTableProbeSpec>, "table">>;
  } = {},
): RlsMatrixSpec {
  const defaultExpectations = options.defaultExpectationsByRole ?? {};
  const tables: RlsTableProbeSpec[] = [];

  for (const model of catalog.models) {
    if (model.ignored) continue;
    const key = `${model.schema}.${model.table}`;
    const override = options.overridesByTable?.[key] ?? options.overridesByTable?.[model.table];
    const mergedExpectations: Record<string, Partial<Record<RlsOperation, RlsExpectedOutcome>>> = {};
    for (const role of roles) {
      mergedExpectations[role.label] = {
        ...defaultExpectations[role.label],
        ...override?.expectations?.[role.label],
      };
    }
    tables.push({
      schema: model.schema,
      table: model.table,
      ...(override?.seedSql ? { seedSql: override.seedSql } : {}),
      probes: {
        select: defaultSelectProbe(model.schema, model.table),
        ...override?.probes,
      },
      expectations: mergedExpectations,
    });
  }

  return { roles, tables };
}
