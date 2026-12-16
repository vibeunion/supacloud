/**
 * Generic Resource-Level RBAC + ReBAC Permission Guard, Single-Roundtrip SQL
 * Explain Adapter, `@RequirePermission` Metadata Decorator, and Structured
 * Denial Attribution for `@supacloud/app`.
 *
 * Built on `@supauth/authorization-core` (`permission`, `resolveAuthorization`,
 * `decide`, `can`, `canAny`, `canAll`, `AuthorizationUnavailableError`).
 */

import {
  AuthorizationUnavailableError,
  can as supauthCan,
  canAll as supauthCanAll,
  canAny as supauthCanAny,
  decide as supauthDecide,
  permission as supauthPermission,
  resolveAuthorization as supauthResolveAuthorization,
  type AuthorizationContext as SupAuthContext,
} from "@supauth/authorization-core";
import type {
  CommandRuntimeAuthorizer,
  CommandRuntimeDescriptor,
  CommandRuntimeInvocation,
} from "./command_runtime";
import { InjectionToken } from "./token";

export const REQUIRE_PERMISSION_METADATA = "supacloud:require-permission";

export type AuthzPrincipalKind = "user" | "service";

export type AuthzLocale = "zh-CN" | "en-US";

export type AuthzDenyReason =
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

export interface AuthzAccessExplanation {
  readonly allowed: boolean;
  readonly status: 200 | 401 | 403 | 404;
  readonly denyReason: AuthzDenyReason;
  readonly permission: string;
  readonly domainType: string;
  readonly domainId: string;
  readonly resourceExistsInTenant: boolean;
  readonly permissions: readonly string[];
  readonly capabilities: Readonly<Record<string, boolean>>;
  readonly activeRoles: readonly string[];
  readonly matchedRelations: readonly string[];
  readonly requiredRelations: readonly string[];
  readonly requiredRoles: readonly string[];
  readonly grantableByRoles: readonly string[];
  readonly grantableByRelations?: readonly string[];
  readonly permissionCatalogVersion?: string;
  readonly permissionCatalogDigest?: string;
  readonly requestId?: string;
}

export interface AuthzExplainPrincipalHint {
  readonly kind?: AuthzPrincipalKind;
  readonly issuer?: string;
  readonly subject?: string;
  readonly applicationId?: string;
}

export interface AuthzExplainRequest {
  readonly permission: string;
  readonly domainType: string;
  readonly domainId: string;
  readonly principal?: AuthzExplainPrincipalHint;
  readonly requestId?: string;
}

export interface AuthzExplainPort {
  explainAccess(request: AuthzExplainRequest): Promise<unknown>;
}

export const RESOURCE_AUTHZ_EXPLAIN_PORT = new InjectionToken<AuthzExplainPort>(
  "supacloud.resource-authz-explain-port",
);

export type SqlAuthzQueryExecutor = <TRow = Record<string, unknown>>(
  sql: string,
  params?: readonly unknown[],
) => Promise<{ readonly rows: readonly TRow[] }>;

export interface SqlExplainAuthzPortOptions {
  /** PostgreSQL schema containing `supacloud_explain_access` (default: `"app_authz"`). */
  readonly schema?: string;
  /** Function name inside `schema` (default: `"supacloud_explain_access"`). */
  readonly functionName?: string;
}

export interface RequirePermissionOptions {
  /** Logical domain/resource type (e.g. `"case"`, `"project"`, `"report"`). */
  readonly domainType: string;
  /** Parameter/body/query field holding the resource ID (default: `"id"`). */
  readonly resourceParam?: string;
  /** Custom application error code emitted on 403 denial (default: `"PERMISSION_DENIED"`). */
  readonly forbiddenCode?: string;
  /** Custom application error code emitted on 404 anti-enumeration miss (default: `"FEATURE_NOT_FOUND"`). */
  readonly notFoundCode?: string;
}

export interface RequirePermissionMeta extends RequirePermissionOptions {
  readonly permission: string;
  readonly resourceParam: string;
}

export interface AuthzFormatOptions {
  readonly locale?: AuthzLocale;
  readonly roleLabels?: Readonly<Record<string, string>>;
  readonly relationLabels?: Readonly<Record<string, string>>;
  readonly domainLabels?: Readonly<Record<string, string>>;
}

