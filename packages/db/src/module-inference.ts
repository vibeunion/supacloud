/**
 * Convention + Exception database module inference and deterministic
 * `.supacloud/db-governance.lock.json` lockfile builder/verifier.
 *
 * Eliminates 80%+ repetitive `tables` / `policies` / `grants` / `operationOwnership`
 * boilerplate in `db/modules.ts` by deriving unambiguous ownership directly from
 * ZModel row policies, declared `@Command`-owned tables, and single-source SQL RPC contracts.
 */

import { createHash } from "node:crypto";
import {
  defineDatabaseModule,
  TABLE_OPERATIONS,
  type DatabaseModule,
  type FunctionDecl,
  type GrantDecl,
  type OperationOwner,
  type OperationOwnershipDecl,
  type PolicyDecl,
  type TableOperation,
  type TriggerDecl,
} from "./module";
import { emitPolicyRls } from "./policy-rls";
import { rpcContractToFunctionDecl, type RpcSourceContract } from "./rpc-source-contracts";
import { parseZModelIr } from "./zmodel-ir";

export type TableOwnershipOverrideValue =
  | OperationOwner
  | Partial<Readonly<Record<TableOperation, OperationOwner>>>;

export interface InferDatabaseModuleOptions {
  readonly name: string;
  /** Raw ZModel schema text used to derive tables, projected RLS policies, column grants, and read/write ownership. */
  readonly zmodel: string;
  /** Project-relative path recorded as policy/grant source when projected from ZModel (default: `"migrations/rls.sql"`). */
  readonly policySource?: string;
  /** Roles projected from ZModel (default: `["anon", "authenticated"]`). */
  readonly roles?: readonly string[];
  /** Emit `FORCE ROW LEVEL SECURITY` expectation (default: `true`). */
  readonly forceRls?: boolean;
  /**
   * Tables or ZModel model names whose write lane (`insert`, `update`, `delete`)
   * is owned by `@Command` (`durable-command`). Accepts `"orders"` or `"public.orders"` or `"Order"`.
   */
  readonly commandTables?: readonly string[];
  /**
   * Optional default write owner for tables that have neither a declared `@Command`
   * nor a client write policy in ZModel (e.g. `"durable-command"` for strict model-command apps).
   */
  readonly defaultUnexposedWriteOwner?: OperationOwner;
  /**
   * Optional default select owner for tables without a client `SELECT` policy
   * (e.g. `"durable-command"` for internal server-only tables).
   */
  readonly defaultUnexposedSelectOwner?: OperationOwner;
  /**
   * Explicit per-table or per-operation exception overrides:
   * - `"public.audit_logs": "durable-command"` (all 4 operations)
   * - `"public.cases": { insert: "governed-sql-rpc", update: "durable-command" }`
   * - `"public.cases.delete": "governed-sql-rpc"`
   */
  readonly overrides?: Readonly<Record<string, TableOwnershipOverrideValue>>;
  /** Single-source parsed RPC contracts (`rpcSourceContract(...)`) with `-- @supacloud` governance headers. */
  readonly rpcContracts?: ReadonlyArray<{ readonly source: string; readonly contract: RpcSourceContract }>;
  /** Default test files attached to projected ZModel policies when not overridden. */
  readonly defaultPolicyTests?: readonly string[];
  /** Additional hand-authored policies merged on top of ZModel projections. */
  readonly extraPolicies?: readonly PolicyDecl[];
  /** Additional hand-authored SQL functions merged on top of `rpcContracts`. */
  readonly extraFunctions?: readonly FunctionDecl[];
  /** Additional hand-authored triggers. */
  readonly triggers?: readonly TriggerDecl[];
  /** Additional hand-authored grants. */
  readonly extraGrants?: readonly GrantDecl[];
}

export interface DatabaseGovernanceLockModuleEntry {
  readonly name: string;
  readonly tables: readonly string[];
  readonly operationOwnership: readonly OperationOwnershipDecl[];
  readonly policyCount: number;
  readonly functionCount: number;
  readonly grantCount: number;
  readonly triggerCount: number;
}

export interface DatabaseGovernanceLockDocument {
  readonly version: 1;
  readonly fingerprint: string;
  readonly modules: readonly DatabaseGovernanceLockModuleEntry[];
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function parseTableGrantStatements(statements: readonly string[], source: string): GrantDecl[] {
  const grants: GrantDecl[] = [];
  const seen = new Set<string>();
  for (const stmt of statements) {
    const match = /^GRANT\s+([A-Z]+)(?:\s*\([^)]*\))?\s+ON\s+(?:TABLE\s+)?"([^"]+)"\."([^"]+)"\s+TO\s+"([^"]+)";$/i.exec(stmt.trim());
    if (!match) continue;
    const privilege = match[1]!.toUpperCase();
    const object = `${match[2]}.${match[3]}`;
    const role = match[4]!;
    const key = `${object}:${privilege}:${role}`;
    if (seen.has(key)) continue;
    seen.add(key);
    grants.push({ object, privilege, role, source });
  }
  return grants;
}

