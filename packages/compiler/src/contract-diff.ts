import { buildSchema } from "graphql";
import { diffAsyncApiDocuments, type AsyncApiDiffResult, type AsyncApiDocument } from "./asyncapi";
import type { DataCatalogDocument } from "./data-catalog";
import { diffGraphqlSchemas, type GraphqlSchemaDiff } from "./graphql-governance";
import { diffOpenApiDocuments, type OpenApiDiffResult } from "./openapi-tools";

export type ContractDiffSurface = "openapi" | "asyncapi" | "schema" | "rls" | "graphql";

export type SemVerBumpKind = "none" | "patch" | "minor" | "major";

export interface ContractDiffChange {
  readonly surface: ContractDiffSurface;
  readonly kind: "breaking" | "non-breaking";
  readonly code: string;
  readonly path: string;
  readonly message: string;
}

export interface RlsPolicySnapshot {
  readonly table: string;
  readonly name: string;
  readonly command?: string;
  readonly roles: readonly string[];
  readonly usingExpr?: string | null;
  readonly withCheckExpr?: string | null;
  readonly rlsEnabled?: boolean;
}

export interface ContractDiffReport {
  readonly version: 1;
  readonly ok: boolean;
  readonly recommendedBump: SemVerBumpKind;
  readonly breakingCount: number;
  readonly nonBreakingCount: number;
  readonly breaking: ContractDiffChange[];
  readonly changes: ContractDiffChange[];
  readonly openapi?: OpenApiDiffResult;
  readonly asyncapi?: AsyncApiDiffResult;
  readonly graphql?: GraphqlSchemaDiff;
}

export interface DiffProjectContractsInput {
  readonly baselineOpenApi?: unknown;
  readonly currentOpenApi?: unknown;
  readonly baselineAsyncApi?: AsyncApiDocument;
  readonly currentAsyncApi?: AsyncApiDocument;
  readonly baselineCatalog?: DataCatalogDocument;
  readonly currentCatalog?: DataCatalogDocument;
  readonly baselineRls?: readonly RlsPolicySnapshot[];
  readonly currentRls?: readonly RlsPolicySnapshot[];
  readonly baselineGraphqlSdl?: string;
  readonly currentGraphqlSdl?: string;
}

function isUnconditionalTrueExpr(expr: string | null | undefined): boolean {
  if (!expr) return false;
  const normalized = expr.trim().toLowerCase().replace(/^\(+|\)+$/g, "").trim();
  return normalized === "true";
}

/**
 * Compares two ZenStack-owned `DataCatalogDocument` snapshots for schema breaking
 * changes and policy-projection regressions across models, columns, and enums.
 */
