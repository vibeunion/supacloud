import {
  classifyTrivialRlsPredicateAst,
  extractRlsPredicateColumnsAst,
  extractSqlSelectAccessPathsAst,
  findUnwrappedRlsAuthCallsAst,
  parseSqlDdlForRlsLint,
  parseZModelIr,
  type SqlAccessPlanModelMeta,
} from "@supacloud/db";
import {
  isRustAstEngineAvailable,
  runRustAstBatchAsync,
  type RustLinqTableAccessPathDto,
} from "./rust-ast-engine";
import type { SqlPrepareQuerySpec } from "./sql-prepare-verify";
import {
  buildLinqCatalogRequest,
  compileLinqMappedModule,
  type LinqCatalogLike,
} from "./structured-telemetry-aot";
import type { Diagnostic } from "./types";
import { COMPILER_DIAGNOSTIC_CODES } from "./validate";

export type RlsPolicySqlCommand =
  | "select" | "insert" | "update" | "delete" | "all"
  | "SELECT" | "INSERT" | "UPDATE" | "DELETE" | "ALL";

export interface RlsIndexLintPolicyInput {
  readonly schema?: string;
  readonly table: string;
  readonly name?: string;
  readonly policyName?: string;
  readonly command?: RlsPolicySqlCommand;
  readonly role?: string;
  readonly roles?: readonly string[];
  readonly permissive?: boolean;
  readonly usingExpr?: string;
  readonly checkExpr?: string;
  readonly withCheckExpr?: string;
}

export interface RlsIndexLintIndexInput {
  readonly schema?: string;
  readonly table: string;
  readonly columns: readonly string[];
  readonly method?: string;
  readonly name?: string;
  readonly unique?: boolean;
}

export interface RlsIndexLintForeignKeyInput {
  readonly schema?: string;
  readonly table: string;
  readonly columns: readonly string[];
  readonly targetTable?: string;
  readonly referencedTable?: string;
  readonly constraintName?: string;
}

export interface RlsIndexLintCatalogModelLike {
  readonly name: string;
  readonly schema: string;
  readonly table: string;
  readonly ignored?: boolean;
  readonly primaryKey?: readonly string[];
  readonly fields: ReadonlyArray<{
    readonly name: string;
    readonly column: string;
    readonly kind: string;
    readonly id?: boolean;
    readonly unique?: boolean;
    readonly relationFromFields?: readonly string[];
  }>;
}

export interface LintRlsIndexesInput {
  readonly file?: string;
  readonly zmodelText?: string;
  readonly indexSql?: string;
  readonly policySql?: string;
  readonly policies?: readonly RlsIndexLintPolicyInput[];
  readonly indexes?: readonly RlsIndexLintIndexInput[];
  readonly foreignKeys?: readonly RlsIndexLintForeignKeyInput[];
  readonly models?: readonly RlsIndexLintCatalogModelLike[];
}

export const SPLINTER_DIAGNOSTIC_CODES = Object.freeze({
  "database-unindexed-foreign-key": {
    code: "SC4234",
    splinterRule: "0001_unindexed_foreign_keys",
  },
  "database-rls-auth-initplan": {
    code: "SC4235",
    splinterRule: "0003_auth_rls_initplan",
  },
  "database-rls-multiple-permissive-policies": {
    code: "SC4236",
    splinterRule: "0006_multiple_permissive_policies",
  },
  "database-rls-policy-always-true": {
    code: "SC4237",
    splinterRule: "0024_rls_policy_always_true",
  },
} as const);

function normalizeIdent(raw: string | undefined): string {
  return (raw ?? "").trim().replace(/^"+|"+$/g, "");
}

function tableKey(schema: string | undefined, table: string): string {
  return `${normalizeIdent(schema || "public") || "public"}.${normalizeIdent(table)}`;
}

/** Parses `model ... { ... }` blocks from ZModel source via canonical `parseZModelIr` for tables, columns, indexes, and `@relation(fields: [...])` FKs. */
function parseZModelTablesAndIndexes(zmodelText: string): {
  tablesByModel: Map<string, string>;
  columnsByTable: Map<string, Set<string>>;
  indexes: RlsIndexLintIndexInput[];
  foreignKeys: RlsIndexLintForeignKeyInput[];
} {
  const tablesByModel = new Map<string, string>();
  const columnsByTable = new Map<string, Set<string>>();
  const indexes: RlsIndexLintIndexInput[] = [];
  const foreignKeys: RlsIndexLintForeignKeyInput[] = [];

  const ir = parseZModelIr(zmodelText);
  for (const model of ir.models) {
    if (model.ignored) continue;
    const key = tableKey(model.schema, model.table);
    tablesByModel.set(model.modelName, key);
    columnsByTable.set(key, new Set(model.fieldToColumn.values()));
    for (const idx of model.indexes) {
      indexes.push({
        schema: idx.schema,
        table: idx.table,
        columns: [...idx.columns],
        method: idx.method,
        unique: idx.unique,
      });
    }
    for (const fk of model.foreignKeys) {
      foreignKeys.push({
        schema: fk.schema,
        table: fk.table,
        columns: [...fk.columns],
        targetTable: fk.targetModel,
        constraintName: fk.constraintName,
      });
    }
  }

  return { tablesByModel, columnsByTable, indexes, foreignKeys };
}

/**
 * Extracts likely base-table predicate column names from a PostgreSQL RLS expression.
 * Filters out SQL keywords, string/numeric literals, schema-qualified calls (auth.uid()),
 * function invocations, and correlated EXISTS subquery inner tables.
 */
export function extractPredicateColumnsFromRlsExpr(
  expr: string,
  tableName: string,
  knownColumns?: ReadonlySet<string>,
): string[] {
  return extractRlsPredicateColumnsAst(expr, tableName, knownColumns);
}

