/**
 * Reactive Resource-Level RBAC + ReBAC Access Boundary, Structured Denial
 * Attribution, Diagnostic Ticket Formatter, and Self-Service Access Request
 * Store for `@supacloud/app-svelte`.
 *
 * Built on `@supauth/authorization-core` and Svelte stores.
 */

import {
  can as supauthCan,
  canAll as supauthCanAll,
  canAny as supauthCanAny,
  permission as supauthPermission,
  type AuthorizationContext as SupAuthContext,
  type Permission as SupAuthPermission,
} from "@supauth/authorization-core";
import type { Snippet } from "svelte";
import { writable, type Readable } from "svelte/store";

export type SvelteAuthzLocale = "zh-CN" | "en-US";

export type SvelteAuthzDenyReason =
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

export interface SvelteAuthzExplanation {
  readonly allowed: boolean;
  readonly status: 200 | 401 | 403 | 404;
  readonly denyReason: SvelteAuthzDenyReason;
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
  readonly inheritedFrom?: SvelteAuthzInheritedResourceRef;
  readonly requestId?: string;
}

export interface SvelteAuthzInheritedResourceRef {
  readonly domainType: string;
  readonly domainId: string;
}

export interface SvelteAuthzLabelOptions {
  readonly locale?: SvelteAuthzLocale;
  readonly roleLabels?: Readonly<Record<string, string>>;
  readonly relationLabels?: Readonly<Record<string, string>>;
  readonly domainLabels?: Readonly<Record<string, string>>;
}

export interface AuthzDenialView {
  readonly title: string;
  readonly badgeLabel: string;
  readonly summary: string;
  readonly remediation: string;
  readonly canRequestAccess: boolean;
  readonly requestButtonLabel: string;
  readonly requestSubmittingLabel: string;
  readonly requestPlaceholder: string;
  readonly requestSuccessText: string;
  readonly copyDiagnosticLabel: string;
  readonly copiedDiagnosticLabel: string;
  readonly retryLabel: string;
  readonly requestIdLabel: string;
  readonly activeRoleBadges: readonly string[];
  readonly requiredRoleBadges: readonly string[];
  readonly requiredRelationBadges: readonly string[];
  readonly grantableByBadges: readonly string[];
  readonly grantableByRelationBadges: readonly string[];
  readonly permissionCatalogVersion: string | null;
  readonly permissionCatalogDigest: string | null;
  readonly expiredGrantAt: string | null;
  readonly inheritedFrom: SvelteAuthzInheritedResourceRef | null;
  readonly diagnosticTicket: string;
}

export interface AccessRequestSubmission {
  readonly domainType: string;
  readonly domainId: string;
  readonly permission: string;
  readonly requestedRelation?: string;
  readonly reason?: string;
  readonly requestId?: string;
}

export interface AccessRequestResult {
  readonly ok: boolean;
  readonly status: "pending" | "already_granted" | "ineligible" | "failed";
  readonly accessRequestId?: string | number | null;
  readonly message?: string;
}

export type ResourceAccessStatus = "loading" | "allowed" | "denied" | "not_found" | "error";

export type AccessRequestUiStatus =
  | "idle"
  | "submitting"
  | "submitted"
  | "already_granted"
  | "failed";

export interface ResourceAccessState {
  readonly status: ResourceAccessStatus;
  readonly explanation: SvelteAuthzExplanation | null;
  readonly capabilities: Readonly<Record<string, boolean>>;
  readonly denialView: AuthzDenialView | null;
  readonly errorMessage: string | null;
  readonly requestStatus: AccessRequestUiStatus;
  readonly requestMessage: string | null;
  readonly accessRequestId: string | number | null;
}

export interface CreateResourceAccessStoreOptions extends SvelteAuthzLabelOptions {
  readonly initialExplanation?: SvelteAuthzExplanation | null;
  readonly catalogPermissions?: readonly string[];
  readonly defaultPermission?: string;
  readonly defaultDomainType?: string;
  readonly defaultDomainId?: string;
  readonly onRequestAccess?: (submission: AccessRequestSubmission) => Promise<AccessRequestResult>;
  readonly onRetry?: () => void | Promise<void>;
}

export interface ResourceAccessStore extends Readable<ResourceAccessState> {
  can(permissionName: string): boolean;
  canAny(permissionNames: readonly string[]): boolean;
  canAll(permissionNames: readonly string[]): boolean;
  setLoading(): void;
  setExplanation(explanation: SvelteAuthzExplanation): void;
  setFromError(
    error: unknown,
    fallback?: {
      readonly permission?: string;
      readonly domainType?: string;
      readonly domainId?: string;
      readonly requestId?: string;
    },
  ): void;
  submitAccessRequest(
    reason?: string,
    overrideHandler?: (submission: AccessRequestSubmission) => Promise<AccessRequestResult>,
  ): Promise<AccessRequestResult>;
  buildDiagnosticTicket(): string;
  resetRequestState(): void;
  getSnapshot(): ResourceAccessState;
}

export interface PermissionBoundaryProps {
  readonly store: ResourceAccessStore;
  /** Optional fine-grained permission required inside an already-loaded workspace. */
  readonly require?: string;
  readonly locale?: SvelteAuthzLocale;
  readonly onRequestAccess?: (submission: AccessRequestSubmission) => Promise<AccessRequestResult>;
  readonly onRetry?: () => void | Promise<void>;
  readonly onCopyDiagnostics?: (ticket: string) => void | Promise<void>;
  readonly children?: Snippet<[Readonly<Record<string, boolean>>]>;
  readonly loading?: Snippet;
  readonly notFound?: Snippet<[SvelteAuthzExplanation | null]>;
  readonly denied?: Snippet<[AuthzDenialView, ResourceAccessState]>;
}

