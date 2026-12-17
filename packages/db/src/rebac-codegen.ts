/**
 * Generic Resource-Level RBAC + ReBAC v1.1 DDL, Projection, Bidirectional Auto-Grant
 * & Auto-Revoke Triggers, 1-Hop Subject Group Expansion, Parent-Child Domain RLS
 * Inheritance, Role Exclusivity Guardrails, and Single-Roundtrip Structured Access
 * Explanation Generator for SupaCloud.
 *
 * Built directly on `@supauth/authorization-core` and `@supauth/authorization-postgres`:
 * - Validates every permission token (`resource:action`) via `@supauth/authorization-core`
 * - Emits an ordinary 7-column `TEXT` `effective_permission_grants` view passing
 *   `generateAuthorizationProjectionPreflightSql` with zero violations
 * - Delegates `authorization_allowed_scope_ids` & uncorrelated `IN (SELECT ...)` RLS
 *   generation (including zero-tuple-bloat `parentDomain` foreign-key inheritance) to
 *   `@supauth/authorization-postgres`
 * - Adds additive RBAC role union, declarative role mutual-exclusivity guardrails,
 *   1-hop `supacloud_group_memberships` expansion (`group:<type>:<id>`), domain-wide
 *   wildcard `deny` (`domain_id = '*'`), reference-safe bidirectional `INSERT/UPDATE/DELETE`
 *   relation triggers (static `relation` or dynamic `relationColumn` + `filterColumn`),
 *   single-roundtrip `supacloud_explain_access` JSONB RPC with catalog version/SHA-256 digest,
 *   and self-service `supacloud_request_resource_access` / `supacloud_decide_resource_access`
 *   RPCs supporting both `grantableByRoles` and resource-level `grantableByRelations`.
 */

import { createHash } from "node:crypto";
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
   * `{ workspace_admin: { case: ["case:read", "case:assign_owner"] }, staff_engineer: { case: ["case:read"] } }`.
   * Matching active members receive these permissions across all resources in their tenant
   * without requiring an explicit per-resource tuple in `supacloud_resource_grants`.
   */
  readonly dutyScopePermissions?: Readonly<
    Record<string, Readonly<Record<string, readonly string[]>>>
  >;
  /**
   * Tenant roles authorized to approve self-service access requests or assign members to resources.
   */
  readonly grantableByRoles?: readonly string[];
  /**
   * Resource-level relations (e.g. `["owner"]`) authorized to approve self-service access
   * requests on resources where the actor holds that active relation.
   */
  readonly grantableByRelations?: readonly string[];
  /**
   * Roles that must be exclusive when assigned on `supacloud_memberships.roles`
   * (e.g. `["marketing"]` cannot be combined with another role on the same membership).
   */
  readonly exclusiveRoles?: readonly string[];
  /**
   * Role sets where at most one role from each set may be assigned simultaneously on a membership.
   */
  readonly mutuallyExclusiveRoles?: readonly (readonly string[])[];
}

export interface RebacParentDomainSpec {
  /** Target root domain type whose effective grants govern this child table (e.g. `"case"`). */
  readonly domainType: string;
  /** Foreign-key column on the child table referencing the parent domain ID (e.g. `"case_id"`). */
  readonly foreignKeyColumn: string;
  /** Column type of `foreignKeyColumn` for uncorrelated RLS subquery casting (defaults to `"text"`). */
  readonly foreignKeyType?: "uuid" | "text";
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
   * Optional parent-domain inheritance specification for child tables (e.g. `samples`, `tasks`,
   * `evidence`, `reports` inheriting from `case` via `case_id`). Child domains emit zero-bloat
   * uncorrelated RLS directly against the parent domain without duplicating tuples per child row.
   */
  readonly parentDomain?: RebacParentDomainSpec;
  /**
   * Resource-level relation -> unlocked permissions (intersected with the member's `rolePermissions` ceiling).
   * Required for root domains; optional when `parentDomain` is specified.
   */
  readonly relationPermissions?: Readonly<Record<string, readonly string[]>>;
  /**
   * Optional domain-scoped relations (e.g. `["owner"]`) authorized to decide self-service
   * `supacloud_access_requests` targeting this domain.
   */
  readonly grantableByRelations?: readonly string[];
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
  /**
   * Static relation tuple persisted into `supacloud_resource_grants` (e.g. `"assignee"`, `"reviewer"`).
   * Required unless `relationColumn` is provided.
   */
  readonly relation?: string;
  /**
   * Dynamic column on `sourceTable` whose value maps to the relation name (e.g. `"case_role"`).
   * Mutually exclusive with static `relation` (or uses `relation` only as fallback when unmapped).
   */
  readonly relationColumn?: string;
  /**
   * Optional mapping from raw `relationColumn` values to target ReBAC relation names.
   * When omitted, values matching a declared relation on `domainType` are projected as-is.
   */
  readonly relationMap?: Readonly<Record<string, string>>;
  /** Optional column on `sourceTable` gating whether the row grants an active relation. */
  readonly filterColumn?: string;
  /** Allowed string values for `filterColumn` (row grants relation only when `filterColumn::TEXT` is in `filterIn`). */
  readonly filterIn?: readonly string[];
  /** Excluded string values for `filterColumn` (row grants relation only when `filterColumn::TEXT` is null or not in `filterNotIn`). */
  readonly filterNotIn?: readonly string[];
}

export interface RebacGroupTriggerSpec {
  readonly sourceSchema?: string;
  readonly sourceTable: string;
  /** Logical group namespace stored in `supacloud_group_memberships.group_type` (e.g. `"department"`). */
  readonly groupType: string;
  /** Column on `sourceTable` holding the group ID (e.g. `"department_id"`). */
  readonly groupColumn: string;
  /** Column on `sourceTable` holding the member ID (e.g. `"membership_id"`). */
  readonly membershipColumn: string;
  /** Optional tenant column directly on `sourceTable`. */
  readonly tenantColumn?: string;
  /** Optional lookup table to resolve `tenant_id` when `sourceTable` has no tenant column. */
  readonly tenantLookup?: {
    readonly schema?: string;
    readonly table: string;
    readonly pkColumn?: string;
    readonly tenantColumn?: string;
  };
  /** Optional status column on `sourceTable` (e.g. `"status"`). */
  readonly statusColumn?: string;
  /** Values of `statusColumn` considered active (defaults to `["active"]` when `statusColumn` is set). */
  readonly activeStatuses?: readonly string[];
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
  /** Explicit permission catalog version bound into `supacloud_explain_access` (default: `"v1"`). */
  readonly permissionCatalogVersion?: string;
  readonly roles: RebacRoleCatalogSpec;
  readonly domains: readonly RebacDomainSpec[];
  readonly relationTriggers?: readonly RebacRelationTriggerSpec[];
  readonly groupTriggers?: readonly RebacGroupTriggerSpec[];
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
  readonly grantableByRelations?: readonly string[];
  readonly permissionCatalogVersion?: string;
  readonly permissionCatalogDigest?: string;
  readonly expiredGrantAt?: string;
  readonly inheritedFrom?: RebacInheritedResourceRef;
}

export interface RebacInheritedResourceRef {
  readonly domainType: string;
  readonly domainId: string;
}

export type RebacSpecDiagnosticCode =
  | "unreachable_relation_permission"
  | "unreachable_rls_permission"
  | "unindexed_duty_scope_permission"
  | "orphan_grantable_relation"
  | "orphan_default_requested_relation";

export interface RebacSpecDiagnostic {
  readonly severity: "error" | "warning";
  readonly code: RebacSpecDiagnosticCode;
  readonly message: string;
  readonly domainType?: string;
  readonly permission?: string;
  readonly relation?: string;
  readonly role?: string;
}

export interface EmittedRebacModule {
  readonly schema: string;
  readonly applicationId: string;
  readonly permissionCatalogVersion: string;
  readonly permissionCatalogDigest: string;
  /** Ledger tables, auto-grant/revoke triggers, and 7-column `TEXT` `effective_permission_grants` view. */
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
  readonly groupTriggers: readonly RebacGroupTriggerSpec[];
}

