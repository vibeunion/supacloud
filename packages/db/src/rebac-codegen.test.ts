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
  analyzeRebacSpecInvariants,
  computeRebacCatalogDigest,
  diffDataPlaneDdlArtifacts,
  emitRebacExternalProjectionSql,
  emitRebacModuleSql,
  emitRebacProjection,
  formatRebacGroupSubject,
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
  const harnessPath = resolve(import.meta.dir, "../../testing/src/pglite-harness.ts");
  const mod = (await import(pathToFileURL(harnessPath).href)) as {
    PgliteTestDatabase: { create(dataDir: string): Promise<LiteDatabaseHandle> };
  };
  return mod.PgliteTestDatabase;
}

const APP_ID = "11111111-2222-4333-8444-555555555555";
const ISSUER = "https://auth.supacloud.local";

const EXAMPLE_STYLE_SPEC: RebacModuleSpec = {
  schema: "example_authz",
  applicationId: APP_ID,
  requireOAuthApplicationClaim: true,
  defaultRequestedRelation: "viewer",
  permissionCatalogVersion: "example-authz-v1.1",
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
      grantableByRelations: ["owner"],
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
    {
      domainType: "sample",
      tableSchema: "public",
      table: "example_samples",
      pkColumn: "id",
      pkType: "text",
      parentDomain: {
        domainType: "case",
        foreignKeyColumn: "case_id",
        foreignKeyType: "text",
      },
      rlsPolicies: [{ command: "select", usingPermission: "case:read" }],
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
      filterColumn: "status",
      filterNotIn: ["cancelled", "waived"],
    },
    {
      sourceSchema: "public",
      sourceTable: "example_report_reviews",
      domainType: "case",
      domainColumn: "case_id",
      subjectColumn: "reviewer_membership_id",
      relation: "reviewer",
    },
    {
      sourceSchema: "public",
      sourceTable: "example_case_members",
      domainType: "case",
      domainColumn: "case_id",
      subjectColumn: "membership_id",
      relationColumn: "case_role",
      relationMap: {
        engineer: "assignee",
        operator: "assignee",
        technical_reviewer: "reviewer",
        quality_reviewer: "reviewer",
        signer: "signer",
        observer: "viewer",
      },
    },
  ],
  groupTriggers: [
    {
      sourceSchema: "public",
      sourceTable: "department_memberships",
      groupType: "department",
      groupColumn: "department_id",
      membershipColumn: "membership_id",
      tenantColumn: "tenant_id",
      statusColumn: "status",
      activeStatuses: ["active"],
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

describe("rebac-codegen v1.1 (@supacloud/db + @supauth/* integration)", () => {
  test("passes @supauth/authorization-conformance static SQL check (including parentDomain child RLS) and libpg-query PG18 AST parsing", async () => {
    const emitted = emitRebacModuleSql(EXAMPLE_STYLE_SPEC);

    expect(emitted.permissionCatalogVersion).toBe("example-authz-v1.1");
    expect(emitted.permissionCatalogDigest).toBe(
      computeRebacCatalogDigest({
        applicationId: APP_ID,
        version: "example-authz-v1.1",
        permissions: ["case:assign_owner", "case:read", "report:review", "report:write"],
      }),
    );

    // 1. Verify @supauth/authorization-conformance checkAuthorizationSql passes with 0 violations
    const conformance = checkAuthorizationSql({
      installSql: emitted.installSql,
      projectionPreflightSql: emitted.preflightSql,
      rlsSql: emitted.rlsSql,
      legacyCleanupSql: emitted.legacyCleanupSql,
    });
    expect(conformance.violations).toEqual([]);
    expect(conformance.passed).toBe(true);
    expect(emitted.rlsSql).toContain(`ON "public"."example_samples"`);
    expect(emitted.rlsSql).toContain(`"case_id" IN (`);

    // 2. Verify full combined SQL parses cleanly under PostgreSQL 18 grammar
    const parsedAst = await parsePgSql(emitted.sql);
    expect((parsedAst.stmts ?? []).length).toBeGreaterThan(15);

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
        CREATE TABLE public.example_samples (
          id TEXT PRIMARY KEY,
          case_id TEXT NOT NULL REFERENCES public.example_cases(id),
          sample_code TEXT NOT NULL
        );
        CREATE TABLE public.example_tasks (
          id TEXT PRIMARY KEY,
          case_id TEXT NOT NULL REFERENCES public.example_cases(id),
          assignee_membership_id TEXT,
          status TEXT NOT NULL DEFAULT 'assigned'
        );
        CREATE TABLE public.example_report_reviews (
          id TEXT PRIMARY KEY,
          case_id TEXT NOT NULL REFERENCES public.example_cases(id),
          reviewer_membership_id TEXT,
          decision TEXT NOT NULL
        );
        CREATE TABLE public.example_case_members (
          case_id TEXT NOT NULL REFERENCES public.example_cases(id),
          membership_id TEXT NOT NULL,
          case_role TEXT NOT NULL,
          PRIMARY KEY (case_id, membership_id, case_role)
        );
        CREATE TABLE public.department_memberships (
          department_id TEXT NOT NULL,
          membership_id TEXT NOT NULL,
          tenant_id TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'active',
          PRIMARY KEY (department_id, membership_id)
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
          ('m_lab_owner', 't1', '${APP_ID}', 'user', '${ISSUER}', 'u_owner_lab', TRUE, 'active', ARRAY['lab_operator']),
          ('m_qual', 't1', '${APP_ID}', 'user', '${ISSUER}', 'u_qual', TRUE, 'active', ARRAY['quality_reviewer']),
          ('m_signer', 't1', '${APP_ID}', 'user', '${ISSUER}', 'u_signer', TRUE, 'active', ARRAY['authorized_signer']),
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
          ('case_1', 't1', 'Wafer Crack Investigation', 'internal_technical', NULL),
          ('case_2', 't1', 'Bond Wire Lift', 'draft', NULL),
          ('case_t2', 't2', 'Tenant 2 Confidential', 'draft', NULL);

        INSERT INTO public.example_samples (id, case_id, sample_code)
        VALUES
          ('smp_1', 'case_1', 'S-001'),
          ('smp_2', 'case_2', 'S-002'),
          ('smp_t2', 'case_t2', 'S-T2');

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

      // 3. Dual-role `marketing + technical_reviewer` + persistent auto-grant + catalog metadata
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
      expect(dualAfterReject.grantableByRelations).toEqual(["owner"]);
      expect(dualAfterReject.permissionCatalogVersion).toBe("example-authz-v1.1");
      expect(dualAfterReject.permissionCatalogDigest).toBe(emitted.permissionCatalogDigest);

      // 4. v1.1 Bidirectional DELETE / UPDATE & Multi-Row Reference-Safe Trigger + Filter verification
      const labClaims = { role: "authenticated", iss: ISSUER, sub: "u_lab", client_id: APP_ID };
      await db.exec(`
        INSERT INTO public.example_tasks (id, case_id, assignee_membership_id, status)
        VALUES
          ('t_1', 'case_1', 'm_lab_unassigned', 'assigned'),
          ('t_2', 'case_1', 'm_lab_unassigned', 'in_progress');
      `);
      expect((await explainAs(labClaims, "report:write", "case_1")).allowed).toBe(true);
      // Child table RLS (`example_samples`) automatically inherits `case:read` via `parentDomain`!
      const labSamples = await db.withContext({ role: "authenticated", claims: labClaims }, (q) =>
        q<{ id: string }>(`SELECT id FROM public.example_samples ORDER BY id`),
      );
      expect(labSamples.rows.map((r) => r.id)).toEqual(["smp_1"]);

      // Deleting 1 of 2 tasks keeps `assignee` relation active (reference-count safe!)
      await db.exec(`DELETE FROM public.example_tasks WHERE id = 't_1';`);
      expect((await explainAs(labClaims, "report:write", "case_1")).allowed).toBe(true);

      // Updating the remaining task to `cancelled` (excluded by `filterNotIn`) immediately revokes `assignee`!
      await db.exec(`UPDATE public.example_tasks SET status = 'cancelled' WHERE id = 't_2';`);
      expect((await explainAs(labClaims, "report:write", "case_1")).allowed).toBe(false);
      expect((await explainAs(labClaims, "case:read", "case_1")).denyReason).toBe("missing_resource_relation");

      // 5. v1.1 Dynamic `relationColumn` + `relationMap` on `example_case_members` (grant -> role change -> delete)
      const signerClaims = { role: "authenticated", iss: ISSUER, sub: "u_signer", client_id: APP_ID };
      await db.exec(`
        INSERT INTO public.example_case_members (case_id, membership_id, case_role)
        VALUES ('case_1', 'm_signer', 'signer');
      `);
      const signerGranted = await explainAs(signerClaims, "report:review", "case_1");
      expect(signerGranted.allowed).toBe(true);
      expect(signerGranted.matchedRelations).toEqual(["signer"]);

      await db.exec(`
        UPDATE public.example_case_members SET case_role = 'observer'
        WHERE case_id = 'case_1' AND membership_id = 'm_signer';
      `);
      const signerDowngraded = await explainAs(signerClaims, "report:review", "case_1");
      expect(signerDowngraded.allowed).toBe(false);
      expect((await explainAs(signerClaims, "case:read", "case_1")).allowed).toBe(true);

      await db.exec(`
        DELETE FROM public.example_case_members WHERE case_id = 'case_1' AND membership_id = 'm_signer';
      `);
      expect((await explainAs(signerClaims, "case:read", "case_1")).allowed).toBe(false);

      // 6. v1.1 1-Hop Subject Group Expansion (`department_memberships` -> `group:department:dept_qa`)
      const qualClaims = { role: "authenticated", iss: ISSUER, sub: "u_qual", client_id: APP_ID };
      const deptSubject = formatRebacGroupSubject("department", "dept_qa");
      await db.exec(`
        INSERT INTO example_authz.supacloud_resource_grants
          (tenant_id, application_id, domain_type, domain_id, subject_membership_id, relation, effect)
        VALUES ('t1', '${APP_ID}', 'case', 'case_2', '${deptSubject}', 'reviewer', 'allow');
        INSERT INTO public.department_memberships (department_id, membership_id, tenant_id, status)
        VALUES ('dept_qa', 'm_qual', 't1', 'active');
      `);
      const qualViaGroup = await explainAs(qualClaims, "report:review", "case_2");
      expect(qualViaGroup.allowed).toBe(true);
      expect(qualViaGroup.matchedRelations).toEqual(["reviewer"]);

      // Deactivating department membership immediately revokes group-derived access
      await db.exec(`
        UPDATE public.department_memberships SET status = 'inactive'
        WHERE department_id = 'dept_qa' AND membership_id = 'm_qual';
      `);
      expect((await explainAs(qualClaims, "case:read", "case_2")).allowed).toBe(false);

      // 7. v1.1 Resource Owner Delegated Approval (`grantableByRelations: ["owner"]`) & Owner Transfer Revocation
      const ownerLabClaims = { role: "authenticated", iss: ISSUER, sub: "u_owner_lab", client_id: APP_ID };
      await db.exec(`UPDATE public.example_cases SET owner_membership_id = 'm_lab_owner' WHERE id = 'case_1';`);
      expect((await explainAs(ownerLabClaims, "report:write", "case_1")).allowed).toBe(true);

      // `m_lab_unassigned` requests viewer access on `case_1`, and `m_lab_owner` (not an admin/intake_operator, but the `owner` of `case_1`!) approves it!
      const reqOut = await db.withContext({ role: "authenticated", claims: labClaims }, (q) =>
        q<{ res: { ok: boolean; status: string; requestId: number } }>(
          `SELECT example_authz.supacloud_request_resource_access('case', 'case_1', 'case:read', 'viewer', '协助实验排查', 'req-trace-001') AS res`,
        ),
      );
      expect(reqOut.rows[0]?.res.status).toBe("pending");
      const reqId = reqOut.rows[0]!.res.requestId;

      const decisionOut = await db.withContext({ role: "authenticated", claims: ownerLabClaims }, (q) =>
        q<{ res: { ok: boolean; status: string } }>(
          `SELECT example_authz.supacloud_decide_resource_access($1, 'approved', '项目负责人同意查阅') AS res`,
          [reqId],
        ),
      );
      expect(decisionOut.rows[0]?.res.ok).toBe(true);
      expect(decisionOut.rows[0]?.res.status).toBe("approved");
      expect((await explainAs(labClaims, "case:read", "case_1")).allowed).toBe(true);

      // Transferring `owner_membership_id` away from `m_lab_owner` revokes `m_lab_owner`'s trigger-synced `owner` grant!
      await db.exec(`UPDATE public.example_cases SET owner_membership_id = 'm_admin' WHERE id = 'case_1';`);
      expect((await explainAs(ownerLabClaims, "case:read", "case_1")).allowed).toBe(false);

      // 8. v1.1 Domain-wide wildcard deny (`domain_id = '*'`) overrides even `dutyScopePermissions`!
      const adminClaims = { role: "authenticated", iss: ISSUER, sub: "u_admin", client_id: APP_ID };
      expect((await explainAs(adminClaims, "report:write", "case_1")).allowed).toBe(true);
      await db.exec(`
        INSERT INTO example_authz.supacloud_resource_grants
          (tenant_id, application_id, domain_type, domain_id, subject_membership_id, relation, effect, permission_override)
        VALUES ('t1', '${APP_ID}', 'case', '*', 'm_admin', '*', 'deny', 'report:write');
      `);
      const wildcardDenied = await explainAs(adminClaims, "report:write", "case_1");
      expect(wildcardDenied.allowed).toBe(false);
      expect(wildcardDenied.denyReason).toBe("explicit_deny");
      expect((await explainAs(adminClaims, "case:read", "case_1")).allowed).toBe(true);
    } finally {
      await db.close();
    }
  }, 30_000);

  test("enforces exclusiveRoles guardrail on supacloud_memberships on live PGlite", async () => {
    const emitted = emitRebacModuleSql({
      ...EXAMPLE_STYLE_SPEC,
      roles: {
        ...EXAMPLE_STYLE_SPEC.roles,
        exclusiveRoles: ["marketing"],
      },
    });
    const Database = await loadLiteDatabase();
    const db = await Database.create("memory://");
    try {
      await db.exec(`
        CREATE TABLE public.example_cases (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, owner_membership_id TEXT);
        CREATE TABLE public.example_samples (id TEXT PRIMARY KEY, case_id TEXT NOT NULL);
        CREATE TABLE public.example_tasks (id TEXT PRIMARY KEY, case_id TEXT NOT NULL, assignee_membership_id TEXT, status TEXT);
        CREATE TABLE public.example_report_reviews (id TEXT PRIMARY KEY, case_id TEXT NOT NULL, reviewer_membership_id TEXT, decision TEXT);
        CREATE TABLE public.example_case_members (case_id TEXT NOT NULL, membership_id TEXT NOT NULL, case_role TEXT NOT NULL);
        CREATE TABLE public.department_memberships (department_id TEXT NOT NULL, membership_id TEXT NOT NULL, tenant_id TEXT NOT NULL, status TEXT);
      `);
      await db.exec(emitted.sql);

      // Pure marketing succeeds
      await db.exec(`
        INSERT INTO example_authz.supacloud_memberships
          (id, tenant_id, application_id, principal_kind, principal_issuer, principal_subject, roles)
        VALUES ('m_mkt_ok', 't1', '${APP_ID}', 'user', '${ISSUER}', 'u_mkt_ok', ARRAY['marketing']);
      `);

      // Multi-role technical combination succeeds
      await db.exec(`
        INSERT INTO example_authz.supacloud_memberships
          (id, tenant_id, application_id, principal_kind, principal_issuer, principal_subject, roles)
        VALUES ('m_tech_ok', 't1', '${APP_ID}', 'user', '${ISSUER}', 'u_tech_ok', ARRAY['example_engineer', 'technical_reviewer']);
      `);

      // Combining exclusive `marketing` with `example_engineer` fails closed with CHECK_VIOLATION (23514)
      await expect(
        db.exec(`
          INSERT INTO example_authz.supacloud_memberships
            (id, tenant_id, application_id, principal_kind, principal_issuer, principal_subject, roles)
          VALUES ('m_bad_mix', 't1', '${APP_ID}', 'user', '${ISSUER}', 'u_bad_mix', ARRAY['marketing', 'example_engineer']);
        `),
      ).rejects.toThrow(/exclusive/);
    } finally {
      await db.close();
    }
  }, 30_000);

  test("parseZModelRebacSpec & emitRebacProjection parse declarative v1.1 @@meta annotations", () => {
    const zmodel = `
      model CaseRecord {
        id String @id @db.Uuid
        tenantId String @map("tenant_id")
        ownerMembershipId String? @map("owner_membership_id")
        title String
        @@map("example_cases")
        @@meta("supacloud:rebacRoles", "example_admin=case:read|report:write;reviewer=case:read;marketing=")
        @@meta("supacloud:rebacExclusiveRoles", "marketing")
        @@meta("supacloud:rebacDutyScope", "example_admin=case:case:read")
        @@meta("supacloud:rebacGrantableBy", "example_admin")
        @@meta("supacloud:rebac", "schema=example_authz;appId=example-app;catalogVersion=v2;domain=case;owner=ownerMembershipId;grantableByRelations=owner;relations=owner:case:read|report:write,reviewer:case:read,viewer:case:read;rls=select:case:read")
      }

      model CaseSample {
        id String @id @db.Uuid
        caseId String @db.Uuid @map("case_id")
        @@map("example_samples")
        @@meta("supacloud:rebac", "domain=sample;parentDomain=case;parentField=caseId;rls=select:case:read")
      }

      model CaseMember {
        caseId String @db.Uuid @map("case_id")
        membershipId String @map("membership_id")
        caseRole String @map("case_role")
        status String
        @@id([caseId, membershipId])
        @@map("example_case_members")
        @@meta("supacloud:rebacGrant", "domain=case;domainField=caseId;subjectField=membershipId;relationField=caseRole;filterField=status;filterIn=active")
      }

      model DepartmentMember {
        departmentId String @map("department_id")
        membershipId String @map("membership_id")
        tenantId String @map("tenant_id")
        status String
        @@id([departmentId, membershipId])
        @@map("department_memberships")
        @@meta("supacloud:rebacGroup", "groupType=department;groupField=departmentId;membershipField=membershipId;statusField=status")
      }
    `;
    const spec = parseZModelRebacSpec(zmodel);
    expect(spec).not.toBeNull();
    expect(spec?.schema).toBe("example_authz");
    expect(spec?.applicationId).toBe("example-app");
    expect(spec?.permissionCatalogVersion).toBe("v2");
    expect(spec?.roles.exclusiveRoles).toEqual(["marketing"]);
    expect(spec?.domains[0]?.pkType).toBe("uuid");
    expect(spec?.domains[0]?.ownerColumn).toBe("owner_membership_id");
    expect(spec?.domains[0]?.grantableByRelations).toEqual(["owner"]);
    expect(spec?.domains[1]?.parentDomain).toEqual({
      domainType: "case",
      foreignKeyColumn: "case_id",
      foreignKeyType: "uuid",
    });
    expect(spec?.relationTriggers?.[0]?.relationColumn).toBe("case_role");
    expect(spec?.relationTriggers?.[0]?.filterIn).toEqual(["active"]);
    expect(spec?.groupTriggers?.[0]?.groupType).toBe("department");

    const projected = emitRebacProjection(zmodel);
    expect(projected).not.toBeNull();
    expect(projected?.rlsSql).toContain("allowed_scope.scope_id::uuid");
    expect(projected?.rlsSql).toContain(`ON "public"."example_samples"`);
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

  test("ReBAC v1.2: parentDomain child explain/request symmetry, direct grant/revoke with TTL & anti-escalation, vectorized batch_check_access, and list_resource_subjects on live PGlite", async () => {
    const emitted = emitRebacModuleSql(EXAMPLE_STYLE_SPEC);
    const Database = await loadLiteDatabase();
    const db = await Database.create("memory://");

    try {
      await db.exec(`
        CREATE TABLE public.example_cases (
          id TEXT PRIMARY KEY,
          tenant_id TEXT NOT NULL,
          title TEXT NOT NULL,
          owner_membership_id TEXT
        );
        CREATE TABLE public.example_samples (
          id TEXT PRIMARY KEY,
          case_id TEXT NOT NULL REFERENCES public.example_cases(id),
          sample_code TEXT NOT NULL
        );
        CREATE TABLE public.example_tasks (
          id TEXT PRIMARY KEY,
          case_id TEXT NOT NULL,
          assignee_membership_id TEXT,
          status TEXT NOT NULL DEFAULT 'assigned'
        );
        CREATE TABLE public.example_report_reviews (
          id TEXT PRIMARY KEY,
          case_id TEXT NOT NULL,
          reviewer_membership_id TEXT,
          decision TEXT NOT NULL
        );
        CREATE TABLE public.example_case_members (
          case_id TEXT NOT NULL,
          membership_id TEXT NOT NULL,
          case_role TEXT NOT NULL
        );
        CREATE TABLE public.department_memberships (
          department_id TEXT NOT NULL,
          membership_id TEXT NOT NULL,
          tenant_id TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'active'
        );
      `);
      await db.exec(emitted.sql);

      await db.exec(`
        INSERT INTO example_authz.supacloud_memberships
          (id, tenant_id, application_id, principal_kind, principal_issuer, principal_subject, principal_active, status, roles)
        VALUES
          ('m_admin', 't1', '${APP_ID}', 'user', '${ISSUER}', 'u_admin', TRUE, 'active', ARRAY['example_admin']),
          ('m_owner', 't1', '${APP_ID}', 'user', '${ISSUER}', 'u_owner', TRUE, 'active', ARRAY['lab_operator']),
          ('m_collab', 't1', '${APP_ID}', 'user', '${ISSUER}', 'u_collab', TRUE, 'active', ARRAY['lab_operator']),
          ('m_group_rev', 't1', '${APP_ID}', 'user', '${ISSUER}', 'u_group_rev', TRUE, 'active', ARRAY['technical_reviewer']),
          ('m_t2', 't2', '${APP_ID}', 'user', '${ISSUER}', 'u_t2', TRUE, 'active', ARRAY['example_admin']);

        INSERT INTO public.example_cases (id, tenant_id, title, owner_membership_id)
        VALUES
          ('case_a', 't1', 'Case Alpha', 'm_owner'),
          ('case_b', 't1', 'Case Beta', NULL),
          ('case_t2', 't2', 'Other Tenant Case', NULL);

        INSERT INTO public.example_samples (id, case_id, sample_code)
        VALUES
          ('smp_a1', 'case_a', 'SA-1'),
          ('smp_b1', 'case_b', 'SB-1'),
          ('smp_t2', 'case_t2', 'ST-2');

        INSERT INTO public.department_memberships (department_id, membership_id, tenant_id, status)
        VALUES ('dept_review', 'm_group_rev', 't1', 'active');
      `);

      const ownerClaims = { role: "authenticated", iss: ISSUER, sub: "u_owner", client_id: APP_ID };
      const collabClaims = { role: "authenticated", iss: ISSUER, sub: "u_collab", client_id: APP_ID };
      const adminClaims = { role: "authenticated", iss: ISSUER, sub: "u_admin", client_id: APP_ID };

      // 1. Child-domain explain_access resolves via parentDomain ('sample' -> 'case') and exposes 'inheritedFrom'
      const ownerSampleExp = await db.withContext({ role: "authenticated", claims: ownerClaims }, (q) =>
        q<{ exp: RebacAccessExplanationRow }>(
          `SELECT example_authz.supacloud_explain_access('case:read', 'sample', 'smp_a1') AS exp`,
        ),
      );
      expect(ownerSampleExp.rows[0]!.exp.allowed).toBe(true);
      expect(ownerSampleExp.rows[0]!.exp.inheritedFrom).toEqual({
        domainType: "case",
        domainId: "case_a",
      });

      const collabDeniedSample = await db.withContext({ role: "authenticated", claims: collabClaims }, (q) =>
        q<{ exp: RebacAccessExplanationRow }>(
          `SELECT example_authz.supacloud_explain_access('case:read', 'sample', 'smp_a1') AS exp`,
        ),
      );
      expect(collabDeniedSample.rows[0]!.exp.allowed).toBe(false);
      expect(collabDeniedSample.rows[0]!.exp.denyReason).toBe("missing_resource_relation");
      expect(collabDeniedSample.rows[0]!.exp.inheritedFrom).toEqual({
        domainType: "case",
        domainId: "case_a",
      });

      // 2. Requesting access on child 'sample/smp_a1' automatically routes to parent 'case/case_a',
      //    and delegated owner 'm_owner' approves with a time-boxed TTL 'p_expires_at'!
      const childReq = await db.withContext({ role: "authenticated", claims: collabClaims }, (q) =>
        q<{ res: { ok: boolean; status: string; requestId: number; targetDomainType: string; targetDomainId: string } }>(
          `SELECT example_authz.supacloud_request_resource_access('sample', 'smp_a1', 'case:read', 'viewer', 'Need sample inspection') AS res`,
        ),
      );
      expect(childReq.rows[0]!.res.ok).toBe(true);
      expect(childReq.rows[0]!.res.targetDomainType).toBe("case");
      expect(childReq.rows[0]!.res.targetDomainId).toBe("case_a");

      await db.withContext({ role: "authenticated", claims: ownerClaims }, (q) =>
        q(
          `SELECT example_authz.supacloud_decide_resource_access($1, 'approved', '24h temporary access', CURRENT_TIMESTAMP + INTERVAL '1 day')`,
          [childReq.rows[0]!.res.requestId],
        ),
      );

      // Now 'm_collab' can read child 'sample/smp_a1'!
      const collabAfterApprove = await db.withContext({ role: "authenticated", claims: collabClaims }, (q) =>
        q<{ exp: RebacAccessExplanationRow }>(
          `SELECT example_authz.supacloud_explain_access('case:read', 'sample', 'smp_a1') AS exp`,
        ),
      );
      expect(collabAfterApprove.rows[0]!.exp.allowed).toBe(true);

      // 3. Simulate TTL expiration -> access immediately stops and 'expiredGrantAt' is surfaced!
      await db.exec(`
        UPDATE example_authz.supacloud_resource_grants
        SET expires_at = CURRENT_TIMESTAMP - INTERVAL '5 minutes'
        WHERE subject_membership_id = 'm_collab' AND domain_id = 'case_a';
      `);
      const collabExpired = await db.withContext({ role: "authenticated", claims: collabClaims }, (q) =>
        q<{ exp: RebacAccessExplanationRow }>(
          `SELECT example_authz.supacloud_explain_access('case:read', 'sample', 'smp_a1') AS exp`,
        ),
      );
      expect(collabExpired.rows[0]!.exp.allowed).toBe(false);
      expect(collabExpired.rows[0]!.exp.denyReason).toBe("missing_resource_relation");
      expect(typeof collabExpired.rows[0]!.exp.expiredGrantAt).toBe("string");

      // 4. Push direct sharing ('supacloud_grant_resource_access') & anti-privilege-escalation guardrails
      // Delegated owner can directly share 'assignee' on 'case_a' (or via child 'smp_a1') and to a group:
      const directGrant = await db.withContext({ role: "authenticated", claims: ownerClaims }, (q) =>
        q<{ res: { ok: boolean; domainType: string; domainId: string } }>(
          `SELECT example_authz.supacloud_grant_resource_access('sample', 'smp_a1', 'm_collab', 'assignee', 'allow', '*', CURRENT_TIMESTAMP + INTERVAL '2 hours', 'Lab collaboration') AS res`,
        ),
      );
      expect(directGrant.rows[0]!.res.ok).toBe(true);
      expect(directGrant.rows[0]!.res.domainType).toBe("case");
      expect(directGrant.rows[0]!.res.domainId).toBe("case_a");

      await db.withContext({ role: "authenticated", claims: ownerClaims }, (q) =>
        q(
          `SELECT example_authz.supacloud_grant_resource_access('case', 'case_a', $1, 'reviewer', 'allow', '*', NULL, 'QA dept review')`,
          [formatRebacGroupSubject("department", "dept_review")],
        ),
      );

      // Delegated owner CANNOT issue 'deny' rules, wildcard 'domain_id = '*'' grants, or self-grants:
      await expect(
        db.withContext({ role: "authenticated", claims: ownerClaims }, (q) =>
          q(`SELECT example_authz.supacloud_grant_resource_access('case', 'case_a', 'm_collab', '*', 'deny', 'report:write')`),
        ),
      ).rejects.toThrow(/Delegated resource approvers/);
      await expect(
        db.withContext({ role: "authenticated", claims: ownerClaims }, (q) =>
          q(`SELECT example_authz.supacloud_grant_resource_access('case', '*', 'm_collab', 'viewer', 'allow')`),
        ),
      ).rejects.toThrow(/Wildcard domain grants/);
      await expect(
        db.withContext({ role: "authenticated", claims: ownerClaims }, (q) =>
          q(`SELECT example_authz.supacloud_grant_resource_access('case', 'case_a', 'm_owner', 'reviewer', 'allow')`),
        ),
      ).rejects.toThrow(/Delegated resource approvers/);

      // Admin CAN issue explicit 'deny' override, and delegated owner CANNOT revoke admin's 'deny' rule:
      await db.withContext({ role: "authenticated", claims: adminClaims }, (q) =>
        q(`SELECT example_authz.supacloud_grant_resource_access('case', 'case_a', 'm_collab', '*', 'deny', 'report:write', NULL, 'Freeze writes')`),
      );
      await expect(
        db.withContext({ role: "authenticated", claims: ownerClaims }, (q) =>
          q(`SELECT example_authz.supacloud_revoke_resource_access('case', 'case_a', 'm_collab', '*', 'deny')`),
        ),
      ).rejects.toThrow(/cannot revoke deny rules/);

      // 5. Vectorized 1-roundtrip 'supacloud_batch_check_access' across root & child domains (with cross-tenant exclusion)
      const batchCases = await db.withContext({ role: "authenticated", claims: collabClaims }, (q) =>
        q<{ batch: { ok: boolean; status: number; results: Record<string, string[]> } }>(
          `SELECT example_authz.supacloud_batch_check_access('case', ARRAY['case_a', 'case_b', 'case_t2', 'missing_id']) AS batch`,
        ),
      );
      expect(batchCases.rows[0]!.batch.ok).toBe(true);
      // 'case_a' has 'case:read' (as 'report:write' was explicitly denied!), 'case_b' has '[]', and cross-tenant 'case_t2' / 'missing_id' are omitted (no enumeration leak!)
      expect(batchCases.rows[0]!.batch.results).toEqual({
        case_a: ["case:read"],
        case_b: [],
      });

      const batchSamples = await db.withContext({ role: "authenticated", claims: ownerClaims }, (q) =>
        q<{ batch: { ok: boolean; results: Record<string, string[]> } }>(
          `SELECT example_authz.supacloud_batch_check_access('sample', ARRAY['smp_a1', 'smp_b1', 'smp_t2'], ARRAY['case:read', 'report:write']) AS batch`,
        ),
      );
      expect(batchSamples.rows[0]!.batch.results).toEqual({
        smp_a1: ["case:read", "report:write"],
        smp_b1: [],
      });

      // 6. Reverse subject lookup ('supacloud_list_resource_subjects') gated to authorized approvers/owners
      await expect(
        db.withContext({ role: "authenticated", claims: collabClaims }, (q) =>
          q(`SELECT example_authz.supacloud_list_resource_subjects('case', 'case_a')`),
        ),
      ).rejects.toThrow(/not authorized to inspect resource subjects/);

      const subjectSnap = await db.withContext({ role: "authenticated", claims: ownerClaims }, (q) =>
        q<{
          snap: {
            domainType: string;
            effectiveDomainType: string;
            effectiveDomainId: string;
            subjects: Array<{ membershipId: string; sources: string[]; permissions: string[]; expiresAt: string | null }>;
            denies: Array<{ subjectMembershipId: string; permissionOverride: string }>;
          };
        }>(`SELECT example_authz.supacloud_list_resource_subjects('sample', 'smp_a1') AS snap`),
      );
      const snap = subjectSnap.rows[0]!.snap;
      expect(snap.domainType).toBe("sample");
      expect(snap.effectiveDomainType).toBe("case");
      expect(snap.effectiveDomainId).toBe("case_a");
      expect(snap.denies).toEqual([
        expect.objectContaining({ subjectMembershipId: "m_collab", permissionOverride: "report:write" }),
      ]);
      const byMember = new Map(snap.subjects.map((s) => [s.membershipId, s]));
      expect(byMember.get("m_owner")?.sources).toContain("owner");
      expect(byMember.get("m_collab")?.sources).toContain("direct_grant");
      expect(byMember.get("m_collab")?.expiresAt).not.toBeNull();
      expect(byMember.get("m_group_rev")?.sources).toContain("group:department:dept_review");
      expect(byMember.get("m_admin")?.sources).toContain("role:example_admin");

      // Delegated owner revokes 'm_collab''s allow grant -> immediately disappears from 'subjects'
      const revokeOut = await db.withContext({ role: "authenticated", claims: ownerClaims }, (q) =>
        q<{ res: { ok: boolean; revokedCount: number } }>(
          `SELECT example_authz.supacloud_revoke_resource_access('case', 'case_a', 'm_collab', 'assignee', 'allow') AS res`,
        ),
      );
      expect(revokeOut.rows[0]!.res.revokedCount).toBe(1);
    } finally {
      await db.close();
    }
  }, 30_000);

  test("analyzeRebacSpecInvariants returns zero issues on valid specs and detects dead/orphan ReBAC invariants statically", () => {
    expect(analyzeRebacSpecInvariants(EXAMPLE_STYLE_SPEC)).toEqual([]);

    const brokenSpec: RebacModuleSpec = {
      applicationId: APP_ID,
      defaultRequestedRelation: "nonexistent_viewer",
      roles: {
        rolePermissions: {
          operator: ["case:read"],
        },
        dutyScopePermissions: {
          operator: {
            case: ["case:unlisted_duty"],
          },
        },
      },
      domains: [
        {
          domainType: "case",
          table: "example_cases",
          grantableByRelations: ["ghost_manager"],
          relationPermissions: {
            owner: ["case:read", "case:dead_rel_perm"],
          },
          rlsPolicies: [
            { command: "delete", usingPermission: "case:impossible_delete" },
          ],
        },
      ],
    };

    const issues = analyzeRebacSpecInvariants(brokenSpec);
    const codes = issues.map((i) => i.code);
    expect(codes).toContain("unindexed_duty_scope_permission");
    expect(codes).toContain("unreachable_relation_permission");
    expect(codes).toContain("orphan_grantable_relation");
    expect(codes).toContain("orphan_default_requested_relation");
    expect(codes).toContain("unreachable_rls_permission");
  });

  test("parseZModelRebacSpec handles multiline @@meta(...), single-quoted '...' strings, @db.Uuid, and https:// URLs inside @default strings", () => {
    const zmodel = `
      model WorkspaceDoc {
        id String @id @db.Uuid
        orgTenant String @map('tenant_key')
        ownerId String? @map('owner_membership_id')
        sourceUrl String @default("https://docs.supacloud.local/templates/default") @map('source_url')
        webhookUrl String @default('https://hooks.supacloud.local/events//v1') @map('webhook_url')

        @@schema('collab')
        @@map('workspace_docs')
        @@meta(
          'supacloud:rebacRoles',
          'doc_admin=document:read|document:write;viewer=document:read'
        )
        @@meta(
          'supacloud:rebac',
          'schema=collab_authz;appId=collab-app;domain=document;owner=ownerId;relations=owner:document:read|document:write,viewer:document:read;rls=select:document:read'
        )
      }

      model WorkspaceDocAttachment {
        id String @id @db.Uuid
        docId String @db.Uuid @map('doc_id')
        cdnBase String @default("https://cdn.supacloud.local/files")

        @@schema('collab')
        @@map('workspace_doc_attachments')
        @@meta(
          'supacloud:rebac',
          'domain=attachment;parentDomain=document;parentField=docId;rls=select:document:read'
        )
      }
    `;

    const spec = parseZModelRebacSpec(zmodel);
    expect(spec).not.toBeNull();
    expect(spec?.schema).toBe("collab_authz");
    expect(spec?.applicationId).toBe("collab-app");
    expect(spec?.domains[0]).toMatchObject({
      domainType: "document",
      tableSchema: "collab",
      table: "workspace_docs",
      pkColumn: "id",
      pkType: "uuid",
      tenantColumn: "tenant_key",
      ownerColumn: "owner_membership_id",
    });
    expect(spec?.domains[1]?.parentDomain).toEqual({
      domainType: "document",
      foreignKeyColumn: "doc_id",
      foreignKeyType: "uuid",
    });
  });

});