export function lintRlsIndexes(input: LintRlsIndexesInput): Diagnostic[] {
  const columnsByTable = new Map<string, Set<string>>();
  const allIndexes: RlsIndexLintIndexInput[] = [...(input.indexes ?? [])];
  const allPolicies: RlsIndexLintPolicyInput[] = [...(input.policies ?? [])];

  if (input.models) {
    for (const model of input.models) {
      if (model.ignored) continue;
      const key = tableKey(model.schema, model.table);
      const cols = columnsByTable.get(key) ?? new Set<string>();
      for (const field of model.fields) {
        if (field.kind === "relation") continue;
        cols.add(field.column);
        if (field.id || field.unique) {
          allIndexes.push({ schema: model.schema, table: model.table, columns: [field.column], method: "btree" });
        }
      }
      if (model.primaryKey && model.primaryKey.length > 0) {
        allIndexes.push({ schema: model.schema, table: model.table, columns: [...model.primaryKey], method: "btree" });
      }
      columnsByTable.set(key, cols);
    }
  }

  if (input.zmodelText) {
    const parsed = parseZModelTablesAndIndexes(input.zmodelText);
    for (const [key, cols] of parsed.columnsByTable) {
      const existing = columnsByTable.get(key) ?? new Set<string>();
      for (const c of cols) existing.add(c);
      columnsByTable.set(key, existing);
    }
    allIndexes.push(...parsed.indexes);
  }

  const parsedIndexDdl = input.indexSql ? parseSqlDdlForRlsLint(input.indexSql) : undefined;
  if (parsedIndexDdl) {
    allIndexes.push(...parsedIndexDdl.indexes);
  }
  if (input.policySql) {
    const parsedPolicyDdl = input.policySql === input.indexSql && parsedIndexDdl
      ? parsedIndexDdl
      : parseSqlDdlForRlsLint(input.policySql);
    allPolicies.push(...parsedPolicyDdl.policies);
  }

  // Group leading indexed columns by table (a column is covered if it is the 1st key of a B-tree/hash/gin index).
  const indexedColumnsByTable = new Map<string, Set<string>>();
  for (const idx of allIndexes) {
    if (idx.columns.length === 0) continue;
    const key = tableKey(idx.schema, idx.table);
    const set = indexedColumnsByTable.get(key) ?? new Set<string>();
    const leading = normalizeIdent(idx.columns[0]!);
    set.add(leading);
    indexedColumnsByTable.set(key, set);
  }

  const diagnostics: Diagnostic[] = [];
  const emittedKeys = new Set<string>();

  const PLATFORM_MANAGED_SCHEMAS = new Set([
    "storage",
    "auth",
    "realtime",
    "vault",
    "pgmq",
    "pg_catalog",
    "information_schema",
  ]);

  for (const policy of allPolicies) {
    const schema = normalizeIdent(policy.schema || "public");
    if (PLATFORM_MANAGED_SCHEMAS.has(schema.toLowerCase())) continue;
    const table = normalizeIdent(policy.table);
    const key = tableKey(schema, table);
    const knownColumns = columnsByTable.get(key);
    const indexedLeadingCols = indexedColumnsByTable.get(key) ?? new Set<string>();

    // Only USING predicates scan existing table rows (`WITH CHECK` evaluates single in-memory NEW tuples).
    const scanExpr = (policy.usingExpr ?? "").trim();
    if (!scanExpr) continue;

    const referenced = extractPredicateColumnsFromRlsExpr(scanExpr, table, knownColumns);
    for (const column of referenced) {
      if (indexedLeadingCols.has(column)) continue;
      const policyLabel = normalizeIdent(policy.name ?? policy.policyName) || "unnamed_policy";
      const dedupeKey = `${key}:${column}:${policyLabel}`;
      if (emittedKeys.has(dedupeKey)) continue;
      emittedKeys.add(dedupeKey);

      const idxName = `idx_${table}_${column}_rls`;
      const fixSql = `CREATE INDEX CONCURRENTLY IF NOT EXISTS "${idxName}" ON "${schema}"."${table}" ("${column}");`;

      diagnostics.push({
        severity: "warn",
        code: "database-rls-missing-index",
        errorCode: "SC4101",
        ...(input.file ? { file: input.file } : {}),
        message: `RLS policy "${policyLabel}" on ${schema}.${table} filters by "${column}", which has no leading B-tree index.`,
        suggestion: `Add an index on ${schema}.${table}(${column}) to avoid sequential scans under RLS: ${fixSql}`,
        evidence: [
          {
            kind: "declaration",
            source: `${schema}.${table}.${column}`,
            detail: `Policy "${policyLabel}" references column "${column}" in RLS predicate.`,
          },
          {
            kind: "suggestion",
            detail: fixSql,
          },
        ],
      });
    }
  }

  return diagnostics;
}

/**
 * Finds un-hoisted `auth.uid()`, `auth.jwt()`, `auth.role()`, `auth.email()`, or `current_setting(...)`
 * invocations in an RLS expression that are NOT enclosed inside a `(SELECT ...)` scalar InitPlan subquery.
 */
export function findUnwrappedRlsAuthCalls(expr: string): string[] {
  return findUnwrappedRlsAuthCallsAst(expr);
}

function expandPolicyCommands(cmd: RlsPolicySqlCommand | undefined): Array<"select" | "insert" | "update" | "delete"> {
  const normalized = (cmd ?? "all").toLowerCase() as "select" | "insert" | "update" | "delete" | "all";
  if (normalized === "all") return ["select", "insert", "update", "delete"];
  return [normalized];
}

function indexCoversForeignKeyPrefix(
  indexCols: readonly string[],
  fkCols: readonly string[],
): boolean {
  if (indexCols.length < fkCols.length || fkCols.length === 0) return false;
  for (let i = 0; i < fkCols.length; i += 1) {
    if (normalizeIdent(indexCols[i]!) !== normalizeIdent(fkCols[i]!)) {
      return false;
    }
  }
  return true;
}

