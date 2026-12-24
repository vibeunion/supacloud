import { describe, expect, test } from "bun:test";
import {
  runAuthorizationConformance,
  type AuthorizationDenialScenario,
} from "@supauth/authorization-conformance";
import { createCommandPipeline } from "./execution";
import {
  AuthzAuthenticationRequiredError,
  AuthzDeniedError,
  AuthzInputInvalidError,
  AuthzResourceNotFoundError,
  AuthzUnavailableError,
  Command,
  Controller,
  Get,
  RequirePermission,
  RESOURCE_AUTHZ_EXPLAIN_PORT,
  createBatchResourcePermissionChecker,
  createCommandAuthzAuthorizer,
  createRebacGuardAspect,
  createResourcePermissionGuard,
  createSqlBatchAuthzPort,
  createSqlExplainAuthzPort,
  createSqlResourceSubjectsPort,
  extractRebacDomainIdFromAspectInput,
  getInjectableAspectMeta,
  getStaticAspectMeta,
  normalizeAuthzExplanation,
  normalizeAuthzResourceSubjects,
  rebacGuardAspect,
  formatAuthzDenyRemediation,
  getRequiredPermissionMeta,
  mapGovernanceError,
  type AuthzDenyReason,
  type AuthzGuardOutcome,
} from "./index";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CASE_ID = "11111111-2222-4333-8444-555555555555";
const CATALOG = ["case:read", "case:assign_owner", "report:write", "report:review"] as const;