export interface ResourcePermissionGuardOptions extends AuthzFormatOptions {
  /** Full permission catalog used to populate `false` entries in `capabilities`. */
  readonly catalogPermissions?: readonly string[];
  /** Optional regex or predicate validating `domainId` before calling the DB adapter (throws 400 on failure). */
  readonly validateDomainId?: RegExp | ((domainId: string) => boolean);
  /** Default applicationId used for `@supauth/authorization-core` context verification. */
  readonly applicationId?: string;
  /**
   * When `true` (default), `resource_not_found` throws 404 `AuthzResourceNotFoundError`
   * to prevent cross-tenant ID enumeration. Set `false` for strict 403-only conformance harnesses.
   */
  readonly notFoundOnMissingResource?: boolean;
  readonly defaultForbiddenCode?: string;
  readonly defaultNotFoundCode?: string;
  readonly defaultInvalidIdCode?: string;
}

export interface CheckResourcePermissionInput {
  readonly permission: string;
  readonly domainType: string;
  readonly domainId: string;
  readonly principal?: AuthzExplainPrincipalHint;
  readonly requestId?: string;
  readonly forbiddenCode?: string;
  readonly notFoundCode?: string;
  readonly invalidIdCode?: string;
}

export interface AuthzGuardOutcome {
  readonly explanation: AuthzAccessExplanation;
  readonly capabilities: Readonly<Record<string, boolean>>;
  can(permissionName: string): boolean;
  canAny(permissionNames: readonly string[]): boolean;
  canAll(permissionNames: readonly string[]): boolean;
}

export interface AuthzDeniedResponsePayload {
  readonly status: 403;
  readonly code: string;
  readonly message: string;
  readonly requestId?: string;
  readonly explanation: AuthzAccessExplanation;
}

export class AuthzInputInvalidError extends Error {
  readonly _tag = "COMMAND_INPUT_INVALID" as const;
  readonly status = 400 as const;
  readonly code: string;
  readonly requestId?: string;

  constructor(message: string, code = "COMMAND_INPUT_INVALID", requestId?: string) {
    super(message);
    this.name = "AuthzInputInvalidError";
    this.code = code;
    if (requestId !== undefined) this.requestId = requestId;
  }
}

export class AuthzAuthenticationRequiredError extends Error {
  readonly _tag = "AUTHENTICATION_REQUIRED" as const;
  readonly status = 401 as const;
  readonly code: string;
  readonly requestId?: string;

  constructor(message = "Authentication required", code = "AUTHENTICATION_REQUIRED", requestId?: string) {
    super(message);
    this.name = "AuthzAuthenticationRequiredError";
    this.code = code;
    if (requestId !== undefined) this.requestId = requestId;
  }
}

export class AuthzResourceNotFoundError extends Error {
  readonly _tag = "FEATURE_NOT_FOUND" as const;
  readonly status = 404 as const;
  readonly code: string;
  readonly domainType: string;
  readonly domainId: string;
  readonly requestId?: string;

  constructor(
    domainType: string,
    domainId: string,
    code = "FEATURE_NOT_FOUND",
    message = "Resource not found",
    requestId?: string,
  ) {
    super(message);
    this.name = "AuthzResourceNotFoundError";
    this.code = code;
    this.domainType = domainType;
    this.domainId = domainId;
    if (requestId !== undefined) this.requestId = requestId;
  }
}

export class AuthzUnavailableError extends Error {
  readonly _tag = "FEATURE_ADAPTER_UNAVAILABLE" as const;
  readonly status = 503 as const;
  readonly code = "AUTHORIZATION_UNAVAILABLE" as const;
  readonly requestId?: string;

  constructor(message = "Authorization service is temporarily unavailable", options?: { readonly cause?: unknown; readonly requestId?: string }) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "AuthzUnavailableError";
    if (options?.requestId !== undefined) this.requestId = options.requestId;
  }
}

export class AuthzDeniedError extends Error {
  readonly _tag = "PERMISSION_DENIED" as const;
  readonly status = 403 as const;
  readonly code: string;
  readonly userMessage: string;
  readonly explanation: AuthzAccessExplanation;
  readonly requestId?: string;

  constructor(options: {
    readonly code?: string;
    readonly userMessage: string;
    readonly explanation: AuthzAccessExplanation;
  }) {
    super(options.userMessage);
    this.name = "AuthzDeniedError";
    this.code = options.code ?? "PERMISSION_DENIED";
    this.userMessage = options.userMessage;
    this.explanation = options.explanation;
    if (options.explanation.requestId !== undefined) {
      this.requestId = options.explanation.requestId;
    }
  }