const VALID_REASONS: ReadonlySet<SvelteAuthzDenyReason> = new Set<SvelteAuthzDenyReason>([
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function toStringList(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return Object.freeze([]);
  return Object.freeze(
    [...new Set(value.filter((item): item is string => typeof item === "string" && item.length > 0))],
  );
}

function mapLabels(
  values: readonly string[],
  dictionary: Readonly<Record<string, string>> | undefined,
): readonly string[] {
  if (!dictionary) return values;
  return Object.freeze(values.map((v) => dictionary[v] ?? v));
}

function buildSupAuthContext(explanation: SvelteAuthzExplanation | null): SupAuthContext | null {
  if (!explanation) return null;
  const parsed: SupAuthPermission[] = [];
  for (const raw of explanation.permissions) {
    try {
      parsed.push(supauthPermission(raw));
    } catch {
      // Skip non-conforming legacy tokens while keeping valid tokens active.
    }
  }
  return Object.freeze({
    principal: Object.freeze({
      kind: "user" as const,
      issuer: "supacloud",
      subject: "current",
    }),
    applicationId: "supacloud-ui",
    domain: Object.freeze({
      type: explanation.domainType || "resource",
      id: explanation.domainId || "current",
    }),
    permissions: Object.freeze(parsed),
  });
}

function extractNestedExplanation(root: Record<string, unknown>): Record<string, unknown> {
  const body = isRecord(root["body"]) ? root["body"] : null;
  const metadata = isRecord(root["metadata"]) ? root["metadata"] : null;
  const err = isRecord(root["error"]) ? root["error"] : null;
  const data = isRecord(root["data"]) ? root["data"] : null;
  for (const candidate of [
    isRecord(root["explanation"]) ? root["explanation"] : null,
    root,
    body && isRecord(body["explanation"]) ? body["explanation"] : null,
    body,
    metadata && isRecord(metadata["explanation"]) ? metadata["explanation"] : null,
    metadata,
    err && isRecord(err["explanation"]) ? err["explanation"] : null,
    err && isRecord(err["details"]) ? err["details"] : null,
    err,
    data && isRecord(data["explanation"]) ? data["explanation"] : null,
    data,
  ]) {
    if (candidate && typeof candidate["denyReason"] === "string") {
      return candidate;
    }
  }
  return isRecord(root["explanation"]) ? root["explanation"] : root;
}

/**
 * Extracts a structured `SvelteAuthzExplanation` from an HTTP 401/403/404 response
 * payload, `AuthzDeniedError` instance, nested API envelope, or legacy API error object.
 */
export function parseAuthzDeniedPayload(
  errorOrPayload: unknown,
  fallback: {
    readonly permission?: string;
    readonly domainType?: string;
    readonly domainId?: string;
    readonly requestId?: string;
  } = {},
): SvelteAuthzExplanation | null {
  if (!isRecord(errorOrPayload)) return null;

  const candidate = extractNestedExplanation(errorOrPayload);

  const topRequestId =
    typeof errorOrPayload["requestId"] === "string" && errorOrPayload["requestId"].trim()
      ? errorOrPayload["requestId"].trim()
      : typeof candidate["requestId"] === "string" && candidate["requestId"].trim()
        ? candidate["requestId"].trim()
        : fallback.requestId;

  const rawDenyReason = candidate["denyReason"];
  if (typeof rawDenyReason === "string" && VALID_REASONS.has(rawDenyReason as SvelteAuthzDenyReason)) {
    const statusRaw = candidate["status"];
    const status: 200 | 401 | 403 | 404 =
      statusRaw === 200 || statusRaw === 401 || statusRaw === 403 || statusRaw === 404
        ? statusRaw
        : rawDenyReason === "granted"
          ? 200
          : rawDenyReason === "unauthenticated"
            ? 401
            : rawDenyReason === "resource_not_found"
              ? 404
              : 403;
    const permissions = toStringList(candidate["permissions"]);
    const rawCaps = isRecord(candidate["capabilities"]) ? candidate["capabilities"] : {};
    const capabilities: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(rawCaps)) {
      if (typeof v === "boolean") capabilities[k] = v;
    }
    for (const p of permissions) capabilities[p] = true;

    return Object.freeze({
      allowed: candidate["allowed"] === true && status === 200,
      status,
      denyReason: rawDenyReason as SvelteAuthzDenyReason,
      permission:
        typeof candidate["permission"] === "string" && candidate["permission"]
          ? candidate["permission"]
          : (fallback.permission ?? "resource:read"),
      domainType:
        typeof candidate["domainType"] === "string" && candidate["domainType"]
          ? candidate["domainType"]
          : (fallback.domainType ?? "resource"),
      domainId:
        typeof candidate["domainId"] === "string" && candidate["domainId"]
          ? candidate["domainId"]
          : (fallback.domainId ?? "unknown"),
      resourceExistsInTenant: candidate["resourceExistsInTenant"] === true,
      permissions,
      capabilities: Object.freeze(capabilities),
      activeRoles: toStringList(candidate["activeRoles"]),
      matchedRelations: toStringList(candidate["matchedRelations"]),
      requiredRelations: toStringList(candidate["requiredRelations"]),
      requiredRoles: toStringList(candidate["requiredRoles"]),
      grantableByRoles: toStringList(candidate["grantableByRoles"]),
      ...(candidate["grantableByRelations"] !== undefined
        ? { grantableByRelations: toStringList(candidate["grantableByRelations"]) }
        : {}),
      ...(typeof candidate["permissionCatalogVersion"] === "string" && candidate["permissionCatalogVersion"].trim()
        ? { permissionCatalogVersion: candidate["permissionCatalogVersion"].trim() }
        : {}),
      ...(typeof candidate["permissionCatalogDigest"] === "string" && candidate["permissionCatalogDigest"].trim()
        ? { permissionCatalogDigest: candidate["permissionCatalogDigest"].trim() }
        : {}),
      ...(typeof candidate["expiredGrantAt"] === "string" && candidate["expiredGrantAt"].trim()
        ? { expiredGrantAt: candidate["expiredGrantAt"].trim() }
        : {}),
      ...(isRecord(candidate["inheritedFrom"])
        && typeof candidate["inheritedFrom"]["domainType"] === "string"
        && candidate["inheritedFrom"]["domainType"].trim()
        && typeof candidate["inheritedFrom"]["domainId"] === "string"
        && candidate["inheritedFrom"]["domainId"].trim()
        ? {
            inheritedFrom: Object.freeze({
              domainType: candidate["inheritedFrom"]["domainType"].trim(),
              domainId: candidate["inheritedFrom"]["domainId"].trim(),
            }),
          }
        : {}),
      ...(topRequestId !== undefined ? { requestId: topRequestId } : {}),
    });
  }

  // Fallback inference for legacy HTTP 401 / 403 / 404 error objects without `explanation`
  const httpStatus = errorOrPayload["status"];
  if (httpStatus !== 401 && httpStatus !== 403 && httpStatus !== 404) {
    return null;
  }
  const code = typeof errorOrPayload["code"] === "string" ? errorOrPayload["code"] : "";
  const inferredReason: SvelteAuthzDenyReason =
    httpStatus === 401
      ? "unauthenticated"
      : httpStatus === 404
        ? "resource_not_found"
        : /DISABLED|SUSPENDED|INACTIVE/i.test(code)
          ? "inactive_membership"
          : /MEMBERSHIP_REQUIRED/i.test(code)
            ? "no_membership"
            : /AMBIGUOUS/i.test(code)
              ? "ambiguous_membership"
              : /DOMAIN_FORBIDDEN|ROLE/i.test(code)
                ? "missing_role_capability"
                : "missing_resource_relation";

  return Object.freeze({
    allowed: false,
    status: httpStatus,
    denyReason: inferredReason,
    permission: fallback.permission ?? "resource:read",
    domainType: fallback.domainType ?? "resource",
    domainId: fallback.domainId ?? "unknown",
    resourceExistsInTenant: httpStatus === 403,
    permissions: Object.freeze([]),
    capabilities: Object.freeze({}),
    activeRoles: Object.freeze([]),
    matchedRelations: Object.freeze([]),
    requiredRelations: Object.freeze([]),
    requiredRoles: Object.freeze([]),
    grantableByRoles: Object.freeze([]),
    ...(topRequestId !== undefined ? { requestId: topRequestId } : {}),
  });
}

/**
 * Formats a structured diagnostic block suitable for 1-click clipboard copying
 * when escalating an authorization block to a tenant administrator.
 */
export function formatAuthzDiagnosticTicket(
  explanation: SvelteAuthzExplanation,
  locale: SvelteAuthzLocale = "zh-CN",
): string {
  const grantableRelations = explanation.grantableByRelations ?? [];
  const catalogVersion = explanation.permissionCatalogVersion?.trim() || null;
  const catalogDigest = explanation.permissionCatalogDigest?.trim() || null;
  if (locale === "en-US") {
    return [
      `Request ID: ${explanation.requestId ?? "N/A"}`,
      `Resource: ${explanation.domainType}/${explanation.domainId}`,
      `Required Permission: ${explanation.permission}`,
      `Deny Reason: ${explanation.denyReason} (HTTP ${explanation.status})`,
      `Current Roles: ${explanation.activeRoles.join(", ") || "none"}`,
      `Matched Relations: ${explanation.matchedRelations.join(", ") || "none"}`,
      `Required Relations: ${explanation.requiredRelations.join(", ") || "N/A"}`,
      `Grantable By: ${explanation.grantableByRoles.join(", ") || "administrator"}`,
      ...(grantableRelations.length > 0 ? [`Delegated Approver Relations: ${grantableRelations.join(", ")}`] : []),
      ...(explanation.inheritedFrom
        ? [`Inherited From: ${explanation.inheritedFrom.domainType}/${explanation.inheritedFrom.domainId}`]
        : []),
      ...(explanation.expiredGrantAt ? [`Expired Grant At: ${explanation.expiredGrantAt}`] : []),
      ...(catalogVersion ? [`Permission Catalog Version: ${catalogVersion}`] : []),
      ...(catalogDigest ? [`Permission Catalog Digest: ${catalogDigest}`] : []),
    ].join("\n");
  }
  return [
    `请求编号：${explanation.requestId ?? "未提供"}`,
    `目标资源：${explanation.domainType}/${explanation.domainId}`,
    `所需权限：${explanation.permission}`,
    `拒绝归因：${explanation.denyReason}（HTTP ${explanation.status}）`,
    `当前角色：${explanation.activeRoles.join("、") || "无"}`,
    `已有关系：${explanation.matchedRelations.join("、") || "无"}`,
    `所需关系：${explanation.requiredRelations.join("、") || "未指定"}`,
    `可授权角色：${explanation.grantableByRoles.join("、") || "系统管理员"}`,
    ...(grantableRelations.length > 0 ? [`可委托审批关系: ${grantableRelations.join(", ")}`] : []),
    ...(explanation.inheritedFrom
      ? [`继承自父级资源: ${explanation.inheritedFrom.domainType}/${explanation.inheritedFrom.domainId}`]
      : []),
    ...(explanation.expiredGrantAt ? [`临时授权到期时间: ${explanation.expiredGrantAt}`] : []),
    ...(catalogVersion ? [`权限目录版本: ${catalogVersion}`] : []),
    ...(catalogDigest ? [`权限目录摘要: ${catalogDigest}`] : []),
  ].join("\n");
}

/**
 * Maps a `SvelteAuthzExplanation` into a localized, actionable UI view model
 * for `<PermissionBoundary>` or custom error states.
 */
export function describeAuthzDenial(
  explanation: SvelteAuthzExplanation,
  options: SvelteAuthzLabelOptions = {},
): AuthzDenialView {
  const locale: SvelteAuthzLocale = options.locale ?? "zh-CN";
  const isEn = locale === "en-US";
  const domainLabel =
    options.domainLabels?.[explanation.domainType]
    ?? (!isEn && explanation.domainType === "case" ? "项目" : explanation.domainType);

  const activeRoleBadges = mapLabels(explanation.activeRoles, options.roleLabels);
  const requiredRoleBadges = mapLabels(explanation.requiredRoles, options.roleLabels);
  const requiredRelationBadges = mapLabels(explanation.requiredRelations, options.relationLabels);
  const grantableByRoleBadges = mapLabels(explanation.grantableByRoles, options.roleLabels);
  const grantableByRelationBadges = mapLabels(explanation.grantableByRelations ?? [], options.relationLabels);
  const grantableByBadges = Object.freeze([
    ...new Set([...grantableByRoleBadges, ...grantableByRelationBadges]),
  ]);
  const permissionCatalogVersion = explanation.permissionCatalogVersion?.trim() || null;
  const permissionCatalogDigest = explanation.permissionCatalogDigest?.trim() || null;
  const expiredGrantAt = explanation.expiredGrantAt?.trim() || null;
  const inheritedFrom = explanation.inheritedFrom ?? null;

  const canRequestAccess =
    explanation.status === 403 && explanation.denyReason === "missing_resource_relation";

  let title: string;
  let badgeLabel: string;
  let summary: string;
  let remediation: string;

  if (isEn) {
    switch (explanation.denyReason) {
      case "missing_resource_relation": {
        if (expiredGrantAt) {
          title = `Temporary access to this ${domainLabel} has expired`;
          badgeLabel = "Temporary Access Expired";
          summary = `Your temporary grant for "${explanation.permission}" expired at ${expiredGrantAt}.`;
        } else {
          title = `No visibility assignment for this ${domainLabel}`;
          badgeLabel = "Missing Resource Assignment";
          summary = `Permission "${explanation.permission}" is required. Your role is qualified, but your account has not been assigned to this ${domainLabel}.`;
        }
        if (inheritedFrom) {
          const parentLabel = options.domainLabels?.[inheritedFrom.domainType] ?? inheritedFrom.domainType;
          summary += ` Access is inherited from parent ${parentLabel} (${inheritedFrom.domainId}).`;
        }
        const baseRemediation = expiredGrantAt
          ? `Submit a renewal request below or ask ${grantableByRoleBadges.join(" / ") || "an administrator"} to extend your assignment${requiredRelationBadges.length > 0 ? ` (${requiredRelationBadges.join(" / ")})` : ""}.`
          : `Submit an access request below or ask ${grantableByRoleBadges.join(" / ") || "an administrator"} to add you${requiredRelationBadges.length > 0 ? ` (${requiredRelationBadges.join(" / ")})` : ""}.`;
        remediation = grantableByRelationBadges.length > 0
          ? `${baseRemediation} You can also request delegated approval directly from the current ${grantableByRelationBadges.join(" / ")}.`
          : baseRemediation;
        break;
      }
      case "missing_role_capability":
        title = "Current role lacks required capability";
        badgeLabel = "Role Qualification Gap";
        summary = `Your active role${activeRoleBadges.length > 0 ? ` (${activeRoleBadges.join(", ")})` : ""} does not include "${explanation.permission}".`;
        remediation = `Assigning you to this ${domainLabel} alone will not unlock access. Ask an administrator to grant one of: ${requiredRoleBadges.join(", ") || "a qualified role"}.`;
        break;
      case "explicit_deny":
        title = "Access explicitly restricted";
        badgeLabel = "Explicit Deny Policy";
        summary = `An explicit deny policy overrides "${explanation.permission}" on this ${domainLabel}.`;
        remediation = "Contact a security or workspace administrator with the diagnostic ticket to review the restriction.";
        break;
      case "inactive_principal":
      case "inactive_membership":
        title = "Workspace membership is inactive";
        badgeLabel = "Account Suspended";
        summary = "Your membership is currently suspended or inactive.";
        remediation = "Refreshing will not restore access. Contact an administrator to reactivate your membership.";
        break;
      case "revoked_membership":
        title = "No active workspace roles";
        badgeLabel = "Roles Revoked";
        summary = "Your workspace roles have been revoked or are empty.";
        remediation = "Contact an administrator to assign an active workspace role.";
        break;
      case "ambiguous_membership":
        title = "Conflicting membership records";
        badgeLabel = "Ambiguous Membership";
        summary = "Multiple active membership records matched your identity; access failed closed.";
        remediation = "Send the diagnostic ticket to an administrator to deduplicate your membership records.";
        break;
      case "no_membership":
        title = "Workspace membership required";
        badgeLabel = "Not Provisioned";
        summary = "Your account has not been onboarded to this workspace.";
        remediation = "Ask a workspace administrator to create your membership and assign a role.";
        break;
      case "unauthenticated":
        title = "Authentication required";
        badgeLabel = "Session Expired";
        summary = "Your sign-in session is missing or expired.";
        remediation = "Sign in again and retry.";
        break;
      case "resource_not_found":
        title = `${domainLabel} not found`;
        badgeLabel = "404 Not Found";
        summary = `The requested ${domainLabel} does not exist or is outside your tenant.`;
        remediation = "Verify the URL or return to the list.";
        break;
      default:
        title = "Access denied";
        badgeLabel = "Access Denied";
        summary = `Permission "${explanation.permission}" could not be verified (${explanation.denyReason}).`;
        remediation = "Share the diagnostic ticket with an administrator.";
        break;
    }
  } else {
    switch (explanation.denyReason) {
      case "missing_resource_relation": {
        if (expiredGrantAt) {
          title = `该${domainLabel}的临时访问授权已到期`;
          badgeLabel = "临时授权已到期";
          summary = `当前账号在该${domainLabel}上的「${explanation.permission}」临时授权已于 ${expiredGrantAt} 到期。`;
        } else {
          title = `当前账号未获该${domainLabel}可见性授权`;
          badgeLabel = `缺少${domainLabel}关联分派`;
          summary = `需要「${explanation.permission}」权限。当前账号角色已满足要求，但尚未分派到该${domainLabel}。`;
        }
        if (inheritedFrom) {
          const parentLabel =
            options.domainLabels?.[inheritedFrom.domainType]
            ?? (inheritedFrom.domainType === "case" ? "项目" : inheritedFrom.domainType);
          summary += `该权限继承自上级${parentLabel}（${inheritedFrom.domainId}）。`;
        }
        const baseRemediation = expiredGrantAt
          ? `可在下方一键重新申请延期授权，或联系${grantableByRoleBadges.join(" / ") || "管理员"}续期关联${requiredRelationBadges.length > 0 ? `（${requiredRelationBadges.join(" / ")}）` : ""}后重试。`
          : `可在下方一键申请加入该${domainLabel}，或联系${grantableByRoleBadges.join(" / ") || "管理员"}为你添加关联${requiredRelationBadges.length > 0 ? `（${requiredRelationBadges.join(" / ")}）` : ""}后重试。`;
        remediation = grantableByRelationBadges.length > 0 && !baseRemediation.includes(grantableByRelationBadges[0]!)
          ? `${baseRemediation}也可直接向当前${grantableByRelationBadges.join(" / ")}发起访问申请并由其委托审批。`
          : baseRemediation;
        break;
      }
      case "missing_role_capability":
        title = "当前账号角色不具备该操作资格";
        badgeLabel = "角色能力不足";
        summary = `当前持有角色${activeRoleBadges.length > 0 ? `（${activeRoleBadges.join("、")}）` : ""}不包含「${explanation.permission}」权限。`;
        remediation = `这是角色资格问题而非${domainLabel}漏分派（仅分派到${domainLabel}也无法放行）；请联系管理员授予以下任一角色：${requiredRoleBadges.join("、") || "对应业务角色"}。`;
        break;
      case "explicit_deny":
        title = `该${domainLabel}访问已被显式限制`;
        badgeLabel = "显式拒绝策略";
        summary = `当前账号在该${domainLabel}上的「${explanation.permission}」权限命中显式拒绝规则。`;
        remediation = "刷新页面不会恢复；请复制下方排障单联系管理员核查访问限制记录。";
        break;
      case "inactive_principal":
      case "inactive_membership":
        title = "当前成员账号已停用或暂停";
        badgeLabel = "成员未启用";
        summary = "当前账号的成员状态处于暂停或停用，与项目分派无关。";
        remediation = "请联系系统管理员恢复成员启用状态后再试。";
        break;
      case "revoked_membership":
        title = "当前账号无生效角色";
        badgeLabel = "角色已撤销";
        summary = "当前成员关系下没有任何生效中的角色绑定。";
        remediation = "请联系系统管理员重新分配角色后重试。";
        break;
      case "ambiguous_membership":
        title = "成员身份绑定存在冲突";
        badgeLabel = "多条活跃成员冲突";
        summary = "检测到同一身份存在多条冲突的生效成员记录，系统已按安全基线拒绝放行。";
        remediation = "请复制排障单交给系统管理员清理重复成员记录。";
        break;
      case "no_membership":
        title = "当前账号尚未开通系统成员权限";
        badgeLabel = "未开通成员关系";
        summary = "当前登录身份尚未在本系统建立成员档案。";
        remediation = "请将登录账号与排障单发给系统管理员开通成员与角色。";
        break;
      case "unauthenticated":
        title = "登录会话已失效";
        badgeLabel = "需要重新登录";
        summary = "当前请求缺少有效登录凭证或会话已过期。";
        remediation = "请重新登录后继续操作。";
        break;
      case "resource_not_found":
        title = `${domainLabel}不存在或不可见`;
        badgeLabel = "资源未找到";
        summary = `目标${domainLabel}不存在、已删除或不在当前租户范围内。`;
        remediation = `请核对${domainLabel}链接或返回列表重新选择。`;
        break;
      default:
        title = "访问权限校验未通过";
        badgeLabel = "访问受限";
        summary = `未能通过「${explanation.permission}」权限校验（原因码：${explanation.denyReason}）。`;
        remediation = "请复制下方排障单交由管理员核查。";
        break;
    }
  }

  return Object.freeze({
    title,
    badgeLabel,
    summary,
    remediation,
    canRequestAccess,
    requestButtonLabel: expiredGrantAt
      ? (isEn ? "Renew Access" : "重新申请授权")
      : (isEn ? `Request ${domainLabel} Access` : `申请${domainLabel}可见性`),
    requestSubmittingLabel: isEn ? "Submitting..." : "正在提交申请…",
    requestPlaceholder: isEn
      ? "Optional note for administrator (e.g. assigned review / troubleshooting task)"
      : "选填申请说明（如：协助评审、实验排查或跨组交接）",
    requestSuccessText: isEn
      ? "Access request submitted. Refresh once an administrator approves."
      : "访问申请已提交，待管理员或派单员批准后点击重试即可进入。",
    copyDiagnosticLabel: isEn ? "Copy Diagnostics" : "复制排障单",
    copiedDiagnosticLabel: isEn ? "Copied" : "已复制排障单",
    retryLabel: isEn ? "Retry" : "重新加载",
    requestIdLabel: isEn ? "Request ID" : "请求编号",
    activeRoleBadges,
    requiredRoleBadges,
    requiredRelationBadges,
    grantableByBadges,
    grantableByRelationBadges,
    permissionCatalogVersion,
    permissionCatalogDigest,
    expiredGrantAt,
    inheritedFrom,
    diagnosticTicket: formatAuthzDiagnosticTicket(explanation, locale),
  });
}

function deriveStateFromExplanation(
  explanation: SvelteAuthzExplanation | null,
  options: CreateResourceAccessStoreOptions,
): ResourceAccessState {
  if (!explanation) {
    const baseCaps: Record<string, boolean> = {};
    for (const p of options.catalogPermissions ?? []) baseCaps[p] = false;
    return {
      status: "loading",
      explanation: null,
      capabilities: Object.freeze(baseCaps),
      denialView: null,
      errorMessage: null,
      requestStatus: "idle",
      requestMessage: null,
      accessRequestId: null,
    };
  }

  const mergedCaps: Record<string, boolean> = {};
  for (const p of options.catalogPermissions ?? []) mergedCaps[p] = false;
  for (const [k, v] of Object.entries(explanation.capabilities)) mergedCaps[k] = v;
  for (const p of explanation.permissions) mergedCaps[p] = true;

  const normalizedExp: SvelteAuthzExplanation = Object.freeze({
    ...explanation,
    capabilities: Object.freeze(mergedCaps),
  });

  if (normalizedExp.allowed && normalizedExp.status === 200) {
    return {
      status: "allowed",
      explanation: normalizedExp,
      capabilities: normalizedExp.capabilities,
      denialView: null,
      errorMessage: null,
      requestStatus: "idle",
      requestMessage: null,
      accessRequestId: null,
    };
  }

  const denialView = describeAuthzDenial(normalizedExp, options);
  return {
    status: normalizedExp.status === 404 || normalizedExp.denyReason === "resource_not_found"
      ? "not_found"
      : "denied",
    explanation: normalizedExp,
    capabilities: normalizedExp.capabilities,
    denialView,
    errorMessage: denialView.summary,
    requestStatus: "idle",
    requestMessage: null,
    accessRequestId: null,
  };
}

/**
 * Creates a reactive Svelte store managing resource-level capabilities,
 * structured 403/404 attribution, diagnostic ticket generation, and 1-click
 * self-service access requests.
 */
export function createResourceAccessStore(
  options: CreateResourceAccessStoreOptions = {},
): ResourceAccessStore {
  let snapshot = deriveStateFromExplanation(options.initialExplanation ?? null, options);
  let supauthCtx = buildSupAuthContext(snapshot.explanation);
  const internal = writable<ResourceAccessState>(snapshot);

  const commit = (next: ResourceAccessState): void => {
    snapshot = next;
    supauthCtx = buildSupAuthContext(next.explanation);
    internal.set(next);
  };

  return {
    subscribe: internal.subscribe,

    can(permissionName: string): boolean {
      if (!supauthCtx) return false;
      try {
        return supauthCan(supauthCtx, supauthPermission(permissionName));
      } catch {
        return snapshot.capabilities[permissionName] === true;
      }
    },

    canAny(permissionNames: readonly string[]): boolean {
      if (!supauthCtx || permissionNames.length === 0) return false;
      try {
        return supauthCanAny(
          supauthCtx,
          permissionNames.map((p) => supauthPermission(p)),
        );
      } catch {
        return permissionNames.some((p) => snapshot.capabilities[p] === true);
      }
    },

    canAll(permissionNames: readonly string[]): boolean {
      if (!supauthCtx || permissionNames.length === 0) return false;
      try {
        return supauthCanAll(
          supauthCtx,
          permissionNames.map((p) => supauthPermission(p)),
        );
      } catch {
        return permissionNames.every((p) => snapshot.capabilities[p] === true);
      }
    },

    setLoading(): void {
      commit(deriveStateFromExplanation(null, options));
    },

    setExplanation(explanation: SvelteAuthzExplanation): void {
      commit(deriveStateFromExplanation(explanation, options));
    },

    setFromError(
      error: unknown,
      fallback: {
        readonly permission?: string;
        readonly domainType?: string;
        readonly domainId?: string;
        readonly requestId?: string;
      } = {},
    ): void {
      const parsed = parseAuthzDeniedPayload(error, {
        ...(fallback.permission !== undefined
          ? { permission: fallback.permission }
          : options.defaultPermission !== undefined
            ? { permission: options.defaultPermission }
            : {}),
        ...(fallback.domainType !== undefined
          ? { domainType: fallback.domainType }
          : options.defaultDomainType !== undefined
            ? { domainType: options.defaultDomainType }
            : {}),
        ...(fallback.domainId !== undefined
          ? { domainId: fallback.domainId }
          : options.defaultDomainId !== undefined
            ? { domainId: options.defaultDomainId }
            : {}),
        ...(fallback.requestId !== undefined ? { requestId: fallback.requestId } : {}),
      });
      if (parsed) {
        commit(deriveStateFromExplanation(parsed, options));
        return;
      }
      const message =
        error instanceof Error && error.message.trim()
          ? error.message.trim()
          : options.locale === "en-US"
            ? "Authorization check failed temporarily. Please retry."
            : "权限校验服务暂时异常，请稍后重试。";
      commit({
        ...snapshot,
        status: "error",
        errorMessage: message,
      });
    },

    async submitAccessRequest(
      reason?: string,
      overrideHandler?: (submission: AccessRequestSubmission) => Promise<AccessRequestResult>,
    ): Promise<AccessRequestResult> {
      const handler = overrideHandler ?? options.onRequestAccess;
      const exp = snapshot.explanation;
      if (!handler || !exp || !snapshot.denialView?.canRequestAccess) {
        return { ok: false, status: "ineligible" };
      }
      if (snapshot.requestStatus === "submitting") {
        return { ok: false, status: "pending" };
      }

      commit({
        ...snapshot,
        requestStatus: "submitting",
        requestMessage: null,
      });

      const firstRequiredRel = exp.requiredRelations[0];
      const trimmedReason = reason?.trim();
      try {
        const result = await handler({
          domainType: exp.domainType,
          domainId: exp.domainId,
          permission: exp.permission,
          ...(firstRequiredRel !== undefined ? { requestedRelation: firstRequiredRel } : {}),
          ...(trimmedReason ? { reason: trimmedReason } : {}),
          ...(exp.requestId !== undefined ? { requestId: exp.requestId } : {}),
        });

        if (result.ok && result.status === "already_granted") {
          commit({
            ...snapshot,
            requestStatus: "already_granted",
            requestMessage:
              result.message
              ?? (options.locale === "en-US"
                ? "Access has already been granted. Reloading..."
                : "该资源可见性已开通，正在重新加载…"),
            accessRequestId: result.accessRequestId ?? null,
          });
          await options.onRetry?.();
          return result;
        }

        if (result.ok) {
          commit({
            ...snapshot,
            requestStatus: "submitted",
            requestMessage: result.message ?? snapshot.denialView.requestSuccessText,
            accessRequestId: result.accessRequestId ?? null,
          });
          return result;
        }

        commit({
          ...snapshot,
          requestStatus: "failed",
          requestMessage:
            result.message
            ?? (options.locale === "en-US"
              ? "Could not submit access request."
              : "未能提交访问申请，请复制排障单联系管理员。"),
        });
        return result;
      } catch (cause) {
        const msg =
          cause instanceof Error && cause.message.trim()
            ? cause.message.trim()
            : options.locale === "en-US"
              ? "Access request failed due to a network error."
              : "访问申请提交失败，请稍后重试或复制排障单联系管理员。";
        commit({
          ...snapshot,
          requestStatus: "failed",
          requestMessage: msg,
        });
        return { ok: false, status: "failed", message: msg };
      }
    },

    buildDiagnosticTicket(): string {
      if (!snapshot.explanation) return "";
      return formatAuthzDiagnosticTicket(snapshot.explanation, options.locale ?? "zh-CN");
    },

    resetRequestState(): void {
      commit({
        ...snapshot,
        requestStatus: "idle",
        requestMessage: null,
      });
    },

    getSnapshot(): ResourceAccessState {
      return snapshot;
    },
  };
}

export type BatchResourceAccessStatus = "idle" | "loading" | "ready" | "error";

export interface BatchResourceAccessPayload {
  readonly ok?: boolean;
  readonly status?: number;
  readonly domainType?: string;
  readonly results: Readonly<Record<string, readonly string[]>>;
  readonly permissionCatalogVersion?: string;
  readonly permissionCatalogDigest?: string;
}

export interface BatchResourceAccessState {
  readonly status: BatchResourceAccessStatus;
  readonly domainType: string;
  readonly results: Readonly<Record<string, readonly string[]>>;
  readonly capabilitiesById: Readonly<Record<string, Readonly<Record<string, boolean>>>>;
  readonly errorMessage: string | null;
  readonly permissionCatalogVersion: string | null;
  readonly permissionCatalogDigest: string | null;
}

export interface CreateBatchResourceAccessStoreOptions {
  readonly domainType: string;
  readonly catalogPermissions?: readonly string[];
  readonly initialResults?: Readonly<Record<string, readonly string[]>>;
  readonly locale?: SvelteAuthzLocale;
}

export interface BatchResourceAccessStore extends Readable<BatchResourceAccessState> {
  can(domainId: string, permissionName: string): boolean;
  canAny(domainId: string, permissionNames: readonly string[]): boolean;
  canAll(domainId: string, permissionNames: readonly string[]): boolean;
  permissionsFor(domainId: string): readonly string[];
  capabilitiesFor(domainId: string): Readonly<Record<string, boolean>>;
  setLoading(): void;
  setResults(payload: BatchResourceAccessPayload | Readonly<Record<string, readonly string[]>>): void;
  setError(error: unknown): void;
  load(
    domainIds: readonly string[],
    fetcher: (domainIds: readonly string[]) => Promise<BatchResourceAccessPayload | Readonly<Record<string, readonly string[]>>>,
  ): Promise<void>;
  getSnapshot(): BatchResourceAccessState;
}

function isBatchPayloadEnvelope(
  input: BatchResourceAccessPayload | Readonly<Record<string, readonly string[]>>,
): input is BatchResourceAccessPayload {
  return isRecord(input) && isRecord(input["results"]) && !Array.isArray(input["results"]);
}

/**
 * Reactive Svelte store backed by 1-roundtrip `supacloud_batch_check_access` payloads,
 * eliminating N+1 authorization RPCs across multi-row data tables and card lists.
 */
export function createBatchResourceAccessStore(
  options: CreateBatchResourceAccessStoreOptions,
): BatchResourceAccessStore {
  const catalog = options.catalogPermissions ?? [];
  const emptyCaps: Record<string, boolean> = {};
  for (const p of catalog) emptyCaps[p] = false;
  const frozenEmptyCaps = Object.freeze(emptyCaps);

  let indexed = new Map<string, ReadonlySet<string>>();

  const buildState = (
    status: BatchResourceAccessStatus,
    rawMap: Readonly<Record<string, readonly string[]>>,
    meta: {
      readonly version?: string | null;
      readonly digest?: string | null;
      readonly errorMessage?: string | null;
    } = {},
  ): BatchResourceAccessState => {
    const nextIndex = new Map<string, ReadonlySet<string>>();
    const cleanResults: Record<string, readonly string[]> = {};
    const capsById: Record<string, Readonly<Record<string, boolean>>> = {};

    for (const [id, rawList] of Object.entries(rawMap)) {
      const validList = toStringList(rawList);
      cleanResults[id] = validList;
      nextIndex.set(id, new Set(validList));
      const rowCaps: Record<string, boolean> = { ...emptyCaps };
      for (const p of validList) rowCaps[p] = true;
      capsById[id] = Object.freeze(rowCaps);
    }

    indexed = nextIndex;
    return Object.freeze({
      status,
      domainType: options.domainType,
      results: Object.freeze(cleanResults),
      capabilitiesById: Object.freeze(capsById),
      errorMessage: meta.errorMessage ?? null,
      permissionCatalogVersion: meta.version ?? null,
      permissionCatalogDigest: meta.digest ?? null,
    });
  };

  let snapshot = options.initialResults
    ? buildState("ready", options.initialResults)
    : buildState("idle", {});
  const internal = writable<BatchResourceAccessState>(snapshot);

  const commit = (next: BatchResourceAccessState): void => {
    snapshot = next;
    internal.set(next);
  };

  return {
    subscribe: internal.subscribe,

    can(domainId: string, permissionName: string): boolean {
      return indexed.get(domainId)?.has(permissionName) === true;
    },

    canAny(domainId: string, permissionNames: readonly string[]): boolean {
      const set = indexed.get(domainId);
      if (!set || permissionNames.length === 0) return false;
      return permissionNames.some((p) => set.has(p));
    },

    canAll(domainId: string, permissionNames: readonly string[]): boolean {
      const set = indexed.get(domainId);
      if (!set || permissionNames.length === 0) return false;
      return permissionNames.every((p) => set.has(p));
    },

    permissionsFor(domainId: string): readonly string[] {
      return snapshot.results[domainId] ?? Object.freeze([]);
    },

    capabilitiesFor(domainId: string): Readonly<Record<string, boolean>> {
      return snapshot.capabilitiesById[domainId] ?? frozenEmptyCaps;
    },

    setLoading(): void {
      commit(
        Object.freeze({
          ...snapshot,
          status: "loading",
          errorMessage: null,
        }),
      );
    },

    setResults(payload: BatchResourceAccessPayload | Readonly<Record<string, readonly string[]>>): void {
      if (isBatchPayloadEnvelope(payload)) {
        commit(
          buildState("ready", payload.results, {
            version: payload.permissionCatalogVersion?.trim() || null,
            digest: payload.permissionCatalogDigest?.trim() || null,
          }),
        );
      } else {
        commit(buildState("ready", payload));
      }
    },

    setError(error: unknown): void {
      const msg =
        error instanceof Error && error.message.trim()
          ? error.message.trim()
          : options.locale === "en-US"
            ? "Batch permission check failed temporarily."
            : "批量权限校验暂时不可用，请稍后重试。";
      commit(
        Object.freeze({
          ...snapshot,
          status: "error",
          errorMessage: msg,
        }),
      );
    },

    async load(
      domainIds: readonly string[],
      fetcher: (domainIds: readonly string[]) => Promise<BatchResourceAccessPayload | Readonly<Record<string, readonly string[]>>>,
    ): Promise<void> {
      const uniqueIds = [...new Set(domainIds.map((id) => id.trim()).filter(Boolean))];
      if (uniqueIds.length === 0) {
        commit(buildState("ready", {}));
        return;
      }
      this.setLoading();
      try {
        const res = await fetcher(uniqueIds);
        this.setResults(res);
      } catch (err) {
        this.setError(err);
      }
    },

    getSnapshot(): BatchResourceAccessState {
      return snapshot;
    },
  };
}
