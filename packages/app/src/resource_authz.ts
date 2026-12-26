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
import {
  defineInjectableAspectFactory,
  defineStaticAspect,
  type Aspect,
  type InjectableAspectFactory,
  type StaticAspectMeta,
} from "./aspect";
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
  readonly expiredGrantAt?: string;
  readonly inheritedFrom?: AuthzInheritedResourceRef;
  readonly requestId?: string;
}

export interface AuthzInheritedResourceRef {
  readonly domainType: string;
  readonly domainId: string;
}

export interface AuthzBatchCheckRequest {
  readonly domainType: string;
  readonly domainIds: readonly string[];
  readonly permissions?: readonly string[];
  readonly requestId?: string;
}

export interface AuthzBatchCheckOutcome {
  readonly ok: boolean;
  readonly status: 200 | 401 | 403;
  readonly denyReason?: AuthzDenyReason;
  readonly domainType: string;
  readonly results: Readonly<Record<string, readonly string[]>>;
  readonly permissionCatalogVersion?: string;
  readonly permissionCatalogDigest?: string;
  readonly requestId?: string;
  can(domainId: string, permissionName: string): boolean;
  canAny(domainId: string, permissionNames: readonly string[]): boolean;
  canAll(domainId: string, permissionNames: readonly string[]): boolean;
}

export interface AuthzBatchCheckPort {
  batchCheckAccess(request: AuthzBatchCheckRequest): Promise<unknown>;
}

export const RESOURCE_AUTHZ_BATCH_PORT: InjectionToken<AuthzBatchCheckPort> = new InjectionToken<AuthzBatchCheckPort>(
  "supacloud.resource-authz-batch-port",
);

export interface SqlBatchAuthzPortOptions {
  /** PostgreSQL schema containing `supacloud_batch_check_access` (default: `"app_authz"`). */
  readonly schema?: string;
  /** Function name inside `schema` (default: `"supacloud_batch_check_access"`). */
  readonly functionName?: string;
}

export interface AuthzResourceSubjectEntry {
  readonly membershipId: string;
  readonly principalKind: AuthzPrincipalKind;
  readonly principalSubject: string;
  readonly roles: readonly string[];
  readonly relations: readonly string[];
  readonly sources: readonly string[];
  readonly permissions: readonly string[];
  readonly expiresAt: string | null;
}

export interface AuthzResourceDenyEntry {
  readonly subjectMembershipId: string;
  readonly relation: string;
  readonly permissionOverride: string;
  readonly domainId: string;
  readonly expiresAt: string | null;
  readonly sourceRef: string | null;
}

export interface AuthzResourceSubjectsSnapshot {
  readonly domainType: string;
  readonly domainId: string;
  readonly effectiveDomainType: string;
  readonly effectiveDomainId: string;
  readonly subjects: readonly AuthzResourceSubjectEntry[];
  readonly denies: readonly AuthzResourceDenyEntry[];
}

export interface AuthzListResourceSubjectsRequest {
  readonly domainType: string;
  readonly domainId: string;
  readonly permission?: string;
  readonly requestId?: string;
}

export interface AuthzResourceSubjectsPort {
  listResourceSubjects(request: AuthzListResourceSubjectsRequest): Promise<unknown>;
}

export const RESOURCE_AUTHZ_SUBJECTS_PORT: InjectionToken<AuthzResourceSubjectsPort> = new InjectionToken<AuthzResourceSubjectsPort>(
  "supacloud.resource-authz-subjects-port",
);