  toResponsePayload(): AuthzDeniedResponsePayload {
    return {
      status: 403,
      code: this.code,
      message: this.userMessage,
      ...(this.requestId !== undefined ? { requestId: this.requestId } : {}),
      explanation: this.explanation,
    };
  }
}

const VALID_DENY_REASONS: ReadonlySet<AuthzDenyReason> = new Set<AuthzDenyReason>([
  "granted",
  "unauthenticated",
  "cross_application",
  "unknown_permission",
  "no_membership",
  "ambiguous_membership",
  "inactive_principal",
  "inactive_membership",
  "revoked_membership",
  "resource_not_found",
  "explicit_deny",
  "missing_role_capability",
  "missing_resource_relation",
]);

const PG_IDENT_RE = /^[a-z_][a-z0-9_]{0,62}$/;
const REQUEST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{2,127}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readStringArray(value: unknown, label: string): readonly string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new AuthzUnavailableError(`Malformed authorization explanation field: ${label}`);
  }
  return Object.freeze([...new Set(value as string[])]);
}

function mapLabels(
  items: readonly string[],
  labels: Readonly<Record<string, string>> | undefined,
): readonly string[] {
  if (!labels) return items;
  return items.map((item) => labels[item] ?? item);
}

/**
 * Formats an accurate, non-misleading remediation message from a structured
 * `AuthzAccessExplanation`, separating role-qualification gaps from missing
 * resource-assignment tuples and account-lifecycle states.
 */
