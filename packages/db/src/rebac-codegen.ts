/**
 * Generic Resource-Level RBAC + ReBAC DDL, Projection, Auto-Grant Triggers,
 * and Single-Roundtrip Structured Access Explanation Generator for SupaCloud.
 *
 * Built directly on `@supauth/authorization-core` and `@supauth/authorization-postgres`:
 * - Validates every permission token (`resource:action`) via `@supauth/authorization-core`
 * - Emits an ordinary 7-column `TEXT` `effective_permission_grants` view passing
 *   `generateAuthorizationProjectionPreflightSql` with zero violations
 * - Delegates `authorization_allowed_scope_ids` & uncorrelated `IN (SELECT ...)` RLS
 *   generation to `@supauth/authorization-postgres`
 * - Adds additive RBAC role union (preventing multi-role negative-exclusion traps),
 *   transactional relation-tuple auto-grant triggers (preventing stage-transition
 *   visibility dropoffs), single-roundtrip `supacloud_explain_access` JSONB RPC,
 *   and self-service `supacloud_request_resource_access` / `supacloud_decide_resource_access` RPCs.
 */

import { permission as validateSupAuthPermission } from "@supauth/authorization-core";
import {
  generateAuthorizationProjectionPreflightSql,
  generateAuthorizationSchemaSql,
  generateLegacyAuthorizationCleanupSql,
  generateRlsPoliciesSql,
  type RlsPermissionPolicy,
} from "@supauth/authorization-postgres";
import type { DataPlaneDdlArtifact } from "./data-plane-codegen";
import { PolicyRlsError } from "./policy-rls";

export type RebacDenyReason =
  | "granted"
  | "unauthenticated"
  | "cross_application"
  | "unknown_permission"
  | "no_membership"
  | "ambiguous_membership"
  | "inactive_principal"
  | "inactive_membership"
  | "revoked_membership"
  | "resource_not_found"
  | "explicit_deny"
  | "missing_role_capability"
  | "missing_resource_relation";

export type RebacRlsPolicySpec =
  | {
      readonly command: "select" | "delete";
      readonly usingPermission: string;
    }
  | {
      readonly command: "insert";
      readonly checkPermission: string;
    }
  | {
      readonly command: "update";
      readonly usingPermission: string;
      readonly checkPermission: string;
    };

export interface RebacRoleCatalogSpec {
  /**
   * Additive role -> permission capability ceiling.
   * Roles with empty arrays (e.g. `marketing: []`) simply contribute zero permissions
   * and never veto capabilities granted by other active roles on the same member.
   */
  readonly rolePermissions: Readonly<Record<string, readonly string[]>>;
  /**
   * Optional tenant-wide duty-scope permissions per role and domainType:
   * `{ example_admin: { case: ["case:read", "case:assign_owner"] }, example_engineer: { case: ["case:read"] } }`.
   * Matching active members receive these permissions across all resources in their tenant
   * without requiring an explicit per-resource tuple in `supacloud_resource_grants`.
   */
  readonly dutyScopePermissions?: Readonly<
    Record<string, Readonly<Record<string, readonly string[]>>>
  >;
  /**
   * Roles authorized to approve self-service access requests or assign members to resources.
   */
  readonly grantableByRoles?: readonly string[];
}

export interface RebacDomainSpec {
  readonly domainType: string;
  readonly tableSchema?: string;
  readonly table: string;
  readonly pkColumn?: string;
  readonly pkType?: "uuid" | "text";
  readonly tenantColumn?: string;
  /** Optional direct owner membership column on the domain table (e.g. `owner_membership_id`). */
  readonly ownerColumn?: string;
  /** Relation name projected from `ownerColumn` (defaults to `"owner"`). */
  readonly ownerRelation?: string;
  /**
   * Resource-level relation -> unlocked permissions (intersected with the member's `rolePermissions` ceiling).
   * Example: `{ owner: ["case:read", "report:write"], reviewer: ["case:read", "report:review"], viewer: ["case:read"] }`.
   */
  readonly relationPermissions: Readonly<Record<string, readonly string[]>>;
  /**
   * Optional table RLS policies delegated to `@supauth/authorization-postgres` `generateRlsPoliciesSql`.
   */
  readonly rlsPolicies?: readonly RebacRlsPolicySpec[];
}

export interface RebacRelationTriggerSpec {
  readonly sourceSchema?: string;
  readonly sourceTable: string;
  readonly domainType: string;
  /** Column on `sourceTable` holding the target domain ID (e.g. `case_id` or `id`). */
  readonly domainColumn: string;
  /** Column on `sourceTable` holding the subject membership ID (e.g. `assignee_membership_id`). */
  readonly subjectColumn: string;
  /** Optional tenant column on `sourceTable`; when omitted, looked up from the target domain table. */
  readonly tenantColumn?: string;
  /** Relation tuple persisted into `supacloud_resource_grants` (e.g. `"assignee"`, `"reviewer"`, `"signer"`). */
  readonly relation: string;
}

export interface RebacModuleSpec {
  /** PostgreSQL schema owning the authorization tables, projection view, and helpers (default: `"app_authz"`). */
  readonly schema?: string;
  /** Fixed application boundary ID embedded in `effective_permission_grants` and `authorization_allowed_scope_ids`. */
  readonly applicationId: string;
  /** Require strict root `client_id` / `azp` OAuth token claim matching `applicationId`. */
  readonly requireOAuthApplicationClaim?: boolean;
  /** Default relation requested by self-service `supacloud_request_resource_access` (default: `"viewer"`). */
  readonly defaultRequestedRelation?: string;
  readonly roles: RebacRoleCatalogSpec;
  readonly domains: readonly RebacDomainSpec[];
  readonly relationTriggers?: readonly RebacRelationTriggerSpec[];
}

export interface RebacAccessExplanationRow {
  readonly allowed: boolean;
  readonly status: 200 | 401 | 403 | 404;
  readonly denyReason: RebacDenyReason;
  readonly permission: string;
  readonly domainType: string;
  readonly domainId: string;
  readonly resourceExistsInTenant: boolean;
  readonly permissions: readonly string[];
  readonly activeRoles: readonly string[];
  readonly matchedRelations: readonly string[];
  readonly requiredRelations: readonly string[];
  readonly requiredRoles: readonly string[];
  readonly grantableByRoles: readonly string[];
}

export interface EmittedRebacModule {
  readonly schema: string;
  readonly applicationId: string;
  /** Ledger tables, auto-grant triggers, and 7-column `TEXT` `effective_permission_grants` view. */
  readonly projectionSql: string;
  /** Read-only catalog verification query from `@supauth/authorization-postgres`. */
  readonly preflightSql: string;
  /** `authorization_allowed_scope_ids` installation SQL from `@supauth/authorization-postgres`. */
  readonly installSql: string;
  /** Uncorrelated `IN (SELECT ...)` RLS policy SQL from `@supauth/authorization-postgres`. */
  readonly rlsSql: string;
  /** Single-roundtrip `supacloud_explain_access` + self-service request/decision RPCs. */
  readonly explainSql: string;
  /** Legacy 3-arg helper cleanup SQL from `@supauth/authorization-postgres`. */
  readonly legacyCleanupSql: string;
  /** Combined forward migration SQL (`projectionSql` + `installSql` + `rlsSql` + `explainSql`). */
  readonly sql: string;
  /** Incremental `DataPlaneDdlArtifact` items for `diffDataPlaneDdlArtifacts` / `schema-diff`. */
  readonly ddlArtifacts: readonly DataPlaneDdlArtifact[];
  readonly domains: readonly RebacDomainSpec[];
  readonly relationTriggers: readonly RebacRelationTriggerSpec[];
}

/**
 * External-projection ReBAC adoption for applications that already own their
 * membership, role and relationship facts in PostgreSQL. Unlike `emitRebacModuleSql`,
 * this mode never creates `supacloud_memberships` / `supacloud_resource_grants` /
 * `supacloud_access_requests`; it emits only the standard `@supauth/authorization-postgres`
 * preflight, fixed-application helper and RLS policies over an application-owned
 * `effective_permission_grants` view.
 */
export interface RebacExternalProjectionDomain {
  readonly domainType: string;
  readonly tableSchema?: string;
  readonly table: string;
  readonly domainColumn?: string;
  readonly domainIdType?: "uuid" | "text";
  readonly rlsPolicies: readonly RebacRlsPolicySpec[];
}

export interface RebacExternalProjectionSpec {
  readonly schema?: string;
  readonly applicationId: string;
  readonly requireOAuthApplicationClaim?: boolean;
  readonly domains: readonly RebacExternalProjectionDomain[];
}

export interface EmittedRebacExternalProjection {
  readonly schema: string;
  readonly applicationId: string;
  /** Read-only catalog verification query from `@supauth/authorization-postgres`. */
  readonly preflightSql: string;
  /** `authorization_allowed_scope_ids` installation SQL from `@supauth/authorization-postgres`. */
  readonly installSql: string;
  /** Uncorrelated `IN (SELECT ...)` RLS policy SQL from `@supauth/authorization-postgres`. */
  readonly rlsSql: string;
  /** Legacy 3-arg helper cleanup SQL from `@supauth/authorization-postgres`. */
  readonly legacyCleanupSql: string;
  /** Combined forward migration SQL (`installSql` + `rlsSql`); preflight stays separate. */
  readonly sql: string;
  readonly ddlArtifacts: readonly DataPlaneDdlArtifact[];
}

export interface ParseZModelRebacOptions {
  readonly schema?: string;
  readonly applicationId?: string;
  readonly requireOAuthApplicationClaim?: boolean;
  readonly roles?: RebacRoleCatalogSpec;
}

const PG_IDENT_RE = /^[a-z_][a-z0-9_]{0,62}$/;
const SAFE_TOKEN_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const CONTEXT_VALUE_RE = /^[^\s]{1,512}$/u;

function assertPgIdent(label: string, value: string): string {
  if (!PG_IDENT_RE.test(value) || value.startsWith("pg_")) {
    throw new PolicyRlsError(
      `Invalid ReBAC PostgreSQL identifier for ${label}: ${JSON.stringify(value)} (must match /^[a-z_][a-z0-9_]{0,62}$/ and not start with "pg_")`,
    );
  }
  return value;
}

function assertSafeToken(label: string, value: string): string {
  if (!SAFE_TOKEN_RE.test(value)) {
    throw new PolicyRlsError(`Invalid ReBAC token for ${label}: ${JSON.stringify(value)}`);
  }
  return value;
}

function assertContextValue(label: string, value: string): string {
  if (!CONTEXT_VALUE_RE.test(value)) {
    throw new PolicyRlsError(`${label} must be a non-empty string without whitespace`);
  }
  return value;
}

function assertValidPermission(permissionName: string): string {
  try {
    validateSupAuthPermission(permissionName);
    return permissionName;
  } catch (cause) {
    throw new PolicyRlsError(
      cause instanceof Error ? cause.message : `Invalid permission ${JSON.stringify(permissionName)}`,
    );
  }
}

function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

function sqlLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function sanitizeSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^A-Za-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase();
  return cleaned || "rebac";
}

function buildValuesCteBody(
  rows: readonly (readonly string[])[],
  arity: number,
): { readonly hasRows: boolean; readonly sql: string } {
  if (rows.length === 0) {
    const nulls = Array.from({ length: arity }, () => "NULL::TEXT").join(", ");
    return {
      hasRows: false,
      sql: `SELECT ${nulls} WHERE FALSE`,
    };
  }
  const tuples = rows.map(
    (cols) => `(${cols.map((col) => `${sqlLiteral(col)}::TEXT`).join(", ")})`,
  );
  return {
    hasRows: true,
    sql: `VALUES ${tuples.join(", ")}`,
  };
}