/**
 * Static compile-time implementation of the 4 core `supabase/splinter` database performance & security rules:
 * - `0001_unindexed_foreign_keys` (`SC4234`)
 * - `0003_auth_rls_initplan` (`SC4235`)
 * - `0006_multiple_permissive_policies` (`SC4236`)
 * - `0024_rls_policy_always_true` (`SC4237`)
 */
export function lintSplinterRules(input: LintRlsIndexesInput): Diagnostic[] {
  const allIndexes: RlsIndexLintIndexInput[] = [...(input.indexes ?? [])];
  const allForeignKeys: RlsIndexLintForeignKeyInput[] = [...(input.foreignKeys ?? [])];
  const rawPolicies: RlsIndexLintPolicyInput[] = [];

  if (input.models) {
    for (const model of input.models) {
      if (model.ignored) continue;
      const fieldToCol = new Map<string, string>();
      for (const field of model.fields) {
        if (field.kind !== "relation") {
          fieldToCol.set(field.name, field.column);
          if (field.id || field.unique) {
            allIndexes.push({ schema: model.schema, table: model.table, columns: [field.column], method: "btree" });
          }
        }
      }
      if (model.primaryKey && model.primaryKey.length > 0) {
        allIndexes.push({ schema: model.schema, table: model.table, columns: [...model.primaryKey], method: "btree" });
      }
      for (const field of model.fields) {
        if (field.relationFromFields && field.relationFromFields.length > 0) {
          allForeignKeys.push({
            schema: model.schema,
            table: model.table,
            columns: field.relationFromFields.map((f) => fieldToCol.get(f) ?? f),
            constraintName: `${model.table}_${field.name}_fkey`,
          });
        }
      }
    }
  }

  if (input.zmodelText) {
    const parsed = parseZModelTablesAndIndexes(input.zmodelText);
    allIndexes.push(...parsed.indexes);
    allForeignKeys.push(...parsed.foreignKeys);
  }

  const parsedIndexDdl = input.indexSql ? parseSqlDdlForRlsLint(input.indexSql) : undefined;
  if (parsedIndexDdl) {
    allIndexes.push(...parsedIndexDdl.indexes);
    allForeignKeys.push(...parsedIndexDdl.foreignKeys);
  }
  const parsedPolicyDdl = input.policySql
    ? (input.policySql === input.indexSql && parsedIndexDdl ? parsedIndexDdl : parseSqlDdlForRlsLint(input.policySql))
    : undefined;
  if (parsedPolicyDdl && input.policySql !== input.indexSql) {
    allForeignKeys.push(...parsedPolicyDdl.foreignKeys);
  }

  if (input.policies) {
    rawPolicies.push(...input.policies);
  }
  if (parsedPolicyDdl) {
    rawPolicies.push(...parsedPolicyDdl.policies);
  }

  // Deduplicate policies by `(schema.table, policyName, role)` so projected ZModel policies
  // that are already materialized in SQL migrations are never counted twice.
  const dedupedPolicies: Array<RlsIndexLintPolicyInput & { readonly name: string; readonly role: string; readonly command: "select" | "insert" | "update" | "delete" | "all" }> = [];
  const seenPolicyKeys = new Set<string>();
  for (const policy of rawPolicies) {
    const schema = normalizeIdent(policy.schema || "public") || "public";
    const table = normalizeIdent(policy.table);
    const resolvedName = normalizeIdent(policy.name ?? policy.policyName) || "unnamed_policy";
    const resolvedCmd = (policy.command ?? "all").toLowerCase() as "select" | "insert" | "update" | "delete" | "all";
    const resolvedCheck = policy.checkExpr ?? policy.withCheckExpr;
    const roleList = policy.roles && policy.roles.length > 0
      ? policy.roles
      : [policy.role || "public"];
    for (const rawRole of roleList) {
      const role = (normalizeIdent(rawRole) || "public").toLowerCase();
      const pKey = `${schema}.${table}:${resolvedName}:${role}:${resolvedCmd}`;
      if (seenPolicyKeys.has(pKey)) continue;
      seenPolicyKeys.add(pKey);
      dedupedPolicies.push({
        ...policy,
        schema,
        table,
        name: resolvedName,
        role,
        command: resolvedCmd,
        ...(resolvedCheck !== undefined ? { checkExpr: resolvedCheck } : {}),
      });
    }
  }

  const indexesByTable = new Map<string, RlsIndexLintIndexInput[]>();
  for (const idx of allIndexes) {
    if (idx.columns.length === 0) continue;
    const key = tableKey(idx.schema, idx.table);
    const list = indexesByTable.get(key) ?? [];
    list.push(idx);
    indexesByTable.set(key, list);
  }

  const diagnostics: Diagnostic[] = [];

  // Rule 1: 0001_unindexed_foreign_keys (SC4234)
  const seenFkKeys = new Set<string>();
  for (const fk of allForeignKeys) {
    if (fk.columns.length === 0) continue;
    const schema = normalizeIdent(fk.schema || "public");
    const table = normalizeIdent(fk.table);
    const key = tableKey(schema, table);
    const colsNormalized = fk.columns.map(normalizeIdent);
    const fkDedupe = `${key}:(${colsNormalized.join(",")})`;
    if (seenFkKeys.has(fkDedupe)) continue;
    seenFkKeys.add(fkDedupe);

    const tableIndexes = indexesByTable.get(key) ?? [];
    const covered = tableIndexes.some((idx) => indexCoversForeignKeyPrefix(idx.columns, colsNormalized));
    if (!covered) {
      const idxName = `idx_${table}_${colsNormalized.join("_")}_fk`;
      const quotedCols = colsNormalized.map((c) => `"${c}"`).join(", ");
      const fixSql = `CREATE INDEX CONCURRENTLY IF NOT EXISTS "${idxName}" ON "${schema}"."${table}" (${quotedCols});`;
      diagnostics.push({
        severity: "warn",
        code: "database-unindexed-foreign-key",
        errorCode: SPLINTER_DIAGNOSTIC_CODES["database-unindexed-foreign-key"].code,
        ...(input.file ? { file: input.file } : {}),
        message: `Foreign key (${colsNormalized.join(", ")}) on ${schema}.${table} has no covering leading B-tree index (splinter 0001_unindexed_foreign_keys).`,
        suggestion: `Add an index on ${schema}.${table}(${colsNormalized.join(", ")}) to prevent sequential scans on parent UPDATE/DELETE cascades and joins: ${fixSql}`,
        evidence: [
          {
            kind: "declaration",
            source: `${schema}.${table}(${colsNormalized.join(", ")})`,
            detail: (fk.targetTable ?? fk.referencedTable)
              ? `Foreign key references ${fk.targetTable ?? fk.referencedTable} without a leading index.`
              : `Foreign key columns (${colsNormalized.join(", ")}) lack a leading index.`,
          },
          {
            kind: "suggestion",
            detail: fixSql,
          },
        ],
      });
    }
  }

  // Rule 2: 0003_auth_rls_initplan (SC4235)
  for (const policy of dedupedPolicies) {
    const schema = policy.schema ?? "public";
    const table = policy.table;
    const unwrapped = new Set<string>([
      ...(policy.usingExpr ? findUnwrappedRlsAuthCalls(policy.usingExpr) : []),
      ...(policy.checkExpr ? findUnwrappedRlsAuthCalls(policy.checkExpr) : []),
    ]);
    if (unwrapped.size > 0) {
      const callList = [...unwrapped].sort().join(", ");
      diagnostics.push({
        severity: "warn",
        code: "database-rls-auth-initplan",
        errorCode: SPLINTER_DIAGNOSTIC_CODES["database-rls-auth-initplan"].code,
        ...(input.file ? { file: input.file } : {}),
        message: `RLS policy "${policy.name}" on ${schema}.${table} calls ${callList} without a (SELECT ...) InitPlan wrapper (splinter 0003_auth_rls_initplan).`,
        suggestion: `Wrap session/JWT functions in an uncorrelated scalar subquery (e.g. (SELECT auth.uid()) or (SELECT current_setting('...', true))) so PostgreSQL evaluates them once per query instead of per row.`,
        evidence: [
          {
            kind: "declaration",
            source: `${schema}.${table}.${policy.name}`,
            detail: `Unwrapped per-row function call(s): ${callList}.`,
          },
        ],
      });
    }
  }

  // Rule 3: 0006_multiple_permissive_policies (SC4236)
  const permissivePoliciesByTable = new Map<string, RlsIndexLintPolicyInput[]>();
  for (const policy of dedupedPolicies) {
    if (policy.permissive === false) continue;
    const key = tableKey(policy.schema, policy.table);
    const list = permissivePoliciesByTable.get(key) ?? [];
    list.push(policy);
    permissivePoliciesByTable.set(key, list);
  }

  for (const [tKey, policies] of permissivePoliciesByTable) {
    if (policies.length < 2) continue;
    const concreteRoles = new Set<string>();
    for (const p of policies) {
      const r = (p.role ?? "public").toLowerCase();
      if (r !== "public") concreteRoles.add(r);
    }
    const effectiveRolesToCheck = concreteRoles.size > 0 ? [...concreteRoles, "public"] : ["public"];
    const reportedPairs = new Set<string>();

    for (const role of effectiveRolesToCheck) {
      for (const cmd of ["select", "insert", "update", "delete"] as const) {
        const matching = policies.filter((p) => {
          const pRole = (p.role ?? "public").toLowerCase();
          const roleMatches = role === "public" ? pRole === "public" : (pRole === role || pRole === "public");
          if (!roleMatches) return false;
          return expandPolicyCommands(p.command).includes(cmd);
        });
        const uniqueNames = [...new Set(matching.map((p) => p.name))].sort();
        if (uniqueNames.length >= 2) {
          const pairSig = `${tKey}:${cmd}:${uniqueNames.join("|")}`;
          if (reportedPairs.has(pairSig)) continue;
          reportedPairs.add(pairSig);
          diagnostics.push({
            severity: "warn",
            code: "database-rls-multiple-permissive-policies",
            errorCode: SPLINTER_DIAGNOSTIC_CODES["database-rls-multiple-permissive-policies"].code,
            ...(input.file ? { file: input.file } : {}),
            message: `Table ${tKey} has multiple permissive RLS policies (${uniqueNames.map((n) => `"${n}"`).join(", ")}) for ${cmd.toUpperCase()} on role "${role}" (splinter 0006_multiple_permissive_policies).`,
            suggestion: `Consolidate overlapping permissive policies for (${tKey}, ${role}, ${cmd.toUpperCase()}) into a single policy with OR, or use AS RESTRICTIVE for mandatory guards.`,
            evidence: [
              {
                kind: "declaration",
                source: tKey,
                role,
                privilege: cmd.toUpperCase(),
                detail: `Overlapping permissive policies: ${uniqueNames.join(", ")}.`,
              },
            ],
          });
        }
      }
    }
  }

  // Rule 4: 0024_rls_policy_always_true (SC4237)
  // Align with Supabase Splinter 0024: only flag client-exposed / public roles
  // (anon, authenticated, public, authenticator), not internal NOLOGIN backend roles,
  // and exempt UPDATE USING (true) row-lock policies fenced by AS RESTRICTIVE ... WITH CHECK (false).
  const EXPOSED_CLIENT_RLS_ROLES = new Set(["public", "anon", "authenticated", "authenticator"]);
  const hasRestrictiveWriteDeny = (schema: string, table: string, role: string, cmd: RlsPolicySqlCommand): boolean => {
    const targetCmds = expandPolicyCommands(cmd).filter((c) => c !== "select");
    return dedupedPolicies.some((candidate) => {
      if (candidate.permissive !== false) return false;
      if ((candidate.schema ?? "public") !== schema || candidate.table !== table) return false;
      const candRole = (candidate.role ?? "public").toLowerCase();
      if (candRole !== role && candRole !== "public") return false;
      const candCmds = expandPolicyCommands(candidate.command);
      if (!targetCmds.every((c) => candCmds.includes(c))) return false;
      return classifyTrivialRlsPredicateAst(candidate.checkExpr) === "always_false";
    });
  };

  for (const policy of dedupedPolicies) {
    if (policy.permissive === false) continue;
    const role = (policy.role ?? "public").toLowerCase();
    if (!EXPOSED_CLIENT_RLS_ROLES.has(role)) continue;
    const cmd = policy.command ?? "all";
    if (cmd === "select") continue;

    const schema = policy.schema ?? "public";
    const table = policy.table;
    const usingAlwaysTrue = classifyTrivialRlsPredicateAst(policy.usingExpr) === "always_true";
    const checkAlwaysTrue = classifyTrivialRlsPredicateAst(policy.checkExpr) === "always_true";
    const fencedRowLockUpdate =
      cmd === "update" && usingAlwaysTrue && !checkAlwaysTrue && hasRestrictiveWriteDeny(schema, table, role, "update");
    const triggered =
      !fencedRowLockUpdate
      && (
        (cmd === "insert" && checkAlwaysTrue)
        || (cmd === "delete" && usingAlwaysTrue)
        || ((cmd === "update" || cmd === "all") && (usingAlwaysTrue || checkAlwaysTrue))
      );

    if (triggered) {
      diagnostics.push({
        severity: "warn",
        code: "database-rls-policy-always-true",
        errorCode: SPLINTER_DIAGNOSTIC_CODES["database-rls-policy-always-true"].code,
        ...(input.file ? { file: input.file } : {}),
        message: `RLS write policy "${policy.name}" (${cmd.toUpperCase()}) on ${schema}.${table} for role "${role}" uses an unconditional literal TRUE predicate (splinter 0024_rls_policy_always_true).`,
        suggestion: `Restrict ${cmd.toUpperCase()} access on ${schema}.${table} with a tenant/owner predicate (e.g. (SELECT (auth.jwt() ->> 'tenant_id')) = tenant_id) or scope administrative bypasses explicitly TO service_role.`,
        evidence: [
          {
            kind: "declaration",
            source: `${schema}.${table}.${policy.name}`,
            role,
            privilege: cmd.toUpperCase(),
            detail: `Unconditional TRUE predicate on mutating RLS policy "${policy.name}".`,
          },
        ],
      });
    }
  }

  return diagnostics;
}