export function formatAuthzDenyRemediation(
  explanation: AuthzAccessExplanation,
  options: AuthzFormatOptions = {},
): string {
  const locale: AuthzLocale = options.locale ?? "zh-CN";
  const domainLabel =
    options.domainLabels?.[explanation.domainType]
    ?? (locale === "zh-CN"
      ? explanation.domainType === "case"
        ? "项目"
        : explanation.domainType
      : explanation.domainType);
  const activeRolesText = mapLabels(explanation.activeRoles, options.roleLabels).join(
    locale === "zh-CN" ? "、" : ", ",
  );
  const requiredRolesText = mapLabels(explanation.requiredRoles, options.roleLabels).join(
    locale === "zh-CN" ? "、" : ", ",
  );
  const requiredRelsText = mapLabels(explanation.requiredRelations, options.relationLabels).join(
    locale === "zh-CN" ? " / " : " / ",
  );
  const grantableByText = mapLabels(explanation.grantableByRoles, options.roleLabels).join(
    locale === "zh-CN" ? "或" : " or ",
  );

  let body: string;
  if (locale === "en-US") {
    switch (explanation.denyReason) {
      case "granted":
        body = `Access granted (${explanation.permission}).`;
        break;
      case "unauthenticated":
        body = "Your session has expired or is unauthenticated. Please sign in again.";
        break;
      case "cross_application":
        body = "Current access token belongs to a different application boundary and cannot access this workspace.";
        break;
      case "no_membership":
        body = "Your account has not been provisioned as a member of this workspace. Contact an administrator to activate membership.";
        break;
      case "ambiguous_membership":
        body = "Multiple conflicting active memberships were detected for this account; access was denied fail-closed. Contact an administrator to reconcile membership records.";
        break;
      case "inactive_principal":
      case "inactive_membership":
        body = "Your workspace membership is currently suspended or inactive. Refreshing will not resolve this; contact an administrator to reactivate your account.";
        break;
      case "revoked_membership":
        body = "Your workspace roles have been revoked or no active roles are assigned. Contact an administrator to assign an active role.";
        break;
      case "resource_not_found":
        body = `The requested ${domainLabel} does not exist or is not accessible in the current tenant.`;
        break;
      case "explicit_deny":
        body = `Access to this ${domainLabel} (${explanation.permission}) is explicitly restricted by an access policy override.`;
        break;
      case "missing_role_capability":
        body = `Your current role${activeRolesText ? ` (${activeRolesText})` : ""} does not include the "${explanation.permission}" capability.${requiredRolesText ? ` Required role: ${requiredRolesText}.` : ""} Assigning this account to the ${domainLabel} alone will not grant access until a qualified role is granted.`;
        break;
      case "missing_resource_relation":
        body = `Cannot access ${domainLabel}: permission "${explanation.permission}" requires an active ${domainLabel} assignment${requiredRelsText ? ` (${requiredRelsText})` : ""}. You can request access or ask ${grantableByText || "an administrator"} to assign you to this ${domainLabel}.`;
        break;
      case "unknown_permission":
        body = `Requested permission "${explanation.permission}" is not registered in the authorization catalog.`;
        break;
    }
  } else {
    switch (explanation.denyReason) {
      case "granted":
        body = `已获授权（${explanation.permission}）。`;
        break;
      case "unauthenticated":
        body = "当前登录会话缺失或已失效，请重新登录后再试。";
        break;
      case "cross_application":
        body = "当前令牌所属应用边界与本系统不匹配，系统已拒绝跨应用访问。";
        break;
      case "no_membership":
        body = "当前账号尚未开通本系统成员关系。请联系系统管理员完成成员建档与角色分配后重试。";
        break;
      case "ambiguous_membership":
        body = "检测到当前账号存在多条冲突的生效成员记录，系统已按安全基线拒绝访问；请将请求编号交给管理员清理重复成员绑定。";
        break;
      case "inactive_principal":
      case "inactive_membership":
        body = "当前成员账号处于停用或暂停状态（并非项目未分派），刷新页面不会恢复；请联系系统管理员启用账号。";
        break;
      case "revoked_membership":
        body = "当前账号的角色授权已被撤销或未分配任何有效角色；请联系管理员核对角色授予。";
        break;
      case "resource_not_found":
        body = `目标${domainLabel}不存在，或不在当前租户可见范围内。`;
        break;
      case "explicit_deny":
        body = `当前账号对该${domainLabel}的访问（${explanation.permission}）已被显式拒绝策略拦截；如需恢复请联系管理员核查限制记录。`;
        break;
      case "missing_role_capability":
        body = `当前账号持有角色${activeRolesText ? `（${activeRolesText}）` : ""}不具备「${explanation.permission}」能力${requiredRolesText ? `（需具备以下任一角色：${requiredRolesText}）` : ""}。这是角色资格不足而非${domainLabel}漏分派，请联系管理员授予对应角色。`;
        break;
      case "missing_resource_relation":
        body = `无法加载${domainLabel}：需要「${explanation.permission}」权限。当前账号角色已满足要求，但尚未建立该${domainLabel}的参与或可见性关联${requiredRelsText ? `（需任一关联：${requiredRelsText}）` : ""}；可一键发起访问申请，或由${grantableByText || "管理员"}将当前成员分派到该${domainLabel}后重试。`;
        break;
      case "unknown_permission":
        body = `请求的权限标识（${explanation.permission}）未在系统权限目录中注册。`;
        break;
    }
  }

  const reqId = explanation.requestId?.trim();
  if (reqId && REQUEST_ID_RE.test(reqId)) {
    const suffix = locale === "en-US" ? ` (Request ID: ${reqId})` : `（请求编号：${reqId}）`;
    if (!body.includes(reqId)) {
      return `${body}${suffix}`;
    }
  }
  return body;
}

/**
 * Validates and normalizes the JSONB output of `supacloud_explain_access` (or an in-memory
 * `AuthzExplainPort`), failing closed with `AuthzUnavailableError` (`503`) on contract drift.
 */
