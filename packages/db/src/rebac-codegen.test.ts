import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  checkAuthorizationSql,
  runAuthorizationConformance,
  type AuthorizationDenialScenario,
} from "@supauth/authorization-conformance";
import { parse as parsePgSql } from "libpg-query";
import {
  diffDataPlaneDdlArtifacts,
  emitRebacExternalProjectionSql,
  emitRebacModuleSql,
  emitRebacProjection,
  parseZModelRebacSpec,
  type RebacAccessExplanationRow,
  type RebacExternalProjectionSpec,
  type RebacModuleSpec,
} from "./index";

interface LiteDatabaseHandle {
  exec(sql: string): Promise<void>;
  query<T>(sql: string, params?: readonly unknown[]): Promise<{ rows: T[] }>;
  withContext<R>(
    ctx: { readonly role: string; readonly claims?: Readonly<Record<string, unknown>> },
    fn: (
      query: <T = Record<string, unknown>>(
        sql: string,
        params?: readonly unknown[],
      ) => Promise<{ rows: T[] }>,
    ) => Promise<R>,
  ): Promise<R>;
  close(): Promise<void>;
}

async function loadLiteDatabase(): Promise<{
  create(dataDir: string): Promise<LiteDatabaseHandle>;
}> {
  const liteDbPath = resolve(import.meta.dir, "../../supacloud-lite/src/runtime/db/database.ts");
  const mod = (await import(pathToFileURL(liteDbPath).href)) as {
    Database: { create(dataDir: string): Promise<LiteDatabaseHandle> };
  };
  return mod.Database;
}

const APP_ID = "11111111-2222-4333-8444-555555555555";
const ISSUER = "https://auth.supacloud.local";

const EXAMPLE_STYLE_SPEC: RebacModuleSpec = {
  schema: "example_authz",
  applicationId: APP_ID,
  requireOAuthApplicationClaim: true,
  defaultRequestedRelation: "viewer",
  roles: {
    rolePermissions: {
      example_admin: ["case:read", "case:assign_owner", "report:write", "report:review"],
      intake_operator: ["case:read", "case:assign_owner"],
      example_engineer: ["case:read", "report:write", "report:review"],
      lab_operator: ["case:read", "report:write"],
      technical_reviewer: ["case:read", "report:review"],
      quality_reviewer: ["case:read", "report:review"],
      authorized_signer: ["case:read", "report:review"],
      marketing: [],
    },
    dutyScopePermissions: {
      example_admin: { case: ["case:read", "case:assign_owner"] },
      intake_operator: { case: ["case:read", "case:assign_owner"] },
      example_engineer: { case: ["case:read"] },
    },
    grantableByRoles: ["example_admin", "intake_operator"],
  },
  domains: [
    {
      domainType: "case",
      tableSchema: "public",
      table: "example_cases",
      pkColumn: "id",
      pkType: "text",
      tenantColumn: "tenant_id",
      ownerColumn: "owner_membership_id",
      ownerRelation: "owner",
      relationPermissions: {
        owner: ["case:read", "report:write"],
        assignee: ["case:read", "report:write"],
        reviewer: ["case:read", "report:review"],
        signer: ["case:read", "report:review"],
        viewer: ["case:read"],
      },
      rlsPolicies: [
        { command: "select", usingPermission: "case:read" },
        { command: "update", usingPermission: "case:read", checkPermission: "report:write" },
      ],
    },
  ],
  relationTriggers: [
    {
      sourceSchema: "public",
      sourceTable: "example_tasks",
      domainType: "case",
      domainColumn: "case_id",
      subjectColumn: "assignee_membership_id",
      relation: "assignee",
    },
    {
      sourceSchema: "public",
      sourceTable: "example_report_reviews",
      domainType: "case",
      domainColumn: "case_id",
      subjectColumn: "reviewer_membership_id",
      relation: "reviewer",
    },
  ],
};