function buildApplicationClaimSql(
  installedAppLiteral: string,
  strictOAuth: boolean,
): { readonly columnsSql: string; readonly validExprSql: string } {
  if (strictOAuth) {
    return {
      columnsSql: [
        `claims ? 'client_id' AS has_client_id_claim`,
        `pg_catalog.jsonb_typeof(claims -> 'client_id') AS client_id_type`,
        `claims ->> 'client_id' AS client_id`,
        `claims ? 'azp' AS has_azp_claim`,
        `pg_catalog.jsonb_typeof(claims -> 'azp') AS azp_type`,
        `claims ->> 'azp' AS azp`,
      ].join(",\n      "),
      validExprSql: [
        `(cp.has_client_id_claim OR cp.has_azp_claim)`,
        `AND (NOT cp.has_client_id_claim OR (cp.client_id_type = 'string' AND cp.client_id = ${installedAppLiteral}))`,
        `AND (NOT cp.has_azp_claim OR (cp.azp_type = 'string' AND cp.azp = ${installedAppLiteral}))`,
      ].join(" "),
    };
  }
  return {
    columnsSql: [
      `CASE WHEN claims ? 'client_id' THEN claims ->> 'client_id' WHEN (claims -> 'app_metadata' -> 'authorization_context') ? 'application_id' THEN claims -> 'app_metadata' -> 'authorization_context' ->> 'application_id' ELSE NULL END AS token_application_id`,
      `(claims ? 'client_id' OR COALESCE((claims -> 'app_metadata' -> 'authorization_context') ? 'application_id', FALSE)) AS has_token_application_claim`,
    ].join(",\n      "),
    validExprSql: `(NOT cp.has_token_application_claim OR cp.token_application_id = ${installedAppLiteral})`,
  };
}

interface NormalizedRebacRlsTarget {
  readonly domainType: string;
  readonly tableSchema: string;
  readonly table: string;
  readonly domainColumn: string;
  readonly domainIdType: "uuid" | "text";
  readonly policies: readonly RlsPermissionPolicy[];
}

function normalizeRebacRlsPolicies(
  domainType: string,
  rlsPolicies: readonly RebacRlsPolicySpec[],
): readonly RlsPermissionPolicy[] {
  const seenCommands = new Set<string>();
  return rlsPolicies.map((policy) => {
    if (seenCommands.has(policy.command)) {
      throw new PolicyRlsError(
        `Duplicate RLS policy command "${policy.command}" on ReBAC domain "${domainType}"`,
      );
    }
    seenCommands.add(policy.command);
    switch (policy.command) {
      case "select":
      case "delete":
        return {
          command: policy.command,
          usingPermission: assertValidPermission(policy.usingPermission),
        };
      case "insert":
        return {
          command: "insert",
          checkPermission: assertValidPermission(policy.checkPermission),
        };
      case "update":
        return {
          command: "update",
          usingPermission: assertValidPermission(policy.usingPermission),
          checkPermission: assertValidPermission(policy.checkPermission),
        };
    }
  });
}

function normalizeRebacRlsTarget(
  schema: string,
  options: {
    readonly domainType: string;
    readonly tableSchema?: string;
    readonly table: string;
    readonly domainColumn?: string;
    readonly domainIdType?: "uuid" | "text";
    readonly rlsPolicies?: readonly RebacRlsPolicySpec[];
  },
  requirePolicy: boolean,
): NormalizedRebacRlsTarget | null {
  const domainType = assertSafeToken("domainType", options.domainType);
  const tableSchema = assertPgIdent("domain.tableSchema", options.tableSchema ?? "public");
  const table = assertPgIdent("domain.table", options.table);
  const domainColumn = assertPgIdent("domain.domainColumn", options.domainColumn ?? "id");
  const domainIdType = options.domainIdType ?? "uuid";
  if (domainIdType !== "uuid" && domainIdType !== "text") {
    throw new PolicyRlsError(
      `Invalid ReBAC domainIdType "${String(domainIdType)}" on domain "${domainType}"`,
    );
  }
  const rawPolicies = options.rlsPolicies ?? [];
  if (requirePolicy && rawPolicies.length === 0) {
    throw new PolicyRlsError(
      `RebacExternalProjectionDomain "${domainType}" must declare at least one RLS policy`,
    );
  }
  const policies = normalizeRebacRlsPolicies(domainType, rawPolicies);
  if (policies.length === 0) return null;
  return {
    domainType,
    tableSchema,
    table,
    domainColumn,
    domainIdType,
    policies,
  };
}

function emitRebacRlsSql(
  schema: string,
  targets: readonly NormalizedRebacRlsTarget[],
): string {
  return targets
    .map((target) =>
      generateRlsPoliciesSql({
        schema,
        tableSchema: target.tableSchema,
        table: target.table,
        domainColumn: target.domainColumn,
        domainIdType: target.domainIdType,
        domainType: target.domainType,
        policies: target.policies,
      }),
    )
    .join("\n\n");
}

function splitSqlStatements(sql: string): string[] {
  return sql
    .split(/\n\n+/)
    .map((statement) => statement.trim())
    .filter(Boolean);
}

interface EmittedRebacAuthorizationFragments {
  readonly preflightSql: string;
  readonly installSql: string;
  readonly rlsSql: string;
  readonly legacyCleanupSql: string;
  readonly scopeHelperArtifact: DataPlaneDdlArtifact;
  readonly rlsArtifact: DataPlaneDdlArtifact | null;
  readonly sql: string;
}

function emitRebacAuthorizationFragments(options: {
  readonly schema: string;
  readonly applicationId: string;
  readonly requireOAuthApplicationClaim?: boolean;
  readonly rlsSql: string;
}): EmittedRebacAuthorizationFragments {
  const { schema, applicationId, rlsSql } = options;
  const preflightSql = generateAuthorizationProjectionPreflightSql({ schema });
  const installSql = generateAuthorizationSchemaSql({
    schema,
    applicationId,
    ...(options.requireOAuthApplicationClaim !== undefined
      ? { requireOAuthApplicationClaim: options.requireOAuthApplicationClaim }
      : {}),
  });
  const legacyCleanupSql = generateLegacyAuthorizationCleanupSql({ schema });
  const installStatements = splitSqlStatements(installSql);
  const rlsStatements = splitSqlStatements(rlsSql);
  const scopeHelperArtifact: DataPlaneDdlArtifact = {
    id: `rebac_scope_helper:${schema}.authorization_allowed_scope_ids`,
    kind: "rebac",
    targetTable: `${schema}.effective_permission_grants`,
    signature: `rebac_scope_helper:v1:${schema}:${applicationId}:strict=${String(options.requireOAuthApplicationClaim === true)}`,
    statements: installStatements,
    sql: `${installSql}\n`,
  };
  const rlsArtifact: DataPlaneDdlArtifact | null =
    rlsStatements.length > 0
      ? {
          id: `rebac_rls:${schema}`,
          kind: "rebac",
          targetTable: `${schema}.effective_permission_grants`,
          signature: `rebac_rls:v1:${schema}:${rlsSql}`,
          statements: rlsStatements,
          sql: `${rlsSql}\n`,
        }
      : null;
  const combinedParts = [installSql.trimEnd()];
  if (rlsSql.trim()) combinedParts.push(rlsSql.trimEnd());
  return {
    preflightSql,
    installSql,
    rlsSql,
    legacyCleanupSql,
    scopeHelperArtifact,
    rlsArtifact,
    sql: `${combinedParts.join("\n\n")}\n`,
  };
}

/**
 * Emits the standard `@supauth/authorization-postgres` helper/RLS suite for an
 * application-owned authorization schema and `effective_permission_grants` view.
 * Use this when the application already has its own membership/relationship ledger
 * (for example Example's `example_memberships` / `example_role_assignments` / domain tables).
 */
export function emitRebacExternalProjectionSql(
  spec: RebacExternalProjectionSpec,
): EmittedRebacExternalProjection {
  const schema = assertPgIdent("schema", spec.schema ?? "app_authz");
  const applicationId = assertContextValue("applicationId", spec.applicationId);
  if (spec.domains.length === 0) {
    throw new PolicyRlsError(
      "RebacExternalProjectionSpec requires at least one domain specification",
    );
  }

  const seenDomainTypes = new Set<string>();
  const rlsTargets: NormalizedRebacRlsTarget[] = [];
  for (const dom of spec.domains) {
    const domainType = assertSafeToken("domainType", dom.domainType);
    if (seenDomainTypes.has(domainType)) {
      throw new PolicyRlsError(`Duplicate ReBAC domainType "${domainType}"`);
    }
    seenDomainTypes.add(domainType);
    const target = normalizeRebacRlsTarget(schema, dom, true);
    if (target) rlsTargets.push(target);
  }

  const rlsSql = emitRebacRlsSql(schema, rlsTargets);
  const fragments = emitRebacAuthorizationFragments({
    schema,
    applicationId,
    ...(spec.requireOAuthApplicationClaim !== undefined
      ? { requireOAuthApplicationClaim: spec.requireOAuthApplicationClaim }
      : {}),
    rlsSql,
  });
  const ddlArtifacts: DataPlaneDdlArtifact[] = [
    fragments.scopeHelperArtifact,
    ...(fragments.rlsArtifact ? [fragments.rlsArtifact] : []),
  ];
  return {
    schema,
    applicationId,
    preflightSql: fragments.preflightSql,
    installSql: fragments.installSql,
    rlsSql,
    legacyCleanupSql: fragments.legacyCleanupSql,
    sql: fragments.sql,
    ddlArtifacts,
  };
}

/**
 * Emits a complete, `@supauth/authorization-postgres`-compliant RBAC + ReBAC SQL suite:
 * 1. `projectionSql`: `supacloud_memberships`, `supacloud_resource_grants`, `supacloud_access_requests`,
 *    transactional FK/assignment auto-grant triggers, and the 7-column `TEXT` `effective_permission_grants` view.
 * 2. `preflightSql`: `@supauth/authorization-postgres` catalog & privilege preflight query.
 * 3. `installSql`: `@supauth/authorization-postgres` `authorization_allowed_scope_ids(TEXT, TEXT)` helper.
 * 4. `rlsSql`: `@supauth/authorization-postgres` uncorrelated `IN (SELECT ...)` RLS policies.
 * 5. `explainSql`: single-roundtrip `supacloud_explain_access` + self-service access request/decision RPCs.
 */