export function normalizeAuthzExplanation(
  raw: unknown,
  context: {
    readonly requestId?: string;
    readonly catalogPermissions?: readonly string[];
  } = {},
): AuthzAccessExplanation {
  if (!isRecord(raw)) {
    throw new AuthzUnavailableError("Authorization adapter returned a non-object explanation", {
      ...(context.requestId !== undefined ? { requestId: context.requestId } : {}),
    });
  }

  const allowed = raw["allowed"];
  const status = raw["status"];
  const denyReason = raw["denyReason"];
  const permissionName = raw["permission"];
  const domainType = raw["domainType"];
  const domainId = raw["domainId"];
  const resourceExistsInTenant = raw["resourceExistsInTenant"] ?? false;

  if (
    typeof allowed !== "boolean"
    || (status !== 200 && status !== 401 && status !== 403 && status !== 404)
    || typeof denyReason !== "string"
    || !VALID_DENY_REASONS.has(denyReason as AuthzDenyReason)
    || typeof permissionName !== "string"
    || typeof domainType !== "string"
    || typeof domainId !== "string"
    || typeof resourceExistsInTenant !== "boolean"
  ) {
    throw new AuthzUnavailableError("Authorization adapter returned invalid explanation fields", {
      ...(context.requestId !== undefined ? { requestId: context.requestId } : {}),
    });
  }

  if ((allowed && (status !== 200 || denyReason !== "granted")) || (!allowed && status === 200)) {
    throw new AuthzUnavailableError("Authorization adapter returned contradictory allow/status state", {
      ...(context.requestId !== undefined ? { requestId: context.requestId } : {}),
    });
  }

  const rawPermissions = readStringArray(raw["permissions"] ?? [], "permissions");
  const validatedPermissions: string[] = [];
  for (const perm of rawPermissions) {
    try {
      validatedPermissions.push(supauthPermission(perm));
    } catch (cause) {
      throw new AuthzUnavailableError(`Authorization adapter emitted invalid permission "${perm}"`, {
        cause,
        ...(context.requestId !== undefined ? { requestId: context.requestId } : {}),
      });
    }
  }

  const activeRoles = readStringArray(raw["activeRoles"] ?? [], "activeRoles");
  const matchedRelations = readStringArray(raw["matchedRelations"] ?? [], "matchedRelations");
  const requiredRelations = readStringArray(raw["requiredRelations"] ?? [], "requiredRelations");
  const requiredRoles = readStringArray(raw["requiredRoles"] ?? [], "requiredRoles");
  const grantableByRoles = readStringArray(raw["grantableByRoles"] ?? [], "grantableByRoles");
  const grantableByRelations =
    raw["grantableByRelations"] !== undefined
      ? readStringArray(raw["grantableByRelations"], "grantableByRelations")
      : undefined;
  const permissionCatalogVersion =
    typeof raw["permissionCatalogVersion"] === "string" && raw["permissionCatalogVersion"].trim()
      ? raw["permissionCatalogVersion"].trim()
      : undefined;
  const permissionCatalogDigest =
    typeof raw["permissionCatalogDigest"] === "string" && raw["permissionCatalogDigest"].trim()
      ? raw["permissionCatalogDigest"].trim()
      : undefined;

  const capabilities: Record<string, boolean> = {};
  for (const known of context.catalogPermissions ?? []) {
    capabilities[known] = false;
  }
  for (const grantedPerm of validatedPermissions) {
    capabilities[grantedPerm] = true;
  }
  if (permissionName && !(permissionName in capabilities)) {
    capabilities[permissionName] = allowed;
  }

  const resolvedRequestId =
    typeof raw["requestId"] === "string" && raw["requestId"].trim()
      ? raw["requestId"].trim()
      : context.requestId?.trim() || undefined;

  return Object.freeze({
    allowed,
    status,
    denyReason: denyReason as AuthzDenyReason,
    permission: permissionName,
    domainType,
    domainId,
    resourceExistsInTenant,
    permissions: Object.freeze(validatedPermissions),
    capabilities: Object.freeze(capabilities),
    activeRoles,
    matchedRelations,
    requiredRelations,
    requiredRoles,
    grantableByRoles,
    ...(grantableByRelations !== undefined ? { grantableByRelations } : {}),
    ...(permissionCatalogVersion !== undefined ? { permissionCatalogVersion } : {}),
    ...(permissionCatalogDigest !== undefined ? { permissionCatalogDigest } : {}),
    ...(resolvedRequestId !== undefined ? { requestId: resolvedRequestId } : {}),
  });
}

/**
 * Single-roundtrip SQL port calling `SELECT "<schema>"."supacloud_explain_access"($1, $2, $3) AS explanation`.
 * Replaces multi-RPC authorization fanout with 1 database roundtrip returning both the
 * decision, full `capabilities` set, anti-enumeration 404 status, and structured `denyReason`.
 */
