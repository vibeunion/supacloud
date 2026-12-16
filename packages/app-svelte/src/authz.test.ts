import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Component } from "svelte";
import { compile } from "svelte/compiler";
import { render } from "svelte/server";
import {
  createResourceAccessStore,
  describeAuthzDenial,
  formatAuthzDiagnosticTicket,
  parseAuthzDeniedPayload,
  type AccessRequestSubmission,
  type PermissionBoundaryProps,
  type SvelteAuthzExplanation,
} from "./index";

describe("@supacloud/app-svelte resource RBAC + ReBAC boundary & store", () => {
  test("parses structured AuthzDeniedError payloads, nested response bodies, and legacy HTTP error codes accurately", () => {
    const structured = parseAuthzDeniedPayload({
      status: 403,
      code: "AUTHZ_FORBIDDEN",
      requestId: "138bb4d4-6732-4b1e-b4ad-6d9e1df6dd1c",
      explanation: {
        allowed: false,
        status: 403,
        denyReason: "missing_resource_relation",
        permission: "case:read",
        domainType: "case",
        domainId: "case_901",
        resourceExistsInTenant: true,
        permissions: [],
        capabilities: { "case:read": false, "case:review": false },
        activeRoles: ["technical_reviewer"],
        matchedRelations: [],
        requiredRelations: ["technical_reviewer", "collaborator"],
        requiredRoles: ["technical_reviewer", "quality_reviewer", "admin"],
        grantableByRoles: ["dispatcher", "admin"],
      },
    });
    expect(structured).not.toBeNull();
    expect(structured?.denyReason).toBe("missing_resource_relation");
    expect(structured?.requestId).toBe("138bb4d4-6732-4b1e-b4ad-6d9e1df6dd1c");
    expect(structured?.grantableByRoles).toEqual(["dispatcher", "admin"]);

    // Legacy example-app HTTP 403 without explanation falls back deterministically
    const legacyRoleDeny = parseAuthzDeniedPayload(
      {
        status: 403,
        code: "EXAMPLE_DOMAIN_FORBIDDEN",
        requestId: "req-legacy-role",
      },
      { permission: "case:sign", domainType: "case", domainId: "case_902" },
    );
    expect(legacyRoleDeny?.denyReason).toBe("missing_role_capability");
    expect(legacyRoleDeny?.permission).toBe("case:sign");
    expect(legacyRoleDeny?.requestId).toBe("req-legacy-role");

    const legacy404 = parseAuthzDeniedPayload(
      { status: 404, code: "NOT_FOUND" },
      { domainType: "case", domainId: "case_other_tenant" },
    );
    expect(legacy404?.denyReason).toBe("resource_not_found");
    expect(legacy404?.resourceExistsInTenant).toBe(false);
  });

  test("distinguishes missing resource assignment (self-service eligible) from role qualification gap & explicit deny in zh-CN and en-US", () => {
    const missingRelation: SvelteAuthzExplanation = {
      allowed: false,
      status: 403,
      denyReason: "missing_resource_relation",
      permission: "case:read",
      domainType: "case",
      domainId: "case_101",
      resourceExistsInTenant: true,
      permissions: [],
      capabilities: {},
      activeRoles: ["lab_operator"],
      matchedRelations: [],
      requiredRelations: ["task_assignee", "collaborator"],
      requiredRoles: ["lab_operator", "technical_reviewer", "admin"],
      grantableByRoles: ["dispatcher", "admin"],
      requestId: "138bb4d4-6732-4b1e-b4ad-6d9e1df6dd1c",
    };

    const zhRelationView = describeAuthzDenial(missingRelation, {
      locale: "zh-CN",
      roleLabels: {
        lab_operator: "实验员",
        dispatcher: "派单员",
        admin: "系统管理员",
      },
      relationLabels: {
        task_assignee: "任务执行人",
        collaborator: "项目协作者",
      },
    });
    expect(zhRelationView.canRequestAccess).toBe(true);
    expect(zhRelationView.title).toContain("未获该项目可见性授权");
    expect(zhRelationView.remediation).toContain("派单员 / 系统管理员");
    expect(zhRelationView.requiredRelationBadges).toEqual(["任务执行人", "项目协作者"]);
    expect(zhRelationView.diagnosticTicket).toContain("138bb4d4-6732-4b1e-b4ad-6d9e1df6dd1c");

    const roleGap: SvelteAuthzExplanation = {
      ...missingRelation,
      denyReason: "missing_role_capability",
      permission: "case:sign",
      activeRoles: ["marketing"],
      requiredRoles: ["authorized_signatory", "admin"],
    };
    const zhRoleGapView = describeAuthzDenial(roleGap, {
      locale: "zh-CN",
      roleLabels: {
        marketing: "市场专员",
        authorized_signatory: "授权签字人",
        admin: "系统管理员",
      },
    });
    expect(zhRoleGapView.canRequestAccess).toBe(false);
    expect(zhRoleGapView.remediation).toContain("角色资格问题而非项目漏分派");
    expect(zhRoleGapView.remediation).toContain("授权签字人、系统管理员");

    const enExplicitDeny = describeAuthzDenial(
      {
        ...missingRelation,
        denyReason: "explicit_deny",
      },
      { locale: "en-US" },
    );
    expect(enExplicitDeny.canRequestAccess).toBe(false);
    expect(enExplicitDeny.badgeLabel).toBe("Explicit Deny Policy");
    expect(formatAuthzDiagnosticTicket(missingRelation, "en-US")).toContain("Deny Reason: missing_resource_relation");
  });

  test("createResourceAccessStore delegates can/canAny/canAll to @supauth/authorization-core and orchestrates self-service access requests + auto-retry", async () => {
    const submissions: AccessRequestSubmission[] = [];
    let retried = 0;

    const store = createResourceAccessStore({
      catalogPermissions: ["case:read", "case:review", "case:sign"],
      defaultPermission: "case:read",
      defaultDomainType: "case",
      defaultDomainId: "case_500",
      onRequestAccess: async (submission) => {
        submissions.push(submission);
        if (submission.reason === "already-open") {
          return { ok: true, status: "already_granted", accessRequestId: 42 };
        }
        return { ok: true, status: "pending", accessRequestId: 99 };
      },
      onRetry: () => {
        retried += 1;
      },
    });

    expect(store.getSnapshot().status).toBe("loading");
    expect(store.can("case:read")).toBe(false);

    // 1) Load denied state via setFromError -> submit access request
    store.setFromError({
      status: 403,
      requestId: "req-500",
      explanation: {
        allowed: false,
        status: 403,
        denyReason: "missing_resource_relation",
        permission: "case:read",
        domainType: "case",
        domainId: "case_500",
        resourceExistsInTenant: true,
        permissions: [],
        capabilities: {},
        activeRoles: ["technical_reviewer"],
        matchedRelations: [],
        requiredRelations: ["technical_reviewer"],
        requiredRoles: ["technical_reviewer"],
        grantableByRoles: ["dispatcher"],
      },
    });

    expect(store.getSnapshot().status).toBe("denied");
    const submitRes = await store.submitAccessRequest("  跨组协助复核  ");
    expect(submitRes.ok).toBe(true);
    expect(submissions[0]).toEqual({
      domainType: "case",
      domainId: "case_500",
      permission: "case:read",
      requestedRelation: "technical_reviewer",
      reason: "跨组协助复核",
      requestId: "req-500",
    });
    expect(store.getSnapshot().requestStatus).toBe("submitted");
    expect(store.getSnapshot().accessRequestId).toBe(99);

    // 2) `already_granted` triggers `onRetry` automatically
    store.resetRequestState();
    await store.submitAccessRequest("already-open");
    expect(store.getSnapshot().requestStatus).toBe("already_granted");
    expect(retried).toBe(1);

    // 3) Upgrade to allowed explanation -> @supauth/authorization-core can/canAny/canAll evaluate cleanly
    store.setExplanation({
      allowed: true,
      status: 200,
      denyReason: "granted",
      permission: "case:read",
      domainType: "case",
      domainId: "case_500",
      resourceExistsInTenant: true,
      permissions: ["case:read", "case:review"],
      capabilities: { "case:read": true, "case:review": true },
      activeRoles: ["marketing", "technical_reviewer"],
      matchedRelations: ["technical_reviewer"],
      requiredRelations: ["technical_reviewer"],
      requiredRoles: ["technical_reviewer"],
      grantableByRoles: ["dispatcher"],
    });

    expect(store.getSnapshot().status).toBe("allowed");
    expect(store.can("case:read")).toBe(true);
    expect(store.can("case:review")).toBe(true);
    expect(store.can("case:sign")).toBe(false);
    expect(store.canAny(["case:sign", "case:review"])).toBe(true);
    expect(store.canAll(["case:read", "case:review"])).toBe(true);
    expect(store.canAll(["case:read", "case:sign"])).toBe(false);
  });

  test("compiles and SSR-renders PermissionBoundary.svelte in Svelte 5 across denied, sub-permission guard, and allowed states", async () => {
    const sveltePath = resolve(import.meta.dir, "PermissionBoundary.svelte");
    const svelteSource = await readFile(sveltePath, "utf8");
    const compiled = compile(svelteSource, {
      filename: sveltePath,
      generate: "server",
      dev: false,
    });
    expect(compiled.warnings.filter((w) => w.code.startsWith("a11y"))).toEqual([]);

    // Import the compiled SSR module dynamically via data URL with local authz module bridged
    const authzMod = await import("./authz");
    const globalRef = globalThis as Record<string, unknown>;
    globalRef["__supacloudTestAuthz"] = authzMod;
    const rewrittenJs = compiled.js.code.replace(
      /import\s*\{\s*describeAuthzDenial\s*\}\s*from\s*["']\.\/authz\.js["'];?/,
      `const { describeAuthzDenial } = globalThis.__supacloudTestAuthz;`,
    );
    const modUrl = `data:text/javascript;base64,${Buffer.from(rewrittenJs, "utf8").toString("base64")}`;
    const imported = (await import(modUrl)) as {
      default: Component<PermissionBoundaryProps>;
    };

    try {
      // 1) Denied state with self-service request form & requestId
      const deniedStore = createResourceAccessStore({
        initialExplanation: {
          allowed: false,
          status: 403,
          denyReason: "missing_resource_relation",
          permission: "case:read",
          domainType: "case",
          domainId: "case_88",
          resourceExistsInTenant: true,
          permissions: [],
          capabilities: {},
          activeRoles: ["technical_reviewer"],
          matchedRelations: [],
          requiredRelations: ["technical_reviewer"],
          requiredRoles: ["technical_reviewer"],
          grantableByRoles: ["dispatcher"],
          requestId: "138bb4d4-6732-4b1e-b4ad-6d9e1df6dd1c",
        },
      });

      const deniedProps: PermissionBoundaryProps = {
        store: deniedStore,
        onRequestAccess: async () => ({ ok: true, status: "pending" }),
      };
      const deniedHtml = render(imported.default, { props: deniedProps }).body;
      expect(deniedHtml).toContain('data-deny-reason="missing_resource_relation"');
      expect(deniedHtml).toContain("138bb4d4-6732-4b1e-b4ad-6d9e1df6dd1c");
      expect(deniedHtml).toContain("申请项目可见性");
      expect(deniedHtml).toContain("复制排障单");

      // 2) Allowed workspace state, but nested `require="case:sign"` blocks unauthorized action cleanly
      const partialStore = createResourceAccessStore({
        initialExplanation: {
          allowed: true,
          status: 200,
          denyReason: "granted",
          permission: "case:read",
          domainType: "case",
          domainId: "case_88",
          resourceExistsInTenant: true,
          permissions: ["case:read"],
          capabilities: { "case:read": true, "case:sign": false },
          activeRoles: ["technical_reviewer"],
          matchedRelations: ["technical_reviewer"],
          requiredRelations: ["technical_reviewer"],
          requiredRoles: ["technical_reviewer"],
          grantableByRoles: ["dispatcher"],
        },
      });
      const subGuardHtml = render(imported.default, {
        props: {
          store: partialStore,
          require: "case:sign",
        } satisfies PermissionBoundaryProps,
      }).body;
      expect(subGuardHtml).toContain("case:sign");
      expect(subGuardHtml).toContain("当前账号角色不具备该操作资格");
    } finally {
      delete globalRef["__supacloudTestAuthz"];
    }
  });
});