export function emitRebacModuleSql(spec: RebacModuleSpec): EmittedRebacModule {
  const schema = assertPgIdent("schema", spec.schema ?? "app_authz");
  const applicationId = assertContextValue("applicationId", spec.applicationId);
  const strictOAuth = spec.requireOAuthApplicationClaim === true;
  const defaultRequestedRelation = assertSafeToken(
    "defaultRequestedRelation",
    spec.defaultRequestedRelation ?? "viewer",
  );
  if (spec.domains.length === 0) {
    throw new PolicyRlsError("RebacModuleSpec requires at least one domain specification");
  }

  const schemaIdent = quoteIdent(schema);
  const appLit = sqlLiteral(applicationId);

  // 1. Validate & normalize role -> permission catalog (additive union)
  const allPermissions = new Set<string>();
  const rolePermRows: Array<readonly [string, string]> = [];
  for (const [rawRole, perms] of Object.entries(spec.roles.rolePermissions)) {
    const role = assertSafeToken("role", rawRole);
    for (const rawPerm of perms) {
      const perm = assertValidPermission(rawPerm);
      allPermissions.add(perm);
      rolePermRows.push([role, perm]);
    }
  }

  const dutyScopeRows: Array<readonly [string, string, string]> = [];
  for (const [rawRole, domainMap] of Object.entries(spec.roles.dutyScopePermissions ?? {})) {
    const role = assertSafeToken("dutyScopeRole", rawRole);
    for (const [rawDomain, perms] of Object.entries(domainMap)) {
      const domainType = assertSafeToken("dutyScopeDomain", rawDomain);
      for (const rawPerm of perms) {
        const perm = assertValidPermission(rawPerm);
        allPermissions.add(perm);
        dutyScopeRows.push([role, domainType, perm]);
      }
    }
  }

  const grantableByRoles = (spec.roles.grantableByRoles ?? []).map((r) =>
    assertSafeToken("grantableByRole", r),
  );

  // 2. Validate & normalize domain specs
  const seenDomainTypes = new Set<string>();
  const relationPermRows: Array<readonly [string, string, string]> = [];
  const normalizedDomains: RebacDomainSpec[] = [];
  const domainByType = new Map<string, Required<Pick<RebacDomainSpec, "domainType" | "tableSchema" | "table" | "pkColumn" | "pkType" | "tenantColumn" | "ownerRelation">> & RebacDomainSpec>();
  const rlsPoliciesByType = new Map<string, readonly RlsPermissionPolicy[]>();

  for (const dom of spec.domains) {
    const domainType = assertSafeToken("domainType", dom.domainType);
    if (seenDomainTypes.has(domainType)) {
      throw new PolicyRlsError(`Duplicate ReBAC domainType "${domainType}"`);
    }
    seenDomainTypes.add(domainType);

    const tableSchema = assertPgIdent("domain.tableSchema", dom.tableSchema ?? "public");
    const table = assertPgIdent("domain.table", dom.table);
    const pkColumn = assertPgIdent("domain.pkColumn", dom.pkColumn ?? "id");
    const pkType = dom.pkType ?? "text";
    if (pkType !== "uuid" && pkType !== "text") {
      throw new PolicyRlsError(`Invalid pkType "${String(pkType)}" on domain "${domainType}"`);
    }
    const tenantColumn = assertPgIdent("domain.tenantColumn", dom.tenantColumn ?? "tenant_id");
    const ownerColumn = dom.ownerColumn !== undefined
      ? assertPgIdent("domain.ownerColumn", dom.ownerColumn)
      : undefined;
    const ownerRelation = assertSafeToken("domain.ownerRelation", dom.ownerRelation ?? "owner");

    for (const [rawRel, perms] of Object.entries(dom.relationPermissions)) {
      const rel = assertSafeToken("relation", rawRel);
      for (const rawPerm of perms) {
        const perm = assertValidPermission(rawPerm);
        allPermissions.add(perm);
        relationPermRows.push([domainType, rel, perm]);
      }
    }

    const policies = normalizeRebacRlsPolicies(domainType, dom.rlsPolicies ?? []);
    for (const policy of policies) {
      switch (policy.command) {
        case "select":
        case "delete":
          allPermissions.add(policy.usingPermission);
          break;
        case "insert":
          allPermissions.add(policy.checkPermission);
          break;
        case "update":
          allPermissions.add(policy.usingPermission);
          allPermissions.add(policy.checkPermission);
          break;
      }
    }

    const normalized: Required<Pick<RebacDomainSpec, "domainType" | "tableSchema" | "table" | "pkColumn" | "pkType" | "tenantColumn" | "ownerRelation">> & RebacDomainSpec = {
      ...dom,
      domainType,
      tableSchema,
      table,
      pkColumn,
      pkType,
      tenantColumn,
      ownerRelation,
      ...(ownerColumn !== undefined ? { ownerColumn } : {}),
    };
    normalizedDomains.push(normalized);
    domainByType.set(domainType, normalized);
    rlsPoliciesByType.set(domainType, policies);
  }

  // 3. Validate relation triggers
  const normalizedTriggers: RebacRelationTriggerSpec[] = [];
  for (const trg of spec.relationTriggers ?? []) {
    const sourceSchema = assertPgIdent("trigger.sourceSchema", trg.sourceSchema ?? "public");
    const sourceTable = assertPgIdent("trigger.sourceTable", trg.sourceTable);
    const domainType = assertSafeToken("trigger.domainType", trg.domainType);
    if (!domainByType.has(domainType)) {
      throw new PolicyRlsError(
        `RebacRelationTriggerSpec on ${sourceSchema}.${sourceTable} references unknown domainType "${domainType}"`,
      );
    }
    const domainColumn = assertPgIdent("trigger.domainColumn", trg.domainColumn);
    const subjectColumn = assertPgIdent("trigger.subjectColumn", trg.subjectColumn);
    const tenantColumn = trg.tenantColumn !== undefined
      ? assertPgIdent("trigger.tenantColumn", trg.tenantColumn)
      : undefined;
    const relation = assertSafeToken("trigger.relation", trg.relation);
    normalizedTriggers.push({
      sourceSchema,
      sourceTable,
      domainType,
      domainColumn,
      subjectColumn,
      ...(tenantColumn !== undefined ? { tenantColumn } : {}),
      relation,
    });
  }

  // 4. Build Ledger DDL statements (`projectionSql` part 1)
  const ledgerStatements: string[] = [
    `CREATE SCHEMA IF NOT EXISTS ${schemaIdent};`,
    [
      `CREATE TABLE IF NOT EXISTS ${schemaIdent}."supacloud_memberships" (`,
      `  "id" TEXT PRIMARY KEY,`,
      `  "tenant_id" TEXT NOT NULL,`,
      `  "application_id" TEXT NOT NULL,`,
      `  "principal_kind" TEXT NOT NULL CHECK ("principal_kind" IN ('user', 'service')),`,
      `  "principal_issuer" TEXT NOT NULL,`,
      `  "principal_subject" TEXT NOT NULL,`,
      `  "principal_active" BOOLEAN NOT NULL DEFAULT TRUE,`,
      `  "status" TEXT NOT NULL DEFAULT 'active' CHECK ("status" IN ('active', 'inactive', 'suspended', 'revoked')),`,
      `  "roles" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],`,
      `  "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP`,
      `);`,
    ].join("\n"),
    `CREATE INDEX IF NOT EXISTS "idx_supacloud_memberships_principal" ON ${schemaIdent}."supacloud_memberships" ("application_id", "principal_kind", "principal_issuer", "principal_subject");`,
    `CREATE INDEX IF NOT EXISTS "idx_supacloud_memberships_tenant" ON ${schemaIdent}."supacloud_memberships" ("application_id", "tenant_id", "status");`,
    `ALTER TABLE ${schemaIdent}."supacloud_memberships" ENABLE ROW LEVEL SECURITY;`,
    `ALTER TABLE ${schemaIdent}."supacloud_memberships" FORCE ROW LEVEL SECURITY;`,
    `REVOKE ALL ON TABLE ${schemaIdent}."supacloud_memberships" FROM PUBLIC;`,
    `REVOKE ALL ON TABLE ${schemaIdent}."supacloud_memberships" FROM anon;`,
    `REVOKE ALL ON TABLE ${schemaIdent}."supacloud_memberships" FROM authenticated;`,
    [
      `CREATE TABLE IF NOT EXISTS ${schemaIdent}."supacloud_resource_grants" (`,
      `  "id" BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,`,
      `  "tenant_id" TEXT NOT NULL,`,
      `  "application_id" TEXT NOT NULL,`,
      `  "domain_type" TEXT NOT NULL,`,
      `  "domain_id" TEXT NOT NULL,`,
      `  "subject_membership_id" TEXT NOT NULL,`,
      `  "relation" TEXT NOT NULL,`,
      `  "effect" TEXT NOT NULL DEFAULT 'allow' CHECK ("effect" IN ('allow', 'deny')),`,
      `  "permission_override" TEXT NOT NULL DEFAULT '*',`,
      `  "granted_by" TEXT,`,
      `  "source_ref" TEXT,`,
      `  "expires_at" TIMESTAMPTZ,`,
      `  "revoked_at" TIMESTAMPTZ,`,
      `  "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,`,
      `  CONSTRAINT "uq_supacloud_resource_grants_tuple" UNIQUE ("application_id", "domain_type", "domain_id", "subject_membership_id", "relation", "effect", "permission_override")`,
      `);`,
    ].join("\n"),
    `CREATE INDEX IF NOT EXISTS "idx_supacloud_resource_grants_lookup" ON ${schemaIdent}."supacloud_resource_grants" ("application_id", "tenant_id", "subject_membership_id", "domain_type", "domain_id") WHERE ("revoked_at" IS NULL);`,
    `ALTER TABLE ${schemaIdent}."supacloud_resource_grants" ENABLE ROW LEVEL SECURITY;`,
    `ALTER TABLE ${schemaIdent}."supacloud_resource_grants" FORCE ROW LEVEL SECURITY;`,
    `REVOKE ALL ON TABLE ${schemaIdent}."supacloud_resource_grants" FROM PUBLIC;`,
    `REVOKE ALL ON TABLE ${schemaIdent}."supacloud_resource_grants" FROM anon;`,
    `REVOKE ALL ON TABLE ${schemaIdent}."supacloud_resource_grants" FROM authenticated;`,
    [
      `CREATE TABLE IF NOT EXISTS ${schemaIdent}."supacloud_access_requests" (`,
      `  "id" BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,`,
      `  "tenant_id" TEXT NOT NULL,`,
      `  "application_id" TEXT NOT NULL,`,
      `  "domain_type" TEXT NOT NULL,`,
      `  "domain_id" TEXT NOT NULL,`,
      `  "requester_membership_id" TEXT NOT NULL,`,
      `  "requested_permission" TEXT NOT NULL,`,
      `  "requested_relation" TEXT NOT NULL DEFAULT 'viewer',`,
      `  "reason" TEXT,`,
      `  "deny_reason" TEXT,`,
      `  "request_trace_id" TEXT,`,
      `  "status" TEXT NOT NULL DEFAULT 'pending' CHECK ("status" IN ('pending', 'approved', 'rejected', 'cancelled')),`,
      `  "decided_by_membership_id" TEXT,`,
      `  "decision_comment" TEXT,`,
      `  "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,`,
      `  "decided_at" TIMESTAMPTZ`,
      `);`,
    ].join("\n"),
    `CREATE INDEX IF NOT EXISTS "idx_supacloud_access_requests_domain" ON ${schemaIdent}."supacloud_access_requests" ("application_id", "tenant_id", "domain_type", "domain_id", "status");`,
    `ALTER TABLE ${schemaIdent}."supacloud_access_requests" ENABLE ROW LEVEL SECURITY;`,
    `ALTER TABLE ${schemaIdent}."supacloud_access_requests" FORCE ROW LEVEL SECURITY;`,
    `REVOKE ALL ON TABLE ${schemaIdent}."supacloud_access_requests" FROM PUBLIC;`,
    `REVOKE ALL ON TABLE ${schemaIdent}."supacloud_access_requests" FROM anon;`,
    `REVOKE ALL ON TABLE ${schemaIdent}."supacloud_access_requests" FROM authenticated;`,
  ];

  // 5. Build Auto-Grant Triggers (domain ownerColumn + child relationTriggers)
  const triggerArtifacts: DataPlaneDdlArtifact[] = [];
  const allTriggerSpecs: RebacRelationTriggerSpec[] = [
    ...normalizedDomains
      .filter((d): d is RebacDomainSpec & { readonly ownerColumn: string } => Boolean(d.ownerColumn))
      .map((d) => ({
        sourceSchema: d.tableSchema ?? "public",
        sourceTable: d.table,
        domainType: d.domainType,
        domainColumn: d.pkColumn ?? "id",
        subjectColumn: d.ownerColumn,
        tenantColumn: d.tenantColumn ?? "tenant_id",
        relation: d.ownerRelation ?? "owner",
      })),
    ...normalizedTriggers,
  ];

  for (const trg of allTriggerSpecs) {
    const targetDom = domainByType.get(trg.domainType)!;
    const srcSchema = trg.sourceSchema ?? "public";
    const srcQualified = `${srcSchema}.${trg.sourceTable}`;
    const quotedSrc = `${quoteIdent(srcSchema)}.${quoteIdent(trg.sourceTable)}`;
    const slug = sanitizeSlug(`${srcSchema}_${trg.sourceTable}_${trg.domainType}_${trg.relation}_${trg.subjectColumn}`);
    const fnName = `supacloud_rebac_sync_${slug}`.slice(0, 63);
    const trgName = `trg_supacloud_rebac_${slug}`.slice(0, 63);

    const tenantLookupLines = trg.tenantColumn
      ? [`  v_tenant := NULLIF(pg_catalog.btrim(NEW.${quoteIdent(trg.tenantColumn)}::TEXT), '');`]
      : [
          `  SELECT d.${quoteIdent(targetDom.tenantColumn)}::TEXT INTO v_tenant`,
          `  FROM ${quoteIdent(targetDom.tableSchema)}.${quoteIdent(targetDom.table)} AS d`,
          `  WHERE d.${quoteIdent(targetDom.pkColumn)}::TEXT = v_domain_id`,
          `  LIMIT 1;`,
        ];

    const fnStmt = [
      `CREATE OR REPLACE FUNCTION ${schemaIdent}.${quoteIdent(fnName)}()`,
      `RETURNS trigger`,
      `LANGUAGE plpgsql`,
      `SECURITY DEFINER`,
      `SET search_path = ''`,
      `AS $fn$`,
      `DECLARE`,
      `  v_subject TEXT;`,
      `  v_domain_id TEXT;`,
      `  v_tenant TEXT;`,
      `BEGIN`,
      `  v_subject := NULLIF(pg_catalog.btrim(NEW.${quoteIdent(trg.subjectColumn)}::TEXT), '');`,
      `  v_domain_id := NULLIF(pg_catalog.btrim(NEW.${quoteIdent(trg.domainColumn)}::TEXT), '');`,
      `  IF v_subject IS NULL OR v_domain_id IS NULL THEN`,
      `    RETURN NEW;`,
      `  END IF;`,
      ...tenantLookupLines,
      `  IF v_tenant IS NULL OR v_tenant = '' THEN`,
      `    RETURN NEW;`,
      `  END IF;`,
      `  INSERT INTO ${schemaIdent}."supacloud_resource_grants" (`,
      `    "tenant_id", "application_id", "domain_type", "domain_id",`,
      `    "subject_membership_id", "relation", "effect", "permission_override", "source_ref"`,
      `  ) VALUES (`,
      `    v_tenant, ${appLit}, ${sqlLiteral(trg.domainType)}, v_domain_id,`,
      `    v_subject, ${sqlLiteral(trg.relation)}, 'allow', '*', ${sqlLiteral(`trigger:${srcQualified}.${trg.subjectColumn}`)}`,
      `  )`,
      `  ON CONFLICT ("application_id", "domain_type", "domain_id", "subject_membership_id", "relation", "effect", "permission_override")`,
      `  DO UPDATE SET "revoked_at" = NULL, "tenant_id" = EXCLUDED."tenant_id";`,
      `  RETURN NEW;`,
      `END;`,
      `$fn$;`,
    ].join("\n");

    const trgStmts = [
      fnStmt,
      `DROP TRIGGER IF EXISTS ${quoteIdent(trgName)} ON ${quotedSrc};`,
      `CREATE TRIGGER ${quoteIdent(trgName)} AFTER INSERT OR UPDATE OF ${quoteIdent(trg.subjectColumn)}, ${quoteIdent(trg.domainColumn)} ON ${quotedSrc} FOR EACH ROW EXECUTE FUNCTION ${schemaIdent}.${quoteIdent(fnName)}();`,
    ];
    triggerArtifacts.push({
      id: `rebac_trigger:${srcQualified}:${trgName}`,
      kind: "rebac",
      targetTable: srcQualified,
      signature: `rebac_trigger:${schema}:${applicationId}:${srcQualified}:${trg.domainType}:${trg.domainColumn}:${trg.subjectColumn}:${trg.relation}`,
      statements: trgStmts,
      sql: `${trgStmts.join("\n")}\n`,
    });
  }

  // 6. Build 7-column `TEXT` `effective_permission_grants` View (`@supauth/authorization-postgres` contract)
  const rolePermCte = buildValuesCteBody(rolePermRows, 2);
  const dutyScopeCte = buildValuesCteBody(dutyScopeRows, 3);
  const relationPermCte = buildValuesCteBody(relationPermRows, 3);
  const permCatalogRows = [...allPermissions].sort().map((p) => [p] as const);
  const permCatalogCte = buildValuesCteBody(permCatalogRows, 1);

  const domainUnionSql = normalizedDomains
    .map((d) => {
      const domDef = domainByType.get(d.domainType)!;
      const tRef = `${quoteIdent(domDef.tableSchema)}.${quoteIdent(domDef.table)}`;
      const ownerExpr = domDef.ownerColumn
        ? `NULLIF(pg_catalog.btrim(t.${quoteIdent(domDef.ownerColumn)}::TEXT), '')`
        : `NULL::TEXT`;
      return [
        `SELECT`,
        `      ${sqlLiteral(domDef.domainType)}::TEXT AS domain_type,`,
        `      t.${quoteIdent(domDef.pkColumn)}::TEXT AS domain_id,`,
        `      t.${quoteIdent(domDef.tenantColumn)}::TEXT AS tenant_id,`,
        `      ${ownerExpr} AS owner_membership_id,`,
        `      ${sqlLiteral(domDef.ownerRelation)}::TEXT AS owner_relation`,
        `    FROM ${tRef} AS t`,
      ].join("\n");
    })
    .join("\n    UNION ALL\n    ");

  const viewStmt = [
    `CREATE OR REPLACE VIEW ${schemaIdent}."effective_permission_grants" AS`,
    `WITH role_permission_catalog(role_name, permission_name) AS (`,
    `  ${rolePermCte.sql}`,
    `),`,
    `duty_scope_catalog(role_name, domain_type, permission_name) AS (`,
    `  ${dutyScopeCte.sql}`,
    `),`,
    `relation_permission_catalog(domain_type, relation_name, permission_name) AS (`,
    `  ${relationPermCte.sql}`,
    `),`,
    `domain_resources AS (`,
    `    ${domainUnionSql}`,
    `),`,
    `ranked_active_memberships AS (`,
    `  SELECT`,
    `    m."id",`,
    `    m."tenant_id",`,
    `    m."application_id",`,
    `    m."principal_kind",`,
    `    m."principal_issuer",`,
    `    m."principal_subject",`,
    `    m."roles",`,
    `    pg_catalog.count(*) OVER (`,
    `      PARTITION BY m."application_id", m."principal_kind", m."principal_issuer", m."principal_subject"`,
    `    ) AS active_principal_count`,
    `  FROM ${schemaIdent}."supacloud_memberships" AS m`,
    `  WHERE m."application_id" = ${appLit}`,
    `    AND m."principal_kind" IN ('user', 'service')`,
    `    AND m."principal_active" = TRUE`,
    `    AND m."status" = 'active'`,
    `    AND m."principal_issuer" ~ '^[^[:space:]]+$'`,
    `    AND m."principal_subject" ~ '^[^[:space:]]+$'`,
    `    AND m."tenant_id" ~ '^[^[:space:]]+$'`,
    `    AND pg_catalog.cardinality(m."roles") > 0`,
    `),`,
    `resolved_memberships AS (`,
    `  SELECT *`,
    `  FROM ranked_active_memberships`,
    `  WHERE active_principal_count = 1`,
    `),`,
    `member_role_capabilities AS (`,
    `  SELECT DISTINCT`,
    `    m."id" AS membership_id,`,
    `    m."tenant_id",`,
    `    m."application_id",`,
    `    m."principal_kind",`,
    `    m."principal_issuer",`,
    `    m."principal_subject",`,
    `    assigned.role_name,`,
    `    rpc.permission_name`,
    `  FROM resolved_memberships AS m`,
    `  CROSS JOIN LATERAL pg_catalog.unnest(m."roles") AS assigned(role_name)`,
    `  JOIN role_permission_catalog AS rpc`,
    `    ON rpc.role_name = assigned.role_name`,
    `),`,
    `active_relations AS (`,
    `  SELECT`,
    `    dr.domain_type,`,
    `    dr.domain_id,`,
    `    dr.tenant_id,`,
    `    dr.owner_membership_id AS membership_id,`,
    `    dr.owner_relation AS relation_name,`,
    `    '*'::TEXT AS permission_override`,
    `  FROM domain_resources AS dr`,
    `  WHERE dr.owner_membership_id IS NOT NULL`,
    `  UNION ALL`,
    `  SELECT`,
    `    g."domain_type",`,
    `    g."domain_id",`,
    `    g."tenant_id",`,
    `    g."subject_membership_id" AS membership_id,`,
    `    g."relation" AS relation_name,`,
    `    g."permission_override"`,
    `  FROM ${schemaIdent}."supacloud_resource_grants" AS g`,
    `  WHERE g."application_id" = ${appLit}`,
    `    AND g."effect" = 'allow'`,
    `    AND g."revoked_at" IS NULL`,
    `    AND (g."expires_at" IS NULL OR g."expires_at" > CURRENT_TIMESTAMP)`,
    `),`,
    `explicit_denies AS (`,
    `  SELECT`,
    `    g."tenant_id",`,
    `    g."domain_type",`,
    `    g."domain_id",`,
    `    g."subject_membership_id" AS membership_id,`,
    `    CASE`,
    `      WHEN g."permission_override" <> '*' THEN g."permission_override"`,
    `      ELSE rel_perm.permission_name`,
    `    END AS permission_name`,
    `  FROM ${schemaIdent}."supacloud_resource_grants" AS g`,
    `  LEFT JOIN relation_permission_catalog AS rel_perm`,
    `    ON g."permission_override" = '*'`,
    `   AND (g."relation" = '*' OR rel_perm.relation_name = g."relation")`,
    `   AND rel_perm.domain_type = g."domain_type"`,
    `  WHERE g."application_id" = ${appLit}`,
    `    AND g."effect" = 'deny'`,
    `    AND g."revoked_at" IS NULL`,
    `    AND (g."expires_at" IS NULL OR g."expires_at" > CURRENT_TIMESTAMP)`,
    `),`,
    `candidate_allows AS (`,
    `  SELECT`,
    `    mrc."principal_kind",`,
    `    mrc."principal_issuer",`,
    `    mrc."principal_subject",`,
    `    mrc."application_id",`,
    `    dr.domain_type,`,
    `    dr.domain_id,`,
    `    mrc.permission_name,`,
    `    mrc.membership_id,`,
    `    mrc."tenant_id"`,
    `  FROM member_role_capabilities AS mrc`,
    `  JOIN duty_scope_catalog AS dsc`,
    `    ON dsc.role_name = mrc.role_name`,
    `   AND dsc.permission_name = mrc.permission_name`,
    `  JOIN domain_resources AS dr`,
    `    ON dr.domain_type = dsc.domain_type`,
    `   AND dr.tenant_id = mrc."tenant_id"`,
    `  UNION`,
    `  SELECT`,
    `    mrc."principal_kind",`,
    `    mrc."principal_issuer",`,
    `    mrc."principal_subject",`,
    `    mrc."application_id",`,
    `    dr.domain_type,`,
    `    dr.domain_id,`,
    `    mrc.permission_name,`,
    `    mrc.membership_id,`,
    `    mrc."tenant_id"`,
    `  FROM member_role_capabilities AS mrc`,
    `  JOIN domain_resources AS dr`,
    `    ON dr.tenant_id = mrc."tenant_id"`,
    `  JOIN active_relations AS ar`,
    `    ON ar.tenant_id = dr.tenant_id`,
    `   AND ar.domain_type = dr.domain_type`,
    `   AND ar.domain_id = dr.domain_id`,
    `   AND ar.membership_id = mrc.membership_id`,
    `  LEFT JOIN relation_permission_catalog AS rel_cat`,
    `    ON ar.permission_override = '*'`,
    `   AND rel_cat.domain_type = ar.domain_type`,
    `   AND rel_cat.relation_name = ar.relation_name`,
    `  WHERE (ar.permission_override <> '*' AND ar.permission_override = mrc.permission_name)`,
    `     OR (ar.permission_override = '*' AND rel_cat.permission_name = mrc.permission_name)`,
    `)`,
    `SELECT DISTINCT`,
    `  ca."principal_kind"::TEXT AS principal_kind,`,
    `  ca."principal_issuer"::TEXT AS principal_issuer,`,
    `  ca."principal_subject"::TEXT AS principal_subject,`,
    `  ca."application_id"::TEXT AS application_id,`,
    `  ca.domain_type::TEXT AS domain_type,`,
    `  ca.domain_id::TEXT AS domain_id,`,
    `  ca.permission_name::TEXT AS permission_name`,
    `FROM candidate_allows AS ca`,
    `WHERE NOT EXISTS (`,
    `  SELECT 1`,
    `  FROM explicit_denies AS ed`,
    `  WHERE ed."tenant_id" = ca."tenant_id"`,
    `    AND ed."domain_type" = ca.domain_type`,
    `    AND ed."domain_id" = ca.domain_id`,
    `    AND ed.membership_id = ca.membership_id`,
    `    AND ed.permission_name = ca.permission_name`,
    `);`,
  ].join("\n");

  const viewPrivilegesStmts = [
    viewStmt,
    `REVOKE ALL ON TABLE ${schemaIdent}."effective_permission_grants" FROM PUBLIC;`,
    `REVOKE ALL ON TABLE ${schemaIdent}."effective_permission_grants" FROM anon;`,
    `REVOKE ALL ON TABLE ${schemaIdent}."effective_permission_grants" FROM authenticated;`,
  ];

  // 7. Delegate preflight, install, legacy cleanup, and RLS to `@supauth/authorization-postgres`
  const rlsTargets: NormalizedRebacRlsTarget[] = [];
  for (const dom of normalizedDomains) {
    const policies = rlsPoliciesByType.get(dom.domainType) ?? [];
    if (policies.length === 0) continue;
    const domDef = domainByType.get(dom.domainType)!;
    rlsTargets.push({
      domainType: dom.domainType,
      tableSchema: domDef.tableSchema,
      table: domDef.table,
      domainColumn: domDef.pkColumn,
      domainIdType: domDef.pkType,
      policies,
    });
  }
  const rlsSql = emitRebacRlsSql(schema, rlsTargets);
  const fragments = emitRebacAuthorizationFragments({
    schema,
    applicationId,
    ...(spec.requireOAuthApplicationClaim !== undefined
      ? { requireOAuthApplicationClaim: spec.requireOAuthApplicationClaim }
      : {}),
    rlsSql,
  });
  const preflightSql = fragments.preflightSql;
  const installSql = fragments.installSql;
  const legacyCleanupSql = fragments.legacyCleanupSql;

  // 8. Build `supacloud_explain_access` + self-service `supacloud_request_resource_access` / `supacloud_decide_resource_access`
  const appClaimSql = buildApplicationClaimSql(appLit, strictOAuth);
  const grantableByArraySql = grantableByRoles.length > 0
    ? `ARRAY[${grantableByRoles.map((r) => `${sqlLiteral(r)}::TEXT`).join(", ")}]`
    : `ARRAY[]::TEXT[]`;

  const explainFnStmt = [
    `CREATE OR REPLACE FUNCTION ${schemaIdent}."supacloud_explain_access"(`,
    `  requested_permission TEXT,`,
    `  requested_domain_type TEXT,`,
    `  requested_domain_id TEXT`,
    `)`,
    `RETURNS JSONB`,
    `LANGUAGE plpgsql`,
    `STABLE`,
    `SECURITY DEFINER`,
    `SET search_path = ''`,
    `AS $fn$`,
    `DECLARE`,
    `  v_claims JSONB;`,
    `  v_kind TEXT;`,
    `  v_issuer TEXT;`,
    `  v_subject TEXT;`,
    `  v_app_valid BOOLEAN := FALSE;`,
    `  v_perm_known BOOLEAN := FALSE;`,
    `  v_total_memberships INTEGER := 0;`,
    `  v_active_memberships INTEGER := 0;`,
    `  v_has_inactive_principal BOOLEAN := FALSE;`,
    `  v_has_inactive_membership BOOLEAN := FALSE;`,
    `  v_membership_id TEXT;`,
    `  v_tenant_id TEXT;`,
    `  v_roles TEXT[] := ARRAY[]::TEXT[];`,
    `  v_known_roles TEXT[] := ARRAY[]::TEXT[];`,
    `  v_resource_exists BOOLEAN := FALSE;`,
    `  v_owner_id TEXT;`,
    `  v_owner_rel TEXT;`,
    `  v_effective_perms TEXT[] := ARRAY[]::TEXT[];`,
    `  v_matched_rels TEXT[] := ARRAY[]::TEXT[];`,
    `  v_required_rels TEXT[] := ARRAY[]::TEXT[];`,
    `  v_required_roles TEXT[] := ARRAY[]::TEXT[];`,
    `  v_role_capable BOOLEAN := FALSE;`,
    `  v_explicitly_denied BOOLEAN := FALSE;`,
    `BEGIN`,
    `  v_claims := (SELECT "auth"."jwt"());`,
    `  IF v_claims IS NULL OR pg_catalog.jsonb_typeof(v_claims) <> 'object' THEN`,
    `    RETURN pg_catalog.jsonb_build_object(`,
    `      'allowed', FALSE, 'status', 401, 'denyReason', 'unauthenticated',`,
    `      'permission', COALESCE(requested_permission, ''), 'domainType', COALESCE(requested_domain_type, ''), 'domainId', COALESCE(requested_domain_id, ''),`,
    `      'resourceExistsInTenant', FALSE, 'permissions', '[]'::JSONB, 'activeRoles', '[]'::JSONB,`,
    `      'matchedRelations', '[]'::JSONB, 'requiredRelations', '[]'::JSONB, 'requiredRoles', '[]'::JSONB, 'grantableByRoles', '[]'::JSONB`,
    `    );`,
    `  END IF;`,
    `  WITH jwt_context AS (SELECT v_claims AS claims),`,
    `  cp AS (`,
    `    SELECT`,
    `      COALESCE(claims -> 'app_metadata' -> 'authorization_context' ->> 'kind', 'user') AS principal_kind,`,
    `      claims ->> 'iss' AS principal_issuer,`,
    `      CASE WHEN claims -> 'app_metadata' -> 'authorization_context' ->> 'kind' = 'service'`,
    `           THEN claims -> 'app_metadata' -> 'authorization_context' ->> 'subject'`,
    `           ELSE claims ->> 'sub' END AS principal_subject,`,
    `      ${appClaimSql.columnsSql}`,
    `    FROM jwt_context`,
    `  )`,
    `  SELECT cp.principal_kind, cp.principal_issuer, cp.principal_subject, (${appClaimSql.validExprSql})`,
    `  INTO v_kind, v_issuer, v_subject, v_app_valid`,
    `  FROM cp;`,
    `  IF v_kind NOT IN ('user', 'service') OR v_issuer IS NULL OR v_issuer !~ '^[^[:space:]]+$' OR v_subject IS NULL OR v_subject !~ '^[^[:space:]]+$' THEN`,
    `    RETURN pg_catalog.jsonb_build_object(`,
    `      'allowed', FALSE, 'status', 401, 'denyReason', 'unauthenticated',`,
    `      'permission', COALESCE(requested_permission, ''), 'domainType', COALESCE(requested_domain_type, ''), 'domainId', COALESCE(requested_domain_id, ''),`,
    `      'resourceExistsInTenant', FALSE, 'permissions', '[]'::JSONB, 'activeRoles', '[]'::JSONB,`,
    `      'matchedRelations', '[]'::JSONB, 'requiredRelations', '[]'::JSONB, 'requiredRoles', '[]'::JSONB, 'grantableByRoles', '[]'::JSONB`,
    `    );`,
    `  END IF;`,
    `  IF NOT COALESCE(v_app_valid, FALSE) THEN`,
    `    RETURN pg_catalog.jsonb_build_object(`,
    `      'allowed', FALSE, 'status', 403, 'denyReason', 'cross_application',`,
    `      'permission', COALESCE(requested_permission, ''), 'domainType', COALESCE(requested_domain_type, ''), 'domainId', COALESCE(requested_domain_id, ''),`,
    `      'resourceExistsInTenant', FALSE, 'permissions', '[]'::JSONB, 'activeRoles', '[]'::JSONB,`,
    `      'matchedRelations', '[]'::JSONB, 'requiredRelations', '[]'::JSONB, 'requiredRoles', '[]'::JSONB, 'grantableByRoles', '[]'::JSONB`,
    `    );`,
    `  END IF;`,
    `  WITH permission_catalog(permission_name) AS (${permCatalogCte.sql})`,
    `  SELECT EXISTS (SELECT 1 FROM permission_catalog pc WHERE pc.permission_name = requested_permission)`,
    `  INTO v_perm_known;`,
    `  IF requested_permission IS NULL OR requested_permission !~ '^[a-z][a-z0-9._-]*:[a-z][a-z0-9._-]*$' OR NOT v_perm_known THEN`,
    `    RETURN pg_catalog.jsonb_build_object(`,
    `      'allowed', FALSE, 'status', 403, 'denyReason', 'unknown_permission',`,
    `      'permission', COALESCE(requested_permission, ''), 'domainType', COALESCE(requested_domain_type, ''), 'domainId', COALESCE(requested_domain_id, ''),`,
    `      'resourceExistsInTenant', FALSE, 'permissions', '[]'::JSONB, 'activeRoles', '[]'::JSONB,`,
    `      'matchedRelations', '[]'::JSONB, 'requiredRelations', '[]'::JSONB, 'requiredRoles', '[]'::JSONB, 'grantableByRoles', '[]'::JSONB`,
    `    );`,
    `  END IF;`,
    `  SELECT`,
    `    pg_catalog.count(*)::INTEGER,`,
    `    pg_catalog.count(*) FILTER (WHERE m."principal_active" = TRUE AND m."status" = 'active')::INTEGER,`,
    `    COALESCE(pg_catalog.bool_or(m."principal_active" = FALSE), FALSE),`,
    `    COALESCE(pg_catalog.bool_or(m."principal_active" = TRUE AND m."status" IN ('inactive', 'suspended')), FALSE)`,
    `  INTO v_total_memberships, v_active_memberships, v_has_inactive_principal, v_has_inactive_membership`,
    `  FROM ${schemaIdent}."supacloud_memberships" AS m`,
    `  WHERE m."application_id" = ${appLit}`,
    `    AND m."principal_kind" = v_kind`,
    `    AND m."principal_issuer" = v_issuer`,
    `    AND m."principal_subject" = v_subject;`,
    `  IF v_total_memberships = 0 THEN`,
    `    RETURN pg_catalog.jsonb_build_object(`,
    `      'allowed', FALSE, 'status', 403, 'denyReason', 'no_membership',`,
    `      'permission', requested_permission, 'domainType', COALESCE(requested_domain_type, ''), 'domainId', COALESCE(requested_domain_id, ''),`,
    `      'resourceExistsInTenant', FALSE, 'permissions', '[]'::JSONB, 'activeRoles', '[]'::JSONB,`,
    `      'matchedRelations', '[]'::JSONB, 'requiredRelations', '[]'::JSONB, 'requiredRoles', '[]'::JSONB, 'grantableByRoles', '[]'::JSONB`,
    `    );`,
    `  END IF;`,
    `  IF v_active_memberships > 1 THEN`,
    `    RETURN pg_catalog.jsonb_build_object(`,
    `      'allowed', FALSE, 'status', 403, 'denyReason', 'ambiguous_membership',`,
    `      'permission', requested_permission, 'domainType', COALESCE(requested_domain_type, ''), 'domainId', COALESCE(requested_domain_id, ''),`,
    `      'resourceExistsInTenant', FALSE, 'permissions', '[]'::JSONB, 'activeRoles', '[]'::JSONB,`,
    `      'matchedRelations', '[]'::JSONB, 'requiredRelations', '[]'::JSONB, 'requiredRoles', '[]'::JSONB, 'grantableByRoles', '[]'::JSONB`,
    `    );`,
    `  END IF;`,
    `  IF v_active_memberships = 0 THEN`,
    `    RETURN pg_catalog.jsonb_build_object(`,
    `      'allowed', FALSE, 'status', 403,`,
    `      'denyReason', CASE WHEN v_has_inactive_principal THEN 'inactive_principal' WHEN v_has_inactive_membership THEN 'inactive_membership' ELSE 'revoked_membership' END,`,
    `      'permission', requested_permission, 'domainType', COALESCE(requested_domain_type, ''), 'domainId', COALESCE(requested_domain_id, ''),`,
    `      'resourceExistsInTenant', FALSE, 'permissions', '[]'::JSONB, 'activeRoles', '[]'::JSONB,`,
    `      'matchedRelations', '[]'::JSONB, 'requiredRelations', '[]'::JSONB, 'requiredRoles', '[]'::JSONB, 'grantableByRoles', '[]'::JSONB`,
    `    );`,
    `  END IF;`,
    `  SELECT m."id", m."tenant_id", m."roles"`,
    `  INTO v_membership_id, v_tenant_id, v_roles`,
    `  FROM ${schemaIdent}."supacloud_memberships" AS m`,
    `  WHERE m."application_id" = ${appLit}`,
    `    AND m."principal_kind" = v_kind`,
    `    AND m."principal_issuer" = v_issuer`,
    `    AND m."principal_subject" = v_subject`,
    `    AND m."principal_active" = TRUE`,
    `    AND m."status" = 'active'`,
    `  LIMIT 1;`,
    `  IF pg_catalog.cardinality(v_roles) = 0 THEN`,
    `    RETURN pg_catalog.jsonb_build_object(`,
    `      'allowed', FALSE, 'status', 403, 'denyReason', 'revoked_membership',`,
    `      'permission', requested_permission, 'domainType', COALESCE(requested_domain_type, ''), 'domainId', COALESCE(requested_domain_id, ''),`,
    `      'resourceExistsInTenant', FALSE, 'permissions', '[]'::JSONB, 'activeRoles', '[]'::JSONB,`,
    `      'matchedRelations', '[]'::JSONB, 'requiredRelations', '[]'::JSONB, 'requiredRoles', '[]'::JSONB, 'grantableByRoles', '[]'::JSONB`,
    `    );`,
    `  END IF;`,
    `  WITH domain_resources AS (`,
    `    ${domainUnionSql}`,
    `  )`,
    `  SELECT TRUE, dr.owner_membership_id, dr.owner_relation`,
    `  INTO v_resource_exists, v_owner_id, v_owner_rel`,
    `  FROM domain_resources AS dr`,
    `  WHERE dr.domain_type = requested_domain_type`,
    `    AND dr.domain_id = requested_domain_id`,
    `    AND dr.tenant_id = v_tenant_id`,
    `  LIMIT 1;`,
    `  IF NOT COALESCE(v_resource_exists, FALSE) THEN`,
    `    RETURN pg_catalog.jsonb_build_object(`,
    `      'allowed', FALSE, 'status', 404, 'denyReason', 'resource_not_found',`,
    `      'permission', requested_permission, 'domainType', COALESCE(requested_domain_type, ''), 'domainId', COALESCE(requested_domain_id, ''),`,
    `      'resourceExistsInTenant', FALSE, 'permissions', '[]'::JSONB, 'activeRoles', '[]'::JSONB,`,
    `      'matchedRelations', '[]'::JSONB, 'requiredRelations', '[]'::JSONB, 'requiredRoles', '[]'::JSONB, 'grantableByRoles', '[]'::JSONB`,
    `    );`,
    `  END IF;`,
    `  SELECT COALESCE(pg_catalog.array_agg(epg.permission_name ORDER BY epg.permission_name), ARRAY[]::TEXT[])`,
    `  INTO v_effective_perms`,
    `  FROM ${schemaIdent}."effective_permission_grants" AS epg`,
    `  WHERE epg.principal_kind = v_kind`,
    `    AND epg.principal_issuer = v_issuer`,
    `    AND epg.principal_subject = v_subject`,
    `    AND epg.application_id = ${appLit}`,
    `    AND epg.domain_type = requested_domain_type`,
    `    AND epg.domain_id = requested_domain_id;`,
    `  SELECT COALESCE(pg_catalog.array_agg(DISTINCT rel_name ORDER BY rel_name), ARRAY[]::TEXT[])`,
    `  INTO v_matched_rels`,
    `  FROM (`,
    `    SELECT v_owner_rel AS rel_name WHERE v_owner_id IS NOT NULL AND v_owner_id = v_membership_id`,
    `    UNION ALL`,
    `    SELECT g."relation" AS rel_name`,
    `    FROM ${schemaIdent}."supacloud_resource_grants" AS g`,
    `    WHERE g."application_id" = ${appLit}`,
    `      AND g."tenant_id" = v_tenant_id`,
    `      AND g."domain_type" = requested_domain_type`,
    `      AND g."domain_id" = requested_domain_id`,
    `      AND g."subject_membership_id" = v_membership_id`,
    `      AND g."effect" = 'allow'`,
    `      AND g."revoked_at" IS NULL`,
    `      AND (g."expires_at" IS NULL OR g."expires_at" > CURRENT_TIMESTAMP)`,
    `  ) AS matched;`,
    `  WITH role_permission_catalog(role_name, permission_name) AS (${rolePermCte.sql})`,
    `  SELECT`,
    `    COALESCE(pg_catalog.array_agg(DISTINCT rpc.role_name ORDER BY rpc.role_name), ARRAY[]::TEXT[]),`,
    `    EXISTS (SELECT 1 FROM role_permission_catalog AS r2 WHERE r2.permission_name = requested_permission AND r2.role_name = ANY(v_roles))`,
    `  INTO v_required_roles, v_role_capable`,
    `  FROM role_permission_catalog AS rpc`,
    `  WHERE rpc.permission_name = requested_permission;`,
    `  WITH relation_permission_catalog(domain_type, relation_name, permission_name) AS (${relationPermCte.sql})`,
    `  SELECT COALESCE(pg_catalog.array_agg(DISTINCT rel.relation_name ORDER BY rel.relation_name), ARRAY[]::TEXT[])`,
    `  INTO v_required_rels`,
    `  FROM relation_permission_catalog AS rel`,
    `  WHERE rel.domain_type = requested_domain_type`,
    `    AND rel.permission_name = requested_permission;`,
    `  IF requested_permission = ANY(v_effective_perms) THEN`,
    `    RETURN pg_catalog.jsonb_build_object(`,
    `      'allowed', TRUE, 'status', 200, 'denyReason', 'granted',`,
    `      'permission', requested_permission, 'domainType', requested_domain_type, 'domainId', requested_domain_id,`,
    `      'resourceExistsInTenant', TRUE,`,
    `      'permissions', pg_catalog.to_jsonb(v_effective_perms),`,
    `      'activeRoles', pg_catalog.to_jsonb(v_roles),`,
    `      'matchedRelations', pg_catalog.to_jsonb(v_matched_rels),`,
    `      'requiredRelations', pg_catalog.to_jsonb(v_required_rels),`,
    `      'requiredRoles', pg_catalog.to_jsonb(v_required_roles),`,
    `      'grantableByRoles', pg_catalog.to_jsonb(${grantableByArraySql})`,
    `    );`,
    `  END IF;`,
    `  WITH relation_permission_catalog(domain_type, relation_name, permission_name) AS (${relationPermCte.sql})`,
    `  SELECT EXISTS (`,
    `    SELECT 1`,
    `    FROM ${schemaIdent}."supacloud_resource_grants" AS g`,
    `    LEFT JOIN relation_permission_catalog AS rel_perm`,
    `      ON g."permission_override" = '*'`,
    `     AND (g."relation" = '*' OR rel_perm.relation_name = g."relation")`,
    `     AND rel_perm.domain_type = g."domain_type"`,
    `    WHERE g."application_id" = ${appLit}`,
    `      AND g."tenant_id" = v_tenant_id`,
    `      AND g."domain_type" = requested_domain_type`,
    `      AND g."domain_id" = requested_domain_id`,
    `      AND g."subject_membership_id" = v_membership_id`,
    `      AND g."effect" = 'deny'`,
    `      AND g."revoked_at" IS NULL`,
    `      AND (g."expires_at" IS NULL OR g."expires_at" > CURRENT_TIMESTAMP)`,
    `      AND ((g."permission_override" <> '*' AND g."permission_override" = requested_permission)`,
    `           OR (g."permission_override" = '*' AND rel_perm.permission_name = requested_permission))`,
    `  ) INTO v_explicitly_denied;`,
    `  RETURN pg_catalog.jsonb_build_object(`,
    `    'allowed', FALSE, 'status', 403,`,
    `    'denyReason', CASE WHEN v_explicitly_denied THEN 'explicit_deny' WHEN NOT v_role_capable THEN 'missing_role_capability' ELSE 'missing_resource_relation' END,`,
    `    'permission', requested_permission, 'domainType', requested_domain_type, 'domainId', requested_domain_id,`,
    `    'resourceExistsInTenant', TRUE,`,
    `    'permissions', pg_catalog.to_jsonb(v_effective_perms),`,
    `    'activeRoles', pg_catalog.to_jsonb(v_roles),`,
    `    'matchedRelations', pg_catalog.to_jsonb(v_matched_rels),`,
    `    'requiredRelations', pg_catalog.to_jsonb(v_required_rels),`,
    `    'requiredRoles', pg_catalog.to_jsonb(v_required_roles),`,
    `    'grantableByRoles', pg_catalog.to_jsonb(${grantableByArraySql})`,
    `  );`,
    `END;`,
    `$fn$;`,
  ].join("\n");

  const requestAccessFnStmt = [
    `CREATE OR REPLACE FUNCTION ${schemaIdent}."supacloud_request_resource_access"(`,
    `  p_domain_type TEXT,`,
    `  p_domain_id TEXT,`,
    `  p_permission TEXT,`,
    `  p_relation TEXT DEFAULT NULL,`,
    `  p_reason TEXT DEFAULT NULL,`,
    `  p_trace_id TEXT DEFAULT NULL`,
    `)`,
    `RETURNS JSONB`,
    `LANGUAGE plpgsql`,
    `VOLATILE`,
    `SECURITY DEFINER`,
    `SET search_path = ''`,
    `AS $fn$`,
    `DECLARE`,
    `  v_explain JSONB;`,
    `  v_status INTEGER;`,
    `  v_deny_reason TEXT;`,
    `  v_claims JSONB;`,
    `  v_kind TEXT;`,
    `  v_issuer TEXT;`,
    `  v_subject TEXT;`,
    `  v_membership_id TEXT;`,
    `  v_tenant_id TEXT;`,
    `  v_rel TEXT;`,
    `  v_req_id BIGINT;`,
    `BEGIN`,
    `  v_explain := ${schemaIdent}."supacloud_explain_access"(p_permission, p_domain_type, p_domain_id);`,
    `  v_status := (v_explain ->> 'status')::INTEGER;`,
    `  v_deny_reason := v_explain ->> 'denyReason';`,
    `  IF (v_explain ->> 'allowed')::BOOLEAN = TRUE THEN`,
    `    RETURN pg_catalog.jsonb_build_object('ok', TRUE, 'status', 'already_granted', 'requestId', NULL);`,
    `  END IF;`,
    `  IF v_status <> 403 OR v_deny_reason <> 'missing_resource_relation' THEN`,
    `    RETURN pg_catalog.jsonb_build_object('ok', FALSE, 'status', 'ineligible', 'httpStatus', v_status, 'denyReason', v_deny_reason);`,
    `  END IF;`,
    `  v_claims := (SELECT "auth"."jwt"());`,
    `  v_kind := COALESCE(v_claims -> 'app_metadata' -> 'authorization_context' ->> 'kind', 'user');`,
    `  v_issuer := v_claims ->> 'iss';`,
    `  v_subject := CASE WHEN v_kind = 'service' THEN v_claims -> 'app_metadata' -> 'authorization_context' ->> 'subject' ELSE v_claims ->> 'sub' END;`,
    `  SELECT m."id", m."tenant_id" INTO v_membership_id, v_tenant_id`,
    `  FROM ${schemaIdent}."supacloud_memberships" AS m`,
    `  WHERE m."application_id" = ${appLit} AND m."principal_kind" = v_kind AND m."principal_issuer" = v_issuer AND m."principal_subject" = v_subject AND m."principal_active" = TRUE AND m."status" = 'active'`,
    `  LIMIT 1;`,
    `  v_rel := COALESCE(NULLIF(pg_catalog.btrim(p_relation), ''), (v_explain -> 'requiredRelations' ->> 0), ${sqlLiteral(defaultRequestedRelation)});`,
    `  SELECT r."id" INTO v_req_id`,
    `  FROM ${schemaIdent}."supacloud_access_requests" AS r`,
    `  WHERE r."application_id" = ${appLit}`,
    `    AND r."tenant_id" = v_tenant_id`,
    `    AND r."domain_type" = p_domain_type`,
    `    AND r."domain_id" = p_domain_id`,
    `    AND r."requester_membership_id" = v_membership_id`,
    `    AND r."requested_permission" = p_permission`,
    `    AND r."status" = 'pending'`,
    `  ORDER BY r."id" DESC`,
    `  LIMIT 1;`,
    `  IF v_req_id IS NULL THEN`,
    `    INSERT INTO ${schemaIdent}."supacloud_access_requests" (`,
    `      "tenant_id", "application_id", "domain_type", "domain_id",`,
    `      "requester_membership_id", "requested_permission", "requested_relation",`,
    `      "reason", "deny_reason", "request_trace_id", "status"`,
    `    ) VALUES (`,
    `      v_tenant_id, ${appLit}, p_domain_type, p_domain_id,`,
    `      v_membership_id, p_permission, v_rel,`,
    `      NULLIF(pg_catalog.btrim(p_reason), ''), v_deny_reason, NULLIF(pg_catalog.btrim(p_trace_id), ''), 'pending'`,
    `    ) RETURNING "id" INTO v_req_id;`,
    `  END IF;`,
    `  RETURN pg_catalog.jsonb_build_object('ok', TRUE, 'status', 'pending', 'requestId', v_req_id, 'requestedRelation', v_rel);`,
    `END;`,
    `$fn$;`,
  ].join("\n");

  const decideAccessFnStmt = [
    `CREATE OR REPLACE FUNCTION ${schemaIdent}."supacloud_decide_resource_access"(`,
    `  p_request_id BIGINT,`,
    `  p_decision TEXT,`,
    `  p_comment TEXT DEFAULT NULL`,
    `)`,
    `RETURNS JSONB`,
    `LANGUAGE plpgsql`,
    `VOLATILE`,
    `SECURITY DEFINER`,
    `SET search_path = ''`,
    `AS $fn$`,
    `DECLARE`,
    `  v_claims JSONB;`,
    `  v_kind TEXT;`,
    `  v_issuer TEXT;`,
    `  v_subject TEXT;`,
    `  v_actor_id TEXT;`,
    `  v_actor_tenant TEXT;`,
    `  v_actor_roles TEXT[] := ARRAY[]::TEXT[];`,
    `  v_grantable TEXT[] := ${grantableByArraySql};`,
    `  v_req RECORD;`,
    `BEGIN`,
    `  IF p_decision NOT IN ('approved', 'rejected') THEN`,
    `    RAISE EXCEPTION 'Invalid access request decision: %', p_decision USING ERRCODE = '22023';`,
    `  END IF;`,
    `  v_claims := (SELECT "auth"."jwt"());`,
    `  IF v_claims IS NULL THEN`,
    `    RAISE EXCEPTION 'Authentication required' USING ERRCODE = '42501';`,
    `  END IF;`,
    `  v_kind := COALESCE(v_claims -> 'app_metadata' -> 'authorization_context' ->> 'kind', 'user');`,
    `  v_issuer := v_claims ->> 'iss';`,
    `  v_subject := CASE WHEN v_kind = 'service' THEN v_claims -> 'app_metadata' -> 'authorization_context' ->> 'subject' ELSE v_claims ->> 'sub' END;`,
    `  SELECT m."id", m."tenant_id", m."roles"`,
    `  INTO v_actor_id, v_actor_tenant, v_actor_roles`,
    `  FROM ${schemaIdent}."supacloud_memberships" AS m`,
    `  WHERE m."application_id" = ${appLit} AND m."principal_kind" = v_kind AND m."principal_issuer" = v_issuer AND m."principal_subject" = v_subject AND m."principal_active" = TRUE AND m."status" = 'active'`,
    `  LIMIT 1;`,
    `  IF v_actor_id IS NULL OR NOT (v_actor_roles && v_grantable) THEN`,
    `    RAISE EXCEPTION 'Actor is not authorized to decide resource access requests' USING ERRCODE = '42501';`,
    `  END IF;`,
    `  SELECT * INTO v_req`,
    `  FROM ${schemaIdent}."supacloud_access_requests" AS r`,
    `  WHERE r."id" = p_request_id AND r."application_id" = ${appLit} AND r."tenant_id" = v_actor_tenant`,
    `  FOR UPDATE;`,
    `  IF NOT FOUND THEN`,
    `    RAISE EXCEPTION 'Access request not found' USING ERRCODE = 'P0002';`,
    `  END IF;`,
    `  IF v_req."requester_membership_id" = v_actor_id THEN`,
    `    RAISE EXCEPTION 'Self-approval of resource access requests is forbidden' USING ERRCODE = '42501';`,
    `  END IF;`,
    `  IF v_req."status" <> 'pending' THEN`,
    `    RETURN pg_catalog.jsonb_build_object('ok', TRUE, 'status', v_req."status", 'requestId', v_req."id");`,
    `  END IF;`,
    `  UPDATE ${schemaIdent}."supacloud_access_requests"`,
    `  SET "status" = p_decision,`,
    `      "decided_by_membership_id" = v_actor_id,`,
    `      "decision_comment" = NULLIF(pg_catalog.btrim(p_comment), ''),`,
    `      "decided_at" = CURRENT_TIMESTAMP`,
    `  WHERE "id" = p_request_id;`,
    `  IF p_decision = 'approved' THEN`,
    `    INSERT INTO ${schemaIdent}."supacloud_resource_grants" (`,
    `      "tenant_id", "application_id", "domain_type", "domain_id",`,
    `      "subject_membership_id", "relation", "effect", "permission_override",`,
    `      "granted_by", "source_ref"`,
    `    ) VALUES (`,
    `      v_req."tenant_id", ${appLit}, v_req."domain_type", v_req."domain_id",`,
    `      v_req."requester_membership_id", v_req."requested_relation", 'allow', '*',`,
    `      v_actor_id, 'access_request:' || p_request_id::TEXT`,
    `    )`,
    `    ON CONFLICT ("application_id", "domain_type", "domain_id", "subject_membership_id", "relation", "effect", "permission_override")`,
    `    DO UPDATE SET "revoked_at" = NULL, "granted_by" = EXCLUDED."granted_by", "source_ref" = EXCLUDED."source_ref";`,
    `  END IF;`,
    `  RETURN pg_catalog.jsonb_build_object('ok', TRUE, 'status', p_decision, 'requestId', p_request_id);`,
    `END;`,
    `$fn$;`,
  ].join("\n");

  const explainStatements = [
    explainFnStmt,
    `REVOKE ALL ON FUNCTION ${schemaIdent}."supacloud_explain_access"(TEXT, TEXT, TEXT) FROM PUBLIC;`,
    `REVOKE ALL ON FUNCTION ${schemaIdent}."supacloud_explain_access"(TEXT, TEXT, TEXT) FROM anon;`,
    `GRANT EXECUTE ON FUNCTION ${schemaIdent}."supacloud_explain_access"(TEXT, TEXT, TEXT) TO authenticated;`,
    requestAccessFnStmt,
    `REVOKE ALL ON FUNCTION ${schemaIdent}."supacloud_request_resource_access"(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC;`,
    `REVOKE ALL ON FUNCTION ${schemaIdent}."supacloud_request_resource_access"(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT) FROM anon;`,
    `GRANT EXECUTE ON FUNCTION ${schemaIdent}."supacloud_request_resource_access"(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT) TO authenticated;`,
    decideAccessFnStmt,
    `REVOKE ALL ON FUNCTION ${schemaIdent}."supacloud_decide_resource_access"(BIGINT, TEXT, TEXT) FROM PUBLIC;`,
    `REVOKE ALL ON FUNCTION ${schemaIdent}."supacloud_decide_resource_access"(BIGINT, TEXT, TEXT) FROM anon;`,
    `GRANT EXECUTE ON FUNCTION ${schemaIdent}."supacloud_decide_resource_access"(BIGINT, TEXT, TEXT) TO authenticated;`,
  ];

  const projectionStatements = [
    ...ledgerStatements,
    ...triggerArtifacts.flatMap((a) => a.statements),
    ...viewPrivilegesStmts,
  ];
  const projectionSql = `${projectionStatements.join("\n\n")}\n`;
  const explainSql = `${explainStatements.join("\n\n")}\n`;

  const ddlArtifacts: DataPlaneDdlArtifact[] = [
    {
      id: `rebac_ledger:${schema}`,
      kind: "rebac",
      targetTable: `${schema}.supacloud_resource_grants`,
      signature: `rebac_ledger:v1:${schema}:${applicationId}`,
      statements: ledgerStatements,
      sql: `${ledgerStatements.join("\n")}\n`,
    },
    ...triggerArtifacts,
    {
      id: `rebac_projection:${schema}.effective_permission_grants`,
      kind: "rebac",
      targetTable: `${schema}.effective_permission_grants`,
      signature: `rebac_projection:v1:${schema}:${applicationId}:${JSON.stringify({
        rolePermRows,
        dutyScopeRows,
        relationPermRows,
        domains: normalizedDomains.map((d) => [d.domainType, d.tableSchema, d.table, d.pkColumn, d.tenantColumn, d.ownerColumn, d.ownerRelation]),
      })}`,
      statements: viewPrivilegesStmts,
      sql: `${viewPrivilegesStmts.join("\n")}\n`,
    },
    fragments.scopeHelperArtifact,
    ...(fragments.rlsArtifact ? [fragments.rlsArtifact] : []),
    {
      id: `rebac_explain:${schema}.supacloud_explain_access`,
      kind: "rebac",
      targetTable: `${schema}.supacloud_access_requests`,
      signature: `rebac_explain:v1:${schema}:${applicationId}:${grantableByRoles.join(",")}`,
      statements: explainStatements,
      sql: explainSql,
    },
  ];

  const combinedParts = [projectionSql.trimEnd(), installSql.trimEnd()];
  if (rlsSql.trim()) combinedParts.push(rlsSql.trimEnd());
  combinedParts.push(explainSql.trimEnd());

  return {
    schema,
    applicationId,
    projectionSql,
    preflightSql,
    installSql,
    rlsSql,
    explainSql,
    legacyCleanupSql,
    sql: `${combinedParts.join("\n\n")}\n`,
    ddlArtifacts,
    domains: normalizedDomains,
    relationTriggers: allTriggerSpecs,
  };
}

