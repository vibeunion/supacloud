import {
  classifyTrivialRlsPredicateAst,
  extractRlsPredicateColumnsAst,
  findUnwrappedRlsAuthCallsAst,
  parseSqlDdlForRlsLint,
  parseZModelIr,
} from "@supacloud/db";
import type { Diagnostic } from "./types";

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