function resolveOverrideFor(
  overrides: Readonly<Record<string, TableOwnershipOverrideValue>> | undefined,
  qualifiedTable: string,
  shortTable: string,
  modelName: string,
  operation: TableOperation,
): OperationOwner | undefined {
  if (!overrides) return undefined;
  for (const key of [`${qualifiedTable}.${operation}`, `${shortTable}.${operation}`, `${modelName}.${operation}`]) {
    const direct = overrides[key];
    if (typeof direct === "string") return direct;
  }
  for (const key of [qualifiedTable, shortTable, modelName]) {
    const entry = overrides[key];
    if (typeof entry === "string") return entry;
    if (entry && typeof entry === "object") {
      const opOwner = entry[operation];
      if (opOwner) return opOwner;
    }
  }
  return undefined;
}

/**
 * Infers a complete, `reconcileModule`-ready `DatabaseModule` from ZModel,
 * command-owned tables, single-source RPC contracts, and sparse exception overrides.
 */
export function inferDatabaseModule(options: InferDatabaseModuleOptions): DatabaseModule {
  const ir = parseZModelIr(options.zmodel);
  const policySource = options.policySource ?? "migrations/rls.sql";
  const roles = options.roles && options.roles.length > 0 ? options.roles : ["anon", "authenticated"];
  const emittedRls = emitPolicyRls(options.zmodel, {
    roles,
    forceRls: options.forceRls ?? true,
    grants: true,
  });

  const activeModels = ir.models.filter((m) => !m.ignored);
  const tables = activeModels
    .map((m) => `${m.schema}.${m.table}`)
    .sort((a, b) => a.localeCompare(b));

  const commandTableSet = new Set<string>();
  for (const raw of options.commandTables ?? []) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    commandTableSet.add(trimmed.toLowerCase());
    const matchedByModel = activeModels.find(
      (m) =>
        m.modelName.toLowerCase() === trimmed.toLowerCase()
        || m.table.toLowerCase() === trimmed.toLowerCase()
        || `${m.schema}.${m.table}`.toLowerCase() === trimmed.toLowerCase(),
    );
    if (matchedByModel) {
      commandTableSet.add(`${matchedByModel.schema}.${matchedByModel.table}`.toLowerCase());
    }
  }

  // Group projected policies by `(schema.table, policyName, command)` across roles
  const policyGroups = new Map<string, {
    name: string;
    table: string;
    operation: PolicyDecl["operation"];
    roles: string[];
    usingExpr?: string;
    checkExpr?: string;
  }>();
  const clientPolicyOpsByTable = new Map<string, Set<TableOperation>>();

  for (const p of emittedRls.policies) {
    const qualified = `${p.schema}.${p.table}`;
    const groupKey = `${qualified}:${p.name}:${p.command}`;
    const existing = policyGroups.get(groupKey);
    if (existing) {
      if (!existing.roles.includes(p.role)) existing.roles.push(p.role);
    } else {
      policyGroups.set(groupKey, {
        name: p.name,
        table: qualified,
        operation: p.command,
        roles: [p.role],
        ...(p.usingExpr !== undefined ? { usingExpr: p.usingExpr } : {}),
        ...(p.checkExpr !== undefined ? { checkExpr: p.checkExpr } : {}),
      });
    }
    if (p.permissive && (p.role === "anon" || p.role === "authenticated" || p.role === "public")) {
      const ops = clientPolicyOpsByTable.get(qualified) ?? new Set<TableOperation>();
      if (p.command === "all") {
        for (const op of TABLE_OPERATIONS) ops.add(op);
      } else {
        ops.add(p.command);
      }
      clientPolicyOpsByTable.set(qualified, ops);
    }
  }

  const policies: PolicyDecl[] = [
    ...[...policyGroups.values()].map((g): PolicyDecl => ({
      name: g.name,
      table: g.table,
      operation: g.operation,
      roles: [...g.roles].sort(),
      source: policySource,
      ...(g.usingExpr !== undefined ? { usingExpr: g.usingExpr } : {}),
      ...(g.checkExpr !== undefined ? { checkExpr: g.checkExpr } : {}),
      ...(options.defaultPolicyTests && options.defaultPolicyTests.length > 0
        ? { tests: [...options.defaultPolicyTests] }
        : {}),
    })),
    ...(options.extraPolicies ?? []),
  ];

  const grants: GrantDecl[] = [
    ...parseTableGrantStatements(emittedRls.statements, policySource),
    ...(options.extraGrants ?? []),
  ];

  const inferredFunctions: FunctionDecl[] = [
    ...(options.rpcContracts ?? []).map(({ source, contract }) => rpcContractToFunctionDecl(contract, source)),
    ...(options.extraFunctions ?? []),
  ];

  const operationOwnership: OperationOwnershipDecl[] = [];
  for (const model of activeModels) {
    const qualified = `${model.schema}.${model.table}`;
    const isCommandOwned = commandTableSet.has(qualified.toLowerCase());
    const exposedOps = clientPolicyOpsByTable.get(qualified) ?? new Set<TableOperation>();

    for (const op of TABLE_OPERATIONS) {
      const explicitOverride = resolveOverrideFor(
        options.overrides,
        qualified,
        model.table,
        model.modelName,
        op,
      );
      if (explicitOverride !== undefined) {
        operationOwnership.push({ table: qualified, operation: op, owner: explicitOverride });
        continue;
      }

      if (op === "select") {
        if (exposedOps.has("select")) {
          operationOwnership.push({ table: qualified, operation: "select", owner: "postrust-data-api" });
        } else if (isCommandOwned && options.defaultUnexposedSelectOwner === undefined) {
          operationOwnership.push({ table: qualified, operation: "select", owner: "durable-command" });
        } else if (options.defaultUnexposedSelectOwner !== undefined) {
          operationOwnership.push({ table: qualified, operation: "select", owner: options.defaultUnexposedSelectOwner });
        }
        continue;
      }

      if (isCommandOwned) {
        operationOwnership.push({ table: qualified, operation: op, owner: "durable-command" });
      } else if (exposedOps.has(op)) {
        operationOwnership.push({ table: qualified, operation: op, owner: "postrust-data-api" });
      } else if (options.defaultUnexposedWriteOwner !== undefined) {
        operationOwnership.push({ table: qualified, operation: op, owner: options.defaultUnexposedWriteOwner });
      }
    }
  }

  operationOwnership.sort((a, b) =>
    `${a.table}.${a.operation}`.localeCompare(`${b.table}.${b.operation}`),
  );

  return defineDatabaseModule({
    name: options.name,
    tables,
    policies,
    functions: inferredFunctions,
    triggers: [...(options.triggers ?? [])],
    grants,
    operationOwnership,
  });
}