interface ParsedZModelRebacModel {
  readonly modelName: string;
  readonly schema: string;
  readonly table: string;
  readonly ignored: boolean;
  readonly pkColumn: string;
  readonly pkType: "uuid" | "text";
  readonly tenantColumn: string;
  readonly fieldToColumn: ReadonlyMap<string, string>;
  readonly metas: ReadonlyMap<string, readonly string[]>;
}

function parseModelsForRebac(zmodelSource: string): readonly ParsedZModelRebacModel[] {
  const clean = zmodelSource
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^/])\/\/(?!\/)[^\n]*/gm, "$1");
  const models: ParsedZModelRebacModel[] = [];
  const modelRe = /\bmodel\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/g;

  for (const match of clean.matchAll(modelRe)) {
    const modelName = match[1]!;
    const openBrace = match.index + match[0].length - 1;
    let depth = 0;
    let closeBrace = -1;
    let quote: '"' | "'" | undefined;
    for (let i = openBrace; i < clean.length; i += 1) {
      const ch = clean[i]!;
      if (quote) {
        if (ch === "\\" && i + 1 < clean.length) {
          i += 1;
          continue;
        }
        if (ch === quote) quote = undefined;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        continue;
      }
      if (ch === "{") depth += 1;
      else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          closeBrace = i;
          break;
        }
      }
    }
    if (closeBrace < 0) continue;
    const body = clean.slice(openBrace + 1, closeBrace);

    let schema = "public";
    let table = modelName;
    let ignored = false;
    let pkField = "id";
    let pkIsUuid = false;
    const fieldToColumn = new Map<string, string>();
    const fieldIsUuid = new Map<string, boolean>();
    const metas = new Map<string, string[]>();

    for (const rawLine of body.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("///")) continue;
      if (/^@@ignore\b/.test(line)) {
        ignored = true;
        continue;
      }
      const schemaMatch = /^@@schema\(\s*"([^"]+)"\s*\)/.exec(line);
      if (schemaMatch) {
        schema = schemaMatch[1]!;
        continue;
      }
      const mapMatch = /^@@map\(\s*"([^"]+)"\s*\)/.exec(line);
      if (mapMatch) {
        table = mapMatch[1]!;
        continue;
      }
      const metaMatch = /^@@meta\(\s*"([^"]+)"\s*,\s*"((?:[^"\\]|\\.)*)"\s*\)/.exec(line);
      if (metaMatch) {
        const k = metaMatch[1]!;
        const v = metaMatch[2]!.replace(/\\(["\\])/g, "$1");
        const arr = metas.get(k) ?? [];
        arr.push(v);
        metas.set(k, arr);
        continue;
      }
      if (line.startsWith("@@")) continue;
      const fieldMatch = /^([A-Za-z_][A-Za-z0-9_]*)\s+([A-Za-z_][A-Za-z0-9_]*)(\[\]|\?)?(?:\s+(.*))?$/.exec(line);
      if (!fieldMatch) continue;
      const fName = fieldMatch[1]!;
      const attrs = fieldMatch[4] ?? "";
      if (/@ignore\b/.test(attrs) || /@relation\b/.test(attrs)) continue;
      const colMap = /@map\(\s*"([^"]+)"\s*\)/.exec(attrs);
      const colName = colMap?.[1] ?? fName;
      fieldToColumn.set(fName, colName);
      if (/@db\.Uuid\b/i.test(attrs)) {
        fieldIsUuid.set(fName, true);
      }
      if (/@id\b/.test(attrs)) {
        pkField = fName;
      }
    }

    pkIsUuid = fieldIsUuid.get(pkField) === true;
    const pkColumn = fieldToColumn.get(pkField) ?? "id";
    const tenantColumn =
      fieldToColumn.get("tenantId")
      ?? fieldToColumn.get("tenantKey")
      ?? ([...fieldToColumn.values()].includes("tenant_id")
        ? "tenant_id"
        : [...fieldToColumn.values()].includes("tenant_key")
          ? "tenant_key"
          : "tenant_id");

    models.push({
      modelName,
      schema,
      table,
      ignored,
      pkColumn,
      pkType: pkIsUuid ? "uuid" : "text",
      tenantColumn,
      fieldToColumn,
      metas,
    });
  }

  return models;
}

function parseSemicolonKv(raw: string): ReadonlyMap<string, string> {
  const kv = new Map<string, string>();
  for (const part of raw.split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0) {
      kv.set(part.slice(0, eq).trim().toLowerCase(), part.slice(eq + 1).trim());
    }
  }
  return kv;
}