export interface LinqSourceFileInput {
  readonly file: string;
  readonly content: string;
}

export interface PrecompiledLinqAccessPlanInput {
  readonly file: string;
  readonly queryAccessPlan: readonly RustLinqTableAccessPathDto[];
  readonly sourceKind?: "linq" | "sql";
}

export interface EvaluateLinqAccessPlanIndexesInput {
  readonly queries: readonly PrecompiledLinqAccessPlanInput[];
  readonly zmodelText?: string;
  readonly zmodelFile?: string;
  readonly indexSql?: string;
  readonly indexes?: readonly RlsIndexLintIndexInput[];
  readonly models?: readonly RlsIndexLintCatalogModelLike[];
  readonly strict?: boolean;
}

export interface LintLinqQueryIndexesInput {
  readonly linqFiles?: readonly LinqSourceFileInput[];
  readonly readSqlFiles?: readonly LinqSourceFileInput[];
  readonly sqlQueries?: readonly SqlPrepareQuerySpec[];
  readonly precompiledQueries?: readonly PrecompiledLinqAccessPlanInput[];
  readonly zmodelText?: string;
  readonly zmodelFile?: string;
  readonly indexSql?: string;
  readonly indexes?: readonly RlsIndexLintIndexInput[];
  readonly catalog?: LinqCatalogLike;
  readonly models?: readonly RlsIndexLintCatalogModelLike[];
  readonly strict?: boolean;
}