export function diffDataCatalogSchema(
  baseline: DataCatalogDocument,
  current: DataCatalogDocument,
): ContractDiffChange[] {
  const changes: ContractDiffChange[] = [];

  if (baseline.policyRls.status === "projected" && current.policyRls.status !== "projected") {
    changes.push({
      surface: "rls",
      kind: "breaking",
      code: "RLS_POLICY_REGRESSION",
      path: current.schemaPath,
      message: `Catalog RLS projection regressed from "projected" to "${current.policyRls.status}".`,
    });
  }

  const baseModels = new Map(
    baseline.models.filter((m) => !m.ignored).map((m) => [`${m.schema}.${m.table}`, m]),
  );
  const currModels = new Map(
    current.models.filter((m) => !m.ignored).map((m) => [`${m.schema}.${m.table}`, m]),
  );

  for (const [key, oldModel] of baseModels) {
    const newModel = currModels.get(key);
    if (!newModel) {
      changes.push({
        surface: "schema",
        kind: "breaking",
        code: "SCHEMA_MODEL_REMOVED",
        path: key,
        message: `Model ${oldModel.name} (${key}) was removed from data catalog.`,
      });
      continue;
    }

    if (oldModel.identity !== newModel.identity) {
      changes.push({
        surface: "schema",
        kind: "breaking",
        code: "SCHEMA_IDENTITY_CHANGED",
        path: key,
        message: `Model ${newModel.name} primary identity strategy changed from "${oldModel.identity}" to "${newModel.identity}".`,
      });
    }

    const oldFields = new Map(oldModel.fields.filter((f) => !f.ignored).map((f) => [f.column, f]));
    const newFields = new Map(newModel.fields.filter((f) => !f.ignored).map((f) => [f.column, f]));

    for (const [colName, oldField] of oldFields) {
      const nextField = newFields.get(colName);
      if (!nextField) {
        changes.push({
          surface: "schema",
          kind: "breaking",
          code: "SCHEMA_FIELD_REMOVED",
          path: `${key}.${colName}`,
          message: `Column ${key}.${colName} was removed.`,
        });
        continue;
      }
      if (
        oldField.typeName !== nextField.typeName ||
        oldField.kind !== nextField.kind ||
        oldField.array !== nextField.array
      ) {
        changes.push({
          surface: "schema",
          kind: "breaking",
          code: "SCHEMA_FIELD_TYPE_CHANGED",
          path: `${key}.${colName}`,
          message: `Column ${key}.${colName} type changed from ${oldField.typeName}${oldField.array ? "[]" : ""} to ${nextField.typeName}${nextField.array ? "[]" : ""}.`,
        });
      }
      if (oldField.optional && !nextField.optional) {
        changes.push({
          surface: "schema",
          kind: "breaking",
          code: "SCHEMA_FIELD_MADE_REQUIRED",
          path: `${key}.${colName}`,
          message: `Column ${key}.${colName} changed from optional to required (non-null).`,
        });
      }
    }

    for (const [colName] of newFields) {
      if (!oldFields.has(colName)) {
        changes.push({
          surface: "schema",
          kind: "non-breaking",
          code: "SCHEMA_FIELD_ADDED",
          path: `${key}.${colName}`,
          message: `Column ${key}.${colName} was added.`,
        });
      }
    }
  }

  for (const [key, newModel] of currModels) {
    if (!baseModels.has(key)) {
      changes.push({
        surface: "schema",
        kind: "non-breaking",
        code: "SCHEMA_MODEL_ADDED",
        path: key,
        message: `Model ${newModel.name} (${key}) was added.`,
      });
    }
  }

  const baseEnums = new Map(baseline.enums.map((e) => [e.name, e]));
  const currEnums = new Map(current.enums.map((e) => [e.name, e]));
  for (const [enumName, oldEnum] of baseEnums) {
    const newEnum = currEnums.get(enumName);
    if (!newEnum) {
      changes.push({
        surface: "schema",
        kind: "breaking",
        code: "SCHEMA_ENUM_REMOVED",
        path: `enum.${enumName}`,
        message: `Enum ${enumName} was removed.`,
      });
      continue;
    }
    const oldVals = new Set(oldEnum.values.map((v) => v.value));
    const newVals = new Set(newEnum.values.map((v) => v.value));
    for (const val of oldVals) {
      if (!newVals.has(val)) {
        changes.push({
          surface: "schema",
          kind: "breaking",
          code: "SCHEMA_ENUM_VALUE_REMOVED",
          path: `enum.${enumName}.${val}`,
          message: `Enum value ${enumName}.${val} was removed.`,
        });
      }
    }
    for (const val of newVals) {
      if (!oldVals.has(val)) {
        changes.push({
          surface: "schema",
          kind: "non-breaking",
          code: "SCHEMA_ENUM_VALUE_ADDED",
          path: `enum.${enumName}.${val}`,
          message: `Enum value ${enumName}.${val} was added.`,
        });
      }
    }
  }

  return changes;
}

/**
 * Compares row-level security policy snapshots across revisions to catch
 * dropped policies, disabled RLS tables, unconditional `true` weakening, and
 * unintended `anon`/`public` role exposure.
 */
export function diffRlsPolicies(
  baseline: readonly RlsPolicySnapshot[],
  current: readonly RlsPolicySnapshot[],
): ContractDiffChange[] {
  const changes: ContractDiffChange[] = [];

  const baseTablesEnabled = new Set(
    baseline.filter((p) => p.rlsEnabled !== false).map((p) => p.table),
  );
  const currTablesDisabled = new Set(
    current.filter((p) => p.rlsEnabled === false).map((p) => p.table),
  );
  for (const table of baseTablesEnabled) {
    if (currTablesDisabled.has(table)) {
      changes.push({
        surface: "rls",
        kind: "breaking",
        code: "RLS_DISABLED",
        path: table,
        message: `Row-level security was disabled on table "${table}".`,
      });
    }
  }

  const baseMap = new Map(baseline.map((p) => [`${p.table}::${p.name}`, p]));
  const currMap = new Map(current.map((p) => [`${p.table}::${p.name}`, p]));

  for (const [key, oldPol] of baseMap) {
    const newPol = currMap.get(key);
    if (!newPol) {
      changes.push({
        surface: "rls",
        kind: "breaking",
        code: "RLS_POLICY_REMOVED",
        path: `${oldPol.table}.${oldPol.name}`,
        message: `RLS policy "${oldPol.name}" on "${oldPol.table}" was removed.`,
      });
      continue;
    }

    if (
      (!isUnconditionalTrueExpr(oldPol.usingExpr) && isUnconditionalTrueExpr(newPol.usingExpr)) ||
      (!isUnconditionalTrueExpr(oldPol.withCheckExpr) && isUnconditionalTrueExpr(newPol.withCheckExpr))
    ) {
      changes.push({
        surface: "rls",
        kind: "breaking",
        code: "RLS_PREDICATE_WEAKENED_TRUE",
        path: `${newPol.table}.${newPol.name}`,
        message: `RLS policy "${newPol.name}" on "${newPol.table}" weakened predicate to unconditional true.`,
      });
    }

    const oldRoles = new Set(oldPol.roles.map((r) => r.toLowerCase()));
    const exposedBroadRole = newPol.roles
      .map((r) => r.toLowerCase())
      .filter((r) => (r === "anon" || r === "public") && !oldRoles.has(r));
    if (exposedBroadRole.length > 0) {
      changes.push({
        surface: "rls",
        kind: "breaking",
        code: "RLS_ROLE_BROADENED",
        path: `${newPol.table}.${newPol.name}`,
        message: `RLS policy "${newPol.name}" on "${newPol.table}" broadened access to ${exposedBroadRole.join(", ")}.`,
      });
    }
  }

  for (const [key, newPol] of currMap) {
    if (!baseMap.has(key)) {
      changes.push({
        surface: "rls",
        kind: "non-breaking",
        code: "RLS_POLICY_ADDED",
        path: `${newPol.table}.${newPol.name}`,
        message: `RLS policy "${newPol.name}" on "${newPol.table}" was added.`,
      });
    }
  }

  return changes;
}