/**
 * Parses declarative ZModel ReBAC annotations into a `RebacModuleSpec` (or `null` when unused):
 * - Domain model:
 *   `@@meta("supacloud:rebac", "domain=case;owner=ownerMembershipId;relations=owner:case:read|report:write,reviewer:case:read|report:review,viewer:case:read;rls=select:case:read")`
 * - Child assignment model auto-grant trigger:
 *   `@@meta("supacloud:rebacGrant", "domain=case;domainField=caseId;subjectField=assigneeMembershipId;relation=assignee")`
 * - Role capability declaration (on any model or via `options.roles`):
 *   `@@meta("supacloud:rebacRoles", "admin=case:read|report:write|report:review;reviewer=case:read|report:review;marketing=")`
 *   `@@meta("supacloud:rebacDutyScope", "admin=case:case:read;engineer=case:case:read")`
 *   `@@meta("supacloud:rebacGrantableBy", "admin,dispatcher")`
 */
export function parseZModelRebacSpec(
  zmodelSource: string,
  options: ParseZModelRebacOptions = {},
): RebacModuleSpec | null {
  const models = parseModelsForRebac(zmodelSource);
  const domains: RebacDomainSpec[] = [];
  const relationTriggers: RebacRelationTriggerSpec[] = [];
  const rolePermissions: Record<string, string[]> = {};
  const dutyScopePermissions: Record<string, Record<string, string[]>> = {};
  const grantableBySet = new Set<string>(options.roles?.grantableByRoles ?? []);

  for (const [role, perms] of Object.entries(options.roles?.rolePermissions ?? {})) {
    rolePermissions[role] = [...perms];
  }
  for (const [role, domMap] of Object.entries(options.roles?.dutyScopePermissions ?? {})) {
    const nextDomMap: Record<string, string[]> = {};
    for (const [dom, perms] of Object.entries(domMap)) {
      nextDomMap[dom] = [...perms];
    }
    dutyScopePermissions[role] = nextDomMap;
  }

  let schemaFromMeta: string | undefined;
  let appIdFromMeta: string | undefined;

  for (const model of models) {
    if (model.ignored) continue;

    for (const roleSpec of model.metas.get("supacloud:rebacRoles") ?? []) {
      for (const entry of roleSpec.split(";")) {
        const eq = entry.indexOf("=");
        if (eq <= 0) continue;
        const role = entry.slice(0, eq).trim();
        const perms = entry
          .slice(eq + 1)
          .split("|")
          .map((s) => s.trim())
          .filter(Boolean);
        if (role) rolePermissions[role] = perms;
      }
    }

    for (const dutySpec of model.metas.get("supacloud:rebacDutyScope") ?? []) {
      for (const entry of dutySpec.split(";")) {
        const eq = entry.indexOf("=");
        if (eq <= 0) continue;
        const role = entry.slice(0, eq).trim();
        const rhs = entry.slice(eq + 1).trim();
        const colonIdx = rhs.indexOf(":");
        if (!role || colonIdx <= 0) continue;
        const domType = rhs.slice(0, colonIdx).trim();
        const perms = rhs
          .slice(colonIdx + 1)
          .split("|")
          .map((s) => s.trim())
          .filter(Boolean);
        const existing = dutyScopePermissions[role] ?? {};
        existing[domType] = perms;
        dutyScopePermissions[role] = existing;
      }
    }

    for (const grantableSpec of model.metas.get("supacloud:rebacGrantableBy") ?? []) {
      for (const token of grantableSpec.split(",")) {
        const trimmed = token.trim();
        if (trimmed) grantableBySet.add(trimmed);
      }
    }

    for (const rawDomainSpec of model.metas.get("supacloud:rebac") ?? []) {
      const kv = parseSemicolonKv(rawDomainSpec);
      if (kv.get("schema")) schemaFromMeta = kv.get("schema");
      if (kv.get("appid")) appIdFromMeta = kv.get("appid");
      const domainType = kv.get("domain") ?? sanitizeSlug(model.modelName);
      const ownerField = kv.get("owner");
      const ownerColumn = ownerField
        ? (model.fieldToColumn.get(ownerField) ?? ownerField)
        : undefined;
      const ownerRelation = kv.get("ownerrelation") ?? "owner";

      const relationPermissions: Record<string, readonly string[]> = {};
      const relRaw = kv.get("relations") ?? "";
      for (const relEntry of relRaw.split(",")) {
        const trimmed = relEntry.trim();
        if (!trimmed) continue;
        const firstColon = trimmed.indexOf(":");
        if (firstColon <= 0) {
          relationPermissions[trimmed] = [`${domainType}:read`];
          continue;
        }
        const relName = trimmed.slice(0, firstColon).trim();
        const perms = trimmed
          .slice(firstColon + 1)
          .split("|")
          .map((s) => s.trim())
          .filter(Boolean);
        if (relName && perms.length > 0) {
          relationPermissions[relName] = perms;
        }
      }
      if (Object.keys(relationPermissions).length === 0) {
        relationPermissions[ownerRelation] = [`${domainType}:read`, `${domainType}:write`];
        relationPermissions["viewer"] = [`${domainType}:read`];
      }

      const rlsPolicies: RebacRlsPolicySpec[] = [];
      const rlsRaw = kv.get("rls") ?? "";
      for (const rlsEntry of rlsRaw.split(",")) {
        const trimmed = rlsEntry.trim();
        if (!trimmed) continue;
        const firstColon = trimmed.indexOf(":");
        if (firstColon <= 0) continue;
        const cmd = trimmed.slice(0, firstColon).trim().toLowerCase();
        const permPart = trimmed.slice(firstColon + 1).trim();
        if (cmd === "select" || cmd === "delete") {
          rlsPolicies.push({ command: cmd, usingPermission: permPart });
        } else if (cmd === "insert") {
          rlsPolicies.push({ command: "insert", checkPermission: permPart });
        } else if (cmd === "update") {
          const [usingPerm, checkPerm] = permPart.split("|").map((s) => s.trim());
          if (usingPerm) {
            rlsPolicies.push({
              command: "update",
              usingPermission: usingPerm,
              checkPermission: checkPerm || usingPerm,
            });
          }
        }
      }

      domains.push({
        domainType,
        tableSchema: model.schema,
        table: model.table,
        pkColumn: model.pkColumn,
        pkType: model.pkType,
        tenantColumn: model.tenantColumn,
        ...(ownerColumn !== undefined ? { ownerColumn } : {}),
        ownerRelation,
        relationPermissions,
        ...(rlsPolicies.length > 0 ? { rlsPolicies } : {}),
      });
    }

    for (const rawGrantSpec of model.metas.get("supacloud:rebacGrant") ?? []) {
      const kv = parseSemicolonKv(rawGrantSpec);
      const domainType = kv.get("domain");
      const domainField = kv.get("domainfield") ?? "id";
      const subjectField = kv.get("subjectfield");
      const relation = kv.get("relation") ?? "member";
      if (!domainType || !subjectField) {
        throw new PolicyRlsError(
          `@@meta("supacloud:rebacGrant") on ${model.modelName} requires "domain=<type>;subjectField=<field>"`,
        );
      }
      const domainColumn = model.fieldToColumn.get(domainField) ?? domainField;
      const subjectColumn = model.fieldToColumn.get(subjectField) ?? subjectField;
      const hasTenantField =
        model.fieldToColumn.has("tenantId")
        || model.fieldToColumn.has("tenantKey")
        || [...model.fieldToColumn.values()].includes("tenant_id")
        || [...model.fieldToColumn.values()].includes("tenant_key");

      relationTriggers.push({
        sourceSchema: model.schema,
        sourceTable: model.table,
        domainType,
        domainColumn,
        subjectColumn,
        ...(hasTenantField ? { tenantColumn: model.tenantColumn } : {}),
        relation,
      });
    }
  }

  if (domains.length === 0) {
    return null;
  }

  if (Object.keys(rolePermissions).length === 0) {
    const inferredPerms = new Set<string>();
    for (const d of domains) {
      for (const perms of Object.values(d.relationPermissions)) {
        for (const p of perms) inferredPerms.add(p);
      }
    }
    rolePermissions["admin"] = [...inferredPerms];
    rolePermissions["member"] = [...inferredPerms];
    if (grantableBySet.size === 0) grantableBySet.add("admin");
  }

  return {
    schema: options.schema ?? schemaFromMeta ?? "app_authz",
    applicationId: options.applicationId ?? appIdFromMeta ?? "supacloud-app",
    ...(options.requireOAuthApplicationClaim !== undefined
      ? { requireOAuthApplicationClaim: options.requireOAuthApplicationClaim }
      : {}),
    roles: {
      rolePermissions,
      ...(Object.keys(dutyScopePermissions).length > 0 ? { dutyScopePermissions } : {}),
      ...(grantableBySet.size > 0 ? { grantableByRoles: [...grantableBySet] } : {}),
    },
    domains,
    ...(relationTriggers.length > 0 ? { relationTriggers } : {}),
  };
}

/**
 * Convenience ZModel projection helper mirroring `emitOutboxProjection` / `emitSoftDeleteProjection`.
 */
export function emitRebacProjection(
  zmodelSource: string,
  options: ParseZModelRebacOptions = {},
): EmittedRebacModule | null {
  const spec = parseZModelRebacSpec(zmodelSource, options);
  return spec ? emitRebacModuleSql(spec) : null;
}