export interface SqlResourceSubjectsPortOptions {
  /** PostgreSQL schema containing `supacloud_list_resource_subjects` (default: `"app_authz"`). */
  readonly schema?: string;
  /** Function name inside `schema` (default: `"supacloud_list_resource_subjects"`). */
  readonly functionName?: string;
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
        if (explanation.expiredGrantAt) {
          body = `Temporary access to ${domainLabel} expired at ${explanation.expiredGrantAt} (permission "${explanation.permission}"). You can submit a renewal request or ask ${grantableByText || "an administrator"} to extend your ${domainLabel} assignment${requiredRelsText ? ` (${requiredRelsText})` : ""}.`;
        } else {
          body = `Cannot access ${domainLabel}: permission "${explanation.permission}" requires an active ${domainLabel} assignment${requiredRelsText ? ` (${requiredRelsText})` : ""}. You can request access or ask ${grantableByText || "an administrator"} to assign you to this ${domainLabel}.`;
        }
        if (explanation.inheritedFrom) {
          const parentLabel = options.domainLabels?.[explanation.inheritedFrom.domainType] ?? explanation.inheritedFrom.domainType;
          body += ` Access is governed by parent ${parentLabel} (${explanation.inheritedFrom.domainId}).`;
        }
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
        if (explanation.expiredGrantAt) {
          body = `该${domainLabel}的临时访问授权已于 ${explanation.expiredGrantAt} 到期（需要「${explanation.permission}」权限）。可一键重新申请延期授权，或联系${grantableByText || "管理员"}续期关联${requiredRelsText ? `（${requiredRelsText}）` : ""}后重试。`;
        } else {
          body = `无法加载${domainLabel}：需要「${explanation.permission}」权限。当前账号角色已满足要求，但尚未建立该${domainLabel}的参与或可见性关联${requiredRelsText ? `（需任一关联：${requiredRelsText}）` : ""}；可一键发起访问申请，或由${grantableByText || "管理员"}将当前成员分派到该${domainLabel}后重试。`;
        }
        if (explanation.inheritedFrom) {
          const parentLabel =
            options.domainLabels?.[explanation.inheritedFrom.domainType]
            ?? (explanation.inheritedFrom.domainType === "case" ? "项目" : explanation.inheritedFrom.domainType);
          body += `（权限继承自上级${parentLabel}：${explanation.inheritedFrom.domainId}）`;
        }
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
  let expiredGrantAt: string | undefined;
  if (raw["expiredGrantAt"] !== undefined && raw["expiredGrantAt"] !== null) {
    if (typeof raw["expiredGrantAt"] !== "string" || !raw["expiredGrantAt"].trim()) {
      throw new AuthzUnavailableError("Authorization adapter returned invalid expiredGrantAt field", {
        ...(context.requestId !== undefined ? { requestId: context.requestId } : {}),
      });
    }
    expiredGrantAt = raw["expiredGrantAt"].trim();
  }
  let inheritedFrom: AuthzInheritedResourceRef | undefined;
  if (raw["inheritedFrom"] !== undefined && raw["inheritedFrom"] !== null) {
    if (
      !isRecord(raw["inheritedFrom"])
      || typeof raw["inheritedFrom"]["domainType"] !== "string"
      || !raw["inheritedFrom"]["domainType"].trim()
      || typeof raw["inheritedFrom"]["domainId"] !== "string"
      || !raw["inheritedFrom"]["domainId"].trim()
    ) {
      throw new AuthzUnavailableError("Authorization adapter returned invalid inheritedFrom field", {
        ...(context.requestId !== undefined ? { requestId: context.requestId } : {}),
      });
    }
    inheritedFrom = Object.freeze({
      domainType: raw["inheritedFrom"]["domainType"].trim(),
      domainId: raw["inheritedFrom"]["domainId"].trim(),
    });
  }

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
    ...(expiredGrantAt !== undefined ? { expiredGrantAt } : {}),
    ...(inheritedFrom !== undefined ? { inheritedFrom } : {}),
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

export interface RebacGuardAspectConfig extends ResourcePermissionGuardOptions {
  /** ReBAC resource domain type (e.g. `"case"`). May be cascaded from Fabric / `@Controller` via `optionsStrategy: "merge"`. */
  readonly domainType?: string;
  /** Required `resource:action` permission token. Falls back to pre-frozen `context.target?.permission` when omitted at the operation tier. */
  readonly permission?: string;
  /** Parameter key extracted from `context.input` (`params` / `body` / `query` or flat object). Defaults to `"id"`. */
  readonly resourceParam?: string;
  /** Optional explicit static domain ID (e.g. `"*"` for domain-wide duty-scope check) bypassing input extraction. */
  readonly staticDomainId?: string;
  /** Optional error code override when access is denied (403). */
  readonly forbiddenCode?: string;
  /** Mutable `context.scope` property name receiving the resolved `AuthzGuardOutcome` (default: `"authz"`). */
  readonly scopeKey?: string;
}

const REBAC_GUARD_STATIC_META: StaticAspectMeta = Object.freeze({
  effectKind: "guard",
  role: "authz",
  optionsStrategy: "merge",
  inheritable: true,
  eligibility: Object.freeze({
    requireAuth: true,
    forbidInsideTransaction: true,
  }),
});

/**
 * Extracts a ReBAC resource identifier from an operation aspect input (`params`,
 * `body`, `query`, or flat object for `@Job`/direct inputs), or returns the
 * configured `staticDomainId` when explicitly declared.
 */
export function extractRebacDomainIdFromAspectInput(
  input: unknown,
  resourceParam = "id",
  staticDomainId?: string,
): string {
  if (typeof staticDomainId === "string" && staticDomainId.trim()) {
    return staticDomainId.trim();
  }
  if (!isRecord(input)) return "";
  const paramKey = resourceParam.trim() || "id";
  for (const slot of ["params", "body", "query"] as const) {
    const container = input[slot];
    if (isRecord(container)) {
      const value = container[paramKey];
      if (typeof value === "string" && value.trim()) return value.trim();
    }
  }
  const direct = input[paramKey];
  if (typeof direct === "string" && direct.trim()) return direct.trim();
  return "";
}

/**
 * Creates a compile-time-compatible static ReBAC guard aspect backed by an
 * `AuthzExplainPort` (single-roundtrip `supacloud_explain_access`).
 *
 * Uses `effectKind: "guard"`, `role: "authz"`, `optionsStrategy: "merge"`,
 * `inheritable: true`, and rejects transactional `@Command` or `auth: "public"`
 * targets at compile time (`SC4035`). Durable write commands continue to be
 * authorized by `CommandAuthorizer` + PostgreSQL RLS.
 */
export function createRebacGuardAspect(
  port: AuthzExplainPort,
  config: RebacGuardAspectConfig = {},
): Aspect {
  const guard = createResourcePermissionGuard(port, config);
  const configuredDomainType = config.domainType?.trim() ?? "";
  const configuredPermission = config.permission?.trim() ?? "";
  const resourceParam = config.resourceParam?.trim() || "id";
  const scopeKey = config.scopeKey?.trim() || "authz";

  return defineStaticAspect(REBAC_GUARD_STATIC_META, async (context, next) => {
    const domainType = configuredDomainType;
    const permissionName = configuredPermission || context.target?.permission?.trim() || "";
    if (!domainType) {
      throw new AuthzInputInvalidError("rebacGuardAspect requires a non-empty domainType");
    }
    if (!permissionName) {
      throw new AuthzInputInvalidError(
        "rebacGuardAspect requires a non-empty permission (via config.permission or operation permission)",
      );
    }

    const domainId = extractRebacDomainIdFromAspectInput(
      context.input,
      resourceParam,
      config.staticDomainId,
    );
    const requestId =
      context.request?.headers.get("x-request-id")
      ?? (isRecord(context.scope) && typeof context.scope["requestId"] === "string"
        ? context.scope["requestId"]
        : undefined);

    const outcome = await guard({
      permission: permissionName,
      domainType,
      domainId,
      ...(requestId !== undefined ? { requestId } : {}),
      ...(config.forbiddenCode !== undefined ? { forbiddenCode: config.forbiddenCode } : {}),
    });

    if (isRecord(context.scope) && !Object.isFrozen(context.scope)) {
      (context.scope as Record<string, unknown>)[scopeKey] = outcome;
    }

    return await next();
  });
}

/**
 * Compile-time injectable ReBAC guard aspect factory (`[AuthorizeRelation]` +
 * `[IntroduceDependency]` equivalent).
 *
 * Statically injects `RESOURCE_AUTHZ_EXPLAIN_PORT` at application scope, supports
 * 6-tier `optionsStrategy: "merge"` configuration cascading (`defaultAspects` ->
 * `fabrics` -> `moduleFabric` -> `inherited` -> `@Controller` -> operation), and
 * unrolls monomorphically on non-command routes and `@Job` boundaries.
 */
export const rebacGuardAspect: InjectableAspectFactory<
  RebacGuardAspectConfig,
  readonly [typeof RESOURCE_AUTHZ_EXPLAIN_PORT]
> = defineInjectableAspectFactory(
  {
    ...REBAC_GUARD_STATIC_META,
    deps: [RESOURCE_AUTHZ_EXPLAIN_PORT],
    scope: "application",
  },
  (config: RebacGuardAspectConfig, port: AuthzExplainPort) =>
    createRebacGuardAspect(port, config),
);

/**
 * Validates and normalizes the JSONB output of `supacloud_batch_check_access`,
 * indexing per-resource effective permission sets for O(1) table/list rendering.
 */
export function normalizeAuthzBatchCheck(
  raw: unknown,
  context: { readonly requestId?: string } = {},
): AuthzBatchCheckOutcome {
  if (!isRecord(raw)) {
    throw new AuthzUnavailableError("Authorization batch adapter returned a non-object payload", {
      ...(context.requestId !== undefined ? { requestId: context.requestId } : {}),
    });
  }
  const ok = raw["ok"];
  const status = raw["status"];
  const domainType = raw["domainType"];
  const rawResults = raw["results"];
  if (
    typeof ok !== "boolean"
    || (status !== 200 && status !== 401 && status !== 403)
    || typeof domainType !== "string"
    || !isRecord(rawResults)
  ) {
    throw new AuthzUnavailableError("Authorization batch adapter returned invalid fields", {
      ...(context.requestId !== undefined ? { requestId: context.requestId } : {}),
    });
  }

  let denyReason: AuthzDenyReason | undefined;
  if (raw["denyReason"] !== undefined && raw["denyReason"] !== null) {
    if (typeof raw["denyReason"] !== "string" || !VALID_DENY_REASONS.has(raw["denyReason"] as AuthzDenyReason)) {
      throw new AuthzUnavailableError("Authorization batch adapter returned invalid denyReason", {
        ...(context.requestId !== undefined ? { requestId: context.requestId } : {}),
      });
    }
    denyReason = raw["denyReason"] as AuthzDenyReason;
  }

  const normalizedResults: Record<string, readonly string[]> = {};
  const indexedSets = new Map<string, ReadonlySet<string>>();
  for (const [domainId, rawPerms] of Object.entries(rawResults)) {
    const permList = readStringArray(rawPerms, `results[${domainId}]`);
    const validated: string[] = [];
    for (const p of permList) {
      try {
        validated.push(supauthPermission(p));
      } catch (cause) {
        throw new AuthzUnavailableError(`Authorization batch adapter emitted invalid permission "${p}"`, {
          cause,
          ...(context.requestId !== undefined ? { requestId: context.requestId } : {}),
        });
      }
    }
    const frozen = Object.freeze(validated);
    normalizedResults[domainId] = frozen;
    indexedSets.set(domainId, new Set(frozen));
  }

  const permissionCatalogVersion =
    typeof raw["permissionCatalogVersion"] === "string" && raw["permissionCatalogVersion"].trim()
      ? raw["permissionCatalogVersion"].trim()
      : undefined;
  const permissionCatalogDigest =
    typeof raw["permissionCatalogDigest"] === "string" && raw["permissionCatalogDigest"].trim()
      ? raw["permissionCatalogDigest"].trim()
      : undefined;
  const resolvedRequestId =
    typeof raw["requestId"] === "string" && raw["requestId"].trim()
      ? raw["requestId"].trim()
      : context.requestId?.trim() || undefined;

  return Object.freeze({
    ok,
    status,
    ...(denyReason !== undefined ? { denyReason } : {}),
    domainType,
    results: Object.freeze(normalizedResults),
    ...(permissionCatalogVersion !== undefined ? { permissionCatalogVersion } : {}),
    ...(permissionCatalogDigest !== undefined ? { permissionCatalogDigest } : {}),
    ...(resolvedRequestId !== undefined ? { requestId: resolvedRequestId } : {}),
    can(domainId: string, permissionName: string): boolean {
      return indexedSets.get(domainId)?.has(permissionName) === true;
    },
    canAny(domainId: string, permissionNames: readonly string[]): boolean {
      const set = indexedSets.get(domainId);
      if (!set || permissionNames.length === 0) return false;
      return permissionNames.some((p) => set.has(p));
    },
    canAll(domainId: string, permissionNames: readonly string[]): boolean {
      const set = indexedSets.get(domainId);
      if (!set || permissionNames.length === 0) return false;
      return permissionNames.every((p) => set.has(p));
    },
  });
}

/**
 * Vectorized 1-roundtrip SQL port calling `SELECT "<schema>"."supacloud_batch_check_access"($1, $2, $3) AS batch`.
 * Eliminates N+1 RPC fanout when rendering multi-row tables or workspace cards.
 */
export function createSqlBatchAuthzPort(
  executor: SqlAuthzQueryExecutor,
  options: SqlBatchAuthzPortOptions = {},
): AuthzBatchCheckPort {
  const schema = options.schema ?? "app_authz";
  const fnName = options.functionName ?? "supacloud_batch_check_access";
  if (!PG_IDENT_RE.test(schema) || schema.startsWith("pg_") || !PG_IDENT_RE.test(fnName)) {
    throw new TypeError(`Invalid SQL batch authorization helper identifier: ${schema}.${fnName}`);
  }
  const sql = `SELECT "${schema}"."${fnName}"($1, $2, $3) AS batch`;

  return {
    async batchCheckAccess(request: AuthzBatchCheckRequest): Promise<unknown> {
      let result: { readonly rows: readonly { readonly batch?: unknown }[] };
      try {
        result = await executor<{ readonly batch?: unknown }>(sql, [
          request.domainType,
          [...request.domainIds],
          request.permissions && request.permissions.length > 0 ? [...request.permissions] : null,
        ]);
      } catch (cause) {
        throw new AuthzUnavailableError("Authorization batch SQL query failed", {
          cause,
          ...(request.requestId !== undefined ? { requestId: request.requestId } : {}),
        });
      }
      const row = result.rows[0];
      if (!row || row.batch === undefined || row.batch === null) {
        throw new AuthzUnavailableError("Authorization batch SQL query returned no row", {
          ...(request.requestId !== undefined ? { requestId: request.requestId } : {}),
        });
      }
      return typeof row.batch === "string" ? (JSON.parse(row.batch) as unknown) : row.batch;
    },
  };
}

/**
 * Wraps an `AuthzBatchCheckPort` with schema validation, permission token verification,
 * and automatic 401 `AuthzAuthenticationRequiredError` handling.
 */
export function createBatchResourcePermissionChecker(
  port: AuthzBatchCheckPort,
): (request: AuthzBatchCheckRequest) => Promise<AuthzBatchCheckOutcome> {
  return async function batchCheckResourcePermissions(
    request: AuthzBatchCheckRequest,
  ): Promise<AuthzBatchCheckOutcome> {
    if (request.permissions) {
      for (const p of request.permissions) {
        try {
          supauthPermission(p);
        } catch {
          throw new AuthzInputInvalidError(
            `Invalid permission identifier "${p}" in batch check.`,
            "COMMAND_INPUT_INVALID",
            request.requestId,
          );
        }
      }
    }
    let raw: unknown;
    try {
      raw = await port.batchCheckAccess(request);
    } catch (cause) {
      if (cause instanceof AuthzUnavailableError) throw cause;
      throw new AuthzUnavailableError("Authorization batch resolver failed", {
        cause,
        ...(request.requestId !== undefined ? { requestId: request.requestId } : {}),
      });
    }
    const outcome = normalizeAuthzBatchCheck(raw, {
      ...(request.requestId !== undefined ? { requestId: request.requestId } : {}),
    });
    if (outcome.status === 401 || outcome.denyReason === "unauthenticated") {
      throw new AuthzAuthenticationRequiredError(
        "Authentication required",
        "AUTHENTICATION_REQUIRED",
        outcome.requestId,
      );
    }
    return outcome;
  };
}

/**
 * Validates and normalizes the JSONB output of `supacloud_list_resource_subjects`
 * ("Who Has Access" reverse subject lookup).
 */
export function normalizeAuthzResourceSubjects(
  raw: unknown,
  context: { readonly requestId?: string } = {},
): AuthzResourceSubjectsSnapshot {
  if (!isRecord(raw)) {
    throw new AuthzUnavailableError("Resource subjects adapter returned a non-object payload", {
      ...(context.requestId !== undefined ? { requestId: context.requestId } : {}),
    });
  }
  const domainType = raw["domainType"];
  const domainId = raw["domainId"];
  const effectiveDomainType = raw["effectiveDomainType"];
  const effectiveDomainId = raw["effectiveDomainId"];
  const rawSubjects = raw["subjects"];
  const rawDenies = raw["denies"];
  if (
    typeof domainType !== "string"
    || typeof domainId !== "string"
    || typeof effectiveDomainType !== "string"
    || typeof effectiveDomainId !== "string"
    || !Array.isArray(rawSubjects)
    || !Array.isArray(rawDenies)
  ) {
    throw new AuthzUnavailableError("Resource subjects adapter returned invalid snapshot fields", {
      ...(context.requestId !== undefined ? { requestId: context.requestId } : {}),
    });
  }

  const subjects: AuthzResourceSubjectEntry[] = rawSubjects.map((entry, idx) => {
    if (
      !isRecord(entry)
      || typeof entry["membershipId"] !== "string"
      || (entry["principalKind"] !== "user" && entry["principalKind"] !== "service")
      || typeof entry["principalSubject"] !== "string"
    ) {
      throw new AuthzUnavailableError(`Malformed resource subject entry at index ${idx}`, {
        ...(context.requestId !== undefined ? { requestId: context.requestId } : {}),
      });
    }
    const perms = readStringArray(entry["permissions"] ?? [], `subjects[${idx}].permissions`);
    for (const p of perms) {
      supauthPermission(p);
    }
    return Object.freeze({
      membershipId: entry["membershipId"],
      principalKind: entry["principalKind"],
      principalSubject: entry["principalSubject"],
      roles: readStringArray(entry["roles"] ?? [], `subjects[${idx}].roles`),
      relations: readStringArray(entry["relations"] ?? [], `subjects[${idx}].relations`),
      sources: readStringArray(entry["sources"] ?? [], `subjects[${idx}].sources`),
      permissions: perms,
      expiresAt: typeof entry["expiresAt"] === "string" ? entry["expiresAt"] : null,
    });
  });

  const denies: AuthzResourceDenyEntry[] = rawDenies.map((entry, idx) => {
    if (
      !isRecord(entry)
      || typeof entry["subjectMembershipId"] !== "string"
      || typeof entry["relation"] !== "string"
      || typeof entry["permissionOverride"] !== "string"
      || typeof entry["domainId"] !== "string"
    ) {
      throw new AuthzUnavailableError(`Malformed resource deny entry at index ${idx}`, {
        ...(context.requestId !== undefined ? { requestId: context.requestId } : {}),
      });
    }
    return Object.freeze({
      subjectMembershipId: entry["subjectMembershipId"],
      relation: entry["relation"],
      permissionOverride: entry["permissionOverride"],
      domainId: entry["domainId"],
      expiresAt: typeof entry["expiresAt"] === "string" ? entry["expiresAt"] : null,
      sourceRef: typeof entry["sourceRef"] === "string" ? entry["sourceRef"] : null,
    });
  });

  return Object.freeze({
    domainType,
    domainId,
    effectiveDomainType,
    effectiveDomainId,
    subjects: Object.freeze(subjects),
    denies: Object.freeze(denies),
  });
}

/**
 * SQL port calling `SELECT "<schema>"."supacloud_list_resource_subjects"($1, $2, $3) AS snapshot`
 * for delegated owners and workspace administrators inspecting resource collaborators and deny rules.
 */
export function createSqlResourceSubjectsPort(
  executor: SqlAuthzQueryExecutor,
  options: SqlResourceSubjectsPortOptions = {},
): AuthzResourceSubjectsPort {
  const schema = options.schema ?? "app_authz";
  const fnName = options.functionName ?? "supacloud_list_resource_subjects";
  if (!PG_IDENT_RE.test(schema) || schema.startsWith("pg_") || !PG_IDENT_RE.test(fnName)) {
    throw new TypeError(`Invalid SQL resource subjects helper identifier: ${schema}.${fnName}`);
  }
  const sql = `SELECT "${schema}"."${fnName}"($1, $2, $3) AS snapshot`;

  return {
    async listResourceSubjects(request: AuthzListResourceSubjectsRequest): Promise<unknown> {
      let result: { readonly rows: readonly { readonly snapshot?: unknown }[] };
      try {
        result = await executor<{ readonly snapshot?: unknown }>(sql, [
          request.domainType,
          request.domainId,
          request.permission ?? null,
        ]);
      } catch (cause) {
        throw new AuthzUnavailableError("Resource subjects SQL query failed", {
          cause,
          ...(request.requestId !== undefined ? { requestId: request.requestId } : {}),
        });
      }
      const row = result.rows[0];
      if (!row || row.snapshot === undefined || row.snapshot === null) {
        throw new AuthzUnavailableError("Resource subjects SQL query returned no row", {
          ...(request.requestId !== undefined ? { requestId: request.requestId } : {}),
        });
      }
      return typeof row.snapshot === "string" ? (JSON.parse(row.snapshot) as unknown) : row.snapshot;
    },
  };
}