export function createSqlExplainAuthzPort(
  executor: SqlAuthzQueryExecutor,
  options: SqlExplainAuthzPortOptions = {},
): AuthzExplainPort {
  const schema = options.schema ?? "app_authz";
  const fnName = options.functionName ?? "supacloud_explain_access";
  if (!PG_IDENT_RE.test(schema) || schema.startsWith("pg_") || !PG_IDENT_RE.test(fnName)) {
    throw new TypeError(`Invalid SQL authorization helper identifier: ${schema}.${fnName}`);
  }
  const sql = `SELECT "${schema}"."${fnName}"($1, $2, $3) AS explanation`;

  return {
    async explainAccess(request: AuthzExplainRequest): Promise<unknown> {
      let result: { readonly rows: readonly { readonly explanation?: unknown }[] };
      try {
        result = await executor<{ readonly explanation?: unknown }>(sql, [
          request.permission,
          request.domainType,
          request.domainId,
        ]);
      } catch (cause) {
        throw new AuthzUnavailableError("Authorization SQL query failed", {
          cause,
          ...(request.requestId !== undefined ? { requestId: request.requestId } : {}),
        });
      }
      const row = result.rows[0];
      if (!row || row.explanation === undefined || row.explanation === null) {
        throw new AuthzUnavailableError("Authorization SQL query returned no explanation row", {
          ...(request.requestId !== undefined ? { requestId: request.requestId } : {}),
        });
      }
      return typeof row.explanation === "string"
        ? (JSON.parse(row.explanation) as unknown)
        : row.explanation;
    },
  };
}

/**
 * Creates a reusable resource permission guard backed by an `AuthzExplainPort` and
 * verified through `@supauth/authorization-core` (`resolveAuthorization` + `decide`).
 */
export function createResourcePermissionGuard(
  port: AuthzExplainPort,
  options: ResourcePermissionGuardOptions = {},
) {
  const notFoundOnMissing = options.notFoundOnMissingResource !== false;
  const applicationId = options.applicationId ?? "supacloud-app";

  const validateId = (domainId: string): boolean => {
    if (!domainId || !domainId.trim() || /\s/.test(domainId)) return false;
    if (!options.validateDomainId) return true;
    if (options.validateDomainId instanceof RegExp) {
      return options.validateDomainId.test(domainId);
    }
    return options.validateDomainId(domainId);
  };

  return async function requireResourcePermission(
    input: CheckResourcePermissionInput,
  ): Promise<AuthzGuardOutcome> {
    if (!validateId(input.domainId)) {
      throw new AuthzInputInvalidError(
        options.locale === "en-US"
          ? `Invalid ${input.domainType} identifier.`
          : `${input.domainType === "case" ? "项目" : input.domainType} ID 格式无效。`,
        input.invalidIdCode ?? options.defaultInvalidIdCode ?? "COMMAND_INPUT_INVALID",
        input.requestId,
      );
    }

    let requiredPermToken: ReturnType<typeof supauthPermission>;
    try {
      requiredPermToken = supauthPermission(input.permission);
    } catch {
      const unknownExp: AuthzAccessExplanation = Object.freeze({
        allowed: false,
        status: 403,
        denyReason: "unknown_permission",
        permission: input.permission,
        domainType: input.domainType,
        domainId: input.domainId,
        resourceExistsInTenant: false,
        permissions: Object.freeze([]),
        capabilities: Object.freeze({}),
        activeRoles: Object.freeze([]),
        matchedRelations: Object.freeze([]),
        requiredRelations: Object.freeze([]),
        requiredRoles: Object.freeze([]),
        grantableByRoles: Object.freeze([]),
        ...(input.requestId !== undefined ? { requestId: input.requestId } : {}),
      });
      throw new AuthzDeniedError({
        code: input.forbiddenCode ?? options.defaultForbiddenCode ?? "PERMISSION_DENIED",
        userMessage: formatAuthzDenyRemediation(unknownExp, options),
        explanation: unknownExp,
      });
    }

    let raw: unknown;
    try {
      raw = await port.explainAccess({
        permission: input.permission,
        domainType: input.domainType,
        domainId: input.domainId,
        ...(input.principal !== undefined ? { principal: input.principal } : {}),
        ...(input.requestId !== undefined ? { requestId: input.requestId } : {}),
      });
    } catch (cause) {
      if (cause instanceof AuthzUnavailableError) throw cause;
      if (cause instanceof AuthorizationUnavailableError) {
        throw new AuthzUnavailableError(cause.message, {
          cause,
          ...(input.requestId !== undefined ? { requestId: input.requestId } : {}),
        });
      }
      throw new AuthzUnavailableError("Authorization resolver failed", {
        cause,
        ...(input.requestId !== undefined ? { requestId: input.requestId } : {}),
      });
    }

    const explanation = normalizeAuthzExplanation(raw, {
      ...(input.requestId !== undefined ? { requestId: input.requestId } : {}),
      ...(options.catalogPermissions !== undefined
        ? { catalogPermissions: options.catalogPermissions }
        : {}),
    });

    if (explanation.status === 401 || explanation.denyReason === "unauthenticated") {
      throw new AuthzAuthenticationRequiredError(
        formatAuthzDenyRemediation(explanation, options),
        "AUTHENTICATION_REQUIRED",
        explanation.requestId,
      );
    }

    if (explanation.status === 404 || explanation.denyReason === "resource_not_found") {
      if (notFoundOnMissing) {
        throw new AuthzResourceNotFoundError(
          explanation.domainType,
          explanation.domainId,
          input.notFoundCode ?? options.defaultNotFoundCode ?? "FEATURE_NOT_FOUND",
          formatAuthzDenyRemediation(explanation, options),
          explanation.requestId,
        );
      }
      throw new AuthzDeniedError({
        code: input.forbiddenCode ?? options.defaultForbiddenCode ?? "PERMISSION_DENIED",
        userMessage: formatAuthzDenyRemediation(explanation, options),
        explanation: Object.freeze({ ...explanation, status: 403 as const }),
      });
    }

    // Cross-verify the effective permission set through `@supauth/authorization-core`
    let supauthCtx: SupAuthContext;
    try {
      supauthCtx = await supauthResolveAuthorization(
        {
          principal: {
            kind: input.principal?.kind ?? "user",
            issuer: input.principal?.issuer || "supacloud",
            subject: input.principal?.subject || "authenticated",
          },
          applicationId: input.principal?.applicationId || applicationId,
          domain: {
            type: input.domainType,
            id: input.domainId,
          },
        },
        async () => explanation.permissions,
      );
    } catch (cause) {
      throw new AuthzUnavailableError("Failed to materialize @supauth/authorization-core context", {
        cause,
        ...(explanation.requestId !== undefined ? { requestId: explanation.requestId } : {}),
      });
    }

    const decision = supauthDecide(supauthCtx, requiredPermToken);
    if (!explanation.allowed || !decision.allowed) {
      const deniedExp: AuthzAccessExplanation = explanation.allowed
        ? Object.freeze({
            ...explanation,
            allowed: false,
            status: 403 as const,
            denyReason: "missing_resource_relation" as const,
          })
        : explanation;
      throw new AuthzDeniedError({
        code: input.forbiddenCode ?? options.defaultForbiddenCode ?? "PERMISSION_DENIED",
        userMessage: formatAuthzDenyRemediation(deniedExp, options),
        explanation: deniedExp,
      });
    }

    return {
      explanation,
      capabilities: explanation.capabilities,
      can(permissionName: string): boolean {
        try {
          return supauthCan(supauthCtx, supauthPermission(permissionName));
        } catch {
          return false;
        }
      },
      canAny(permissionNames: readonly string[]): boolean {
        try {
          return supauthCanAny(
            supauthCtx,
            permissionNames.map((p) => supauthPermission(p)),
          );
        } catch {
          return false;
        }
      },
      canAll(permissionNames: readonly string[]): boolean {
        try {
          return supauthCanAll(
            supauthCtx,
            permissionNames.map((p) => supauthPermission(p)),
          );
        } catch {
          return false;
        }
      },
    };
  };
}