/**
 * Builds a canonical `.supacloud/db-governance.lock.json` document from one or more
 * `DatabaseModule` instances.
 */
export function buildDatabaseGovernanceLock(
  modules: readonly DatabaseModule[],
): DatabaseGovernanceLockDocument {
  const entries: DatabaseGovernanceLockModuleEntry[] = [...modules]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((mod) => ({
      name: mod.name,
      tables: [...mod.tables].sort((a, b) => a.localeCompare(b)),
      operationOwnership: [...(mod.operationOwnership ?? [])].sort((a, b) =>
        `${a.table}.${a.operation}`.localeCompare(`${b.table}.${b.operation}`),
      ),
      policyCount: mod.policies.length,
      functionCount: mod.functions.length,
      grantCount: mod.grants.length,
      triggerCount: mod.triggers.length,
    }));
  const fingerprint = sha256(JSON.stringify(entries));
  return {
    version: 1,
    fingerprint,
    modules: entries,
  };
}

export function renderDatabaseGovernanceLock(modules: readonly DatabaseModule[]): string {
  return `${JSON.stringify(buildDatabaseGovernanceLock(modules), null, 2)}\n`;
}

export function verifyDatabaseGovernanceLock(
  modules: readonly DatabaseModule[],
  lockJsonText: string,
): { readonly ok: boolean; readonly expectedFingerprint: string; readonly actualFingerprint?: string; readonly reason?: string } {
  const expected = buildDatabaseGovernanceLock(modules);
  let parsed: unknown;
  try {
    parsed = JSON.parse(lockJsonText);
  } catch {
    return {
      ok: false,
      expectedFingerprint: expected.fingerprint,
      reason: "Invalid JSON in db-governance.lock.json",
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      ok: false,
      expectedFingerprint: expected.fingerprint,
      reason: "Malformed db-governance.lock.json payload",
    };
  }
  const actualFp = (parsed as { fingerprint?: unknown }).fingerprint;
  if (typeof actualFp !== "string" || actualFp !== expected.fingerprint) {
    return {
      ok: false,
      expectedFingerprint: expected.fingerprint,
      ...(typeof actualFp === "string" ? { actualFingerprint: actualFp } : {}),
      reason: `Database governance lockfile drift (expected ${expected.fingerprint.slice(0, 12)}, got ${typeof actualFp === "string" ? actualFp.slice(0, 12) : "missing"})`,
    };
  }
  return {
    ok: true,
    expectedFingerprint: expected.fingerprint,
    actualFingerprint: actualFp,
  };
}
