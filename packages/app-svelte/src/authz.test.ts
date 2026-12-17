import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Component } from "svelte";
import { compile } from "svelte/compiler";
import { render } from "svelte/server";
import {
  createBatchResourceAccessStore,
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

    // Nested error.details / metadata.explanation envelopes with ReBAC v1.1 fields
    const nestedRebac = parseAuthzDeniedPayload({
      requestId: "req-rebac-v11",
      metadata: {
        explanation: {
          allowed: false,
          status: 403,
          denyReason: "missing_resource_relation",
          permission: "case:read",
          domainType: "case",
          domainId: "case_v11",
          resourceExistsInTenant: true,
          permissions: [],
          capabilities: {},
          activeRoles: ["engineer"],
          matchedRelations: [],
          requiredRelations: ["collaborator"],
          requiredRoles: ["engineer"],
          grantableByRoles: ["admin"],
          grantableByRelations: ["owner"],
          permissionCatalogVersion: "authz-v1",
          permissionCatalogDigest: "036d7b04613f35c4",
        },
      },
    });
    expect(nestedRebac?.grantableByRelations).toEqual(["owner"]);
    expect(nestedRebac?.permissionCatalogVersion).toBe("authz-v1");
    expect(nestedRebac?.permissionCatalogDigest).toBe("036d7b04613f35c4");
    const rebacView = describeAuthzDenial(nestedRebac!, {
      locale: "zh-CN",
      roleLabels: { admin: "系统管理员" },
      relationLabels: { owner: "项目负责人", collaborator: "协同成员" },
    });
    expect(rebacView.grantableByRelationBadges).toEqual(["项目负责人"]);
    expect(rebacView.grantableByBadges).toEqual(["系统管理员", "项目负责人"]);
    expect(rebacView.remediation).toContain("委托审批");
    expect(rebacView.diagnosticTicket).toContain("可委托审批关系: owner");
    expect(rebacView.diagnosticTicket).toContain("权限目录版本: authz-v1");
    expect(rebacView.diagnosticTicket).toContain("权限目录摘要: 036d7b04613f35c4");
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

  test("ReBAC v1.2: surfaces expiredGrantAt renewal CTA & inheritedFrom child-domain attribution and powers multi-row tables via createBatchResourceAccessStore", async () => {
    const expiredPayload = parseAuthzDeniedPayload({
      status: 403,
      requestId: "req-v12-ttl",
      explanation: {
        allowed: false,
        status: 403,
        denyReason: "missing_resource_relation",
        permission: "case:read",
        domainType: "sample",
        domainId: "smp_77",
        resourceExistsInTenant: true,
        permissions: [],
        capabilities: {},
        activeRoles: ["lab_operator"],
        matchedRelations: [],
        requiredRelations: ["viewer"],
        requiredRoles: ["lab_operator"],
        grantableByRoles: ["admin"],
        grantableByRelations: ["owner"],
        expiredGrantAt: "2026-12-16T08:30:00Z",
        inheritedFrom: { domainType: "case", domainId: "case_77" },
      },
    });
    expect(expiredPayload?.expiredGrantAt).toBe("2026-12-16T08:30:00Z");
    expect(expiredPayload?.inheritedFrom).toEqual({ domainType: "case", domainId: "case_77" });

    const zhRenewal = describeAuthzDenial(expiredPayload!, {
      locale: "zh-CN",
      domainLabels: { sample: "样品", case: "项目" },
    });
    expect(zhRenewal.badgeLabel).toBe("临时授权已到期");
    expect(zhRenewal.requestButtonLabel).toBe("重新申请授权");
    expect(zhRenewal.summary).toContain("2026-12-16T08:30:00Z");
    expect(zhRenewal.summary).toContain("继承自上级项目（case_77）");
    expect(zhRenewal.diagnosticTicket).toContain("继承自父级资源: case/case_77");
    expect(zhRenewal.diagnosticTicket).toContain("临时授权到期时间: 2026-12-16T08:30:00Z");

    const enRenewal = describeAuthzDenial(expiredPayload!, { locale: "en-US" });
    expect(enRenewal.badgeLabel).toBe("Temporary Access Expired");
    expect(enRenewal.requestButtonLabel).toBe("Renew Access");

    // Multi-row batch store
    let fetchCount = 0;
    const batchStore = createBatchResourceAccessStore({
      domainType: "case",
      catalogPermissions: ["case:read", "report:write", "report:review"],
    });
    expect(batchStore.getSnapshot().status).toBe("idle");

    await batchStore.load(["case_1", "case_2", "case_1"], async (ids) => {
      fetchCount += 1;
      expect(ids).toEqual(["case_1", "case_2"]);
      return {
        ok: true,
        status: 200,
        domainType: "case",
        results: {
          case_1: ["case:read", "report:write"],
          case_2: ["case:read"],
        },
        permissionCatalogVersion: "v1.2",
        permissionCatalogDigest: "digest-123",
      };
    });

    expect(fetchCount).toBe(1);
    expect(batchStore.getSnapshot().status).toBe("ready");
    expect(batchStore.getSnapshot().permissionCatalogVersion).toBe("v1.2");
    expect(batchStore.can("case_1", "report:write")).toBe(true);
    expect(batchStore.can("case_2", "report:write")).toBe(false);
    expect(batchStore.canAny("case_2", ["report:write", "case:read"])).toBe(true);
    expect(batchStore.canAll("case_1", ["case:read", "report:write"])).toBe(true);
    expect(batchStore.capabilitiesFor("case_2")).toEqual({
      "case:read": true,
      "report:write": false,
      "report:review": false,
    });
  });

});