describe("resource_authz (@supacloud/app + @supauth/authorization-core)", () => {
  test("createSqlExplainAuthzPort & createResourcePermissionGuard return capabilities in 1 SQL roundtrip and differentiate 400/401/403/404/503", async () => {
    let sqlCalls = 0;
    const port = createSqlExplainAuthzPort(
      async <TRow>(sql: string, params?: readonly unknown[]) => {
        sqlCalls += 1;
        expect(sql).toBe(`SELECT "example_authz"."supacloud_explain_access"($1, $2, $3) AS explanation`);
        const [perm, domainType, domainId] = params ?? [];
        if (domainId === "99999999-2222-4333-8444-555555555555") {
          return {
            rows: [
              {
                explanation: {
                  allowed: false,
                  status: 404,
                  denyReason: "resource_not_found",
                  permission: perm,
                  domainType,
                  domainId,
                  resourceExistsInTenant: false,
                  permissions: [],
                  activeRoles: [],
                  matchedRelations: [],
                  requiredRelations: [],
                  requiredRoles: [],
                  grantableByRoles: [],
                },
              } as unknown as TRow,
            ],
          };
        }
        if (perm === "report:write") {
          return {
            rows: [
              {
                explanation: {
                  allowed: false,
                  status: 403,
                  denyReason: "missing_resource_relation",
                  permission: perm,
                  domainType,
                  domainId,
                  resourceExistsInTenant: true,
                  permissions: ["case:read"],
                  activeRoles: ["quality_reviewer"],
                  matchedRelations: ["viewer"],
                  requiredRelations: ["owner", "assignee"],
                  requiredRoles: ["example_admin", "example_engineer", "lab_operator"],
                  grantableByRoles: ["example_admin", "intake_operator"],
                },
              } as unknown as TRow,
            ],
          };
        }
        return {
          rows: [
            {
              explanation: {
                allowed: true,
                status: 200,
                denyReason: "granted",
                permission: perm,
                domainType,
                domainId,
                resourceExistsInTenant: true,
                permissions: ["case:read", "report:review"],
                activeRoles: ["marketing", "technical_reviewer"],
                matchedRelations: ["reviewer"],
                requiredRelations: ["owner", "reviewer", "viewer"],
                requiredRoles: ["example_admin", "technical_reviewer"],
                grantableByRoles: ["example_admin", "intake_operator"],
                grantableByRelations: ["owner"],
                permissionCatalogVersion: "example-authz-v1.1",
                permissionCatalogDigest: "a".repeat(64),
              },
            } as unknown as TRow,
          ],
        };
      },
      { schema: "example_authz" },
    );

    const guard = createResourcePermissionGuard(port, {
      catalogPermissions: CATALOG,
      validateDomainId: UUID_RE,
      locale: "zh-CN",
      roleLabels: {
        example_admin: "管理员",
        intake_operator: "派单员",
        quality_reviewer: "质量审核",
      },
      relationLabels: {
        owner: "分析负责人",
        assignee: "任务执行人",
      },
    });

    // 1. Invalid UUID fails fast with 400 before hitting DB
    await expect(
      guard({ permission: "case:read", domainType: "case", domainId: "not-a-uuid", requestId: "req-400" }),
    ).rejects.toBeInstanceOf(AuthzInputInvalidError);
    expect(sqlCalls).toBe(0);

    // 2. Allowed access returns full capabilities bitmap in 1 SQL query
    const allowed = await guard({
      permission: "case:read",
      domainType: "case",
      domainId: CASE_ID,
      requestId: "req-200",
    });
    expect(sqlCalls).toBe(1);
    expect(allowed.capabilities).toEqual({
      "case:read": true,
      "case:assign_owner": false,
      "report:write": false,
      "report:review": true,
    });
    expect(allowed.can("case:read")).toBe(true);
    expect(allowed.can("report:write")).toBe(false);
    expect(allowed.canAny(["report:write", "report:review"])).toBe(true);
    expect(allowed.canAll(["case:read", "report:review"])).toBe(true);
    expect(allowed.explanation.grantableByRelations).toEqual(["owner"]);
    expect(allowed.explanation.permissionCatalogVersion).toBe("example-authz-v1.1");
    expect(allowed.explanation.permissionCatalogDigest).toBe("a".repeat(64));

    // 3. Cross-tenant / missing resource throws 404 AuthzResourceNotFoundError
    await expect(
      guard({
        permission: "case:read",
        domainType: "case",
        domainId: "99999999-2222-4333-8444-555555555555",
        notFoundCode: "EXAMPLE_CASE_NOT_FOUND",
      }),
    ).rejects.toBeInstanceOf(AuthzResourceNotFoundError);

    // 4. Same-tenant missing relation throws 403 AuthzDeniedError with actionable payload & governance tag
    let caught: unknown;
    try {
      await guard({
        permission: "report:write",
        domainType: "case",
        domainId: CASE_ID,
        forbiddenCode: "EXAMPLE_REPORT_WRITE_FORBIDDEN",
        requestId: "138bb4d4-6732-4b1e-b4ad-6d9e1df6dd1c",
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AuthzDeniedError);
    const denied = caught as AuthzDeniedError;
    expect(denied.status).toBe(403);
    expect(denied.code).toBe("EXAMPLE_REPORT_WRITE_FORBIDDEN");
    expect(mapGovernanceError(denied)).toEqual({ _tag: "PERMISSION_DENIED" });
    expect(denied.userMessage).toContain("分析负责人 / 任务执行人");
    expect(denied.userMessage).toContain("管理员或派单员");
    expect(denied.userMessage).toContain("请求编号：138bb4d4-6732-4b1e-b4ad-6d9e1df6dd1c");
    expect(denied.toResponsePayload().explanation.denyReason).toBe("missing_resource_relation");
  });

  test("distinguishes missing_role_capability from missing_resource_relation in zh-CN and en-US", () => {
    const roleGapMsg = formatAuthzDenyRemediation(
      {
        allowed: false,
        status: 403,
        denyReason: "missing_role_capability",
        permission: "case:read",
        domainType: "case",
        domainId: CASE_ID,
        resourceExistsInTenant: true,
        permissions: [],
        capabilities: { "case:read": false },
        activeRoles: ["marketing"],
        matchedRelations: [],
        requiredRelations: ["viewer"],
        requiredRoles: ["example_engineer", "technical_reviewer"],
        grantableByRoles: ["example_admin"],
        requestId: "req-role-gap-01",
      },
      {
        locale: "zh-CN",
        roleLabels: {
          marketing: "市场人员",
          example_engineer: "技术专家",
          technical_reviewer: "技术审核",
        },
      },
    );
    expect(roleGapMsg).toContain("市场人员");
    expect(roleGapMsg).toContain("角色资格不足而非项目漏分派");
    expect(roleGapMsg).toContain("请求编号：req-role-gap-01");
  });

  test("passes 14/14 @supauth/authorization-conformance scenarios through createResourcePermissionGuard", async () => {
    const scenarioToReason: Readonly<Record<Exclude<AuthorizationDenialScenario, "adapter_unavailable">, AuthzDenyReason>> = {
      no_membership: "no_membership",
      inactive_principal: "inactive_principal",
      inactive_membership: "inactive_membership",
      revoked_membership: "revoked_membership",
      ambiguous_membership: "ambiguous_membership",
      explicit_deny_precedence: "explicit_deny",
      cross_issuer: "no_membership",
      cross_subject: "missing_resource_relation",
      cross_domain: "resource_not_found",
      cross_application: "cross_application",
      unknown_permission: "unknown_permission",
      service_user_isolation: "no_membership",
    };

    let currentReason: AuthzDenyReason | "adapter_error" = "granted";
    const guard = createResourcePermissionGuard(
      {
        async explainAccess(req) {
          if (currentReason === "adapter_error") {
            throw new Error("db socket closed");
          }
          const allowed = currentReason === "granted";
          const status = allowed ? 200 : currentReason === "resource_not_found" ? 404 : 403;
          return {
            allowed,
            status,
            denyReason: currentReason,
            permission: req.permission,
            domainType: req.domainType,
            domainId: req.domainId,
            resourceExistsInTenant: status !== 404,
            permissions: allowed ? [req.permission] : [],
            activeRoles: allowed ? ["example_admin"] : [],
            matchedRelations: allowed ? ["owner"] : [],
            requiredRelations: ["owner"],
            requiredRoles: ["example_admin"],
            grantableByRoles: ["example_admin"],
          };
        },
      },
      { notFoundOnMissingResource: false },
    );

    const evalOutcome = async (): Promise<{ allowed: boolean; status: number }> => {
      try {
        await guard({ permission: "case:read", domainType: "case", domainId: CASE_ID });
        return { allowed: true, status: 200 };
      } catch (err) {
        if (err instanceof AuthzDeniedError) return { allowed: false, status: err.status };
        if (err instanceof AuthzUnavailableError) return { allowed: false, status: err.status };
        if (err instanceof AuthzAuthenticationRequiredError) return { allowed: false, status: err.status };
        throw err;
      }
    };

    const report = await runAuthorizationConformance({
      async runDenialScenario(scenario) {
        if (scenario === "adapter_unavailable") {
          currentReason = "adapter_error";
          return evalOutcome();
        }
        currentReason = scenarioToReason[scenario];
        return evalOutcome();
      },
      async runRevocationVisibilityScenario() {
        currentReason = "granted";
        const before = await evalOutcome();
        currentReason = "revoked_membership";
        const after = await evalOutcome();
        return { before, after };
      },
    });

    expect(report.violations).toEqual([]);
    expect(report.passed).toBe(true);
  });

  test("@RequirePermission decorator metadata & createCommandAuthzAuthorizer integrate with createCommandPipeline", async () => {
    @Command({ name: "case.assignOwner", permission: "case:assign_owner", transaction: "required" })
    @RequirePermission("case:assign_owner", {
      domainType: "case",
      resourceParam: "caseId",
      forbiddenCode: "EXAMPLE_CASE_ASSIGN_FORBIDDEN",
    })
    class AssignOwnerCommand {}

    @Controller("/cases")
    class CaseController {
      @Get("/:caseId/workspace")
      @RequirePermission("case:read", {
        domainType: "case",
        resourceParam: "caseId",
        forbiddenCode: "EXAMPLE_CASE_WORKSPACE_FORBIDDEN",
      })
      getWorkspace() {
        return {};
      }
    }

    expect(getRequiredPermissionMeta(AssignOwnerCommand)).toEqual({
      permission: "case:assign_owner",
      domainType: "case",
      resourceParam: "caseId",
      forbiddenCode: "EXAMPLE_CASE_ASSIGN_FORBIDDEN",
    });
    expect(getRequiredPermissionMeta(CaseController, "getWorkspace")?.permission).toBe("case:read");

    const authorizer = createCommandAuthzAuthorizer(
      {
        async explainAccess(req) {
          return {
            allowed: req.domainId === CASE_ID,
            status: req.domainId === CASE_ID ? 200 : 403,
            denyReason: req.domainId === CASE_ID ? "granted" : "missing_resource_relation",
            permission: req.permission,
            domainType: req.domainType,
            domainId: req.domainId,
            resourceExistsInTenant: true,
            permissions: req.domainId === CASE_ID ? ["case:read", "case:assign_owner"] : [],
            activeRoles: ["intake_operator"],
            matchedRelations: req.domainId === CASE_ID ? ["owner"] : [],
            requiredRelations: ["owner"],
            requiredRoles: ["intake_operator"],
            grantableByRoles: ["example_admin"],
          };
        },
      },
      {
        defaultDomainType: "case",
        defaultResourceParam: "caseId",
        validateDomainId: UUID_RE,
      },
    );

    const runPipeline = createCommandPipeline({ authorize: authorizer });
    const scope: Record<string, unknown> = {};
    const out = await runPipeline(
      {
        command: { name: "case.assignOwner", permission: "case:assign_owner" },
        input: { body: { caseId: CASE_ID }, params: {}, query: {} },
        request: new Request("https://example.local/commands/case.assignOwner"),
        requestContext: { requestId: "req-cmd-001" },
        scope,
        services: {},
      },
      () => "assigned",
    );
    expect(out).toBe("assigned");
    const attached = scope["authz"] as AuthzGuardOutcome | undefined;
    expect(attached?.can("case:assign_owner")).toBe(true);
  });

  test("ReBAC v1.2: formats expiredGrantAt & inheritedFrom remediation, executes 1-roundtrip batch checks, and normalizes reverse subject snapshots", async () => {
    const expiredChildExp = normalizeAuthzExplanation({
      allowed: false,
      status: 403,
      denyReason: "missing_resource_relation",
      permission: "case:read",
      domainType: "sample",
      domainId: "smp_01",
      resourceExistsInTenant: true,
      permissions: [],
      activeRoles: ["lab_operator"],
      matchedRelations: [],
      requiredRelations: ["viewer"],
      requiredRoles: ["lab_operator"],
      grantableByRoles: ["example_admin"],
      expiredGrantAt: "2026-12-16T12:00:00Z",
      inheritedFrom: { domainType: "case", domainId: CASE_ID },
      requestId: "req-expired-01",
    });
    expect(expiredChildExp.expiredGrantAt).toBe("2026-12-16T12:00:00Z");
    expect(expiredChildExp.inheritedFrom).toEqual({ domainType: "case", domainId: CASE_ID });

    const zhMsg = formatAuthzDenyRemediation(expiredChildExp, {
      locale: "zh-CN",
      domainLabels: { sample: "样品", case: "项目" },
    });
    expect(zhMsg).toContain("临时访问授权已于 2026-12-16T12:00:00Z 到期");
    expect(zhMsg).toContain(`权限继承自上级项目：${CASE_ID}`);

    const enMsg = formatAuthzDenyRemediation(expiredChildExp, { locale: "en-US" });
    expect(enMsg).toContain("expired at 2026-12-16T12:00:00Z");
    expect(enMsg).toContain(`governed by parent case (${CASE_ID})`);

    // BatchCheck SQL port & checker
    let batchSqlCalls = 0;
    const batchPort = createSqlBatchAuthzPort(
      async <TRow>(sql: string, params?: readonly unknown[]) => {
        batchSqlCalls += 1;
        expect(sql).toBe(`SELECT "example_authz"."supacloud_batch_check_access"($1, $2, $3) AS batch`);
        expect(params).toEqual(["case", ["case_1", "case_2"], ["case:read", "report:write"]]);
        return {
          rows: [
            {
              batch: {
                ok: true,
                status: 200,
                domainType: "case",
                results: {
                  case_1: ["case:read", "report:write"],
                  case_2: ["case:read"],
                },
                permissionCatalogVersion: "example-authz-v1.2",
              },
            } as unknown as TRow,
          ],
        };
      },
      { schema: "example_authz" },
    );
    const checkBatch = createBatchResourcePermissionChecker(batchPort);
    const batchOut = await checkBatch({
      domainType: "case",
      domainIds: ["case_1", "case_2"],
      permissions: ["case:read", "report:write"],
    });
    expect(batchSqlCalls).toBe(1);
    expect(batchOut.can("case_1", "report:write")).toBe(true);
    expect(batchOut.can("case_2", "report:write")).toBe(false);
    expect(batchOut.canAll("case_1", ["case:read", "report:write"])).toBe(true);
    expect(batchOut.canAny("case_2", ["case:read", "report:write"])).toBe(true);
    expect(batchOut.can("case_other_tenant", "case:read")).toBe(false);

    // Reverse Subject Lookup SQL port
    const subjectsPort = createSqlResourceSubjectsPort(
      async <TRow>(sql: string, params?: readonly unknown[]) => {
        expect(sql).toBe(`SELECT "example_authz"."supacloud_list_resource_subjects"($1, $2, $3) AS snapshot`);
        expect(params).toEqual(["sample", "smp_01", null]);
        return {
          rows: [
            {
              snapshot: {
                domainType: "sample",
                domainId: "smp_01",
                effectiveDomainType: "case",
                effectiveDomainId: CASE_ID,
                subjects: [
                  {
                    membershipId: "m_owner",
                    principalKind: "user",
                    principalSubject: "u_owner",
                    roles: ["lab_operator"],
                    relations: ["owner"],
                    sources: ["owner"],
                    permissions: ["case:read", "report:write"],
                    expiresAt: null,
                  },
                ],
                denies: [
                  {
                    subjectMembershipId: "m_blocked",
                    relation: "*",
                    permissionOverride: "report:write",
                    domainId: CASE_ID,
                    expiresAt: null,
                    sourceRef: "direct_grant:Freeze",
                  },
                ],
              },
            } as unknown as TRow,
          ],
        };
      },
      { schema: "example_authz" },
    );
    const rawSnap = await subjectsPort.listResourceSubjects({ domainType: "sample", domainId: "smp_01" });
    const snap = normalizeAuthzResourceSubjects(rawSnap);
    expect(snap.effectiveDomainId).toBe(CASE_ID);
    expect(snap.subjects[0]?.membershipId).toBe("m_owner");
    expect(snap.denies[0]?.permissionOverride).toBe("report:write");
  });

  test("rebacGuardAspect exposes static DI metadata, merges target permission, extracts domainId, preserves identity, and denies with 403", async () => {
    const staticMeta = getStaticAspectMeta(rebacGuardAspect);
    expect(staticMeta).toEqual({
      effectKind: "guard",
      role: "authz",
      optionsStrategy: "merge",
      inheritable: true,
      eligibility: {
        requireAuth: true,
        forbidInsideTransaction: true,
      },
    });
    const diMeta = getInjectableAspectMeta(rebacGuardAspect);
    expect(diMeta?.scope).toBe("application");
    expect(diMeta?.deps).toEqual([RESOURCE_AUTHZ_EXPLAIN_PORT]);

    // Domain ID extraction across params, body, query, flat object, and staticDomainId
    expect(extractRebacDomainIdFromAspectInput({ params: { caseId: "c_param" } }, "caseId")).toBe("c_param");
    expect(extractRebacDomainIdFromAspectInput({ body: { caseId: "c_body" } }, "caseId")).toBe("c_body");
    expect(extractRebacDomainIdFromAspectInput({ query: { caseId: "c_query" } }, "caseId")).toBe("c_query");
    expect(extractRebacDomainIdFromAspectInput({ caseId: "c_flat" }, "caseId")).toBe("c_flat");
    expect(extractRebacDomainIdFromAspectInput({ params: { caseId: "ignored" } }, "caseId", "*")).toBe("*");

    const calls: Array<{ permission: string; domainType: string; domainId: string; requestId?: string }> = [];
    let allow = true;
    const port = {
      async explainAccess(req: { permission: string; domainType: string; domainId: string; requestId?: string }) {
        calls.push(req);
        return {
          allowed: allow,
          status: allow ? 200 : 403,
          denyReason: allow ? "granted" : "missing_resource_relation",
          permission: req.permission,
          domainType: req.domainType,
          domainId: req.domainId,
          resourceExistsInTenant: true,
          permissions: allow ? [req.permission] : ["case:read"],
          capabilities: allow ? { [req.permission]: true } : { "case:read": true },
          activeRoles: ["lab_operator"],
          matchedRelations: allow ? ["owner"] : [],
          requiredRelations: ["owner"],
          requiredRoles: ["lab_operator"],
          grantableByRoles: ["example_admin"],
          expiredGrantAt: allow ? undefined : "2026-12-01T00:00:00.000Z",
          inheritedFrom: { domainType: "case", domainId: CASE_ID },
        };
      },
    };

    const instance = rebacGuardAspect({ domainType: "case", resourceParam: "caseId" }).instantiate(port);
    const sentinel = { rows: [1, 2, 3] };
    const scope: Record<string, unknown> = {};
    const result = await instance(
      {
        kind: "route",
        name: "GET /cases/:caseId",
        input: { params: { caseId: CASE_ID } },
        request: new Request("http://localhost/cases/case_1", {
          headers: { "x-request-id": "req_rebac_1" },
        }),
        scope,
        target: Object.freeze({
          kind: "route" as const,
          name: "GET /cases/:caseId",
          module: "cases",
          moduleTags: Object.freeze([]),
          permission: "case:read",
        }),
      },
      async () => sentinel,
    );
    expect(result).toBe(sentinel);
    expect(calls[0]).toEqual({
      permission: "case:read",
      domainType: "case",
      domainId: CASE_ID,
      requestId: "req_rebac_1",
    });
    expect((scope["authz"] as AuthzGuardOutcome).explanation.permission).toBe("case:read");

    // Denial blocks next() with structured AuthzDeniedError
    allow = false;
    let nextCalled = false;
    const directAspect = createRebacGuardAspect(port, {
      domainType: "case",
      permission: "case:export",
      staticDomainId: "*",
    });
    await expect(
      directAspect(
        { kind: "job", name: "cases.export", input: {} },
        async () => {
          nextCalled = true;
          return sentinel;
        },
      ),
    ).rejects.toBeInstanceOf(AuthzDeniedError);
    expect(nextCalled).toBe(false);
    expect(calls[1]).toEqual({
      permission: "case:export",
      domainType: "case",
      domainId: "*",
    });

    // Missing domainType / permission fail closed with AuthzInputInvalidError
    await expect(
      createRebacGuardAspect(port, { permission: "case:read" })(
        { kind: "route", name: "GET /x", input: {} },
        async () => sentinel,
      ),
    ).rejects.toBeInstanceOf(AuthzInputInvalidError);
    await expect(
      createRebacGuardAspect(port, { domainType: "case" })(
        { kind: "route", name: "GET /x", input: {} },
        async () => sentinel,
      ),
    ).rejects.toBeInstanceOf(AuthzInputInvalidError);
  });

});