/**
 * Unified 5-dimensional SemVer breaking-change gate spanning OpenAPI 3.1,
 * AsyncAPI 3.0, Data Catalog / PG Schema, RLS policies, and GraphQL SDL.
 */
export function diffProjectContracts(input: DiffProjectContractsInput): ContractDiffReport {
  const changes: ContractDiffChange[] = [];
  let openapi: OpenApiDiffResult | undefined;
  let asyncapi: AsyncApiDiffResult | undefined;
  let graphql: GraphqlSchemaDiff | undefined;

  if (input.baselineOpenApi !== undefined && input.currentOpenApi !== undefined) {
    openapi = diffOpenApiDocuments(input.baselineOpenApi, input.currentOpenApi);
    for (const item of openapi.changes) {
      changes.push({
        surface: "openapi",
        kind: item.kind,
        code: item.code,
        path: item.path,
        message: item.message,
      });
    }
  }

  if (input.baselineAsyncApi !== undefined && input.currentAsyncApi !== undefined) {
    asyncapi = diffAsyncApiDocuments(input.baselineAsyncApi, input.currentAsyncApi);
    for (const item of asyncapi.changes) {
      changes.push({
        surface: "asyncapi",
        kind: item.kind,
        code: item.code,
        path: item.path,
        message: item.message,
      });
    }
  }

  if (input.baselineCatalog !== undefined && input.currentCatalog !== undefined) {
    changes.push(...diffDataCatalogSchema(input.baselineCatalog, input.currentCatalog));
  }

  if (input.baselineRls !== undefined && input.currentRls !== undefined) {
    changes.push(...diffRlsPolicies(input.baselineRls, input.currentRls));
  }

  if (input.baselineGraphqlSdl !== undefined && input.currentGraphqlSdl !== undefined) {
    const prevSchema = buildSchema(input.baselineGraphqlSdl);
    const currSchema = buildSchema(input.currentGraphqlSdl);
    graphql = diffGraphqlSchemas(prevSchema, currSchema);
    for (const item of graphql.breaking) {
      changes.push({
        surface: "graphql",
        kind: "breaking",
        code: item.code,
        path: item.path,
        message: item.message,
      });
    }
    for (const item of graphql.nonBreaking) {
      changes.push({
        surface: "graphql",
        kind: "non-breaking",
        code: item.code,
        path: item.path,
        message: item.message,
      });
    }
  }

  const breaking = changes.filter((item) => item.kind === "breaking");
  const recommendedBump: SemVerBumpKind =
    breaking.length > 0 ? "major" : changes.length > 0 ? "minor" : "none";

  return {
    version: 1,
    ok: breaking.length === 0,
    recommendedBump,
    breakingCount: breaking.length,
    nonBreakingCount: changes.length - breaking.length,
    breaking,
    changes,
    ...(openapi ? { openapi } : {}),
    ...(asyncapi ? { asyncapi } : {}),
    ...(graphql ? { graphql } : {}),
  };
}

export function formatContractDiffReport(report: ContractDiffReport): string {
  if (report.changes.length === 0) {
    return "Contract diff passed: no OpenAPI, AsyncAPI, Schema, RLS, or GraphQL changes detected. Recommended SemVer bump: NONE.";
  }
  const header = report.ok
    ? `Contract diff passed (${report.nonBreakingCount} non-breaking change(s)). Recommended SemVer bump: ${report.recommendedBump.toUpperCase()}.`
    : `Contract diff BLOCKED: ${report.breakingCount} breaking change(s), ${report.nonBreakingCount} non-breaking change(s). Recommended SemVer bump: ${report.recommendedBump.toUpperCase()}.`;
  const lines = report.changes.map(
    (item) => `- [${item.surface}/${item.kind.toUpperCase()}] ${item.code} (${item.path}): ${item.message}`,
  );
  return [header, ...lines].join("\n");
}