interface StandardDecoratorContextLike {
  readonly kind: string;
  readonly name: string | symbol;
}

const standardMethodPermissions = new WeakMap<Function, RequirePermissionMeta>();

function defineOwnMeta(target: object, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    configurable: true,
    writable: true,
  });
}

/**
 * Attaches declarative resource-level RBAC + ReBAC permission metadata to a
 * controller method or `@Command` class.
 */
export function RequirePermission(
  permissionName: string,
  options: RequirePermissionOptions,
): ClassDecorator & MethodDecorator {
  supauthPermission(permissionName);
  const meta: RequirePermissionMeta = Object.freeze({
    ...options,
    permission: permissionName,
    resourceParam: options.resourceParam ?? "id",
  });

  return ((targetOrValue: object | Function, propertyKeyOrContext?: string | symbol | StandardDecoratorContextLike) => {
    if (
      typeof propertyKeyOrContext === "object"
      && propertyKeyOrContext !== null
      && "kind" in propertyKeyOrContext
    ) {
      if (propertyKeyOrContext.kind === "method" && typeof targetOrValue === "function") {
        standardMethodPermissions.set(targetOrValue, meta);
      } else if (propertyKeyOrContext.kind === "class" && typeof targetOrValue === "function") {
        defineOwnMeta(targetOrValue, REQUIRE_PERMISSION_METADATA, meta);
      }
      return;
    }

    if (propertyKeyOrContext !== undefined) {
      const cls = (targetOrValue as { constructor: object }).constructor;
      defineOwnMeta(cls, `${REQUIRE_PERMISSION_METADATA}:${String(propertyKeyOrContext)}`, meta);
      const methodFn = (targetOrValue as Record<string | symbol, unknown>)[propertyKeyOrContext];
      if (typeof methodFn === "function") {
        standardMethodPermissions.set(methodFn, meta);
      }
    } else if (typeof targetOrValue === "object" || typeof targetOrValue === "function") {
      defineOwnMeta(targetOrValue, REQUIRE_PERMISSION_METADATA, meta);
    }
  }) as ClassDecorator & MethodDecorator;
}