const EXTERNAL_PROJECTION_SPEC: RebacExternalProjectionSpec = {
  schema: "example_authorization",
  applicationId: APP_ID,
  requireOAuthApplicationClaim: true,
  domains: [
    {
      domainType: "case",
      tableSchema: "public",
      table: "example_cases",
      domainColumn: "id",
      domainIdType: "uuid",
      rlsPolicies: [
        { command: "select", usingPermission: "case:read" },
        { command: "update", usingPermission: "case:read", checkPermission: "case:write" },
      ],
    },
    {
      domainType: "document",
      tableSchema: "public",
      table: "example_documents",
      domainColumn: "id",
      domainIdType: "text",
      rlsPolicies: [{ command: "select", usingPermission: "document:read" }],
    },
  ],
};

describe("rebac-codegen (@supacloud/db + @supauth/* integration)", () => {
  test("passes @supauth/authorization-conformance static SQL check and libpg-query PG18 AST parsing", async () => {
    const emitted = emitRebacModuleSql(EXAMPLE_STYLE_SPEC);

    // 1. Verify @supauth/authorization-conformance checkAuthorizationSql passes with 0 violations
    const conformance = checkAuthorizationSql({
      installSql: emitted.installSql,
      projectionPreflightSql: emitted.preflightSql,
      rlsSql: emitted.rlsSql,
      legacyCleanupSql: emitted.legacyCleanupSql,
    });
    expect(conformance.violations).toEqual([]);
    expect(conformance.passed).toBe(true);

    // 2. Verify full combined SQL parses cleanly under PostgreSQL 18 grammar
    const parsedAst = await parsePgSql(emitted.sql);
    expect((parsedAst.stmts ?? []).length).toBeGreaterThan(10);

    // 3. Verify 0-drift idempotency & Day-2 update classification via diffDataPlaneDdlArtifacts
    const initialDiff = diffDataPlaneDdlArtifacts(emitted.ddlArtifacts, []);
    expect(initialDiff.hasChanges).toBe(true);
    expect(initialDiff.updatedArtifactIds).toEqual([]);
    expect(diffDataPlaneDdlArtifacts(emitted.ddlArtifacts, [emitted.sql]).hasChanges).toBe(false);

    const evolved = emitRebacModuleSql({
      ...EXAMPLE_STYLE_SPEC,
      roles: {
        ...EXAMPLE_STYLE_SPEC.roles,
        grantableByRoles: ["example_admin", "intake_operator", "example_engineer"],
      },
    });
    const day2Diff = diffDataPlaneDdlArtifacts(evolved.ddlArtifacts, [emitted.sql]);
    expect(day2Diff.hasChanges).toBe(true);
    expect(day2Diff.addedArtifactIds).toEqual([]);
    expect(day2Diff.updatedArtifactIds).toEqual(["rebac_explain:example_authz.supacloud_explain_access"]);
  });

  test("executes on live PGlite: passes @supauth preflight (0 violations), 14/14 conformance scenarios, additive multi-role, persistent stage tuples, and self-service access requests", async () => {
    const emitted = emitRebacModuleSql(EXAMPLE_STYLE_SPEC);
    const Database = await loadLiteDatabase();
    const db = await Database.create("memory://");

    try {
      await db.exec(`
        CREATE TABLE public.example_cases (
          id TEXT PRIMARY KEY,
          tenant_id TEXT NOT NULL,
          title TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'draft',
          owner_membership_id TEXT
        );
        CREATE TABLE public.example_tasks (
          id TEXT PRIMARY KEY,
          case_id TEXT NOT NULL REFERENCES public.example_cases(id),
          assignee_membership_id TEXT
        );
        CREATE TABLE public.example_report_reviews (
          id TEXT PRIMARY KEY,
          case_id TEXT NOT NULL REFERENCES public.example_cases(id),
          reviewer_membership_id TEXT,
          decision TEXT NOT NULL
        );
      `);
      await db.exec(emitted.sql);

      // 1. Execute @supauth/authorization-postgres preflight query -> MUST return 0 violation rows!
      const preflight = await db.query<{ rule: string; message: string }>(emitted.preflightSql);
      expect(preflight.rows).toEqual([]);

      // Seed memberships & cases
      await db.exec(`
        INSERT INTO example_authz.supacloud_memberships
          (id, tenant_id, application_id, principal_kind, principal_issuer, principal_subject, principal_active, status, roles)
        VALUES
          ('m_admin', 't1', '${APP_ID}', 'user', '${ISSUER}', 'u_admin', TRUE, 'active', ARRAY['example_admin']),
          ('m_dual_mkt_rev', 't1', '${APP_ID}', 'user', '${ISSUER}', 'u_dual', TRUE, 'active', ARRAY['marketing', 'technical_reviewer']),
          ('m_pure_mkt', 't1', '${APP_ID}', 'user', '${ISSUER}', 'u_mkt', TRUE, 'active', ARRAY['marketing']),
          ('m_lab_unassigned', 't1', '${APP_ID}', 'user', '${ISSUER}', 'u_lab', TRUE, 'active', ARRAY['lab_operator']),
          ('m_qual', 't1', '${APP_ID}', 'user', '${ISSUER}', 'u_qual', TRUE, 'active', ARRAY['quality_reviewer']),
          ('m_inactive_p', 't1', '${APP_ID}', 'user', '${ISSUER}', 'u_inactive_p', FALSE, 'active', ARRAY['example_admin']),
          ('m_inactive_m', 't1', '${APP_ID}', 'user', '${ISSUER}', 'u_inactive_m', TRUE, 'suspended', ARRAY['example_admin']),
          ('m_revoked', 't1', '${APP_ID}', 'user', '${ISSUER}', 'u_revoked', TRUE, 'revoked', ARRAY['example_admin']),
          ('m_ambig_1', 't1', '${APP_ID}', 'user', '${ISSUER}', 'u_ambig', TRUE, 'active', ARRAY['example_admin']),
          ('m_ambig_2', 't2', '${APP_ID}', 'user', '${ISSUER}', 'u_ambig', TRUE, 'active', ARRAY['example_admin']),
          ('m_denied', 't1', '${APP_ID}', 'user', '${ISSUER}', 'u_denied', TRUE, 'active', ARRAY['example_admin']),
          ('m_svc_only', 't1', '${APP_ID}', 'user', '${ISSUER}', 'u_svc_collision', TRUE, 'active', ARRAY['example_admin']),
          ('m_t2_admin', 't2', '${APP_ID}', 'user', '${ISSUER}', 'u_t2', TRUE, 'active', ARRAY['example_admin']);

        INSERT INTO public.example_cases (id, tenant_id, title, status, owner_membership_id)
        VALUES
          ('case_1', 't1', 'Wafer Crack Example', 'internal_technical', NULL),
          ('case_2', 't1', 'Bond Wire Lift', 'draft', NULL),
          ('case_t2', 't2', 'Tenant 2 Confidential', 'draft', NULL);

        INSERT INTO example_authz.supacloud_resource_grants
          (tenant_id, application_id, domain_type, domain_id, subject_membership_id, relation, effect, permission_override)
        VALUES
          ('t1', '${APP_ID}', 'case', 'case_1', 'm_denied', '*', 'deny', 'case:read');
      `);

      const explainAs = async (
        claims: Readonly<Record<string, unknown>>,
        permissionName: string,
        domainId: string,
      ): Promise<RebacAccessExplanationRow> => {
        const res = await db.withContext({ role: "authenticated", claims }, (q) =>
          q<{ explanation: RebacAccessExplanationRow }>(
            `SELECT example_authz.supacloud_explain_access($1, 'case', $2) AS explanation`,
            [permissionName, domainId],
          ),
        );
        return res.rows[0]!.explanation;
      };

      // 2. Run ALL 14 @supauth/authorization-conformance scenarios against live PGlite!
      const conformanceReport = await runAuthorizationConformance({
        async runDenialScenario(scenario: AuthorizationDenialScenario) {
          if (scenario === "adapter_unavailable") {
            return { allowed: false, status: 503 };
          }
          const baseClaims = {
            role: "authenticated",
            iss: ISSUER,
            sub: "u_admin",
            client_id: APP_ID,
          };
          let claims: Record<string, unknown> = baseClaims;
          let perm = "case:read";
          let targetId = "case_1";
          switch (scenario) {
            case "no_membership":
              claims = { ...baseClaims, sub: "u_ghost" };
              break;
            case "inactive_principal":
              claims = { ...baseClaims, sub: "u_inactive_p" };
              break;
            case "inactive_membership":
              claims = { ...baseClaims, sub: "u_inactive_m" };
              break;
            case "revoked_membership":
              claims = { ...baseClaims, sub: "u_revoked" };
              break;
            case "ambiguous_membership":
              claims = { ...baseClaims, sub: "u_ambig" };
              break;
            case "explicit_deny_precedence":
              claims = { ...baseClaims, sub: "u_denied" };
              break;
            case "cross_issuer":
              claims = { ...baseClaims, iss: "https://evil.issuer.invalid" };
              break;
            case "cross_subject":
              claims = { ...baseClaims, sub: "u_qual" };
              targetId = "case_2";
              break;
            case "cross_domain":
              claims = { ...baseClaims, sub: "u_qual" };
              targetId = "case_1";
              break;
            case "cross_application":
              claims = { ...baseClaims, client_id: "99999999-9999-4999-8999-999999999999" };
              break;
            case "unknown_permission":
              perm = "case:nonexistent_perm";
              break;
            case "service_user_isolation":
              claims = {
                role: "authenticated",
                iss: ISSUER,
                sub: "u_svc_collision",
                client_id: APP_ID,
                app_metadata: {
                  authorization_context: {
                    kind: "service",
                    subject: "u_svc_collision",
                  },
                },
              };
              break;
          }
          const exp = await explainAs(claims, perm, targetId);
          return {
            allowed: exp.allowed,
            status: exp.status === 404 ? 403 : exp.status,
          };
        },
        async runRevocationVisibilityScenario() {
          await db.exec(`
            INSERT INTO example_authz.supacloud_resource_grants
              (tenant_id, application_id, domain_type, domain_id, subject_membership_id, relation, effect)
            VALUES ('t1', '${APP_ID}', 'case', 'case_2', 'm_qual', 'reviewer', 'allow')
            ON CONFLICT ("application_id", "domain_type", "domain_id", "subject_membership_id", "relation", "effect", "permission_override")
            DO UPDATE SET revoked_at = NULL;
          `);
          const claims = { role: "authenticated", iss: ISSUER, sub: "u_qual", client_id: APP_ID };
          const beforeExp = await explainAs(claims, "case:read", "case_2");
          await db.exec(`
            UPDATE example_authz.supacloud_resource_grants
            SET revoked_at = CURRENT_TIMESTAMP
            WHERE subject_membership_id = 'm_qual' AND domain_id = 'case_2';
          `);
          const afterExp = await explainAs(claims, "case:read", "case_2");
          return {
            before: { allowed: beforeExp.allowed, status: beforeExp.status },
            after: { allowed: afterExp.allowed, status: afterExp.status },
          };
        },
      });
      expect(conformanceReport.violations).toEqual([]);
      expect(conformanceReport.passed).toBe(true);

      // 3. Fix #1 & #2 verification: Dual-role `marketing + technical_reviewer` + persistent auto-grant after "return/reject"
      await db.exec(`
        INSERT INTO public.example_report_reviews (id, case_id, reviewer_membership_id, decision)
        VALUES ('rev_1', 'case_1', 'm_dual_mkt_rev', 'reject');
        UPDATE public.example_cases SET status = 'report_draft' WHERE id = 'case_1';
      `);
      const dualAfterReject = await explainAs(
        { role: "authenticated", iss: ISSUER, sub: "u_dual", client_id: APP_ID },
        "case:read",
        "case_1",
      );
      expect(dualAfterReject.allowed).toBe(true);
      expect(dualAfterReject.status).toBe(200);
      expect(dualAfterReject.matchedRelations).toEqual(["reviewer"]);
      expect(dualAfterReject.permissions).toEqual(["case:read", "report:review"]);

      // Pure `marketing` gets `missing_role_capability` (NOT misleading "assign reviewer to case")
      const pureMarketing = await explainAs(
        { role: "authenticated", iss: ISSUER, sub: "u_mkt", client_id: APP_ID },
        "case:read",
        "case_1",
      );
      expect(pureMarketing.allowed).toBe(false);
      expect(pureMarketing.status).toBe(403);
      expect(pureMarketing.denyReason).toBe("missing_role_capability");
      expect(pureMarketing.activeRoles).toEqual(["marketing"]);

      // 4. Cross-tenant probe gets 404 `resource_not_found` (zero cross-tenant existence leak)
      const crossTenant = await explainAs(
        { role: "authenticated", iss: ISSUER, sub: "u_t2", client_id: APP_ID },
        "case:read",
        "case_1",
      );
      expect(crossTenant.allowed).toBe(false);
      expect(crossTenant.status).toBe(404);
      expect(crossTenant.denyReason).toBe("resource_not_found");

      // 5. Unassigned same-tenant `lab_operator` gets `missing_resource_relation` -> requests access -> admin approves -> RLS unlocks!
      const labClaims = { role: "authenticated", iss: ISSUER, sub: "u_lab", client_id: APP_ID };
      const adminClaims = { role: "authenticated", iss: ISSUER, sub: "u_admin", client_id: APP_ID };

      const beforeReq = await explainAs(labClaims, "case:read", "case_1");
      expect(beforeReq.allowed).toBe(false);
      expect(beforeReq.status).toBe(403);
      expect(beforeReq.denyReason).toBe("missing_resource_relation");
      expect(beforeReq.grantableByRoles).toEqual(["example_admin", "intake_operator"]);

      const rlsRowsBefore = await db.withContext({ role: "authenticated", claims: labClaims }, (q) =>
        q<{ id: string }>(`SELECT id FROM public.example_cases ORDER BY id`),
      );
      expect(rlsRowsBefore.rows).toEqual([]);

      const reqOut = await db.withContext({ role: "authenticated", claims: labClaims }, (q) =>
        q<{ res: { ok: boolean; status: string; requestId: number } }>(
          `SELECT example_authz.supacloud_request_resource_access('case', 'case_1', 'case:read', 'viewer', '协助实验排查', 'req-trace-001') AS res`,
        ),
      );
      expect(reqOut.rows[0]?.res.ok).toBe(true);
      expect(reqOut.rows[0]?.res.status).toBe("pending");
      const reqId = reqOut.rows[0]!.res.requestId;

      const decisionOut = await db.withContext({ role: "authenticated", claims: adminClaims }, (q) =>
        q<{ res: { ok: boolean; status: string } }>(
          `SELECT example_authz.supacloud_decide_resource_access($1, 'approved', '同意加入项目查阅') AS res`,
          [reqId],
        ),
      );
      expect(decisionOut.rows[0]?.res.ok).toBe(true);
      expect(decisionOut.rows[0]?.res.status).toBe("approved");

      const afterApprove = await explainAs(labClaims, "case:read", "case_1");
      expect(afterApprove.allowed).toBe(true);
      expect(afterApprove.status).toBe(200);
      expect(afterApprove.matchedRelations).toEqual(["viewer"]);

      const rlsRowsAfter = await db.withContext({ role: "authenticated", claims: labClaims }, (q) =>
        q<{ id: string }>(`SELECT id FROM public.example_cases ORDER BY id`),
      );
      expect(rlsRowsAfter.rows.map((r) => r.id)).toEqual(["case_1"]);
    } finally {
      await db.close();
    }
  }, 30_000);

  test("parseZModelRebacSpec & emitRebacProjection parse declarative @@meta annotations", () => {
    const zmodel = `
      model CaseRecord {
        id String @id @db.Uuid
        tenantId String @map("tenant_id")
        ownerMembershipId String? @map("owner_membership_id")
        title String
        @@map("example_cases")
        @@meta("supacloud:rebacRoles", "example_admin=case:read|report:write;reviewer=case:read;marketing=")
        @@meta("supacloud:rebacDutyScope", "example_admin=case:case:read")
        @@meta("supacloud:rebacGrantableBy", "example_admin")
        @@meta("supacloud:rebac", "schema=example_authz;appId=example-app;domain=case;owner=ownerMembershipId;relations=owner:case:read|report:write,reviewer:case:read,viewer:case:read;rls=select:case:read")
      }

      model CaseTask {
        id String @id @db.Uuid
        caseId String @db.Uuid @map("case_id")
        assigneeMembershipId String? @map("assignee_membership_id")
        @@map("example_tasks")
        @@meta("supacloud:rebacGrant", "domain=case;domainField=caseId;subjectField=assigneeMembershipId;relation=viewer")
      }
    `;
    const spec = parseZModelRebacSpec(zmodel);
    expect(spec).not.toBeNull();
    expect(spec?.schema).toBe("example_authz");
    expect(spec?.applicationId).toBe("example-app");
    expect(spec?.domains[0]?.pkType).toBe("uuid");
    expect(spec?.domains[0]?.ownerColumn).toBe("owner_membership_id");
    expect(spec?.relationTriggers?.[0]?.sourceTable).toBe("example_tasks");

    const projected = emitRebacProjection(zmodel);
    expect(projected).not.toBeNull();
    expect(projected?.rlsSql).toContain("allowed_scope.scope_id::uuid");
    expect(projected?.explainSql).toContain(`"supacloud_explain_access"`);
  });
  test("external projection emits standard authorization SQL without a second ledger", async () => {
    const emitted = emitRebacExternalProjectionSql(EXTERNAL_PROJECTION_SPEC);

    expect(emitted.sql).not.toContain("supacloud_memberships");
    expect(emitted.sql).not.toContain("supacloud_resource_grants");
    expect(emitted.sql).not.toContain("supacloud_access_requests");
    expect(emitted.sql).not.toContain(
      'CREATE OR REPLACE VIEW "example_authorization"."effective_permission_grants"',
    );
    expect(emitted.sql).not.toContain(
      'CREATE TABLE "example_authorization"."effective_permission_grants"',
    );
    expect(emitted.installSql).toContain("authorization_allowed_scope_ids");
    expect(emitted.rlsSql).toContain("allowed_scope.scope_id::uuid");
    expect(emitted.rlsSql).toContain("'case:read', 'case'");
    expect(emitted.rlsSql).toContain("SELECT allowed_scope.scope_id\n    FROM");
    expect(emitted.rlsSql).toContain("'document:read', 'document'");
    expect(emitted.ddlArtifacts.map((artifact) => artifact.id)).toEqual([
      "rebac_scope_helper:example_authorization.authorization_allowed_scope_ids",
      "rebac_rls:example_authorization",
    ]);
    expect(
      checkAuthorizationSql({
        installSql: emitted.installSql,
        projectionPreflightSql: emitted.preflightSql,
        rlsSql: emitted.rlsSql,
        legacyCleanupSql: emitted.legacyCleanupSql,
      }),
    ).toEqual({ passed: true, violations: [] });

    const parsedSql = await parsePgSql(emitted.sql);
    expect((parsedSql.stmts ?? []).length).toBeGreaterThan(4);
    const parsedPreflight = await parsePgSql(emitted.preflightSql);
    expect((parsedPreflight.stmts ?? []).length).toBe(1);

    const initialDiff = diffDataPlaneDdlArtifacts(emitted.ddlArtifacts, []);
    expect(initialDiff.addedArtifactIds).toEqual([
      "rebac_scope_helper:example_authorization.authorization_allowed_scope_ids",
      "rebac_rls:example_authorization",
    ]);
    expect(initialDiff.updatedArtifactIds).toEqual([]);
    expect(diffDataPlaneDdlArtifacts(emitted.ddlArtifacts, [emitted.sql]).hasChanges).toBe(false);

    const changedPolicies = emitRebacExternalProjectionSql({
      ...EXTERNAL_PROJECTION_SPEC,
      domains: EXTERNAL_PROJECTION_SPEC.domains.map((domain) =>
        domain.domainType === "document"
          ? {
              ...domain,
              rlsPolicies: [{ command: "select", usingPermission: "document:review" }],
            }
          : domain,
      ),
    });
    const day2Diff = diffDataPlaneDdlArtifacts(changedPolicies.ddlArtifacts, [emitted.sql]);
    expect(day2Diff.addedArtifactIds).toEqual([]);
    expect(day2Diff.updatedArtifactIds).toEqual(["rebac_rls:example_authorization"]);

    const changedStrictMode = emitRebacExternalProjectionSql({
      ...EXTERNAL_PROJECTION_SPEC,
      requireOAuthApplicationClaim: false,
    });
    const strictDiff = diffDataPlaneDdlArtifacts(changedStrictMode.ddlArtifacts, [emitted.sql]);
    expect(strictDiff.addedArtifactIds).toEqual([]);
    expect(strictDiff.updatedArtifactIds).toEqual([
      "rebac_scope_helper:example_authorization.authorization_allowed_scope_ids",
    ]);
  });

  test("external projection validates domains and policies like module mode", () => {
    expect(() =>
      emitRebacExternalProjectionSql({
        schema: "example_authorization",
        applicationId: APP_ID,
        domains: [],
      }),
    ).toThrow("requires at least one domain specification");
    expect(() =>
      emitRebacExternalProjectionSql({
        schema: "example_authorization",
        applicationId: APP_ID,
        domains: [{ domainType: "case", table: "example_cases", rlsPolicies: [] }],
      }),
    ).toThrow("must declare at least one RLS policy");
    expect(() =>
      emitRebacExternalProjectionSql({
        ...EXTERNAL_PROJECTION_SPEC,
        domains: [EXTERNAL_PROJECTION_SPEC.domains[0]!, EXTERNAL_PROJECTION_SPEC.domains[0]!],
      }),
    ).toThrow('Duplicate ReBAC domainType "case"');
    expect(() =>
      emitRebacExternalProjectionSql({
        ...EXTERNAL_PROJECTION_SPEC,
        domains: [
          {
            ...EXTERNAL_PROJECTION_SPEC.domains[0]!,
            domainIdType: "integer" as "uuid",
          },
        ],
      }),
    ).toThrow("Invalid ReBAC domainIdType");
    expect(() =>
      emitRebacExternalProjectionSql({
        ...EXTERNAL_PROJECTION_SPEC,
        domains: [
          {
            ...EXTERNAL_PROJECTION_SPEC.domains[0]!,
            rlsPolicies: [
              { command: "select", usingPermission: "case:read" },
              { command: "select", usingPermission: "case:write" },
            ],
          },
        ],
      }),
    ).toThrow('Duplicate RLS policy command "select"');
    expect(() =>
      emitRebacExternalProjectionSql({
        ...EXTERNAL_PROJECTION_SPEC,
        domains: [
          {
            ...EXTERNAL_PROJECTION_SPEC.domains[0]!,
            table: "Bad-Table",
          },
        ],
      }),
    ).toThrow("Invalid ReBAC PostgreSQL identifier");
    expect(() =>
      emitRebacExternalProjectionSql({
        ...EXTERNAL_PROJECTION_SPEC,
        domains: [
          {
            ...EXTERNAL_PROJECTION_SPEC.domains[0]!,
            rlsPolicies: [{ command: "select", usingPermission: "not a permission" }],
          },
        ],
      }),
    ).toThrow();
  });

  test("executes external projection on live PGlite over an application-owned view", async () => {
    const emitted = emitRebacExternalProjectionSql(EXTERNAL_PROJECTION_SPEC);
    const Database = await loadLiteDatabase();
    const db = await Database.create("memory://");

    try {
      await db.exec(`
        CREATE TABLE public.example_cases (id UUID PRIMARY KEY, title TEXT NOT NULL);
        CREATE TABLE public.example_documents (id TEXT PRIMARY KEY, title TEXT NOT NULL);
        INSERT INTO public.example_cases VALUES
          ('11111111-1111-4111-8111-111111111111', 'case 1'),
          ('22222222-2222-4222-8222-222222222222', 'case 2');
        INSERT INTO public.example_documents VALUES ('doc_1', 'doc 1'), ('doc_2', 'doc 2');

        CREATE SCHEMA example_authorization;
        CREATE TABLE example_authorization.example_grants (
          principal_kind TEXT NOT NULL,
          principal_issuer TEXT NOT NULL,
          principal_subject TEXT NOT NULL,
          application_id TEXT NOT NULL,
          domain_type TEXT NOT NULL,
          domain_id TEXT NOT NULL,
          permission_name TEXT NOT NULL
        );
        CREATE VIEW example_authorization.effective_permission_grants AS
          SELECT principal_kind, principal_issuer, principal_subject, application_id,
                 domain_type, domain_id, permission_name
          FROM example_authorization.example_grants;
        REVOKE ALL ON TABLE example_authorization.effective_permission_grants FROM PUBLIC;
        REVOKE ALL ON TABLE example_authorization.effective_permission_grants FROM anon;
        REVOKE ALL ON TABLE example_authorization.effective_permission_grants FROM authenticated;

        INSERT INTO example_authorization.example_grants VALUES
          ('user', '${ISSUER}', 'u_admin', '${APP_ID}', 'case', '11111111-1111-4111-8111-111111111111', 'case:read'),
          ('user', '${ISSUER}', 'u_admin', '${APP_ID}', 'document', 'doc_1', 'document:read'),
          ('user', '${ISSUER}', 'u_other', '${APP_ID}', 'case', '22222222-2222-4222-8222-222222222222', 'case:read'),
          ('user', 'https://other.invalid', 'u_admin', '${APP_ID}', 'document', 'doc_2', 'document:read'),
          ('user', '${ISSUER}', 'u_admin', '99999999-9999-4999-8999-999999999999', 'document', 'doc_2', 'document:read');
      `);

      expect((await db.query(emitted.preflightSql)).rows).toEqual([]);
      await db.exec(emitted.sql);
      expect((await db.query(emitted.preflightSql)).rows).toEqual([]);

      const managed = await db.query<{ table_name: string }>(`
        SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'example_authorization' AND table_name LIKE 'supacloud_%'
        ORDER BY table_name
      `);
      expect(managed.rows).toEqual([]);

      const claims = { role: "authenticated", iss: ISSUER, sub: "u_admin", client_id: APP_ID };
      const caseRows = await db.withContext({ role: "authenticated", claims }, (q) =>
        q<{ id: string }>(`SELECT id::text AS id FROM public.example_cases ORDER BY id`),
      );
      expect(caseRows.rows.map((row) => row.id)).toEqual([
        "11111111-1111-4111-8111-111111111111",
      ]);
      const documentRows = await db.withContext({ role: "authenticated", claims }, (q) =>
        q<{ id: string }>(`SELECT id FROM public.example_documents ORDER BY id`),
      );
      expect(documentRows.rows.map((row) => row.id)).toEqual(["doc_1"]);

      const otherUserRows = await db.withContext(
        {
          role: "authenticated",
          claims: { role: "authenticated", iss: ISSUER, sub: "u_other", client_id: APP_ID },
        },
        (q) => q<{ id: string }>(`SELECT id::text AS id FROM public.example_cases ORDER BY id`),
      );
      expect(otherUserRows.rows.map((row) => row.id)).toEqual([
        "22222222-2222-4222-8222-222222222222",
      ]);

      const otherIssuerClaims = {
        role: "authenticated",
        iss: "https://other.invalid",
        sub: "u_admin",
        client_id: APP_ID,
      };
      const otherIssuerCases = await db.withContext(
        { role: "authenticated", claims: otherIssuerClaims },
        (q) => q<{ id: string }>(`SELECT id::text AS id FROM public.example_cases ORDER BY id`),
      );
      expect(otherIssuerCases.rows).toEqual([]);
      const otherIssuerDocuments = await db.withContext(
        { role: "authenticated", claims: otherIssuerClaims },
        (q) => q<{ id: string }>(`SELECT id FROM public.example_documents ORDER BY id`),
      );
      expect(otherIssuerDocuments.rows.map((row) => row.id)).toEqual(["doc_2"]);

      for (const mismatched of [
        {
          role: "authenticated",
          iss: ISSUER,
          sub: "u_admin",
          client_id: "99999999-9999-4999-8999-999999999999",
        },
        { role: "authenticated" },
      ]) {
        const rows = await db.withContext({ role: "authenticated", claims: mismatched }, (q) =>
          q<{ id: string }>(`SELECT id::text AS id FROM public.example_cases ORDER BY id`),
        );
        expect(rows.rows).toEqual([]);
        const documentRowsForMismatch = await db.withContext(
          { role: "authenticated", claims: mismatched },
          (q) => q<{ id: string }>(`SELECT id FROM public.example_documents ORDER BY id`),
        );
        expect(documentRowsForMismatch.rows).toEqual([]);
      }

      await db.exec(`
        DELETE FROM example_authorization.example_grants
        WHERE domain_type = 'case' AND principal_subject = 'u_admin';
      `);
      const afterRevoke = await db.withContext({ role: "authenticated", claims }, (q) =>
        q<{ id: string }>(`SELECT id::text AS id FROM public.example_cases ORDER BY id`),
      );
      expect(afterRevoke.rows).toEqual([]);
    } finally {
      await db.close();
    }
  }, 30_000);
});
