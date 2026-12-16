import { readFile, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import {
  checkRpcBoundary,
  findOperationOwnershipConflicts,
  lintModule,
  normalizeOperationOwnership,
  readCatalog,
  reconcileModule,
  suggestOperationOwnership,
  type DatabaseModule,
  type OperationOwnershipSuggestion,
  type QueryExecutor,
} from "@supacloud/db";
import { databaseSources } from "@supacloud/db/source-contracts";
import type { DatabaseGovernanceOptions, Diagnostic } from "./types";
import { reconcileDatabaseModulesRemotely } from "./database-governance-remote";

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const texts = (value: unknown): value is string[] => Array.isArray(value) && Array.from(value).every(text);
const declarations = (value: unknown, required: string[], check: (entry: Record<string, unknown>) => boolean): boolean =>
  Array.isArray(value) && Array.from(value).every(entry => record(entry) && required.every(key => text(entry[key])) && check(entry));

function normalizeModule(value: unknown, file: string): DatabaseModule {
  if (!record(value) || !text(value.name) || !texts(value.tables)
    || !declarations(value.policies, ["name", "table", "source"], entry =>
      ["select", "insert", "update", "delete", "all"].includes(String(entry.operation))
      && texts(entry.roles) && entry.roles.length > 0
      && [entry.usingExpr, entry.checkExpr].every(expr => expr === undefined || expr === null || typeof expr === "string")
      && (entry.tests === undefined || texts(entry.tests)))
    || !declarations(value.functions, ["name", "source"], entry =>
      ["invoker", "definer"].includes(String(entry.security))
      && (entry.signature === undefined || text(entry.signature))
      && (entry.tests === undefined || texts(entry.tests)))
    || !declarations(value.triggers, ["name", "table", "source"], entry =>
      entry.enabled === undefined || typeof entry.enabled === "boolean")
    || !declarations(value.grants, ["object", "privilege", "role", "source"], () => true)) {
    throw new Error(`Invalid database module: ${file}`);
  }
  // Ownership is explicit: validate schema-qualified tables, operations, owners
  // and duplicate table/operation declarations before catalog reconciliation.
  const operationOwnership = normalizeOperationOwnership(value.operationOwnership, value.tables as string[]);
  return { ...value, operationOwnership } as unknown as DatabaseModule;
}

async function loadModules(projectRoot: string, moduleFile: string): Promise<DatabaseModule[]> {
  const file = await withinRoot(projectRoot, moduleFile);
  const imported = await import(pathToFileURL(file).href) as { default?: unknown; modules?: unknown };
  const exported = imported.default ?? imported.modules;
  if (exported === undefined) throw new Error(`Database module file ${moduleFile} must export default or modules`);
  return (Array.isArray(exported) ? exported : [exported]).map((value) => normalizeModule(value, moduleFile));
}

function governanceDiagnostic(
  message: string,
  code = "database-governance",
  severity: Diagnostic["severity"] = "error",
): Diagnostic {
  return {
    severity,
    code,
    message,
    suggestion: "Fix the database source contract, module manifest or live catalog before compiling.",
  };
}

function ownershipDiagnostic(
  suggestion: OperationOwnershipSuggestion,
  severity: Diagnostic["severity"],
): Diagnostic {
  const object = `${suggestion.table}.${suggestion.operation}`;
  const candidates = suggestion.candidates.length > 0
    ? ` Candidates: ${suggestion.candidates.join(", ")}.`
    : "";
  const state = suggestion.status === "suggested"
    ? `suggested owner ${suggestion.owner} (${suggestion.reason})`
    : `${suggestion.status} (${suggestion.reason})`;
  return {
    severity,
    code: "database-operation-ownership",
    message: `Table operation ${object} ownership is ${state}.${candidates}`,
    suggestion: suggestion.status === "suggested"
      ? `Declare operationOwnership ${object} = ${suggestion.owner} to lock in the suggested owner. `
        + "Preview with `supacloud db operation-ownership adopt`, then apply with `--write`."
      : `Declare exactly one operationOwnership owner for ${object} in its database module. `
        + "Use `supacloud db operation-ownership suggest` for evidence and adopt with an explicit --owner; "
        + "switch databaseGovernance.ownership to \"enforce\" only after unclassified operations reach zero.",
    evidence: [
      ...suggestion.evidence.map(({ kind, detail, role, privilege, source }) => ({
        kind,
        detail,
        ...(role === undefined ? {} : { role }),
        ...(privilege === undefined ? {} : { privilege }),
        ...(source === undefined ? {} : { source }),
      })),
      {
        kind: "suggestion",
        detail: suggestion.status === "suggested"
          ? `high-confidence suggestion: ${suggestion.owner}`
          : `no owner is asserted (${suggestion.reason})`,
        ...(suggestion.owner === null ? {} : { owner: suggestion.owner }),
        ...(suggestion.candidates.length === 0 ? {} : { candidates: [...suggestion.candidates] }),
      },
    ],
  };
}

/** assist reports every undeclared operation; enforce only blocks ambiguous or missing evidence. */
function ownershipSeverity(
  suggestion: OperationOwnershipSuggestion,
  mode: "assist" | "enforce",
): Diagnostic["severity"] | null {
  if (suggestion.status === "declared") return null;
  const blocked = suggestion.status === "ambiguous" || suggestion.status === "unknown";
  if (!blocked && mode === "enforce") return null;
  return blocked && mode === "enforce" ? "error" : "warn";
}

export async function enforceDatabaseGovernance(
  options: DatabaseGovernanceOptions,
  rpcCapabilities: readonly string[] = [],
): Promise<{ diagnostics: Diagnostic[] }> {
  const projectRoot = await realpath(options.projectRoot ?? ".");
  const sourceReport = await databaseSources(projectRoot, "check");
  const diagnostics = sourceReport.findings.map((finding) => governanceDiagnostic(
    `${finding.file}: ${finding.message}`,
    "database-source-contract",
  ));
  if (!sourceReport.ok && diagnostics.length === 0) {
    diagnostics.push(governanceDiagnostic("Database source contract check failed without findings."));
  }
  if (diagnostics.length > 0) return { diagnostics };
  if (options.rpcBoundary) {
    try {
      const readJson = async (path: string | undefined): Promise<unknown> =>
        path === undefined ? undefined : JSON.parse(await readFile(await withinRoot(projectRoot, path), "utf8"));
      const report = checkRpcBoundary({
        capabilities: rpcCapabilities,
        registry: await readJson(options.rpcBoundary.registry),
        catalog: await readJson(options.rpcBoundary.catalog),
        legacy: await readJson(options.rpcBoundary.legacy),
      });
      if (!report.ok) {
        diagnostics.push(governanceDiagnostic(
          `RPC capabilities have no registry/catalog source or historical entry: ${report.missing.join(", ")}`,
          "database-rpc-boundary",
        ));
      }
    } catch {
      diagnostics.push(governanceDiagnostic(
        "RPC boundary artifacts could not be read or parsed.",
        "database-rpc-boundary",
      ));
    }
  }
  if (diagnostics.length > 0) return { diagnostics };
  const ownership = options.ownership ?? "off";

  const modules = await loadModules(projectRoot, options.moduleFile ?? "db/modules.ts");
  if (!modules.length || new Set(modules.map(module => module.name)).size !== modules.length
    || (options.mode === "enforce" && modules.some(module => !module.tables.length && !module.functions.length))) {
    return { diagnostics: [governanceDiagnostic("Database governance requires nonempty, uniquely named database modules.")] };
  }
  const ownershipConflicts = findOperationOwnershipConflicts(modules);
  if (ownershipConflicts.length > 0) {
    return { diagnostics: ownershipConflicts.map((conflict) => governanceDiagnostic(
      `Table operation ${conflict.table}.${conflict.operation} has conflicting owners (${conflict.owners.join(", ")}) `
      + `in modules ${conflict.modules.join(", ")}. Declare exactly one owner for each table operation.`,
      "database-operation-ownership",
    )) };
  }
  if (ownership !== "off") {
    for (const suggestion of suggestOperationOwnership(modules)) {
      const severity = ownershipSeverity(suggestion, ownership);
      if (severity !== null) diagnostics.push(ownershipDiagnostic(suggestion, severity));
    }
  }
  const readSql = async (path: string): Promise<string> =>
    readFile(await withinRoot(projectRoot, path), "utf8");
  for (const module of modules) {
    for (const issue of await lintModule(module, readSql)) {
      diagnostics.push(governanceDiagnostic(
        `${issue.file}${issue.line ? `:${issue.line}` : ""}: ${issue.message}`,
        "database-sql-contract",
      ));
    }
    for (const entry of [...module.functions, ...module.policies]) {
      for (const path of entry.tests ?? []) await readSql(path);
    }
  }
  if (diagnostics.length) return { diagnostics };
  // Offline checks run source contracts, module declarations, ownership checks and
  // SQL lint locally; only remote/DB Catalog reconciliation is skipped.
  if (options.mode === "check") return { diagnostics };

  // The application contract never reads DATABASE_URL implicitly. A platform-owned
  // Management API context is the default; databaseUrl/databaseUrlEnv are retained
  // only for explicit local integration callers.
  const databaseUrl = options.databaseUrl
    ?? (options.databaseUrlEnv === undefined ? undefined : process.env[options.databaseUrlEnv]);
  if (!databaseUrl) {
    try {
      const reports = await reconcileDatabaseModulesRemotely(modules, options.schemas ? [...options.schemas] : ["public"]);
      for (const report of reports) {
        for (const issue of report.issues) {
          diagnostics.push(governanceDiagnostic(
            `${report.module}:${issue.object}: ${issue.message}`,
            `database-catalog-${issue.code}`,
            // Drift warnings (for example platform-managed realtime triggers) are
            // not blockers: keep the reconcile severity instead of forcing an error.
            issue.severity,
          ));
        }
      }
      return { diagnostics };
    } catch (error) {
      const diagnostic = governanceDiagnostic(
        error instanceof Error
          ? error.message
          : "SupaCloud platform database governance could not reconcile the tenant Catalog.",
        "database-catalog-unavailable",
      );
      diagnostics.push({
        ...diagnostic,
        suggestion: "Configure SUPACLOUD_API_URL, SUPACLOUD_API_TOKEN and SUPACLOUD_PROJECT_REF for Management API reconciliation, or rerun with --offline / SUPACLOUD_OFFLINE=1 for offline contract checks.",
      });
      return { diagnostics };
    }
  }
  if (typeof Bun === "undefined" || typeof Bun.SQL !== "function") {
    diagnostics.push(governanceDiagnostic(
      "Database governance requires a Bun runtime for Catalog reconciliation.",
      "database-catalog-unavailable",
    ));
    return { diagnostics };
  }

  const client = new Bun.SQL(databaseUrl);
  const executor: QueryExecutor = {
    async query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]> {
      return await client.unsafe(sql, params ?? []) as T[];
    },
  };
  try {
    const catalog = await readCatalog(executor, options.schemas ? [...options.schemas] : ["public"]);
    for (const module of modules) {
      for (const issue of reconcileModule(module, catalog).issues) {
        diagnostics.push(governanceDiagnostic(
          `${module.name}:${issue.object}: ${issue.message}`,
          `database-catalog-${issue.code}`,
          issue.severity,
        ));
      }
    }
  } catch {
    diagnostics.push(governanceDiagnostic(
      "Live Catalog reconciliation failed. Check the selected read-only database connection.",
      "database-catalog-unavailable",
    ));
  } finally {
    await client.close({ timeout: 0 }).catch(() => {});
  }
  return { diagnostics };
}

async function withinRoot(root: string, path: string): Promise<string> {
  const file = await realpath(resolve(root, path));
  const local = relative(root, file);
  if (local === ".." || local.startsWith(`..${sep}`) || isAbsolute(local)) throw new Error("Database path escapes project root.");
  return file;
}