export function getRequiredPermissionMeta(
  target: object,
  propertyKey?: string | symbol,
): RequirePermissionMeta | undefined {
  if (propertyKey !== undefined) {
    const methodMeta = (target as Record<string, RequirePermissionMeta | undefined>)[
      `${REQUIRE_PERMISSION_METADATA}:${String(propertyKey)}`
    ];
    if (methodMeta) return methodMeta;
    const proto = (target as { prototype?: Record<string | symbol, unknown> }).prototype;
    const fn = proto ? proto[propertyKey] : (target as Record<string | symbol, unknown>)[propertyKey];
    if (typeof fn === "function" && standardMethodPermissions.has(fn)) {
      return standardMethodPermissions.get(fn);
    }
  }
  return (target as Record<string, RequirePermissionMeta | undefined>)[REQUIRE_PERMISSION_METADATA];
}

export interface CommandAuthzAuthorizerOptions extends ResourcePermissionGuardOptions {
  readonly defaultDomainType: string;
  readonly defaultResourceParam?: string;
  /** Scope key on `invocation.scope` where the resolved `AuthzGuardOutcome` is stored (default: `"authz"`). */
  readonly scopeKey?: string;
  readonly extractDomainId?: (invocation: CommandRuntimeInvocation) => string | undefined;
  readonly extractRequestId?: (invocation: CommandRuntimeInvocation) => string | undefined;
}

/**
 * Adapts `createResourcePermissionGuard` directly to `CommandRuntimeGovernance.authorize`
 * (`createCommandPipeline`), enforcing resource-level RBAC + ReBAC before idempotency
 * and transaction hooks execute.
 */
export function createCommandAuthzAuthorizer<
  TInvocation extends CommandRuntimeInvocation<CommandRuntimeDescriptor> = CommandRuntimeInvocation,
>(
  port: AuthzExplainPort,
  options: CommandAuthzAuthorizerOptions,
): CommandRuntimeAuthorizer<TInvocation> {
  const guard = createResourcePermissionGuard(port, options);
  const resourceParam = options.defaultResourceParam ?? "id";
  const scopeKey = options.scopeKey ?? "authz";

  return async (invocation: TInvocation): Promise<void> => {
    const requiredPermission = invocation.command.permission;
    if (!requiredPermission) return;

    const extractedId = options.extractDomainId
      ? options.extractDomainId(invocation)
      : (() => {
          const fromParams = invocation.input.params[resourceParam];
          if (typeof fromParams === "string" && fromParams.trim()) return fromParams.trim();
          if (isRecord(invocation.input.body)) {
            const fromBody = invocation.input.body[resourceParam];
            if (typeof fromBody === "string" && fromBody.trim()) return fromBody.trim();
          }
          const fromQuery = invocation.input.query[resourceParam];
          if (typeof fromQuery === "string" && fromQuery.trim()) return fromQuery.trim();
          return undefined;
        })();

    const requestId = options.extractRequestId
      ? options.extractRequestId(invocation)
      : isRecord(invocation.requestContext) && typeof invocation.requestContext["requestId"] === "string"
        ? invocation.requestContext["requestId"]
        : invocation.request.headers.get("x-request-id") ?? undefined;

    const outcome = await guard({
      permission: requiredPermission,
      domainType: options.defaultDomainType,
      domainId: extractedId ?? "",
      ...(requestId !== undefined ? { requestId } : {}),
    });

    if (invocation.scope) {
      invocation.scope[scopeKey] = outcome;
    }
  };
}