export interface RebacExternalProjectionDomain {
  readonly domainType: string;
  readonly tableSchema?: string;
  readonly table: string;
  readonly domainColumn?: string;
  readonly domainIdType?: "uuid" | "text";
  readonly parentDomain?: RebacParentDomainSpec;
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
  readonly permissionCatalogVersion?: string;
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

/**
 * Formats a 1-hop subject group identifier stored in `supacloud_resource_grants.subject_membership_id`
 * (`group:<groupType>:<groupId>`), expanded automatically against `supacloud_group_memberships`.
 */
export function formatRebacGroupSubject(groupType: string, groupId: string): string {
  const safeType = assertSafeToken("groupType", groupType);
  if (safeType.includes(":")) {
    throw new PolicyRlsError(`ReBAC groupType cannot contain ":": ${JSON.stringify(groupType)}`);
  }
  const safeId = assertContextValue("groupId", groupId);
  return `group:${safeType}:${safeId}`;
}

/**
 * Computes a deterministic SHA-256 hex digest over the canonical permission catalog.
 */
export function computeRebacCatalogDigest(input: {
  readonly applicationId: string;
  readonly version: string;
  readonly permissions: readonly string[];
}): string {
  const sorted = [...new Set(input.permissions)].sort();
  const canonical = JSON.stringify({
    applicationId: input.applicationId,
    version: input.version,
    permissions: sorted,
  });
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

/**
 * Static compile-time verifier inspired by Cedar policy analysis and SpiceDB `zed validate`.
 * Detects unreachable RBAC ∩ ReBAC permissions, dead RLS policy permissions, and orphan
 * delegated/default relation references before emitting or applying SQL migrations.
 */
export function analyzeRebacSpecInvariants(
  spec: RebacModuleSpec,
): readonly RebacSpecDiagnostic[] {
  const diagnostics: RebacSpecDiagnostic[] = [];
  const allRolePerms = new Set<string>();
  const permsByRole = new Map<string, ReadonlySet<string>>();

  for (const [role, perms] of Object.entries(spec.roles.rolePermissions)) {
    const set = new Set<string>(perms);
    permsByRole.set(role, set);
    for (const p of perms) allRolePerms.add(p);
  }

  const dutyPermsByDomain = new Map<string, Set<string>>();
  for (const [role, domMap] of Object.entries(spec.roles.dutyScopePermissions ?? {})) {
    const roleSet = permsByRole.get(role);
    for (const [domType, perms] of Object.entries(domMap)) {
      let dSet = dutyPermsByDomain.get(domType);
      if (!dSet) {
        dSet = new Set<string>();
        dutyPermsByDomain.set(domType, dSet);
      }
      for (const p of perms) {
        dSet.add(p);
        if (!roleSet || !roleSet.has(p)) {
          diagnostics.push({
            severity: "warning",
            code: "unindexed_duty_scope_permission",
            role,
            domainType: domType,
            permission: p,
            message: `Duty-scope permission "${p}" for role "${role}" on domain "${domType}" is not listed in rolePermissions["${role}"].`,
          });
        }
      }
    }
  }

  const relPermsByDomain = new Map<string, Set<string>>();
  const knownRelsByDomain = new Map<string, Set<string>>();

  for (const dom of spec.domains) {
    const dPerms = new Set<string>();
    const dRels = new Set<string>();
    if (dom.ownerColumn) {
      dRels.add(dom.ownerRelation ?? "owner");
    }
    for (const [rel, perms] of Object.entries(dom.relationPermissions ?? {})) {
      dRels.add(rel);
      for (const p of perms) {
        dPerms.add(p);
        if (!allRolePerms.has(p)) {
          diagnostics.push({
            severity: "error",
            code: "unreachable_relation_permission",
            domainType: dom.domainType,
            relation: rel,
            permission: p,
            message: `Relation "${rel}" on domain "${dom.domainType}" grants "${p}", which no role in rolePermissions possesses (unreachable under RBAC ∩ ReBAC).`,
          });
        }
      }
    }
    relPermsByDomain.set(dom.domainType, dPerms);
    knownRelsByDomain.set(dom.domainType, dRels);
  }

  const defaultRel = spec.defaultRequestedRelation ?? "viewer";
  const globalGrantableRels = spec.roles.grantableByRelations ?? [];

  for (const dom of spec.domains) {
    const effectiveDomType = dom.parentDomain ? dom.parentDomain.domainType : dom.domainType;
    const knownRels = knownRelsByDomain.get(effectiveDomType) ?? new Set<string>();
    const grantableOnDom = new Set<string>([
      ...globalGrantableRels,
      ...(dom.grantableByRelations ?? []),
    ]);

    if (!dom.parentDomain) {
      for (const gRel of grantableOnDom) {
        if (!knownRels.has(gRel)) {
          diagnostics.push({
            severity: "warning",
            code: "orphan_grantable_relation",
            domainType: dom.domainType,
            relation: gRel,
            message: `grantableByRelations references "${gRel}" on domain "${dom.domainType}", which is neither ownerRelation nor declared in relationPermissions.`,
          });
        }
      }
      if (knownRels.size > 0 && !knownRels.has(defaultRel) && spec.defaultRequestedRelation !== undefined) {
        diagnostics.push({
          severity: "warning",
          code: "orphan_default_requested_relation",
          domainType: dom.domainType,
          relation: defaultRel,
          message: `defaultRequestedRelation "${defaultRel}" is not declared in relationPermissions on domain "${dom.domainType}".`,
        });
      }
    }

    const reachableOnTarget = new Set<string>([
      ...(relPermsByDomain.get(effectiveDomType) ?? []),
      ...(dutyPermsByDomain.get(effectiveDomType) ?? []),
    ]);

    for (const pol of dom.rlsPolicies ?? []) {
      const polPerms =
        pol.command === "insert"
          ? [pol.checkPermission]
          : pol.command === "update"
            ? [pol.usingPermission, pol.checkPermission]
            : [pol.usingPermission];
      for (const p of polPerms) {
        if (!allRolePerms.has(p) || !reachableOnTarget.has(p)) {
          diagnostics.push({
            severity: "error",
            code: "unreachable_rls_permission",
            domainType: dom.domainType,
            permission: p,
            message: `RLS policy ("${pol.command}") on domain "${dom.domainType}" requires "${p}", which can never be produced on effective domain "${effectiveDomType}".`,
          });
        }
      }
    }
  }

  return Object.freeze(diagnostics);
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

type NormalizedDomainRecord = Omit<
  RebacDomainSpec,
  | "domainType"
  | "tableSchema"
  | "table"
  | "pkColumn"
  | "pkType"
  | "tenantColumn"
  | "ownerRelation"
  | "relationPermissions"
  | "grantableByRelations"
> & {
  readonly domainType: string;
  readonly tableSchema: string;
  readonly table: string;
  readonly pkColumn: string;
  readonly pkType: "uuid" | "text";
  readonly tenantColumn: string;
  readonly ownerRelation: string;
  readonly relationPermissions: Readonly<Record<string, readonly string[]>>;
  readonly grantableByRelations: readonly string[];
};

function buildTriggerRelationExpr(
  rowAlias: string,
  trg: RebacRelationTriggerSpec,
  allowedRelations: readonly string[],
): string {
  if (!trg.relationColumn) {
    return `${sqlLiteral(trg.relation!)}::TEXT`;
  }
  const colExpr = `NULLIF(pg_catalog.btrim(${rowAlias}.${quoteIdent(trg.relationColumn)}::TEXT), '')`;
  if (trg.relationMap && Object.keys(trg.relationMap).length > 0) {
    const branches = Object.entries(trg.relationMap).map(
      ([rawVal, mappedRel]) => `WHEN ${sqlLiteral(rawVal)} THEN ${sqlLiteral(mappedRel)}::TEXT`,
    );
    const fallback = trg.relation ? `${sqlLiteral(trg.relation)}::TEXT` : `NULL::TEXT`;
    return `CASE ${colExpr} ${branches.join(" ")} ELSE ${fallback} END`;
  }
  if (allowedRelations.length > 0) {
    const allowedList = allowedRelations.map((r) => `${sqlLiteral(r)}::TEXT`).join(", ");
    const fallback = trg.relation ? `${sqlLiteral(trg.relation)}::TEXT` : `NULL::TEXT`;
    return `CASE WHEN ${colExpr} IN (${allowedList}) THEN ${colExpr} ELSE ${fallback} END`;
  }
  return colExpr;
}

function buildTriggerFilterExpr(rowAlias: string, trg: RebacRelationTriggerSpec): string {
  if (!trg.filterColumn) return "TRUE";
  const colExpr = `NULLIF(pg_catalog.btrim(${rowAlias}.${quoteIdent(trg.filterColumn)}::TEXT), '')`;
  const clauses: string[] = [];
  if (trg.filterIn && trg.filterIn.length > 0) {
    const list = trg.filterIn.map((v) => `${sqlLiteral(v)}::TEXT`).join(", ");
    clauses.push(`(${colExpr} IS NOT NULL AND ${colExpr} IN (${list}))`);
  }
  if (trg.filterNotIn && trg.filterNotIn.length > 0) {
    const list = trg.filterNotIn.map((v) => `${sqlLiteral(v)}::TEXT`).join(", ");
    clauses.push(`(${colExpr} IS NULL OR ${colExpr} NOT IN (${list}))`);
  }
  return clauses.length > 0 ? clauses.join(" AND ") : "TRUE";
}

/**
 * Emits a complete, `@supauth/authorization-postgres`-compliant RBAC + ReBAC v1.1 SQL suite:
 * 1. `projectionSql`: `supacloud_memberships` (+ optional role-exclusivity trigger),
 *    `supacloud_group_memberships` (+ optional group sync triggers), `supacloud_resource_grants`,
 *    `supacloud_access_requests`, bidirectional `INSERT/UPDATE/DELETE` relation auto-grant/revoke
 *    triggers, and the 7-column `TEXT` `effective_permission_grants` view.
 * 2. `preflightSql`: `@supauth/authorization-postgres` catalog & privilege preflight query.
 * 3. `installSql`: `@supauth/authorization-postgres` `authorization_allowed_scope_ids(TEXT, TEXT)` helper.
 * 4. `rlsSql`: `@supauth/authorization-postgres` uncorrelated `IN (SELECT ...)` RLS policies
 *    (supporting both root domains and zero-tuple-bloat `parentDomain` child tables).
 * 5. `explainSql`: single-roundtrip `supacloud_explain_access` (with catalog digest) + self-service
 *    access request/decision RPCs (supporting `grantableByRoles` + `grantableByRelations`).
 */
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
  options: {
    readonly domainType: string;
    readonly tableSchema?: string;
    readonly table: string;
    readonly domainColumn?: string;
    readonly domainIdType?: "uuid" | "text";
    readonly parentDomain?: RebacParentDomainSpec;
    readonly rlsPolicies?: readonly RebacRlsPolicySpec[];
  },
  requirePolicy: boolean,
): NormalizedRebacRlsTarget | null {
  const domainType = assertSafeToken("domainType", options.domainType);
  const tableSchema = assertPgIdent("domain.tableSchema", options.tableSchema ?? "public");
  const table = assertPgIdent("domain.table", options.table);
  const baseColumn = assertPgIdent("domain.domainColumn", options.domainColumn ?? "id");
  const baseIdType = options.domainIdType ?? "uuid";
  if (baseIdType !== "uuid" && baseIdType !== "text") {
    throw new PolicyRlsError(
      `Invalid ReBAC domainIdType "${String(baseIdType)}" on domain "${domainType}"`,
    );
  }
  let targetDomainType = domainType;
  let targetColumn = baseColumn;
  let targetIdType: "uuid" | "text" = baseIdType;
  if (options.parentDomain) {
    targetDomainType = assertSafeToken("domain.parentDomain.domainType", options.parentDomain.domainType);
    targetColumn = assertPgIdent("domain.parentDomain.foreignKeyColumn", options.parentDomain.foreignKeyColumn);
    const fkType = options.parentDomain.foreignKeyType ?? "text";
    if (fkType !== "uuid" && fkType !== "text") {
      throw new PolicyRlsError(
        `Invalid ReBAC parentDomain.foreignKeyType "${String(fkType)}" on domain "${domainType}"`,
      );
    }
    targetIdType = fkType;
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
    domainType: targetDomainType,
    tableSchema,
    table,
    domainColumn: targetColumn,
    domainIdType: targetIdType,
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
  readonly rlsSignatureVersion?: "v1" | "v2";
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
  const sigVer = options.rlsSignatureVersion ?? "v1";
  const rlsArtifact: DataPlaneDdlArtifact | null =
    rlsStatements.length > 0
      ? {
          id: `rebac_rls:${schema}`,
          kind: "rebac",
          targetTable: `${schema}.effective_permission_grants`,
          signature: `rebac_rls:${sigVer}:${schema}:${rlsSql}`,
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
 * Use this when the application already maintains its own membership, role, and
 * relationship tables and projects them into `effective_permission_grants`.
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
    const target = normalizeRebacRlsTarget(dom, true);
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

export function emitRebacModuleSql(spec: RebacModuleSpec): EmittedRebacModule {
  const schema = assertPgIdent("schema", spec.schema ?? "app_authz");
  const applicationId = assertContextValue("applicationId", spec.applicationId);
  const strictOAuth = spec.requireOAuthApplicationClaim === true;
  const defaultRequestedRelation = assertSafeToken(
    "defaultRequestedRelation",
    spec.defaultRequestedRelation ?? "viewer",
  );
  const catalogVersion = assertSafeToken(
    "permissionCatalogVersion",
    spec.permissionCatalogVersion ?? "v1",
  );
  if (spec.domains.length === 0) {
    throw new PolicyRlsError("RebacModuleSpec requires at least one domain specification");
  }

  const schemaIdent = quoteIdent(schema);
  const appLit = sqlLiteral(applicationId);

  // 1. Validate & normalize role -> permission catalog (additive union) & exclusivity rules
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
  const globalGrantableByRelations = (spec.roles.grantableByRelations ?? []).map((r) =>
    assertSafeToken("grantableByRelation", r),
  );
  const exclusiveRoles = [...new Set((spec.roles.exclusiveRoles ?? []).map((r) => assertSafeToken("exclusiveRole", r)))];
  const mutuallyExclusiveGroups: Array<readonly string[]> = [];
  for (const grp of spec.roles.mutuallyExclusiveRoles ?? []) {
    const normalizedGrp = [...new Set(grp.map((r) => assertSafeToken("mutuallyExclusiveRole", r)))];
    if (normalizedGrp.length >= 2) {
      mutuallyExclusiveGroups.push(normalizedGrp);
    }
  }

  // 2. Validate & normalize domain specs (pass 1: collect domains, pass 2: verify parentDomain refs)
  const seenDomainTypes = new Set<string>();
  const relationPermRows: Array<readonly [string, string, string]> = [];
  const domainGrantableRelRows: Array<readonly [string, string]> = [];
  const normalizedDomains: NormalizedDomainRecord[] = [];
  const domainByType = new Map<string, NormalizedDomainRecord>();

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

    let normalizedParent: RebacParentDomainSpec | undefined;
    if (dom.parentDomain) {
      const pDomType = assertSafeToken("parentDomain.domainType", dom.parentDomain.domainType);
      const fkCol = assertPgIdent("parentDomain.foreignKeyColumn", dom.parentDomain.foreignKeyColumn);
      const fkType = dom.parentDomain.foreignKeyType ?? "text";
      if (fkType !== "uuid" && fkType !== "text") {
        throw new PolicyRlsError(
          `Invalid parentDomain.foreignKeyType "${String(fkType)}" on domain "${domainType}"`,
        );
      }
      normalizedParent = {
        domainType: pDomType,
        foreignKeyColumn: fkCol,
        foreignKeyType: fkType,
      };
    }

    const rawRelPerms = dom.relationPermissions ?? {};
    if (!normalizedParent && Object.keys(rawRelPerms).length === 0) {
      throw new PolicyRlsError(
        `Root ReBAC domain "${domainType}" requires non-empty relationPermissions (or specify parentDomain)`,
      );
    }

    const normalizedRelPerms: Record<string, readonly string[]> = {};
    for (const [rawRel, perms] of Object.entries(rawRelPerms)) {
      const rel = assertSafeToken("relation", rawRel);
      const validPerms: string[] = [];
      for (const rawPerm of perms) {
        const perm = assertValidPermission(rawPerm);
        allPermissions.add(perm);
        validPerms.push(perm);
        relationPermRows.push([domainType, rel, perm]);
      }
      normalizedRelPerms[rel] = validPerms;
    }

    const domGrantableRels = [
      ...new Set([
        ...globalGrantableByRelations,
        ...(dom.grantableByRelations ?? []).map((r) => assertSafeToken("domain.grantableByRelation", r)),
      ]),
    ];
    for (const rel of domGrantableRels) {
      domainGrantableRelRows.push([domainType, rel]);
    }

    normalizeRebacRlsPolicies(domainType, dom.rlsPolicies ?? []);
    for (const policy of dom.rlsPolicies ?? []) {
      switch (policy.command) {
        case "select":
        case "delete":
          allPermissions.add(assertValidPermission(policy.usingPermission));
          break;
        case "insert":
          allPermissions.add(assertValidPermission(policy.checkPermission));
          break;
        case "update":
          allPermissions.add(assertValidPermission(policy.usingPermission));
          allPermissions.add(assertValidPermission(policy.checkPermission));
          break;
      }
    }

    const normalized: NormalizedDomainRecord = {
      ...dom,
      domainType,
      tableSchema,
      table,
      pkColumn,
      pkType,
      tenantColumn,
      ownerRelation,
      relationPermissions: normalizedRelPerms,
      grantableByRelations: domGrantableRels,
      ...(ownerColumn !== undefined ? { ownerColumn } : {}),
      ...(normalizedParent !== undefined ? { parentDomain: normalizedParent } : {}),
    };
    normalizedDomains.push(normalized);
    domainByType.set(domainType, normalized);
  }

  for (const dom of normalizedDomains) {
    if (!dom.parentDomain) continue;
    const parent = domainByType.get(dom.parentDomain.domainType);
    if (!parent) {
      throw new PolicyRlsError(
        `Domain "${dom.domainType}" references unknown parentDomain "${dom.parentDomain.domainType}"`,
      );
    }
    if (parent.parentDomain) {
      throw new PolicyRlsError(
        `Domain "${dom.domainType}" parentDomain "${parent.domainType}" must be a root domain`,
      );
    }
  }

  const rootDomains = normalizedDomains.filter((d) => !d.parentDomain || Object.keys(d.relationPermissions).length > 0);
  if (rootDomains.length === 0) {
    throw new PolicyRlsError("RebacModuleSpec requires at least one root domain specification");
  }

  const catalogDigest = computeRebacCatalogDigest({
    applicationId,
    version: catalogVersion,
    permissions: [...allPermissions],
  });

  // 3. Validate relation triggers (static `relation` or dynamic `relationColumn` + filters)
  const normalizedTriggers: RebacRelationTriggerSpec[] = [];
  for (const trg of spec.relationTriggers ?? []) {
    const sourceSchema = assertPgIdent("trigger.sourceSchema", trg.sourceSchema ?? "public");
    const sourceTable = assertPgIdent("trigger.sourceTable", trg.sourceTable);
    const domainType = assertSafeToken("trigger.domainType", trg.domainType);
    const targetDom = domainByType.get(domainType);
    if (!targetDom || targetDom.parentDomain) {
      throw new PolicyRlsError(
        `RebacRelationTriggerSpec on ${sourceSchema}.${sourceTable} must reference a root domainType "${domainType}"`,
      );
    }
    const domainColumn = assertPgIdent("trigger.domainColumn", trg.domainColumn);
    const subjectColumn = assertPgIdent("trigger.subjectColumn", trg.subjectColumn);
    const tenantColumn = trg.tenantColumn !== undefined
      ? assertPgIdent("trigger.tenantColumn", trg.tenantColumn)
      : undefined;
    const relation = trg.relation !== undefined
      ? assertSafeToken("trigger.relation", trg.relation)
      : undefined;
    const relationColumn = trg.relationColumn !== undefined
      ? assertPgIdent("trigger.relationColumn", trg.relationColumn)
      : undefined;
    if (!relation && !relationColumn) {
      throw new PolicyRlsError(
        `RebacRelationTriggerSpec on ${sourceSchema}.${sourceTable} requires either "relation" or "relationColumn"`,
      );
    }
    let normalizedRelMap: Record<string, string> | undefined;
    if (trg.relationMap) {
      normalizedRelMap = {};
      for (const [rawKey, rawTargetRel] of Object.entries(trg.relationMap)) {
        const cleanKey = assertContextValue("trigger.relationMap.key", rawKey);
        const cleanRel = assertSafeToken("trigger.relationMap.value", rawTargetRel);
        normalizedRelMap[cleanKey] = cleanRel;
      }
    }
    const filterColumn = trg.filterColumn !== undefined
      ? assertPgIdent("trigger.filterColumn", trg.filterColumn)
      : undefined;
    const filterIn = trg.filterIn?.map((v) => assertContextValue("trigger.filterIn", v));
    const filterNotIn = trg.filterNotIn?.map((v) => assertContextValue("trigger.filterNotIn", v));
    if (!filterColumn && ((filterIn && filterIn.length > 0) || (filterNotIn && filterNotIn.length > 0))) {
      throw new PolicyRlsError(
        `RebacRelationTriggerSpec on ${sourceSchema}.${sourceTable} specifies filterIn/filterNotIn without filterColumn`,
      );
    }

    normalizedTriggers.push({
      sourceSchema,
      sourceTable,
      domainType,
      domainColumn,
      subjectColumn,
      ...(tenantColumn !== undefined ? { tenantColumn } : {}),
      ...(relation !== undefined ? { relation } : {}),
      ...(relationColumn !== undefined ? { relationColumn } : {}),
      ...(normalizedRelMap !== undefined ? { relationMap: normalizedRelMap } : {}),
      ...(filterColumn !== undefined ? { filterColumn } : {}),
      ...(filterIn !== undefined && filterIn.length > 0 ? { filterIn } : {}),
      ...(filterNotIn !== undefined && filterNotIn.length > 0 ? { filterNotIn } : {}),
    });
  }

  // 3b. Validate 1-hop group membership sync triggers
  const normalizedGroupTriggers: RebacGroupTriggerSpec[] = [];
  for (const gTrg of spec.groupTriggers ?? []) {
    const sourceSchema = assertPgIdent("groupTrigger.sourceSchema", gTrg.sourceSchema ?? "public");
    const sourceTable = assertPgIdent("groupTrigger.sourceTable", gTrg.sourceTable);
    const groupType = assertSafeToken("groupTrigger.groupType", gTrg.groupType);
    if (groupType.includes(":")) {
      throw new PolicyRlsError(`groupTrigger.groupType cannot contain ":": ${JSON.stringify(groupType)}`);
    }
    const groupColumn = assertPgIdent("groupTrigger.groupColumn", gTrg.groupColumn);
    const membershipColumn = assertPgIdent("groupTrigger.membershipColumn", gTrg.membershipColumn);
    const tenantColumn = gTrg.tenantColumn !== undefined
      ? assertPgIdent("groupTrigger.tenantColumn", gTrg.tenantColumn)
      : undefined;
    let tenantLookup: RebacGroupTriggerSpec["tenantLookup"];
    if (gTrg.tenantLookup) {
      tenantLookup = {
        schema: assertPgIdent("groupTrigger.tenantLookup.schema", gTrg.tenantLookup.schema ?? "public"),
        table: assertPgIdent("groupTrigger.tenantLookup.table", gTrg.tenantLookup.table),
        pkColumn: assertPgIdent("groupTrigger.tenantLookup.pkColumn", gTrg.tenantLookup.pkColumn ?? "id"),
        tenantColumn: assertPgIdent(
          "groupTrigger.tenantLookup.tenantColumn",
          gTrg.tenantLookup.tenantColumn ?? "tenant_id",
        ),
      };
    }
    if (!tenantColumn && !tenantLookup) {
      throw new PolicyRlsError(
        `RebacGroupTriggerSpec on ${sourceSchema}.${sourceTable} requires either "tenantColumn" or "tenantLookup"`,
      );
    }
    const statusColumn = gTrg.statusColumn !== undefined
      ? assertPgIdent("groupTrigger.statusColumn", gTrg.statusColumn)
      : undefined;
    const activeStatuses = gTrg.activeStatuses?.map((s) =>
      assertContextValue("groupTrigger.activeStatuses", s),
    );
    normalizedGroupTriggers.push({
      sourceSchema,
      sourceTable,
      groupType,
      groupColumn,
      membershipColumn,
      ...(tenantColumn !== undefined ? { tenantColumn } : {}),
      ...(tenantLookup !== undefined ? { tenantLookup } : {}),
      ...(statusColumn !== undefined ? { statusColumn } : {}),
      ...(activeStatuses !== undefined && activeStatuses.length > 0 ? { activeStatuses } : {}),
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
      `CREATE TABLE IF NOT EXISTS ${schemaIdent}."supacloud_group_memberships" (`,
      `  "id" BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,`,
      `  "tenant_id" TEXT NOT NULL,`,
      `  "application_id" TEXT NOT NULL,`,
      `  "group_type" TEXT NOT NULL,`,
      `  "group_id" TEXT NOT NULL,`,
      `  "membership_id" TEXT NOT NULL,`,
      `  "status" TEXT NOT NULL DEFAULT 'active' CHECK ("status" IN ('active', 'inactive', 'revoked')),`,
      `  "source_ref" TEXT,`,
      `  "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,`,
      `  CONSTRAINT "uq_supacloud_group_memberships_tuple" UNIQUE ("application_id", "tenant_id", "group_type", "group_id", "membership_id")`,
      `);`,
    ].join("\n"),
    `CREATE INDEX IF NOT EXISTS "idx_supacloud_group_memberships_member" ON ${schemaIdent}."supacloud_group_memberships" ("application_id", "tenant_id", "membership_id") WHERE ("status" = 'active');`,
    `CREATE INDEX IF NOT EXISTS "idx_supacloud_group_memberships_group" ON ${schemaIdent}."supacloud_group_memberships" ("application_id", "tenant_id", "group_type", "group_id") WHERE ("status" = 'active');`,
    `ALTER TABLE ${schemaIdent}."supacloud_group_memberships" ENABLE ROW LEVEL SECURITY;`,
    `ALTER TABLE ${schemaIdent}."supacloud_group_memberships" FORCE ROW LEVEL SECURITY;`,
    `REVOKE ALL ON TABLE ${schemaIdent}."supacloud_group_memberships" FROM PUBLIC;`,
    `REVOKE ALL ON TABLE ${schemaIdent}."supacloud_group_memberships" FROM anon;`,
    `REVOKE ALL ON TABLE ${schemaIdent}."supacloud_group_memberships" FROM authenticated;`,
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

  // 4b. Optional Role Exclusivity Guardrail Trigger on `supacloud_memberships`
  const triggerArtifacts: DataPlaneDdlArtifact[] = [];
  if (exclusiveRoles.length > 0 || mutuallyExclusiveGroups.length > 0) {
    const checks: string[] = [];
    for (const exclRole of exclusiveRoles) {
      checks.push(
        [
          `  IF ${sqlLiteral(exclRole)}::TEXT = ANY(v_distinct_roles) AND pg_catalog.cardinality(v_distinct_roles) > 1 THEN`,
          `    RAISE EXCEPTION 'Role % is exclusive and cannot be combined with other roles', ${sqlLiteral(exclRole)} USING ERRCODE = '23514';`,
          `  END IF;`,
        ].join("\n"),
      );
    }
    for (const grp of mutuallyExclusiveGroups) {
      const arrSql = `ARRAY[${grp.map((r) => `${sqlLiteral(r)}::TEXT`).join(", ")}]`;
      checks.push(
        [
          `  IF (SELECT pg_catalog.count(*) FROM pg_catalog.unnest(v_distinct_roles) AS r WHERE r = ANY(${arrSql})) > 1 THEN`,
          `    RAISE EXCEPTION 'Mutually exclusive roles cannot be combined: %', ${sqlLiteral(grp.join(", "))} USING ERRCODE = '23514';`,
          `  END IF;`,
        ].join("\n"),
      );
    }
    const roleGuardFnStmt = [
      `CREATE OR REPLACE FUNCTION ${schemaIdent}."supacloud_rebac_enforce_role_exclusivity"()`,
      `RETURNS trigger`,
      `LANGUAGE plpgsql`,
      `SECURITY DEFINER`,
      `SET search_path = ''`,
      `AS $fn$`,
      `DECLARE`,
      `  v_distinct_roles TEXT[];`,
      `BEGIN`,
      `  IF NEW."application_id" <> ${appLit} THEN`,
      `    RETURN NEW;`,
      `  END IF;`,
      `  SELECT COALESCE(pg_catalog.array_agg(DISTINCT r), ARRAY[]::TEXT[])`,
      `  INTO v_distinct_roles`,
      `  FROM pg_catalog.unnest(COALESCE(NEW."roles", ARRAY[]::TEXT[])) AS r`,
      `  WHERE r IS NOT NULL AND pg_catalog.btrim(r) <> '';`,
      ...checks,
      `  RETURN NEW;`,
      `END;`,
      `$fn$;`,
    ].join("\n");
    const roleGuardStmts = [
      roleGuardFnStmt,
      `REVOKE ALL ON FUNCTION ${schemaIdent}."supacloud_rebac_enforce_role_exclusivity"() FROM PUBLIC;`,
      `REVOKE ALL ON FUNCTION ${schemaIdent}."supacloud_rebac_enforce_role_exclusivity"() FROM anon;`,
      `DROP TRIGGER IF EXISTS "trg_supacloud_rebac_role_exclusivity" ON ${schemaIdent}."supacloud_memberships";`,
      `CREATE TRIGGER "trg_supacloud_rebac_role_exclusivity" BEFORE INSERT OR UPDATE OF "roles" ON ${schemaIdent}."supacloud_memberships" FOR EACH ROW EXECUTE FUNCTION ${schemaIdent}."supacloud_rebac_enforce_role_exclusivity"();`,
    ];
    triggerArtifacts.push({
      id: `rebac_role_guard:${schema}.supacloud_memberships`,
      kind: "rebac",
      targetTable: `${schema}.supacloud_memberships`,
      signature: `rebac_role_guard:v1:${schema}:${applicationId}:${JSON.stringify({ exclusiveRoles, mutuallyExclusiveGroups })}`,
      statements: roleGuardStmts,
      sql: `${roleGuardStmts.join("\n")}\n`,
    });
  }

  // 5. Build Bidirectional Auto-Grant & Auto-Revoke Triggers (domain ownerColumn + child relationTriggers)
  const allTriggerSpecs: RebacRelationTriggerSpec[] = [
    ...rootDomains
      .filter((d): d is NormalizedDomainRecord & { readonly ownerColumn: string } => Boolean(d.ownerColumn))
      .map((d) => ({
        sourceSchema: d.tableSchema,
        sourceTable: d.table,
        domainType: d.domainType,
        domainColumn: d.pkColumn,
        subjectColumn: d.ownerColumn,
        tenantColumn: d.tenantColumn,
        relation: d.ownerRelation,
      })),
    ...normalizedTriggers,
  ];

  for (const trg of allTriggerSpecs) {
    const targetDom = domainByType.get(trg.domainType)!;
    const allowedRels = Object.keys(targetDom.relationPermissions);
    const srcSchema = trg.sourceSchema ?? "public";
    const srcQualified = `${srcSchema}.${trg.sourceTable}`;
    const quotedSrc = `${quoteIdent(srcSchema)}.${quoteIdent(trg.sourceTable)}`;
    const relSlugPart = trg.relationColumn ? `col_${trg.relationColumn}` : (trg.relation ?? "rel");
    const slug = sanitizeSlug(`${srcSchema}_${trg.sourceTable}_${trg.domainType}_${relSlugPart}_${trg.subjectColumn}`);
    const fnName = `supacloud_rebac_sync_${slug}`.slice(0, 63);
    const trgName = `trg_supacloud_rebac_${slug}`.slice(0, 63);
    const sourceRefLit = sqlLiteral(`trigger:${srcQualified}.${trg.subjectColumn}`);

    const newRelExpr = buildTriggerRelationExpr("NEW", trg, allowedRels);
    const oldRelExpr = buildTriggerRelationExpr("OLD", trg, allowedRels);
    const remainRelExpr = buildTriggerRelationExpr("s", trg, allowedRels);
    const newFilterExpr = buildTriggerFilterExpr("NEW", trg);
    const remainFilterExpr = buildTriggerFilterExpr("s", trg);

    const tenantLookupLines = trg.tenantColumn
      ? [`    v_tenant := NULLIF(pg_catalog.btrim(NEW.${quoteIdent(trg.tenantColumn)}::TEXT), '');`]
      : [
          `    SELECT d.${quoteIdent(targetDom.tenantColumn)}::TEXT INTO v_tenant`,
          `    FROM ${quoteIdent(targetDom.tableSchema)}.${quoteIdent(targetDom.table)} AS d`,
          `    WHERE d.${quoteIdent(targetDom.pkColumn)}::TEXT = v_domain_id`,
          `    LIMIT 1;`,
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
      `  v_rel TEXT;`,
      `  v_tenant TEXT;`,
      `  v_old_subject TEXT;`,
      `  v_old_domain_id TEXT;`,
      `  v_old_rel TEXT;`,
      `BEGIN`,
      `  IF TG_OP IN ('UPDATE', 'DELETE') THEN`,
      `    v_old_subject := NULLIF(pg_catalog.btrim(OLD.${quoteIdent(trg.subjectColumn)}::TEXT), '');`,
      `    v_old_domain_id := NULLIF(pg_catalog.btrim(OLD.${quoteIdent(trg.domainColumn)}::TEXT), '');`,
      `    v_old_rel := ${oldRelExpr};`,
      `    IF v_old_subject IS NOT NULL AND v_old_domain_id IS NOT NULL AND v_old_rel IS NOT NULL THEN`,
      `      IF NOT EXISTS (`,
      `        SELECT 1`,
      `        FROM ${quotedSrc} AS s`,
      `        WHERE NULLIF(pg_catalog.btrim(s.${quoteIdent(trg.domainColumn)}::TEXT), '') = v_old_domain_id`,
      `          AND NULLIF(pg_catalog.btrim(s.${quoteIdent(trg.subjectColumn)}::TEXT), '') = v_old_subject`,
      `          AND (${remainRelExpr}) = v_old_rel`,
      `          AND (${remainFilterExpr})`,
      `      ) THEN`,
      `        UPDATE ${schemaIdent}."supacloud_resource_grants"`,
      `        SET "revoked_at" = CURRENT_TIMESTAMP`,
      `        WHERE "application_id" = ${appLit}`,
      `          AND "domain_type" = ${sqlLiteral(trg.domainType)}`,
      `          AND "domain_id" = v_old_domain_id`,
      `          AND "subject_membership_id" = v_old_subject`,
      `          AND "relation" = v_old_rel`,
      `          AND "effect" = 'allow'`,
      `          AND "permission_override" = '*'`,
      `          AND "source_ref" = ${sourceRefLit}`,
      `          AND "revoked_at" IS NULL;`,
      `      END IF;`,
      `    END IF;`,
      `  END IF;`,
      `  IF TG_OP = 'DELETE' THEN`,
      `    RETURN OLD;`,
      `  END IF;`,
      `  IF NOT (${newFilterExpr}) THEN`,
      `    RETURN NEW;`,
      `  END IF;`,
      `  v_subject := NULLIF(pg_catalog.btrim(NEW.${quoteIdent(trg.subjectColumn)}::TEXT), '');`,
      `  v_domain_id := NULLIF(pg_catalog.btrim(NEW.${quoteIdent(trg.domainColumn)}::TEXT), '');`,
      `  v_rel := ${newRelExpr};`,
      `  IF v_subject IS NULL OR v_domain_id IS NULL OR v_rel IS NULL THEN`,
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
      `    v_subject, v_rel, 'allow', '*', ${sourceRefLit}`,
      `  )`,
      `  ON CONFLICT ("application_id", "domain_type", "domain_id", "subject_membership_id", "relation", "effect", "permission_override")`,
      `  DO UPDATE SET "revoked_at" = NULL, "tenant_id" = EXCLUDED."tenant_id", "source_ref" = EXCLUDED."source_ref";`,
      `  RETURN NEW;`,
      `END;`,
      `$fn$;`,
    ].join("\n");

    const trgStmts = [
      fnStmt,
      `REVOKE ALL ON FUNCTION ${schemaIdent}.${quoteIdent(fnName)}() FROM PUBLIC;`,
      `REVOKE ALL ON FUNCTION ${schemaIdent}.${quoteIdent(fnName)}() FROM anon;`,
      `DROP TRIGGER IF EXISTS ${quoteIdent(trgName)} ON ${quotedSrc};`,
      `CREATE TRIGGER ${quoteIdent(trgName)} AFTER INSERT OR UPDATE OR DELETE ON ${quotedSrc} FOR EACH ROW EXECUTE FUNCTION ${schemaIdent}.${quoteIdent(fnName)}();`,
    ];
    triggerArtifacts.push({
      id: `rebac_trigger:${srcQualified}:${trgName}`,
      kind: "rebac",
      targetTable: srcQualified,
      signature: `rebac_trigger:v2:${schema}:${applicationId}:${srcQualified}:${JSON.stringify(trg)}`,
      statements: trgStmts,
      sql: `${trgStmts.join("\n")}\n`,
    });
  }

  // 5b. Build Bidirectional Group Membership Sync Triggers (`supacloud_group_memberships`)
  for (const gTrg of normalizedGroupTriggers) {
    const srcSchema = gTrg.sourceSchema ?? "public";
    const srcQualified = `${srcSchema}.${gTrg.sourceTable}`;
    const quotedSrc = `${quoteIdent(srcSchema)}.${quoteIdent(gTrg.sourceTable)}`;
    const slug = sanitizeSlug(`${srcSchema}_${gTrg.sourceTable}_${gTrg.groupType}_${gTrg.groupColumn}_${gTrg.membershipColumn}`);
    const fnName = `supacloud_rebac_group_${slug}`.slice(0, 63);
    const trgName = `trg_supacloud_group_${slug}`.slice(0, 63);
    const sourceRefLit = sqlLiteral(`group_trigger:${srcQualified}`);
    const activeVals = (gTrg.activeStatuses ?? ["active"]).map((s) => `${sqlLiteral(s)}::TEXT`).join(", ");

    const activeExprFor = (alias: string): string =>
      gTrg.statusColumn
        ? `(NULLIF(pg_catalog.btrim(${alias}.${quoteIdent(gTrg.statusColumn)}::TEXT), '') IN (${activeVals}))`
        : "TRUE";

    const tenantLookupLines = gTrg.tenantColumn
      ? [`  v_tenant := NULLIF(pg_catalog.btrim(NEW.${quoteIdent(gTrg.tenantColumn)}::TEXT), '');`]
      : [
          `  SELECT l.${quoteIdent(gTrg.tenantLookup!.tenantColumn ?? "tenant_id")}::TEXT INTO v_tenant`,
          `  FROM ${quoteIdent(gTrg.tenantLookup!.schema ?? "public")}.${quoteIdent(gTrg.tenantLookup!.table)} AS l`,
          `  WHERE l.${quoteIdent(gTrg.tenantLookup!.pkColumn ?? "id")}::TEXT = v_group_id`,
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
      `  v_group_id TEXT;`,
      `  v_member_id TEXT;`,
      `  v_tenant TEXT;`,
      `  v_old_group_id TEXT;`,
      `  v_old_member_id TEXT;`,
      `BEGIN`,
      `  IF TG_OP IN ('UPDATE', 'DELETE') THEN`,
      `    v_old_group_id := NULLIF(pg_catalog.btrim(OLD.${quoteIdent(gTrg.groupColumn)}::TEXT), '');`,
      `    v_old_member_id := NULLIF(pg_catalog.btrim(OLD.${quoteIdent(gTrg.membershipColumn)}::TEXT), '');`,
      `    IF v_old_group_id IS NOT NULL AND v_old_member_id IS NOT NULL THEN`,
      `      IF NOT EXISTS (`,
      `        SELECT 1`,
      `        FROM ${quotedSrc} AS s`,
      `        WHERE NULLIF(pg_catalog.btrim(s.${quoteIdent(gTrg.groupColumn)}::TEXT), '') = v_old_group_id`,
      `          AND NULLIF(pg_catalog.btrim(s.${quoteIdent(gTrg.membershipColumn)}::TEXT), '') = v_old_member_id`,
      `          AND ${activeExprFor("s")}`,
      `      ) THEN`,
      `        UPDATE ${schemaIdent}."supacloud_group_memberships"`,
      `        SET "status" = 'revoked', "updated_at" = CURRENT_TIMESTAMP`,
      `        WHERE "application_id" = ${appLit}`,
      `          AND "group_type" = ${sqlLiteral(gTrg.groupType)}`,
      `          AND "group_id" = v_old_group_id`,
      `          AND "membership_id" = v_old_member_id`,
      `          AND "source_ref" = ${sourceRefLit}`,
      `          AND "status" = 'active';`,
      `      END IF;`,
      `    END IF;`,
      `  END IF;`,
      `  IF TG_OP = 'DELETE' THEN`,
      `    RETURN OLD;`,
      `  END IF;`,
      `  IF NOT ${activeExprFor("NEW")} THEN`,
      `    RETURN NEW;`,
      `  END IF;`,
      `  v_group_id := NULLIF(pg_catalog.btrim(NEW.${quoteIdent(gTrg.groupColumn)}::TEXT), '');`,
      `  v_member_id := NULLIF(pg_catalog.btrim(NEW.${quoteIdent(gTrg.membershipColumn)}::TEXT), '');`,
      `  IF v_group_id IS NULL OR v_member_id IS NULL THEN`,
      `    RETURN NEW;`,
      `  END IF;`,
      ...tenantLookupLines,
      `  IF v_tenant IS NULL OR v_tenant = '' THEN`,
      `    RETURN NEW;`,
      `  END IF;`,
      `  INSERT INTO ${schemaIdent}."supacloud_group_memberships" (`,
      `    "tenant_id", "application_id", "group_type", "group_id", "membership_id", "status", "source_ref", "updated_at"`,
      `  ) VALUES (`,
      `    v_tenant, ${appLit}, ${sqlLiteral(gTrg.groupType)}, v_group_id, v_member_id, 'active', ${sourceRefLit}, CURRENT_TIMESTAMP`,
      `  )`,
      `  ON CONFLICT ("application_id", "tenant_id", "group_type", "group_id", "membership_id")`,
      `  DO UPDATE SET "status" = 'active', "source_ref" = EXCLUDED."source_ref", "updated_at" = CURRENT_TIMESTAMP;`,
      `  RETURN NEW;`,
      `END;`,
      `$fn$;`,
    ].join("\n");

    const trgStmts = [
      fnStmt,
      `REVOKE ALL ON FUNCTION ${schemaIdent}.${quoteIdent(fnName)}() FROM PUBLIC;`,
      `REVOKE ALL ON FUNCTION ${schemaIdent}.${quoteIdent(fnName)}() FROM anon;`,
      `DROP TRIGGER IF EXISTS ${quoteIdent(trgName)} ON ${quotedSrc};`,
      `CREATE TRIGGER ${quoteIdent(trgName)} AFTER INSERT OR UPDATE OR DELETE ON ${quotedSrc} FOR EACH ROW EXECUTE FUNCTION ${schemaIdent}.${quoteIdent(fnName)}();`,
    ];
    triggerArtifacts.push({
      id: `rebac_group_trigger:${srcQualified}:${trgName}`,
      kind: "rebac",
      targetTable: srcQualified,
      signature: `rebac_group_trigger:v1:${schema}:${applicationId}:${srcQualified}:${JSON.stringify(gTrg)}`,
      statements: trgStmts,
      sql: `${trgStmts.join("\n")}\n`,
    });
  }

  // 6. Build 7-column `TEXT` `effective_permission_grants` View (`@supauth/authorization-postgres` contract)
  const rolePermCte = buildValuesCteBody(rolePermRows, 2);
  const dutyScopeCte = buildValuesCteBody(dutyScopeRows, 3);
  const relationPermCte = buildValuesCteBody(relationPermRows, 3);
  const grantableRelCte = buildValuesCteBody(domainGrantableRelRows, 2);
  const permCatalogRows = [...allPermissions].sort().map((p) => [p] as const);
  const permCatalogCte = buildValuesCteBody(permCatalogRows, 1);

  const domainUnionSql = rootDomains
    .map((domDef) => {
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

  const resolvableDomainUnionSql = normalizedDomains
    .map((domDef) => {
      if (!domDef.parentDomain) {
        const tRef = `${quoteIdent(domDef.tableSchema)}.${quoteIdent(domDef.table)}`;
        const ownerExpr = domDef.ownerColumn
          ? `NULLIF(pg_catalog.btrim(t.${quoteIdent(domDef.ownerColumn)}::TEXT), '')`
          : `NULL::TEXT`;
        return [
          `SELECT`,
          `      ${sqlLiteral(domDef.domainType)}::TEXT AS domain_type,`,
          `      t.${quoteIdent(domDef.pkColumn)}::TEXT AS domain_id,`,
          `      ${sqlLiteral(domDef.domainType)}::TEXT AS effective_domain_type,`,
          `      t.${quoteIdent(domDef.pkColumn)}::TEXT AS effective_domain_id,`,
          `      t.${quoteIdent(domDef.tenantColumn)}::TEXT AS tenant_id,`,
          `      ${ownerExpr} AS owner_membership_id,`,
          `      ${sqlLiteral(domDef.ownerRelation)}::TEXT AS owner_relation,`,
          `      FALSE AS is_inherited`,
          `    FROM ${tRef} AS t`,
        ].join("\n");
      }
      const parentDef = domainByType.get(domDef.parentDomain.domainType)!;
      const cRef = `${quoteIdent(domDef.tableSchema)}.${quoteIdent(domDef.table)}`;
      const pRef = `${quoteIdent(parentDef.tableSchema)}.${quoteIdent(parentDef.table)}`;
      const ownerExpr = parentDef.ownerColumn
        ? `NULLIF(pg_catalog.btrim(p.${quoteIdent(parentDef.ownerColumn)}::TEXT), '')`
        : `NULL::TEXT`;
      return [
        `SELECT`,
        `      ${sqlLiteral(domDef.domainType)}::TEXT AS domain_type,`,
        `      c.${quoteIdent(domDef.pkColumn)}::TEXT AS domain_id,`,
        `      ${sqlLiteral(parentDef.domainType)}::TEXT AS effective_domain_type,`,
        `      p.${quoteIdent(parentDef.pkColumn)}::TEXT AS effective_domain_id,`,
        `      p.${quoteIdent(parentDef.tenantColumn)}::TEXT AS tenant_id,`,
        `      ${ownerExpr} AS owner_membership_id,`,
        `      ${sqlLiteral(parentDef.ownerRelation)}::TEXT AS owner_relation,`,
        `      TRUE AS is_inherited`,
        `    FROM ${cRef} AS c`,
        `    INNER JOIN ${pRef} AS p ON c.${quoteIdent(domDef.parentDomain.foreignKeyColumn)}::TEXT = p.${quoteIdent(parentDef.pkColumn)}::TEXT`,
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
    `active_group_subjects AS (`,
    `  SELECT`,
    `    gm."tenant_id",`,
    `    gm."membership_id",`,
    `    ('group:' || gm."group_type" || ':' || gm."group_id")::TEXT AS group_subject`,
    `  FROM ${schemaIdent}."supacloud_group_memberships" AS gm`,
    `  WHERE gm."application_id" = ${appLit}`,
    `    AND gm."status" = 'active'`,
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
    `    AND g."subject_membership_id" NOT LIKE 'group:%'`,
    `  UNION ALL`,
    `  SELECT`,
    `    g."domain_type",`,
    `    g."domain_id",`,
    `    g."tenant_id",`,
    `    ags."membership_id" AS membership_id,`,
    `    g."relation" AS relation_name,`,
    `    g."permission_override"`,
    `  FROM ${schemaIdent}."supacloud_resource_grants" AS g`,
    `  JOIN active_group_subjects AS ags`,
    `    ON ags."tenant_id" = g."tenant_id"`,
    `   AND ags.group_subject = g."subject_membership_id"`,
    `  WHERE g."application_id" = ${appLit}`,
    `    AND g."effect" = 'allow'`,
    `    AND g."revoked_at" IS NULL`,
    `    AND (g."expires_at" IS NULL OR g."expires_at" > CURRENT_TIMESTAMP)`,
    `),`,
    `raw_explicit_denies AS (`,
    `  SELECT`,
    `    g."tenant_id",`,
    `    g."domain_type",`,
    `    g."domain_id",`,
    `    g."subject_membership_id" AS membership_id,`,
    `    g."relation",`,
    `    g."permission_override"`,
    `  FROM ${schemaIdent}."supacloud_resource_grants" AS g`,
    `  WHERE g."application_id" = ${appLit}`,
    `    AND g."effect" = 'deny'`,
    `    AND g."revoked_at" IS NULL`,
    `    AND (g."expires_at" IS NULL OR g."expires_at" > CURRENT_TIMESTAMP)`,
    `    AND g."subject_membership_id" NOT LIKE 'group:%'`,
    `  UNION ALL`,
    `  SELECT`,
    `    g."tenant_id",`,
    `    g."domain_type",`,
    `    g."domain_id",`,
    `    ags."membership_id" AS membership_id,`,
    `    g."relation",`,
    `    g."permission_override"`,
    `  FROM ${schemaIdent}."supacloud_resource_grants" AS g`,
    `  JOIN active_group_subjects AS ags`,
    `    ON ags."tenant_id" = g."tenant_id"`,
    `   AND ags.group_subject = g."subject_membership_id"`,
    `  WHERE g."application_id" = ${appLit}`,
    `    AND g."effect" = 'deny'`,
    `    AND g."revoked_at" IS NULL`,
    `    AND (g."expires_at" IS NULL OR g."expires_at" > CURRENT_TIMESTAMP)`,
    `),`,
    `explicit_denies AS (`,
    `  SELECT`,
    `    rd."tenant_id",`,
    `    rd."domain_type",`,
    `    rd."domain_id",`,
    `    rd.membership_id,`,
    `    CASE`,
    `      WHEN rd."permission_override" <> '*' THEN rd."permission_override"`,
    `      ELSE rel_perm.permission_name`,
    `    END AS permission_name`,
    `  FROM raw_explicit_denies AS rd`,
    `  LEFT JOIN relation_permission_catalog AS rel_perm`,
    `    ON rd."permission_override" = '*'`,
    `   AND (rd."relation" = '*' OR rel_perm.relation_name = rd."relation")`,
    `   AND rel_perm.domain_type = rd."domain_type"`,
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
    `   AND (ar.domain_id = '*' OR ar.domain_id = dr.domain_id)`,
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
    `    AND (ed."domain_id" = '*' OR ed."domain_id" = ca.domain_id)`,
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

  // 7. Delegate preflight, install, legacy cleanup, and RLS (including parentDomain child tables!) to `@supauth/authorization-postgres`
  const preflightSql = generateAuthorizationProjectionPreflightSql({ schema });
  const installSql = generateAuthorizationSchemaSql({
    schema,
    applicationId,
    ...(spec.requireOAuthApplicationClaim !== undefined
      ? { requireOAuthApplicationClaim: spec.requireOAuthApplicationClaim }
      : {}),
  });
  const legacyCleanupSql = generateLegacyAuthorizationCleanupSql({ schema });

  const rlsChunks: string[] = [];
  for (const domDef of normalizedDomains) {
    if (!domDef.rlsPolicies || domDef.rlsPolicies.length === 0) continue;
    const policies: RlsPermissionPolicy[] = domDef.rlsPolicies.map((p): RlsPermissionPolicy => {
      switch (p.command) {
        case "select":
        case "delete":
          return { command: p.command, usingPermission: p.usingPermission };
        case "insert":
          return { command: "insert", checkPermission: p.checkPermission };
        case "update":
          return {
            command: "update",
            usingPermission: p.usingPermission,
            checkPermission: p.checkPermission,
          };
      }
    });
    const rlsDomainColumn = domDef.parentDomain ? domDef.parentDomain.foreignKeyColumn : domDef.pkColumn;
    const rlsDomainIdType = domDef.parentDomain
      ? (domDef.parentDomain.foreignKeyType ?? "text")
      : domDef.pkType;
    const rlsDomainType = domDef.parentDomain ? domDef.parentDomain.domainType : domDef.domainType;
    rlsChunks.push(
      generateRlsPoliciesSql({
        schema,
        tableSchema: domDef.tableSchema,
        table: domDef.table,
        domainColumn: rlsDomainColumn,
        domainIdType: rlsDomainIdType,
        domainType: rlsDomainType,
        policies,
      }),
    );
  }
  const rlsSql = rlsChunks.join("\n\n");

  // 8. Build `supacloud_explain_access` + self-service `supacloud_request_resource_access` / `supacloud_decide_resource_access`
  const appClaimSql = buildApplicationClaimSql(appLit, strictOAuth);
  const grantableByArraySql = grantableByRoles.length > 0
    ? `ARRAY[${grantableByRoles.map((r) => `${sqlLiteral(r)}::TEXT`).join(", ")}]`
    : `ARRAY[]::TEXT[]`;
  const catalogMetaPairsSql = `'permissionCatalogVersion', ${sqlLiteral(catalogVersion)}, 'permissionCatalogDigest', ${sqlLiteral(catalogDigest)}`;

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
    `  v_resource_exists BOOLEAN := FALSE;`,
    `  v_eff_domain_type TEXT;`,
    `  v_eff_domain_id TEXT;`,
    `  v_is_inherited BOOLEAN := FALSE;`,
    `  v_owner_id TEXT;`,
    `  v_owner_rel TEXT;`,
    `  v_effective_perms TEXT[] := ARRAY[]::TEXT[];`,
    `  v_matched_rels TEXT[] := ARRAY[]::TEXT[];`,
    `  v_required_rels TEXT[] := ARRAY[]::TEXT[];`,
    `  v_required_roles TEXT[] := ARRAY[]::TEXT[];`,
    `  v_grantable_rels TEXT[] := ARRAY[]::TEXT[];`,
    `  v_role_capable BOOLEAN := FALSE;`,
    `  v_explicitly_denied BOOLEAN := FALSE;`,
    `  v_expired_at TIMESTAMPTZ;`,
    `  v_extra JSONB := '{}'::JSONB;`,
    `BEGIN`,
    `  v_claims := (SELECT "auth"."jwt"());`,
    `  IF v_claims IS NULL OR pg_catalog.jsonb_typeof(v_claims) <> 'object' THEN`,
    `    RETURN pg_catalog.jsonb_build_object(`,
    `      'allowed', FALSE, 'status', 401, 'denyReason', 'unauthenticated',`,
    `      'permission', COALESCE(requested_permission, ''), 'domainType', COALESCE(requested_domain_type, ''), 'domainId', COALESCE(requested_domain_id, ''),`,
    `      'resourceExistsInTenant', FALSE, 'permissions', '[]'::JSONB, 'activeRoles', '[]'::JSONB,`,
    `      'matchedRelations', '[]'::JSONB, 'requiredRelations', '[]'::JSONB, 'requiredRoles', '[]'::JSONB, 'grantableByRoles', '[]'::JSONB, 'grantableByRelations', '[]'::JSONB,`,
    `      ${catalogMetaPairsSql}`,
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
    `      'matchedRelations', '[]'::JSONB, 'requiredRelations', '[]'::JSONB, 'requiredRoles', '[]'::JSONB, 'grantableByRoles', '[]'::JSONB, 'grantableByRelations', '[]'::JSONB,`,
    `      ${catalogMetaPairsSql}`,
    `    );`,
    `  END IF;`,
    `  IF NOT COALESCE(v_app_valid, FALSE) THEN`,
    `    RETURN pg_catalog.jsonb_build_object(`,
    `      'allowed', FALSE, 'status', 403, 'denyReason', 'cross_application',`,
    `      'permission', COALESCE(requested_permission, ''), 'domainType', COALESCE(requested_domain_type, ''), 'domainId', COALESCE(requested_domain_id, ''),`,
    `      'resourceExistsInTenant', FALSE, 'permissions', '[]'::JSONB, 'activeRoles', '[]'::JSONB,`,
    `      'matchedRelations', '[]'::JSONB, 'requiredRelations', '[]'::JSONB, 'requiredRoles', '[]'::JSONB, 'grantableByRoles', '[]'::JSONB, 'grantableByRelations', '[]'::JSONB,`,
    `      ${catalogMetaPairsSql}`,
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
    `      'matchedRelations', '[]'::JSONB, 'requiredRelations', '[]'::JSONB, 'requiredRoles', '[]'::JSONB, 'grantableByRoles', '[]'::JSONB, 'grantableByRelations', '[]'::JSONB,`,
    `      ${catalogMetaPairsSql}`,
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
    `      'matchedRelations', '[]'::JSONB, 'requiredRelations', '[]'::JSONB, 'requiredRoles', '[]'::JSONB, 'grantableByRoles', '[]'::JSONB, 'grantableByRelations', '[]'::JSONB,`,
    `      ${catalogMetaPairsSql}`,
    `    );`,
    `  END IF;`,
    `  IF v_active_memberships > 1 THEN`,
    `    RETURN pg_catalog.jsonb_build_object(`,
    `      'allowed', FALSE, 'status', 403, 'denyReason', 'ambiguous_membership',`,
    `      'permission', requested_permission, 'domainType', COALESCE(requested_domain_type, ''), 'domainId', COALESCE(requested_domain_id, ''),`,
    `      'resourceExistsInTenant', FALSE, 'permissions', '[]'::JSONB, 'activeRoles', '[]'::JSONB,`,
    `      'matchedRelations', '[]'::JSONB, 'requiredRelations', '[]'::JSONB, 'requiredRoles', '[]'::JSONB, 'grantableByRoles', '[]'::JSONB, 'grantableByRelations', '[]'::JSONB,`,
    `      ${catalogMetaPairsSql}`,
    `    );`,
    `  END IF;`,
    `  IF v_active_memberships = 0 THEN`,
    `    RETURN pg_catalog.jsonb_build_object(`,
    `      'allowed', FALSE, 'status', 403,`,
    `      'denyReason', CASE WHEN v_has_inactive_principal THEN 'inactive_principal' WHEN v_has_inactive_membership THEN 'inactive_membership' ELSE 'revoked_membership' END,`,
    `      'permission', requested_permission, 'domainType', COALESCE(requested_domain_type, ''), 'domainId', COALESCE(requested_domain_id, ''),`,
    `      'resourceExistsInTenant', FALSE, 'permissions', '[]'::JSONB, 'activeRoles', '[]'::JSONB,`,
    `      'matchedRelations', '[]'::JSONB, 'requiredRelations', '[]'::JSONB, 'requiredRoles', '[]'::JSONB, 'grantableByRoles', '[]'::JSONB, 'grantableByRelations', '[]'::JSONB,`,
    `      ${catalogMetaPairsSql}`,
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
    `      'matchedRelations', '[]'::JSONB, 'requiredRelations', '[]'::JSONB, 'requiredRoles', '[]'::JSONB, 'grantableByRoles', '[]'::JSONB, 'grantableByRelations', '[]'::JSONB,`,
    `      ${catalogMetaPairsSql}`,
    `    );`,
    `  END IF;`,
    `  WITH resolvable_resources AS (`,
    `    ${resolvableDomainUnionSql}`,
    `  )`,
    `  SELECT TRUE, dr.effective_domain_type, dr.effective_domain_id, dr.is_inherited, dr.owner_membership_id, dr.owner_relation`,
    `  INTO v_resource_exists, v_eff_domain_type, v_eff_domain_id, v_is_inherited, v_owner_id, v_owner_rel`,
    `  FROM resolvable_resources AS dr`,
    `  WHERE dr.domain_type = requested_domain_type`,
    `    AND dr.domain_id = requested_domain_id`,
    `    AND dr.tenant_id = v_tenant_id`,
    `  LIMIT 1;`,
    `  IF NOT COALESCE(v_resource_exists, FALSE) THEN`,
    `    RETURN pg_catalog.jsonb_build_object(`,
    `      'allowed', FALSE, 'status', 404, 'denyReason', 'resource_not_found',`,
    `      'permission', requested_permission, 'domainType', COALESCE(requested_domain_type, ''), 'domainId', COALESCE(requested_domain_id, ''),`,
    `      'resourceExistsInTenant', FALSE, 'permissions', '[]'::JSONB, 'activeRoles', '[]'::JSONB,`,
    `      'matchedRelations', '[]'::JSONB, 'requiredRelations', '[]'::JSONB, 'requiredRoles', '[]'::JSONB, 'grantableByRoles', '[]'::JSONB, 'grantableByRelations', '[]'::JSONB,`,
    `      ${catalogMetaPairsSql}`,
    `    );`,
    `  END IF;`,
    `  IF v_is_inherited THEN`,
    `    v_extra := v_extra || pg_catalog.jsonb_build_object('inheritedFrom', pg_catalog.jsonb_build_object('domainType', v_eff_domain_type, 'domainId', v_eff_domain_id));`,
    `  END IF;`,
    `  SELECT COALESCE(pg_catalog.array_agg(DISTINCT epg.permission_name ORDER BY epg.permission_name), ARRAY[]::TEXT[])`,
    `  INTO v_effective_perms`,
    `  FROM ${schemaIdent}."effective_permission_grants" AS epg`,
    `  WHERE epg.principal_kind = v_kind`,
    `    AND epg.principal_issuer = v_issuer`,
    `    AND epg.principal_subject = v_subject`,
    `    AND epg.application_id = ${appLit}`,
    `    AND epg.domain_type = v_eff_domain_type`,
    `    AND epg.domain_id = v_eff_domain_id;`,
    `  SELECT COALESCE(pg_catalog.array_agg(DISTINCT rel_name ORDER BY rel_name), ARRAY[]::TEXT[])`,
    `  INTO v_matched_rels`,
    `  FROM (`,
    `    SELECT v_owner_rel AS rel_name WHERE v_owner_id IS NOT NULL AND v_owner_id = v_membership_id`,
    `    UNION ALL`,
    `    SELECT g."relation" AS rel_name`,
    `    FROM ${schemaIdent}."supacloud_resource_grants" AS g`,
    `    WHERE g."application_id" = ${appLit}`,
    `      AND g."tenant_id" = v_tenant_id`,
    `      AND g."domain_type" = v_eff_domain_type`,
    `      AND (g."domain_id" = '*' OR g."domain_id" = v_eff_domain_id)`,
    `      AND g."effect" = 'allow'`,
    `      AND g."revoked_at" IS NULL`,
    `      AND (g."expires_at" IS NULL OR g."expires_at" > CURRENT_TIMESTAMP)`,
    `      AND (`,
    `        g."subject_membership_id" = v_membership_id`,
    `        OR EXISTS (`,
    `          SELECT 1`,
    `          FROM ${schemaIdent}."supacloud_group_memberships" AS gm`,
    `          WHERE gm."application_id" = ${appLit}`,
    `            AND gm."tenant_id" = v_tenant_id`,
    `            AND gm."membership_id" = v_membership_id`,
    `            AND gm."status" = 'active'`,
    `            AND g."subject_membership_id" = ('group:' || gm."group_type" || ':' || gm."group_id")`,
    `        )`,
    `      )`,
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
    `  WHERE rel.domain_type = v_eff_domain_type`,
    `    AND rel.permission_name = requested_permission;`,
    `  WITH domain_grantable_relations(domain_type, relation_name) AS (${grantableRelCte.sql})`,
    `  SELECT COALESCE(pg_catalog.array_agg(DISTINCT dgr.relation_name ORDER BY dgr.relation_name), ARRAY[]::TEXT[])`,
    `  INTO v_grantable_rels`,
    `  FROM domain_grantable_relations AS dgr`,
    `  WHERE dgr.domain_type = v_eff_domain_type;`,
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
    `      'grantableByRoles', pg_catalog.to_jsonb(${grantableByArraySql}),`,
    `      'grantableByRelations', pg_catalog.to_jsonb(v_grantable_rels),`,
    `      ${catalogMetaPairsSql}`,
    `    ) || v_extra;`,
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
    `      AND g."domain_type" = v_eff_domain_type`,
    `      AND (g."domain_id" = '*' OR g."domain_id" = v_eff_domain_id)`,
    `      AND g."effect" = 'deny'`,
    `      AND g."revoked_at" IS NULL`,
    `      AND (g."expires_at" IS NULL OR g."expires_at" > CURRENT_TIMESTAMP)`,
    `      AND (`,
    `        g."subject_membership_id" = v_membership_id`,
    `        OR EXISTS (`,
    `          SELECT 1`,
    `          FROM ${schemaIdent}."supacloud_group_memberships" AS gm`,
    `          WHERE gm."application_id" = ${appLit}`,
    `            AND gm."tenant_id" = v_tenant_id`,
    `            AND gm."membership_id" = v_membership_id`,
    `            AND gm."status" = 'active'`,
    `            AND g."subject_membership_id" = ('group:' || gm."group_type" || ':' || gm."group_id")`,
    `        )`,
    `      )`,
    `      AND ((g."permission_override" <> '*' AND g."permission_override" = requested_permission)`,
    `           OR (g."permission_override" = '*' AND rel_perm.permission_name = requested_permission))`,
    `  ) INTO v_explicitly_denied;`,
    `  IF NOT v_explicitly_denied AND v_role_capable THEN`,
    `    WITH relation_permission_catalog(domain_type, relation_name, permission_name) AS (${relationPermCte.sql})`,
    `    SELECT pg_catalog.max(g."expires_at")`,
    `    INTO v_expired_at`,
    `    FROM ${schemaIdent}."supacloud_resource_grants" AS g`,
    `    LEFT JOIN relation_permission_catalog AS rel_perm`,
    `      ON g."permission_override" = '*'`,
    `     AND rel_perm.relation_name = g."relation"`,
    `     AND rel_perm.domain_type = g."domain_type"`,
    `    WHERE g."application_id" = ${appLit}`,
    `      AND ((g."permission_override" <> '*' AND g."permission_override" = requested_permission) OR (g."permission_override" = '*' AND rel_perm.permission_name = requested_permission))`,
    `      AND g."tenant_id" = v_tenant_id`,
    `      AND g."domain_type" = v_eff_domain_type`,
    `      AND (g."domain_id" = '*' OR g."domain_id" = v_eff_domain_id)`,
    `      AND g."effect" = 'allow'`,
    `      AND g."revoked_at" IS NULL`,
    `      AND g."expires_at" IS NOT NULL`,
    `      AND g."expires_at" <= CURRENT_TIMESTAMP`,
    `      AND (`,
    `        g."subject_membership_id" = v_membership_id`,
    `        OR EXISTS (`,
    `          SELECT 1`,
    `          FROM ${schemaIdent}."supacloud_group_memberships" AS gm`,
    `          WHERE gm."application_id" = ${appLit}`,
    `            AND gm."tenant_id" = v_tenant_id`,
    `            AND gm."membership_id" = v_membership_id`,
    `            AND gm."status" = 'active'`,
    `            AND g."subject_membership_id" = ('group:' || gm."group_type" || ':' || gm."group_id")`,
    `        )`,
    `      );`,
    `    IF v_expired_at IS NOT NULL THEN`,
    `      v_extra := v_extra || pg_catalog.jsonb_build_object('expiredGrantAt', v_expired_at);`,
    `    END IF;`,
    `  END IF;`,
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
    `    'grantableByRoles', pg_catalog.to_jsonb(${grantableByArraySql}),`,
    `    'grantableByRelations', pg_catalog.to_jsonb(v_grantable_rels),`,
    `    ${catalogMetaPairsSql}`,
    `  ) || v_extra;`,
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
    `  v_target_domain_type TEXT;`,
    `  v_target_domain_id TEXT;`,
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
    `  v_target_domain_type := COALESCE(v_explain #>> '{inheritedFrom,domainType}', p_domain_type);`,
    `  v_target_domain_id := COALESCE(v_explain #>> '{inheritedFrom,domainId}', p_domain_id);`,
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
    `    AND r."domain_type" = v_target_domain_type`,
    `    AND r."domain_id" = v_target_domain_id`,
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
    `      v_tenant_id, ${appLit}, v_target_domain_type, v_target_domain_id,`,
    `      v_membership_id, p_permission, v_rel,`,
    `      NULLIF(pg_catalog.btrim(p_reason), ''), v_deny_reason, NULLIF(pg_catalog.btrim(p_trace_id), ''), 'pending'`,
    `    ) RETURNING "id" INTO v_req_id;`,
    `  END IF;`,
    `  RETURN pg_catalog.jsonb_build_object('ok', TRUE, 'status', 'pending', 'requestId', v_req_id, 'requestedRelation', v_rel, 'targetDomainType', v_target_domain_type, 'targetDomainId', v_target_domain_id);`,
    `END;`,
    `$fn$;`,
  ].join("\n");

  const decideAccessFnStmt = [
    `CREATE OR REPLACE FUNCTION ${schemaIdent}."supacloud_decide_resource_access"(`,
    `  p_request_id BIGINT,`,
    `  p_decision TEXT,`,
    `  p_comment TEXT DEFAULT NULL,`,
    `  p_expires_at TIMESTAMPTZ DEFAULT NULL`,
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
    `  v_grantable_rels TEXT[] := ARRAY[]::TEXT[];`,
    `  v_has_rel_authority BOOLEAN := FALSE;`,
    `  v_req RECORD;`,
    `BEGIN`,
    `  IF p_decision NOT IN ('approved', 'rejected') THEN`,
    `    RAISE EXCEPTION 'Invalid access request decision: %', p_decision USING ERRCODE = '22023';`,
    `  END IF;`,
    `  IF p_expires_at IS NOT NULL AND p_expires_at <= CURRENT_TIMESTAMP THEN`,
    `    RAISE EXCEPTION 'Access grant expiration timestamp must be in the future' USING ERRCODE = '22023';`,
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
    `  IF v_actor_id IS NULL THEN`,
    `    RAISE EXCEPTION 'Actor is not authorized to decide resource access requests' USING ERRCODE = '42501';`,
    `  END IF;`,
    `  SELECT * INTO v_req`,
    `  FROM ${schemaIdent}."supacloud_access_requests" AS r`,
    `  WHERE r."id" = p_request_id AND r."application_id" = ${appLit} AND r."tenant_id" = v_actor_tenant`,
    `  FOR UPDATE;`,
    `  IF NOT FOUND THEN`,
    `    RAISE EXCEPTION 'Access request not found' USING ERRCODE = 'P0002';`,
    `  END IF;`,
    `  WITH domain_grantable_relations(domain_type, relation_name) AS (${grantableRelCte.sql})`,
    `  SELECT COALESCE(pg_catalog.array_agg(DISTINCT dgr.relation_name), ARRAY[]::TEXT[])`,
    `  INTO v_grantable_rels`,
    `  FROM domain_grantable_relations AS dgr`,
    `  WHERE dgr.domain_type = v_req."domain_type";`,
    `  IF pg_catalog.cardinality(v_grantable_rels) > 0 THEN`,
    `    WITH domain_resources AS (`,
    `      ${domainUnionSql}`,
    `    )`,
    `    SELECT EXISTS (`,
    `      SELECT 1`,
    `      FROM domain_resources AS dr`,
    `      WHERE dr.domain_type = v_req."domain_type"`,
    `        AND dr.domain_id = v_req."domain_id"`,
    `        AND dr.tenant_id = v_actor_tenant`,
    `        AND dr.owner_membership_id = v_actor_id`,
    `        AND dr.owner_relation = ANY(v_grantable_rels)`,
    `      UNION ALL`,
    `      SELECT 1`,
    `      FROM ${schemaIdent}."supacloud_resource_grants" AS g`,
    `      WHERE g."application_id" = ${appLit}`,
    `        AND g."tenant_id" = v_actor_tenant`,
    `        AND g."domain_type" = v_req."domain_type"`,
    `        AND (g."domain_id" = '*' OR g."domain_id" = v_req."domain_id")`,
    `        AND g."relation" = ANY(v_grantable_rels)`,
    `        AND g."effect" = 'allow'`,
    `        AND g."revoked_at" IS NULL`,
    `        AND (g."expires_at" IS NULL OR g."expires_at" > CURRENT_TIMESTAMP)`,
    `        AND (`,
    `          g."subject_membership_id" = v_actor_id`,
    `          OR EXISTS (`,
    `            SELECT 1`,
    `            FROM ${schemaIdent}."supacloud_group_memberships" AS gm`,
    `            WHERE gm."application_id" = ${appLit}`,
    `              AND gm."tenant_id" = v_actor_tenant`,
    `              AND gm."membership_id" = v_actor_id`,
    `              AND gm."status" = 'active'`,
    `              AND g."subject_membership_id" = ('group:' || gm."group_type" || ':' || gm."group_id")`,
    `          )`,
    `        )`,
    `    ) INTO v_has_rel_authority;`,
    `  END IF;`,
    `  IF NOT (v_actor_roles && v_grantable) AND NOT COALESCE(v_has_rel_authority, FALSE) THEN`,
    `    RAISE EXCEPTION 'Actor is not authorized to decide resource access requests' USING ERRCODE = '42501';`,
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
    `      "granted_by", "source_ref", "expires_at"`,
    `    ) VALUES (`,
    `      v_req."tenant_id", ${appLit}, v_req."domain_type", v_req."domain_id",`,
    `      v_req."requester_membership_id", v_req."requested_relation", 'allow', '*',`,
    `      v_actor_id, 'access_request:' || p_request_id::TEXT, p_expires_at`,
    `    )`,
    `    ON CONFLICT ("application_id", "domain_type", "domain_id", "subject_membership_id", "relation", "effect", "permission_override")`,
    `    DO UPDATE SET "revoked_at" = NULL, "granted_by" = EXCLUDED."granted_by", "source_ref" = EXCLUDED."source_ref", "expires_at" = EXCLUDED."expires_at";`,
    `  END IF;`,
    `  RETURN pg_catalog.jsonb_build_object('ok', TRUE, 'status', p_decision, 'requestId', p_request_id, 'expiresAt', p_expires_at);`,
    `END;`,
    `$fn$;`,
  ].join("\n");

  const grantAccessFnStmt = [
    `CREATE OR REPLACE FUNCTION ${schemaIdent}."supacloud_grant_resource_access"(`,
    `  p_domain_type TEXT,`,
    `  p_domain_id TEXT,`,
    `  p_subject_membership_id TEXT,`,
    `  p_relation TEXT,`,
    `  p_effect TEXT DEFAULT 'allow',`,
    `  p_permission_override TEXT DEFAULT '*',`,
    `  p_expires_at TIMESTAMPTZ DEFAULT NULL,`,
    `  p_reason TEXT DEFAULT NULL`,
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
    `  v_is_admin BOOLEAN := FALSE;`,
    `  v_grantable_rels TEXT[] := ARRAY[]::TEXT[];`,
    `  v_has_rel_authority BOOLEAN := FALSE;`,
    `  v_eff_domain_type TEXT;`,
    `  v_eff_domain_id TEXT;`,
    `  v_subject_clean TEXT;`,
    `  v_grant_id BIGINT;`,
    `BEGIN`,
    `  IF p_effect NOT IN ('allow', 'deny') THEN`,
    `    RAISE EXCEPTION 'Invalid grant effect: %', p_effect USING ERRCODE = '22023';`,
    `  END IF;`,
    `  IF p_expires_at IS NOT NULL AND p_expires_at <= CURRENT_TIMESTAMP THEN`,
    `    RAISE EXCEPTION 'Access grant expiration timestamp must be in the future' USING ERRCODE = '22023';`,
    `  END IF;`,
    `  v_subject_clean := NULLIF(pg_catalog.btrim(p_subject_membership_id), '');`,
    `  IF v_subject_clean IS NULL OR NULLIF(pg_catalog.btrim(p_relation), '') IS NULL THEN`,
    `    RAISE EXCEPTION 'Grant subject and relation are required' USING ERRCODE = '22023';`,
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
    `  IF v_actor_id IS NULL THEN`,
    `    RAISE EXCEPTION 'Actor is not authorized to grant resource access' USING ERRCODE = '42501';`,
    `  END IF;`,
    `  v_is_admin := (v_actor_roles && v_grantable);`,
    `  IF p_domain_id = '*' THEN`,
    `    IF NOT v_is_admin THEN`,
    `      RAISE EXCEPTION 'Wildcard domain grants require tenant grantable role authority' USING ERRCODE = '42501';`,
    `    END IF;`,
    `    v_eff_domain_type := p_domain_type;`,
    `    v_eff_domain_id := '*';`,
    `  ELSE`,
    `    WITH resolvable_resources AS (`,
    `      ${resolvableDomainUnionSql}`,
    `    )`,
    `    SELECT dr.effective_domain_type, dr.effective_domain_id`,
    `    INTO v_eff_domain_type, v_eff_domain_id`,
    `    FROM resolvable_resources AS dr`,
    `    WHERE dr.domain_type = p_domain_type AND dr.domain_id = p_domain_id AND dr.tenant_id = v_actor_tenant`,
    `    LIMIT 1;`,
    `    IF v_eff_domain_type IS NULL THEN`,
    `      RAISE EXCEPTION 'Target resource not found in tenant' USING ERRCODE = 'P0002';`,
    `    END IF;`,
    `  END IF;`,
    `  IF NOT v_is_admin THEN`,
    `    IF p_effect <> 'allow' OR COALESCE(p_permission_override, '*') <> '*' OR v_subject_clean = v_actor_id THEN`,
    `      RAISE EXCEPTION 'Delegated resource approvers cannot issue deny overrides, permission overrides, or self-grants' USING ERRCODE = '42501';`,
    `    END IF;`,
    `    WITH domain_grantable_relations(domain_type, relation_name) AS (${grantableRelCte.sql})`,
    `    SELECT COALESCE(pg_catalog.array_agg(DISTINCT dgr.relation_name), ARRAY[]::TEXT[])`,
    `    INTO v_grantable_rels`,
    `    FROM domain_grantable_relations AS dgr`,
    `    WHERE dgr.domain_type = v_eff_domain_type;`,
    `    IF pg_catalog.cardinality(v_grantable_rels) > 0 THEN`,
    `      WITH domain_resources AS (`,
    `        ${domainUnionSql}`,
    `      )`,
    `      SELECT EXISTS (`,
    `        SELECT 1 FROM domain_resources AS dr`,
    `        WHERE dr.domain_type = v_eff_domain_type AND dr.domain_id = v_eff_domain_id AND dr.tenant_id = v_actor_tenant AND dr.owner_membership_id = v_actor_id AND dr.owner_relation = ANY(v_grantable_rels)`,
    `        UNION ALL`,
    `        SELECT 1 FROM ${schemaIdent}."supacloud_resource_grants" AS g`,
    `        WHERE g."application_id" = ${appLit} AND g."tenant_id" = v_actor_tenant AND g."domain_type" = v_eff_domain_type AND (g."domain_id" = '*' OR g."domain_id" = v_eff_domain_id) AND g."relation" = ANY(v_grantable_rels) AND g."effect" = 'allow' AND g."revoked_at" IS NULL AND (g."expires_at" IS NULL OR g."expires_at" > CURRENT_TIMESTAMP) AND (g."subject_membership_id" = v_actor_id OR EXISTS (SELECT 1 FROM ${schemaIdent}."supacloud_group_memberships" AS gm WHERE gm."application_id" = ${appLit} AND gm."tenant_id" = v_actor_tenant AND gm."membership_id" = v_actor_id AND gm."status" = 'active' AND g."subject_membership_id" = ('group:' || gm."group_type" || ':' || gm."group_id")))`,
    `      ) INTO v_has_rel_authority;`,
    `    END IF;`,
    `    IF NOT COALESCE(v_has_rel_authority, FALSE) THEN`,
    `      RAISE EXCEPTION 'Actor is not authorized to grant resource access' USING ERRCODE = '42501';`,
    `    END IF;`,
    `  END IF;`,
    `  IF v_subject_clean NOT LIKE 'group:%:%' THEN`,
    `    IF NOT EXISTS (SELECT 1 FROM ${schemaIdent}."supacloud_memberships" AS sm WHERE sm."id" = v_subject_clean AND sm."application_id" = ${appLit} AND sm."tenant_id" = v_actor_tenant) THEN`,
    `      RAISE EXCEPTION 'Target subject membership not found in tenant' USING ERRCODE = 'P0002';`,
    `    END IF;`,
    `  END IF;`,
    `  INSERT INTO ${schemaIdent}."supacloud_resource_grants" (`,
    `    "tenant_id", "application_id", "domain_type", "domain_id",`,
    `    "subject_membership_id", "relation", "effect", "permission_override",`,
    `    "granted_by", "source_ref", "expires_at"`,
    `  ) VALUES (`,
    `    v_actor_tenant, ${appLit}, v_eff_domain_type, v_eff_domain_id,`,
    `    v_subject_clean, pg_catalog.btrim(p_relation), p_effect, COALESCE(NULLIF(pg_catalog.btrim(p_permission_override), ''), '*'),`,
    `    v_actor_id, COALESCE('direct_grant:' || NULLIF(pg_catalog.btrim(p_reason), ''), 'direct_grant:' || v_actor_id), p_expires_at`,
    `  )`,
    `  ON CONFLICT ("application_id", "domain_type", "domain_id", "subject_membership_id", "relation", "effect", "permission_override")`,
    `  DO UPDATE SET "revoked_at" = NULL, "granted_by" = EXCLUDED."granted_by", "source_ref" = EXCLUDED."source_ref", "expires_at" = EXCLUDED."expires_at"`,
    `  RETURNING "id" INTO v_grant_id;`,
    `  RETURN pg_catalog.jsonb_build_object('ok', TRUE, 'grantId', v_grant_id, 'domainType', v_eff_domain_type, 'domainId', v_eff_domain_id, 'subjectMembershipId', v_subject_clean, 'relation', pg_catalog.btrim(p_relation), 'effect', p_effect, 'expiresAt', p_expires_at);`,
    `END;`,
    `$fn$;`,
  ].join("\n");

  const revokeAccessFnStmt = [
    `CREATE OR REPLACE FUNCTION ${schemaIdent}."supacloud_revoke_resource_access"(`,
    `  p_domain_type TEXT,`,
    `  p_domain_id TEXT,`,
    `  p_subject_membership_id TEXT,`,
    `  p_relation TEXT DEFAULT NULL,`,
    `  p_effect TEXT DEFAULT 'allow'`,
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
    `  v_is_admin BOOLEAN := FALSE;`,
    `  v_grantable_rels TEXT[] := ARRAY[]::TEXT[];`,
    `  v_has_rel_authority BOOLEAN := FALSE;`,
    `  v_eff_domain_type TEXT;`,
    `  v_eff_domain_id TEXT;`,
    `  v_revoked_count INTEGER := 0;`,
    `BEGIN`,
    `  IF p_effect NOT IN ('allow', 'deny') THEN`,
    `    RAISE EXCEPTION 'Invalid grant effect: %', p_effect USING ERRCODE = '22023';`,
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
    `  IF v_actor_id IS NULL THEN`,
    `    RAISE EXCEPTION 'Actor is not authorized to revoke resource access' USING ERRCODE = '42501';`,
    `  END IF;`,
    `  v_is_admin := (v_actor_roles && v_grantable);`,
    `  IF p_domain_id = '*' THEN`,
    `    IF NOT v_is_admin THEN`,
    `      RAISE EXCEPTION 'Wildcard domain revocations require tenant grantable role authority' USING ERRCODE = '42501';`,
    `    END IF;`,
    `    v_eff_domain_type := p_domain_type;`,
    `    v_eff_domain_id := '*';`,
    `  ELSE`,
    `    WITH resolvable_resources AS (`,
    `      ${resolvableDomainUnionSql}`,
    `    )`,
    `    SELECT dr.effective_domain_type, dr.effective_domain_id`,
    `    INTO v_eff_domain_type, v_eff_domain_id`,
    `    FROM resolvable_resources AS dr`,
    `    WHERE dr.domain_type = p_domain_type AND dr.domain_id = p_domain_id AND dr.tenant_id = v_actor_tenant`,
    `    LIMIT 1;`,
    `    IF v_eff_domain_type IS NULL THEN`,
    `      RAISE EXCEPTION 'Target resource not found in tenant' USING ERRCODE = 'P0002';`,
    `    END IF;`,
    `  END IF;`,
    `  IF NOT v_is_admin THEN`,
    `    IF p_effect <> 'allow' THEN`,
    `      RAISE EXCEPTION 'Delegated resource approvers cannot revoke deny rules' USING ERRCODE = '42501';`,
    `    END IF;`,
    `    WITH domain_grantable_relations(domain_type, relation_name) AS (${grantableRelCte.sql})`,
    `    SELECT COALESCE(pg_catalog.array_agg(DISTINCT dgr.relation_name), ARRAY[]::TEXT[])`,
    `    INTO v_grantable_rels`,
    `    FROM domain_grantable_relations AS dgr`,
    `    WHERE dgr.domain_type = v_eff_domain_type;`,
    `    IF pg_catalog.cardinality(v_grantable_rels) > 0 THEN`,
    `      WITH domain_resources AS (`,
    `        ${domainUnionSql}`,
    `      )`,
    `      SELECT EXISTS (`,
    `        SELECT 1 FROM domain_resources AS dr`,
    `        WHERE dr.domain_type = v_eff_domain_type AND dr.domain_id = v_eff_domain_id AND dr.tenant_id = v_actor_tenant AND dr.owner_membership_id = v_actor_id AND dr.owner_relation = ANY(v_grantable_rels)`,
    `        UNION ALL`,
    `        SELECT 1 FROM ${schemaIdent}."supacloud_resource_grants" AS g`,
    `        WHERE g."application_id" = ${appLit} AND g."tenant_id" = v_actor_tenant AND g."domain_type" = v_eff_domain_type AND (g."domain_id" = '*' OR g."domain_id" = v_eff_domain_id) AND g."relation" = ANY(v_grantable_rels) AND g."effect" = 'allow' AND g."revoked_at" IS NULL AND (g."expires_at" IS NULL OR g."expires_at" > CURRENT_TIMESTAMP) AND (g."subject_membership_id" = v_actor_id OR EXISTS (SELECT 1 FROM ${schemaIdent}."supacloud_group_memberships" AS gm WHERE gm."application_id" = ${appLit} AND gm."tenant_id" = v_actor_tenant AND gm."membership_id" = v_actor_id AND gm."status" = 'active' AND g."subject_membership_id" = ('group:' || gm."group_type" || ':' || gm."group_id")))`,
    `      ) INTO v_has_rel_authority;`,
    `    END IF;`,
    `    IF NOT COALESCE(v_has_rel_authority, FALSE) THEN`,
    `      RAISE EXCEPTION 'Actor is not authorized to revoke resource access' USING ERRCODE = '42501';`,
    `    END IF;`,
    `  END IF;`,
    `  UPDATE ${schemaIdent}."supacloud_resource_grants"`,
    `  SET "revoked_at" = CURRENT_TIMESTAMP`,
    `  WHERE "application_id" = ${appLit}`,
    `    AND "tenant_id" = v_actor_tenant`,
    `    AND "domain_type" = v_eff_domain_type`,
    `    AND "domain_id" = v_eff_domain_id`,
    `    AND "subject_membership_id" = pg_catalog.btrim(p_subject_membership_id)`,
    `    AND "effect" = p_effect`,
    `    AND (p_relation IS NULL OR "relation" = pg_catalog.btrim(p_relation))`,
    `    AND "revoked_at" IS NULL;`,
    `  GET DIAGNOSTICS v_revoked_count = ROW_COUNT;`,
    `  RETURN pg_catalog.jsonb_build_object('ok', TRUE, 'revokedCount', v_revoked_count, 'domainType', v_eff_domain_type, 'domainId', v_eff_domain_id);`,
    `END;`,
    `$fn$;`,
  ].join("\n");

  const batchCheckFnStmt = [
    `CREATE OR REPLACE FUNCTION ${schemaIdent}."supacloud_batch_check_access"(`,
    `  p_domain_type TEXT,`,
    `  p_domain_ids TEXT[],`,
    `  p_permissions TEXT[] DEFAULT NULL`,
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
    `  v_active_count INTEGER := 0;`,
    `  v_tenant_id TEXT;`,
    `  v_results JSONB := '{}'::JSONB;`,
    `BEGIN`,
    `  v_claims := (SELECT "auth"."jwt"());`,
    `  IF v_claims IS NULL OR pg_catalog.jsonb_typeof(v_claims) <> 'object' THEN`,
    `    RETURN pg_catalog.jsonb_build_object('ok', FALSE, 'status', 401, 'denyReason', 'unauthenticated', 'domainType', COALESCE(p_domain_type, ''), 'results', '{}'::JSONB, ${catalogMetaPairsSql});`,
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
    `  IF v_kind NOT IN ('user', 'service') OR v_issuer IS NULL OR v_subject IS NULL THEN`,
    `    RETURN pg_catalog.jsonb_build_object('ok', FALSE, 'status', 401, 'denyReason', 'unauthenticated', 'domainType', COALESCE(p_domain_type, ''), 'results', '{}'::JSONB, ${catalogMetaPairsSql});`,
    `  END IF;`,
    `  IF NOT COALESCE(v_app_valid, FALSE) THEN`,
    `    RETURN pg_catalog.jsonb_build_object('ok', FALSE, 'status', 403, 'denyReason', 'cross_application', 'domainType', COALESCE(p_domain_type, ''), 'results', '{}'::JSONB, ${catalogMetaPairsSql});`,
    `  END IF;`,
    `  SELECT pg_catalog.count(*)::INTEGER, pg_catalog.min(m."tenant_id")`,
    `  INTO v_active_count, v_tenant_id`,
    `  FROM ${schemaIdent}."supacloud_memberships" AS m`,
    `  WHERE m."application_id" = ${appLit} AND m."principal_kind" = v_kind AND m."principal_issuer" = v_issuer AND m."principal_subject" = v_subject AND m."principal_active" = TRUE AND m."status" = 'active' AND pg_catalog.cardinality(m."roles") > 0;`,
    `  IF v_active_count <> 1 THEN`,
    `    RETURN pg_catalog.jsonb_build_object('ok', FALSE, 'status', 403, 'denyReason', CASE WHEN v_active_count > 1 THEN 'ambiguous_membership' ELSE 'no_membership' END, 'domainType', COALESCE(p_domain_type, ''), 'results', '{}'::JSONB, ${catalogMetaPairsSql});`,
    `  END IF;`,
    `  IF p_domain_ids IS NULL OR pg_catalog.cardinality(p_domain_ids) = 0 THEN`,
    `    RETURN pg_catalog.jsonb_build_object('ok', TRUE, 'status', 200, 'domainType', COALESCE(p_domain_type, ''), 'results', '{}'::JSONB, ${catalogMetaPairsSql});`,
    `  END IF;`,
    `  WITH requested_ids AS (`,
    `    SELECT DISTINCT req_id FROM pg_catalog.unnest(p_domain_ids) AS req_id WHERE req_id IS NOT NULL AND pg_catalog.btrim(req_id) <> ''`,
    `  ),`,
    `  resolvable_resources AS (`,
    `    ${resolvableDomainUnionSql}`,
    `  ),`,
    `  tenant_targets AS (`,
    `    SELECT r.req_id AS domain_id, dr.effective_domain_type, dr.effective_domain_id`,
    `    FROM requested_ids AS r`,
    `    INNER JOIN resolvable_resources AS dr`,
    `      ON dr.domain_type = p_domain_type AND dr.domain_id = r.req_id AND dr.tenant_id = v_tenant_id`,
    `  ),`,
    `  per_target AS (`,
    `    SELECT`,
    `      tt.domain_id,`,
    `      COALESCE(`,
    `        pg_catalog.array_agg(DISTINCT epg.permission_name ORDER BY epg.permission_name) FILTER (WHERE epg.permission_name IS NOT NULL),`,
    `        ARRAY[]::TEXT[]`,
    `      ) AS permissions`,
    `    FROM tenant_targets AS tt`,
    `    LEFT JOIN ${schemaIdent}."effective_permission_grants" AS epg`,
    `      ON epg.principal_kind = v_kind`,
    `     AND epg.principal_issuer = v_issuer`,
    `     AND epg.principal_subject = v_subject`,
    `     AND epg.application_id = ${appLit}`,
    `     AND epg.domain_type = tt.effective_domain_type`,
    `     AND epg.domain_id = tt.effective_domain_id`,
    `     AND (p_permissions IS NULL OR pg_catalog.cardinality(p_permissions) = 0 OR epg.permission_name = ANY(p_permissions))`,
    `    GROUP BY tt.domain_id`,
    `  )`,
    `  SELECT COALESCE(pg_catalog.jsonb_object_agg(pt.domain_id, pg_catalog.to_jsonb(pt.permissions)), '{}'::JSONB)`,
    `  INTO v_results`,
    `  FROM per_target AS pt;`,
    `  RETURN pg_catalog.jsonb_build_object('ok', TRUE, 'status', 200, 'domainType', p_domain_type, 'results', v_results, ${catalogMetaPairsSql});`,
    `END;`,
    `$fn$;`,
  ].join("\n");

  const listSubjectsFnStmt = [
    `CREATE OR REPLACE FUNCTION ${schemaIdent}."supacloud_list_resource_subjects"(`,
    `  p_domain_type TEXT,`,
    `  p_domain_id TEXT,`,
    `  p_permission TEXT DEFAULT NULL`,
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
    `  v_actor_id TEXT;`,
    `  v_actor_tenant TEXT;`,
    `  v_actor_roles TEXT[] := ARRAY[]::TEXT[];`,
    `  v_grantable TEXT[] := ${grantableByArraySql};`,
    `  v_grantable_rels TEXT[] := ARRAY[]::TEXT[];`,
    `  v_has_rel_authority BOOLEAN := FALSE;`,
    `  v_eff_domain_type TEXT;`,
    `  v_eff_domain_id TEXT;`,
    `  v_is_inherited BOOLEAN := FALSE;`,
    `  v_owner_id TEXT;`,
    `  v_owner_rel TEXT;`,
    `  v_subjects JSONB := '[]'::JSONB;`,
    `  v_denies JSONB := '[]'::JSONB;`,
    `BEGIN`,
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
    `  IF v_actor_id IS NULL THEN`,
    `    RAISE EXCEPTION 'Actor is not authorized to inspect resource subjects' USING ERRCODE = '42501';`,
    `  END IF;`,
    `  WITH resolvable_resources AS (`,
    `    ${resolvableDomainUnionSql}`,
    `  )`,
    `  SELECT dr.effective_domain_type, dr.effective_domain_id, dr.is_inherited, dr.owner_membership_id, dr.owner_relation`,
    `  INTO v_eff_domain_type, v_eff_domain_id, v_is_inherited, v_owner_id, v_owner_rel`,
    `  FROM resolvable_resources AS dr`,
    `  WHERE dr.domain_type = p_domain_type AND dr.domain_id = p_domain_id AND dr.tenant_id = v_actor_tenant`,
    `  LIMIT 1;`,
    `  IF v_eff_domain_type IS NULL THEN`,
    `    RAISE EXCEPTION 'Target resource not found in tenant' USING ERRCODE = 'P0002';`,
    `  END IF;`,
    `  WITH domain_grantable_relations(domain_type, relation_name) AS (${grantableRelCte.sql})`,
    `  SELECT COALESCE(pg_catalog.array_agg(DISTINCT dgr.relation_name), ARRAY[]::TEXT[])`,
    `  INTO v_grantable_rels`,
    `  FROM domain_grantable_relations AS dgr`,
    `  WHERE dgr.domain_type = v_eff_domain_type;`,
    `  IF pg_catalog.cardinality(v_grantable_rels) > 0 THEN`,
    `    SELECT (`,
    `      (v_owner_id = v_actor_id AND v_owner_rel = ANY(v_grantable_rels))`,
    `      OR EXISTS (`,
    `        SELECT 1 FROM ${schemaIdent}."supacloud_resource_grants" AS g`,
    `        WHERE g."application_id" = ${appLit} AND g."tenant_id" = v_actor_tenant AND g."domain_type" = v_eff_domain_type AND (g."domain_id" = '*' OR g."domain_id" = v_eff_domain_id) AND g."relation" = ANY(v_grantable_rels) AND g."effect" = 'allow' AND g."revoked_at" IS NULL AND (g."expires_at" IS NULL OR g."expires_at" > CURRENT_TIMESTAMP) AND (g."subject_membership_id" = v_actor_id OR EXISTS (SELECT 1 FROM ${schemaIdent}."supacloud_group_memberships" AS gm WHERE gm."application_id" = ${appLit} AND gm."tenant_id" = v_actor_tenant AND gm."membership_id" = v_actor_id AND gm."status" = 'active' AND g."subject_membership_id" = ('group:' || gm."group_type" || ':' || gm."group_id")))`,
    `      )`,
    `    ) INTO v_has_rel_authority;`,
    `  END IF;`,
    `  IF NOT (v_actor_roles && v_grantable) AND NOT COALESCE(v_has_rel_authority, FALSE) THEN`,
    `    RAISE EXCEPTION 'Actor is not authorized to inspect resource subjects' USING ERRCODE = '42501';`,
    `  END IF;`,
    `  WITH duty_scope_catalog(role_name, domain_type, permission_name) AS (${dutyScopeCte.sql}),`,
    `  subject_sources AS (`,
    `    SELECT v_owner_id AS membership_id, v_owner_rel AS relation_name, 'owner'::TEXT AS grant_source, NULL::TIMESTAMPTZ AS expires_at`,
    `    WHERE v_owner_id IS NOT NULL`,
    `    UNION ALL`,
    `    SELECT g."subject_membership_id" AS membership_id, g."relation" AS relation_name, 'direct_grant'::TEXT AS grant_source, g."expires_at"`,
    `    FROM ${schemaIdent}."supacloud_resource_grants" AS g`,
    `    WHERE g."application_id" = ${appLit} AND g."tenant_id" = v_actor_tenant AND g."domain_type" = v_eff_domain_type AND (g."domain_id" = '*' OR g."domain_id" = v_eff_domain_id) AND g."effect" = 'allow' AND g."revoked_at" IS NULL AND (g."expires_at" IS NULL OR g."expires_at" > CURRENT_TIMESTAMP) AND g."subject_membership_id" NOT LIKE 'group:%'`,
    `    UNION ALL`,
    `    SELECT gm."membership_id" AS membership_id, g."relation" AS relation_name, g."subject_membership_id" AS grant_source, g."expires_at"`,
    `    FROM ${schemaIdent}."supacloud_resource_grants" AS g`,
    `    INNER JOIN ${schemaIdent}."supacloud_group_memberships" AS gm`,
    `      ON gm."application_id" = ${appLit} AND gm."tenant_id" = g."tenant_id" AND gm."status" = 'active' AND g."subject_membership_id" = ('group:' || gm."group_type" || ':' || gm."group_id")`,
    `    WHERE g."application_id" = ${appLit} AND g."tenant_id" = v_actor_tenant AND g."domain_type" = v_eff_domain_type AND (g."domain_id" = '*' OR g."domain_id" = v_eff_domain_id) AND g."effect" = 'allow' AND g."revoked_at" IS NULL AND (g."expires_at" IS NULL OR g."expires_at" > CURRENT_TIMESTAMP)`,
    `    UNION ALL`,
    `    SELECT m."id" AS membership_id, 'duty_scope'::TEXT AS relation_name, ('role:' || dsc.role_name)::TEXT AS grant_source, NULL::TIMESTAMPTZ AS expires_at`,
    `    FROM ${schemaIdent}."supacloud_memberships" AS m`,
    `    INNER JOIN duty_scope_catalog AS dsc ON dsc.domain_type = v_eff_domain_type AND dsc.role_name = ANY(m."roles")`,
    `    WHERE m."application_id" = ${appLit} AND m."tenant_id" = v_actor_tenant AND m."principal_active" = TRUE AND m."status" = 'active'`,
    `  ),`,
    `  effective_by_member AS (`,
    `    SELECT`,
    `      m."id" AS membership_id,`,
    `      m."principal_kind",`,
    `      m."principal_subject",`,
    `      m."roles",`,
    `      COALESCE(pg_catalog.array_agg(DISTINCT epg.permission_name ORDER BY epg.permission_name), ARRAY[]::TEXT[]) AS permissions`,
    `    FROM ${schemaIdent}."supacloud_memberships" AS m`,
    `    INNER JOIN ${schemaIdent}."effective_permission_grants" AS epg`,
    `      ON epg.application_id = ${appLit} AND epg.principal_kind = m."principal_kind" AND epg.principal_issuer = m."principal_issuer" AND epg.principal_subject = m."principal_subject" AND epg.domain_type = v_eff_domain_type AND epg.domain_id = v_eff_domain_id`,
    `    WHERE m."application_id" = ${appLit} AND m."tenant_id" = v_actor_tenant AND m."principal_active" = TRUE AND m."status" = 'active'`,
    `      AND (p_permission IS NULL OR pg_catalog.btrim(p_permission) = '' OR epg.permission_name = p_permission)`,
    `    GROUP BY m."id", m."principal_kind", m."principal_subject", m."roles"`,
    `  ),`,
    `  source_agg AS (`,
    `    SELECT`,
    `      ss.membership_id,`,
    `      COALESCE(pg_catalog.array_agg(DISTINCT ss.relation_name ORDER BY ss.relation_name), ARRAY[]::TEXT[]) AS relations,`,
    `      COALESCE(pg_catalog.array_agg(DISTINCT ss.grant_source ORDER BY ss.grant_source), ARRAY[]::TEXT[]) AS sources,`,
    `      CASE WHEN pg_catalog.bool_or(ss.expires_at IS NULL) THEN NULL ELSE pg_catalog.max(ss.expires_at) END AS expires_at`,
    `    FROM subject_sources AS ss`,
    `    GROUP BY ss.membership_id`,
    `  )`,
    `  SELECT COALESCE(`,
    `    pg_catalog.jsonb_agg(`,
    `      pg_catalog.jsonb_build_object(`,
    `        'membershipId', ebm.membership_id,`,
    `        'principalKind', ebm.principal_kind,`,
    `        'principalSubject', ebm.principal_subject,`,
    `        'roles', pg_catalog.to_jsonb(ebm.roles),`,
    `        'relations', pg_catalog.to_jsonb(COALESCE(sa.relations, ARRAY[]::TEXT[])),`,
    `        'sources', pg_catalog.to_jsonb(COALESCE(sa.sources, ARRAY[]::TEXT[])),`,
    `        'permissions', pg_catalog.to_jsonb(ebm.permissions),`,
    `        'expiresAt', sa.expires_at`,
    `      ) ORDER BY ebm.membership_id`,
    `    ),`,
    `    '[]'::JSONB`,
    `  )`,
    `  INTO v_subjects`,
    `  FROM effective_by_member AS ebm`,
    `  LEFT JOIN source_agg AS sa ON sa.membership_id = ebm.membership_id;`,
    `  SELECT COALESCE(`,
    `    pg_catalog.jsonb_agg(`,
    `      pg_catalog.jsonb_build_object(`,
    `        'subjectMembershipId', g."subject_membership_id",`,
    `        'relation', g."relation",`,
    `        'permissionOverride', g."permission_override",`,
    `        'domainId', g."domain_id",`,
    `        'expiresAt', g."expires_at",`,
    `        'sourceRef', g."source_ref"`,
    `      ) ORDER BY g."id"`,
    `    ),`,
    `    '[]'::JSONB`,
    `  )`,
    `  INTO v_denies`,
    `  FROM ${schemaIdent}."supacloud_resource_grants" AS g`,
    `  WHERE g."application_id" = ${appLit} AND g."tenant_id" = v_actor_tenant AND g."domain_type" = v_eff_domain_type AND (g."domain_id" = '*' OR g."domain_id" = v_eff_domain_id) AND g."effect" = 'deny' AND g."revoked_at" IS NULL AND (g."expires_at" IS NULL OR g."expires_at" > CURRENT_TIMESTAMP);`,
    `  RETURN pg_catalog.jsonb_build_object(`,
    `    'domainType', p_domain_type,`,
    `    'domainId', p_domain_id,`,
    `    'effectiveDomainType', v_eff_domain_type,`,
    `    'effectiveDomainId', v_eff_domain_id,`,
    `    'subjects', v_subjects,`,
    `    'denies', v_denies`,
    `  );`,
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
    `DROP FUNCTION IF EXISTS ${schemaIdent}."supacloud_decide_resource_access"(BIGINT, TEXT, TEXT);`,
    decideAccessFnStmt,
    `REVOKE ALL ON FUNCTION ${schemaIdent}."supacloud_decide_resource_access"(BIGINT, TEXT, TEXT, TIMESTAMPTZ) FROM PUBLIC;`,
    `REVOKE ALL ON FUNCTION ${schemaIdent}."supacloud_decide_resource_access"(BIGINT, TEXT, TEXT, TIMESTAMPTZ) FROM anon;`,
    `GRANT EXECUTE ON FUNCTION ${schemaIdent}."supacloud_decide_resource_access"(BIGINT, TEXT, TEXT, TIMESTAMPTZ) TO authenticated;`,
    grantAccessFnStmt,
    `REVOKE ALL ON FUNCTION ${schemaIdent}."supacloud_grant_resource_access"(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ, TEXT) FROM PUBLIC;`,
    `REVOKE ALL ON FUNCTION ${schemaIdent}."supacloud_grant_resource_access"(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ, TEXT) FROM anon;`,
    `GRANT EXECUTE ON FUNCTION ${schemaIdent}."supacloud_grant_resource_access"(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ, TEXT) TO authenticated;`,
    revokeAccessFnStmt,
    `REVOKE ALL ON FUNCTION ${schemaIdent}."supacloud_revoke_resource_access"(TEXT, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC;`,
    `REVOKE ALL ON FUNCTION ${schemaIdent}."supacloud_revoke_resource_access"(TEXT, TEXT, TEXT, TEXT, TEXT) FROM anon;`,
    `GRANT EXECUTE ON FUNCTION ${schemaIdent}."supacloud_revoke_resource_access"(TEXT, TEXT, TEXT, TEXT, TEXT) TO authenticated;`,
    batchCheckFnStmt,
    `REVOKE ALL ON FUNCTION ${schemaIdent}."supacloud_batch_check_access"(TEXT, TEXT[], TEXT[]) FROM PUBLIC;`,
    `REVOKE ALL ON FUNCTION ${schemaIdent}."supacloud_batch_check_access"(TEXT, TEXT[], TEXT[]) FROM anon;`,
    `GRANT EXECUTE ON FUNCTION ${schemaIdent}."supacloud_batch_check_access"(TEXT, TEXT[], TEXT[]) TO authenticated;`,
    listSubjectsFnStmt,
    `REVOKE ALL ON FUNCTION ${schemaIdent}."supacloud_list_resource_subjects"(TEXT, TEXT, TEXT) FROM PUBLIC;`,
    `REVOKE ALL ON FUNCTION ${schemaIdent}."supacloud_list_resource_subjects"(TEXT, TEXT, TEXT) FROM anon;`,
    `GRANT EXECUTE ON FUNCTION ${schemaIdent}."supacloud_list_resource_subjects"(TEXT, TEXT, TEXT) TO authenticated;`,
  ];

  const projectionStatements = [
    ...ledgerStatements,
    ...triggerArtifacts.flatMap((a) => a.statements),
    ...viewPrivilegesStmts,
  ];
  const projectionSql = `${projectionStatements.join("\n\n")}\n`;
  const explainSql = `${explainStatements.join("\n\n")}\n`;

  const installStatements = installSql
    .split(/\n\n+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const rlsStatements = rlsSql
    ? rlsSql
        .split(/\n\n+/)
        .map((s) => s.trim())
        .filter(Boolean)
    : [];

  const ddlArtifacts: DataPlaneDdlArtifact[] = [
    {
      id: `rebac_ledger:${schema}`,
      kind: "rebac",
      targetTable: `${schema}.supacloud_resource_grants`,
      signature: `rebac_ledger:v2:${schema}:${applicationId}`,
      statements: ledgerStatements,
      sql: `${ledgerStatements.join("\n")}\n`,
    },
    ...triggerArtifacts,
    {
      id: `rebac_projection:${schema}.effective_permission_grants`,
      kind: "rebac",
      targetTable: `${schema}.effective_permission_grants`,
      signature: `rebac_projection:v2:${schema}:${applicationId}:${JSON.stringify({
        rolePermRows,
        dutyScopeRows,
        relationPermRows,
        domains: rootDomains.map((d) => [d.domainType, d.tableSchema, d.table, d.pkColumn, d.tenantColumn, d.ownerColumn, d.ownerRelation]),
      })}`,
      statements: viewPrivilegesStmts,
      sql: `${viewPrivilegesStmts.join("\n")}\n`,
    },
    {
      id: `rebac_scope_helper:${schema}.authorization_allowed_scope_ids`,
      kind: "rebac",
      targetTable: `${schema}.effective_permission_grants`,
      signature: `rebac_scope_helper:v1:${schema}:${applicationId}:strict=${String(strictOAuth)}`,
      statements: installStatements,
      sql: `${installSql}\n`,
    },
    ...(rlsStatements.length > 0
      ? [
          {
            id: `rebac_rls:${schema}`,
            kind: "rebac" as const,
            targetTable: `${schema}.effective_permission_grants`,
            signature: `rebac_rls:v2:${schema}:${rlsSql}`,
            statements: rlsStatements,
            sql: `${rlsSql}\n`,
          },
        ]
      : []),
    {
      id: `rebac_explain:${schema}.supacloud_explain_access`,
      kind: "rebac",
      targetTable: `${schema}.supacloud_access_requests`,
      signature: `rebac_explain:v3:${schema}:${applicationId}:${catalogVersion}:${catalogDigest}:${grantableByRoles.join(",")}:${JSON.stringify(domainGrantableRelRows)}`,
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
    permissionCatalogVersion: catalogVersion,
    permissionCatalogDigest: catalogDigest,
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
    groupTriggers: normalizedGroupTriggers,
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
  readonly fieldIsUuid: ReadonlyMap<string, boolean>;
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
      fieldIsUuid,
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
 * - Root or child domain model:
 *   `@@meta("supacloud:rebac", "domain=case;owner=ownerMembershipId;grantableByRelations=owner;relations=owner:case:read|report:write,reviewer:case:read|report:review,viewer:case:read;rls=select:case:read")`
 *   `@@meta("supacloud:rebac", "domain=sample;parentDomain=case;parentField=caseId;rls=select:case:read")`
 * - Child assignment model auto-grant/revoke trigger (static `relation` or dynamic `relationField` + `filterField`):
 *   `@@meta("supacloud:rebacGrant", "domain=case;domainField=caseId;subjectField=membershipId;relationField=caseRole;filterField=decision;filterIn=approve")`
 * - Group membership sync trigger:
 *   `@@meta("supacloud:rebacGroup", "groupType=department;groupField=departmentId;membershipField=membershipId;statusField=status")`
 * - Role capability declaration (on any model or via `options.roles`):
 *   `@@meta("supacloud:rebacRoles", "admin=case:read|report:write|report:review;reviewer=case:read|report:review;marketing=")`
 *   `@@meta("supacloud:rebacExclusiveRoles", "marketing")`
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
  const groupTriggers: RebacGroupTriggerSpec[] = [];
  const rolePermissions: Record<string, string[]> = {};
  const dutyScopePermissions: Record<string, Record<string, string[]>> = {};
  const grantableBySet = new Set<string>(options.roles?.grantableByRoles ?? []);
  const grantableRelSet = new Set<string>(options.roles?.grantableByRelations ?? []);
  const exclusiveRoleSet = new Set<string>(options.roles?.exclusiveRoles ?? []);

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
  let catalogVersionFromMeta: string | undefined;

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

    for (const exclSpec of model.metas.get("supacloud:rebacExclusiveRoles") ?? []) {
      for (const token of exclSpec.split(",")) {
        const trimmed = token.trim();
        if (trimmed) exclusiveRoleSet.add(trimmed);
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
      if (kv.get("catalogversion")) catalogVersionFromMeta = kv.get("catalogversion");
      const domainType = kv.get("domain") ?? sanitizeSlug(model.modelName);
      const ownerField = kv.get("owner");
      const ownerColumn = ownerField
        ? (model.fieldToColumn.get(ownerField) ?? ownerField)
        : undefined;
      const ownerRelation = kv.get("ownerrelation") ?? "owner";

      const parentDomainName = kv.get("parentdomain");
      const parentField = kv.get("parentfield");
      let parentDomain: RebacParentDomainSpec | undefined;
      if (parentDomainName) {
        if (!parentField) {
          throw new PolicyRlsError(
            `@@meta("supacloud:rebac") on ${model.modelName} with parentDomain requires "parentField=<field>"`,
          );
        }
        const fkColumn = model.fieldToColumn.get(parentField) ?? parentField;
        const fkIsUuid = model.fieldIsUuid.get(parentField) === true;
        parentDomain = {
          domainType: parentDomainName,
          foreignKeyColumn: fkColumn,
          foreignKeyType: fkIsUuid ? "uuid" : "text",
        };
      }

      const domGrantableRels = (kv.get("grantablebyrelations") ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);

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
      if (!parentDomain && Object.keys(relationPermissions).length === 0) {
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
        ...(parentDomain !== undefined ? { parentDomain } : {}),
        ...(Object.keys(relationPermissions).length > 0 ? { relationPermissions } : {}),
        ...(domGrantableRels.length > 0 ? { grantableByRelations: domGrantableRels } : {}),
        ...(rlsPolicies.length > 0 ? { rlsPolicies } : {}),
      });
    }

    for (const rawGrantSpec of model.metas.get("supacloud:rebacGrant") ?? []) {
      const kv = parseSemicolonKv(rawGrantSpec);
      const domainType = kv.get("domain");
      const domainField = kv.get("domainfield") ?? "id";
      const subjectField = kv.get("subjectfield");
      const relationField = kv.get("relationfield");
      const relation = kv.get("relation") ?? (relationField ? undefined : "member");
      const filterField = kv.get("filterfield");
      const filterIn = (kv.get("filterin") ?? "")
        .split("|")
        .map((s) => s.trim())
        .filter(Boolean);
      const filterNotIn = (kv.get("filternotin") ?? "")
        .split("|")
        .map((s) => s.trim())
        .filter(Boolean);

      if (!domainType || !subjectField) {
        throw new PolicyRlsError(
          `@@meta("supacloud:rebacGrant") on ${model.modelName} requires "domain=<type>;subjectField=<field>"`,
        );
      }
      const domainColumn = model.fieldToColumn.get(domainField) ?? domainField;
      const subjectColumn = model.fieldToColumn.get(subjectField) ?? subjectField;
      const relationColumn = relationField
        ? (model.fieldToColumn.get(relationField) ?? relationField)
        : undefined;
      const filterColumn = filterField
        ? (model.fieldToColumn.get(filterField) ?? filterField)
        : undefined;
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
        ...(relation !== undefined ? { relation } : {}),
        ...(relationColumn !== undefined ? { relationColumn } : {}),
        ...(filterColumn !== undefined ? { filterColumn } : {}),
        ...(filterIn.length > 0 ? { filterIn } : {}),
        ...(filterNotIn.length > 0 ? { filterNotIn } : {}),
      });
    }

    for (const rawGroupSpec of model.metas.get("supacloud:rebacGroup") ?? []) {
      const kv = parseSemicolonKv(rawGroupSpec);
      const groupType = kv.get("grouptype");
      const groupField = kv.get("groupfield");
      const membershipField = kv.get("membershipfield");
      const statusField = kv.get("statusfield");
      if (!groupType || !groupField || !membershipField) {
        throw new PolicyRlsError(
          `@@meta("supacloud:rebacGroup") on ${model.modelName} requires "groupType=<type>;groupField=<field>;membershipField=<field>"`,
        );
      }
      groupTriggers.push({
        sourceSchema: model.schema,
        sourceTable: model.table,
        groupType,
        groupColumn: model.fieldToColumn.get(groupField) ?? groupField,
        membershipColumn: model.fieldToColumn.get(membershipField) ?? membershipField,
        tenantColumn: model.tenantColumn,
        ...(statusField !== undefined
          ? { statusColumn: model.fieldToColumn.get(statusField) ?? statusField }
          : {}),
      });
    }
  }

  if (domains.length === 0) {
    return null;
  }

  if (Object.keys(rolePermissions).length === 0) {
    const inferredPerms = new Set<string>();
    for (const d of domains) {
      for (const perms of Object.values(d.relationPermissions ?? {})) {
        for (const p of perms) inferredPerms.add(p);
      }
    }
    rolePermissions["admin"] = [...inferredPerms];
    rolePermissions["member"] = [...inferredPerms];
    if (grantableBySet.size === 0) grantableBySet.add("admin");
  }

  const resolvedCatalogVersion = options.permissionCatalogVersion ?? catalogVersionFromMeta;

  return {
    schema: options.schema ?? schemaFromMeta ?? "app_authz",
    applicationId: options.applicationId ?? appIdFromMeta ?? "supacloud-app",
    ...(options.requireOAuthApplicationClaim !== undefined
      ? { requireOAuthApplicationClaim: options.requireOAuthApplicationClaim }
      : {}),
    ...(resolvedCatalogVersion !== undefined
      ? { permissionCatalogVersion: resolvedCatalogVersion }
      : {}),
    roles: {
      rolePermissions,
      ...(Object.keys(dutyScopePermissions).length > 0 ? { dutyScopePermissions } : {}),
      ...(grantableBySet.size > 0 ? { grantableByRoles: [...grantableBySet] } : {}),
      ...(grantableRelSet.size > 0 ? { grantableByRelations: [...grantableRelSet] } : {}),
      ...(exclusiveRoleSet.size > 0 ? { exclusiveRoles: [...exclusiveRoleSet] } : {}),
      ...(options.roles?.mutuallyExclusiveRoles !== undefined
        ? { mutuallyExclusiveRoles: options.roles.mutuallyExclusiveRoles }
        : {}),
    },
    domains,
    ...(relationTriggers.length > 0 ? { relationTriggers } : {}),
    ...(groupTriggers.length > 0 ? { groupTriggers } : {}),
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