interface NormalizedTableIndex {
  readonly columns: readonly string[];
  readonly method: string;
  readonly unique: boolean;
}

function extractUniqueIndexNamesFromSql(sql: string): Set<string> {
  const names = new Set<string>();
  const re = /\bCREATE\s+UNIQUE\s+INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?(?:"([^"]+)"|([A-Za-z_][A-Za-z0-9_]*))/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(sql)) !== null) {
    const raw = match[1] ?? match[2];
    if (raw) names.add(normalizeIdent(raw));
  }
  return names;
}

function collectIndexesAndColumnFieldMaps(input: {
  readonly zmodelText?: string;
  readonly indexSql?: string;
  readonly indexes?: readonly RlsIndexLintIndexInput[];
  readonly models?: readonly RlsIndexLintCatalogModelLike[];
}): {
  readonly indexesByTable: Map<string, NormalizedTableIndex[]>;
  readonly columnToFieldByTable: Map<string, Map<string, string>>;
} {
  const indexesByTable = new Map<string, NormalizedTableIndex[]>();
  const columnToFieldByTable = new Map<string, Map<string, string>>();

  const pushIdx = (schema: string | undefined, table: string, columns: readonly string[], method?: string, unique = false): void => {
    const cols = columns.map(normalizeIdent).filter(Boolean);
    if (cols.length === 0) return;
    const key = tableKey(schema, table);
    const list = indexesByTable.get(key) ?? [];
    list.push({
      columns: cols,
      method: (method ?? "btree").trim().toLowerCase() || "btree",
      unique,
    });
    indexesByTable.set(key, list);
  };

  const recordFieldMap = (schema: string | undefined, table: string, fieldName: string, columnName: string): void => {
    const key = tableKey(schema, table);
    const map = columnToFieldByTable.get(key) ?? new Map<string, string>();
    map.set(normalizeIdent(columnName), fieldName);
    columnToFieldByTable.set(key, map);
  };

  for (const idx of input.indexes ?? []) {
    pushIdx(idx.schema, idx.table, idx.columns, idx.method, Boolean(idx.unique));
  }

  if (input.models) {
    for (const model of input.models) {
      if (model.ignored) continue;
      for (const field of model.fields) {
        if (field.kind === "relation") continue;
        recordFieldMap(model.schema, model.table, field.name, field.column);
        if (field.id || field.unique) {
          pushIdx(model.schema, model.table, [field.column], "btree", true);
        }
      }
      if (model.primaryKey && model.primaryKey.length > 0) {
        pushIdx(model.schema, model.table, model.primaryKey, "btree", true);
      }
    }
  }

  if (input.zmodelText) {
    const ir = parseZModelIr(input.zmodelText);
    for (const model of ir.models) {
      if (model.ignored) continue;
      for (const [fieldName, colName] of model.fieldToColumn.entries()) {
        recordFieldMap(model.schema, model.table, fieldName, colName);
      }
      for (const idx of model.indexes) {
        pushIdx(idx.schema, idx.table, idx.columns, idx.method, idx.unique);
      }
    }
  }

  if (input.indexSql) {
    const uniqueIndexNames = extractUniqueIndexNamesFromSql(input.indexSql);
    const parsed = parseSqlDdlForRlsLint(input.indexSql);
    for (const idx of parsed.indexes) {
      const isNamedUnique = Boolean(idx.name && uniqueIndexNames.has(normalizeIdent(idx.name)));
      pushIdx(idx.schema, idx.table, idx.columns, idx.method, isNamedUnique);
    }
  }

  return { indexesByTable, columnToFieldByTable };
}

function dedupeNormalized(cols: readonly string[], exclude?: ReadonlySet<string>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of cols) {
    const c = normalizeIdent(raw);
    if (!c || seen.has(c) || exclude?.has(c)) continue;
    seen.add(c);
    out.push(c);
  }
  return out;
}

/**
 * Checks whether an existing PostgreSQL index satisfies a `.linq` table's `(Equality, Range, OrderBy)`
 * access path using B-tree E-S-R (Equality -> Sort -> Range) leftmost-prefix and Unique-Key short-circuit rules.
 */
function indexCoversLinqAccessPath(
  idx: NormalizedTableIndex,
  eqCols: readonly string[],
  eqSet: ReadonlySet<string>,
  rangeCols: readonly string[],
  sortCols: ReadonlyArray<{ readonly column: string; readonly direction: string }>,
): boolean {
  const cols = idx.columns;
  if (cols.length === 0) return false;

  // Unique-Key / Primary-Key Equality Short-Circuit: pinpoints at most 1 tuple (`rows=1`).
  if (idx.unique && (idx.method === "btree" || idx.method === "hash") && cols.every((c) => eqSet.has(c))) {
    return true;
  }
  if (idx.method === "hash") {
    return eqCols.length === 1 && rangeCols.length === 0 && sortCols.length === 0 && cols[0] === eqCols[0];
  }
  if (idx.method !== "btree") {
    return false;
  }
  if (cols.length < eqCols.length) return false;

  const eqPrefix = cols.slice(0, eqCols.length);
  if (new Set(eqPrefix).size !== eqCols.length || !eqPrefix.every((c) => eqSet.has(c))) {
    return false;
  }

  if (rangeCols.length === 0 && sortCols.length === 0) {
    return true;
  }
  if (rangeCols.length > 0 && sortCols.length === 0) {
    return cols.length > eqCols.length && rangeCols.includes(cols[eqCols.length]!);
  }
  const sCols = sortCols.map((s) => s.column);
  if (rangeCols.length === 0) {
    return cols.length >= eqCols.length + sCols.length
      && sCols.every((sc, k) => cols[eqCols.length + k] === sc);
  }

  // Both Range and Sort present: accept canonical E-S-R `[...E, ...S, ...R_rem]` OR range-selective E-R-S `[...E, r, ...S_rem]`.
  const rRemaining = rangeCols.filter((r) => !sCols.includes(r));
  const matchesEsr =
    cols.length >= eqCols.length + sCols.length + (rRemaining.length > 0 ? 1 : 0)
    && sCols.every((sc, k) => cols[eqCols.length + k] === sc)
    && (rRemaining.length === 0 || rRemaining.includes(cols[eqCols.length + sCols.length]!));
  if (matchesEsr) return true;

  const nextCol = cols[eqCols.length];
  if (!nextCol || !rangeCols.includes(nextCol)) return false;
  const sAfterRange = sCols.filter((sc) => sc !== nextCol);
  return cols.length >= eqCols.length + 1 + sAfterRange.length
    && sAfterRange.every((sc, k) => cols[eqCols.length + 1 + k] === sc);
}

/**
 * Synchronously evaluates pre-extracted `.linq` table access plans against ZModel + SQL migration
 * B-tree composite indexes and emits compile-time `SC4255` (`linq-missing-composite-index`) diagnostics.
 */
export function evaluateLinqAccessPlanIndexes(
  input: EvaluateLinqAccessPlanIndexesInput,
): Diagnostic[] {
  if (input.queries.length === 0) return [];
  const { indexesByTable, columnToFieldByTable } = collectIndexesAndColumnFieldMaps(input);
  const effectiveZmodelFile = input.zmodelFile ?? (input.zmodelText !== undefined ? "schema.zmodel" : undefined);
  const meta = COMPILER_DIAGNOSTIC_CODES["linq-missing-composite-index"];
  const diagnostics: Diagnostic[] = [];
  const seenPerQuery = new Set<string>();

  for (const query of input.queries) {
    const isSqlQuery = query.sourceKind === "sql" || query.file.toLowerCase().endsWith(".sql");
    for (const path of query.queryAccessPlan) {
      const schema = normalizeIdent(path.schema || "public") || "public";
      const table = normalizeIdent(path.table);
      const key = tableKey(schema, table);

      const eqCols = dedupeNormalized([...path.joinEqColumns, ...path.whereEqColumns]);
      const eqSet = new Set(eqCols);
      const rangeCols = dedupeNormalized(path.whereRangeColumns, eqSet);
      const sortCols: Array<{ readonly column: string; readonly direction: "ASC" | "DESC" }> = [];
      const seenSort = new Set<string>();
      for (const ob of path.orderByColumns) {
        const col = normalizeIdent(ob.column);
        if (!col || eqSet.has(col) || seenSort.has(col)) continue;
        seenSort.add(col);
        sortCols.push({
          column: col,
          direction: ob.direction.toUpperCase() === "DESC" ? "DESC" : "ASC",
        });
      }

      if (eqCols.length === 0 && rangeCols.length === 0 && sortCols.length === 0) {
        continue;
      }

      const tableIndexes = indexesByTable.get(key) ?? [];
      if (tableIndexes.some((idx) => indexCoversLinqAccessPath(idx, eqCols, eqSet, rangeCols, sortCols))) {
        continue;
      }

      const sCols = sortCols.map((s) => s.column);
      const rRemaining = rangeCols.filter((r) => !sCols.includes(r));
      const plainCols = [...eqCols, ...sCols, ...rRemaining];
      const dedupeSig = `${query.file}:${String(path.line)}:${key}:(${plainCols.join(",")})`;
      if (seenPerQuery.has(dedupeSig)) continue;
      seenPerQuery.add(dedupeSig);

      const sqlColSpecs = [
        ...eqCols.map((c) => `"${c}"`),
        ...sortCols.map((s) => (s.direction === "DESC" ? `"${s.column}" DESC` : `"${s.column}"`)),
        ...rRemaining.map((r) => `"${r}"`),
      ];
      const colToField = columnToFieldByTable.get(key);
      const canAutoFixZmodel = Boolean(effectiveZmodelFile && colToField && plainCols.every((c) => colToField.has(c)));
      const zmodelFields = plainCols.map((c) => colToField?.get(c) ?? c);
      const idxSuffix = isSqlQuery ? "sql" : "linq";
      const idxName = `idx_${table}_${plainCols.join("_")}_${idxSuffix}`.slice(0, 63);
      const fixSql = `CREATE INDEX CONCURRENTLY IF NOT EXISTS "${idxName}" ON "${schema}"."${table}" (${sqlColSpecs.join(", ")});`;
      const zmodelAttr = `@@index([${zmodelFields.join(", ")}])`;

      const clauseParts: string[] = [];
      const normJoinEq = dedupeNormalized(path.joinEqColumns);
      const normWhereEq = dedupeNormalized(path.whereEqColumns);
      if (normJoinEq.length > 0) clauseParts.push(`JOIN ON (${normJoinEq.join(", ")})`);
      if (normWhereEq.length > 0) clauseParts.push(`WHERE = (${normWhereEq.join(", ")})`);
      if (rangeCols.length > 0) clauseParts.push(`WHERE range (${rangeCols.join(", ")})`);
      if (sortCols.length > 0) {
        clauseParts.push(`ORDER BY (${sortCols.map((s) => `${s.column} ${s.direction}`).join(", ")})`);
      }
      const indexLabel = plainCols.length >= 2 ? "covering B-tree composite index" : "leading B-tree index";
      const queryOriginLabel = isSqlQuery ? "Read SQL query" : "LINQ query";
      const targetZmodelLabel = effectiveZmodelFile ?? "schema.zmodel";

      diagnostics.push({
        severity: input.strict ? "error" : "warn",
        code: "linq-missing-composite-index",
        errorCode: meta?.code ?? "SC4255",
        ...(meta ? { docsUrl: meta.docsUrl } : {}),
        file: query.file,
        line: path.line,
        message: `${queryOriginLabel} on ${schema}.${table} (${path.modelName}) executes ${clauseParts.join(" + ")} without a ${indexLabel} on (${plainCols.join(", ")}).`,
        suggestion: `Add ${zmodelAttr} to model ${path.modelName} in ${targetZmodelLabel}, or create a PostgreSQL B-tree index: ${fixSql}`,
        ...(canAutoFixZmodel && effectiveZmodelFile
          ? {
              fix: {
                type: "add_zmodel_composite_index",
                targetFile: effectiveZmodelFile,
                modelName: path.modelName,
                fields: zmodelFields,
              },
            }
          : {}),
        evidence: [
          {
            kind: "declaration",
            source: `${schema}.${table}(${plainCols.join(", ")})`,
            detail: `Uncovered ${isSqlQuery ? "SQL" : ".linq"} E-S-R access path: ${clauseParts.join(" -> ")}.`,
          },
          {
            kind: "suggestion",
            detail: fixSql,
          },
        ],
      });
    }
  }

  return diagnostics;
}

function synthesizeLinqCatalogFromInputs(
  zmodelText: string | undefined,
  models: readonly RlsIndexLintCatalogModelLike[] | undefined,
): LinqCatalogLike | undefined {
  if (zmodelText) {
    const ir = parseZModelIr(zmodelText);
    return {
      enums: [...ir.enums].map((name) => ({ name, values: [{ name: "_", value: "_" }] })),
      models: ir.models
        .filter((m) => !m.ignored)
        .map((m) => ({
          name: m.modelName,
          schema: m.schema,
          table: m.table,
          ignored: m.ignored,
          identity: m.pkColumns.length > 1 ? "compound" as const : m.pkColumns.length === 1 ? "field" as const : "none" as const,
          fields: m.fields.map((f) => ({
            name: f.name,
            column: f.column,
            typeName: f.typeName,
            kind: f.isRelation ? "relation" as const : ir.enums.has(f.typeName) ? "enum" as const : "scalar" as const,
            optional: f.isOptional,
            array: f.isArray,
            id: f.isId,
            unique: f.isUnique,
            ignored: f.isIgnored,
          })),
        })),
    };
  }
  if (models && models.length > 0) {
    return {
      enums: [],
      models: models
        .filter((m) => !m.ignored)
        .map((m) => ({
          name: m.name,
          schema: m.schema,
          table: m.table,
          ignored: Boolean(m.ignored),
          identity: "field" as const,
          fields: m.fields.map((f) => ({
            name: f.name,
            column: f.column,
            typeName: "String",
            kind: f.kind === "relation" ? "relation" as const : f.kind === "enum" ? "enum" as const : "scalar" as const,
            optional: false,
            array: false,
            id: Boolean(f.id),
            unique: Boolean(f.unique),
            ignored: false,
          })),
        })),
    };
  }
  return undefined;
}

/**
 * Bridges Rust Oxc (`crates/app-compiler` `linq_sql`) `.linq` `JOIN` / `WHERE` / `ORDER BY` column
 * extraction with `rls-index-lint` B-tree composite index verification (`SC4255`).
 *
 * Submits all `.linq` files in ONE coarse-grained batch to the persistent Rust Oxc NDJSON worker
 * on the hot path, and falls back deterministically to `compileLinqMappedModule` when `SUPACLOUD_DISABLE_RUST_AST=1`.
 */
function toSqlAccessPlanModels(catalog: LinqCatalogLike | undefined): SqlAccessPlanModelMeta[] {
  if (!catalog) return [];
  return catalog.models
    .filter((m) => !m.ignored)
    .map((m) => ({
      modelName: m.name,
      schema: m.schema,
      table: m.table,
      columns: m.fields.filter((f) => !f.ignored && f.kind !== "relation").map((f) => f.column),
      arrayColumns: m.fields.filter((f) => !f.ignored && f.kind !== "relation" && Boolean(f.array)).map((f) => f.column),
    }));
}

export async function lintLinqQueryIndexes(
  input: LintLinqQueryIndexesInput,
): Promise<Diagnostic[]> {
  const queries: PrecompiledLinqAccessPlanInput[] = [...(input.precompiledQueries ?? [])];
  const linqFiles = input.linqFiles ?? [];
  const readSqlFiles = input.readSqlFiles ?? [];
  const sqlQueries = input.sqlQueries ?? [];

  if (linqFiles.length > 0 || readSqlFiles.length > 0 || sqlQueries.length > 0) {
    const effectiveCatalog = input.catalog ?? synthesizeLinqCatalogFromInputs(input.zmodelText, input.models);
    if (effectiveCatalog && linqFiles.length > 0) {
      let extractedViaBatch = false;
      if (isRustAstEngineAvailable()) {
        const req = buildLinqCatalogRequest(effectiveCatalog, undefined, "utf-16");
        const batchOut = await runRustAstBatchAsync(linqFiles, { linqCompile: req });
        if (batchOut) {
          extractedViaBatch = true;
          for (const item of batchOut) {
            const cm = item.contentMap;
            if (cm && cm.diagnostics.length === 0 && cm.queryAccessPlan && cm.queryAccessPlan.length > 0) {
              queries.push({ file: item.file, queryAccessPlan: cm.queryAccessPlan, sourceKind: "linq" });
            }
          }
        }
      }
      if (!extractedViaBatch) {
        for (const lf of linqFiles) {
          const out = await compileLinqMappedModule({
            fileName: lf.file,
            content: lf.content,
            catalog: effectiveCatalog,
            positionEncoding: "utf-16",
          });
          if (out.diagnostics.length === 0 && out.queryAccessPlan && out.queryAccessPlan.length > 0) {
            queries.push({ file: lf.file, queryAccessPlan: out.queryAccessPlan, sourceKind: "linq" });
          }
        }
      }
    }
    const sqlModels = toSqlAccessPlanModels(effectiveCatalog);
    if (sqlModels.length > 0) {
      for (const rf of readSqlFiles) {
        const plan = extractSqlSelectAccessPathsAst({ sql: rf.content, models: sqlModels, baseLine: 1 });
        if (plan.length > 0) {
          queries.push({ file: rf.file, queryAccessPlan: plan, sourceKind: "sql" });
        }
      }
      for (const sq of sqlQueries) {
        const plan = extractSqlSelectAccessPathsAst({ sql: sq.sql, models: sqlModels, baseLine: sq.line });
        if (plan.length > 0) {
          queries.push({ file: sq.file, queryAccessPlan: plan, sourceKind: "sql" });
        }
      }
    }
  }

  return evaluateLinqAccessPlanIndexes({
    queries,
    ...(input.zmodelText !== undefined ? { zmodelText: input.zmodelText } : {}),
    ...(input.zmodelFile !== undefined ? { zmodelFile: input.zmodelFile } : {}),
    ...(input.indexSql !== undefined ? { indexSql: input.indexSql } : {}),
    ...(input.indexes !== undefined ? { indexes: input.indexes } : {}),
    ...(input.models !== undefined ? { models: input.models } : {}),
    ...(input.strict !== undefined ? { strict: input.strict } : {}),
  });
}
