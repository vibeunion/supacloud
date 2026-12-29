import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { runDeepGovernanceChecks } from "./deep-governance";
import { extractPredicateColumnsFromRlsExpr, lintRlsIndexes, lintSplinterRules } from "./rls-index-lint";
import type { ApplicationGraph } from "./types";

test("lintRlsIndexes flags unindexed RLS predicate columns and spares PK/unique/leading indexed columns", () => {
  const zmodel = `
model Invoice {
  id        String @id
  tenantId  String @map("tenant_id")
  ownerId   String @map("owner_id")
  orgId     String @map("org_id")
  status    String

  @@index([orgId, status])
  @@schema("public")
  @@map("invoices")
}
`;

  const policySql = `
CREATE POLICY "invoices_tenant_owner_select" ON "public"."invoices"
  FOR SELECT TO authenticated
  USING (
    "invoices"."tenant_id" = (SELECT (auth.jwt() ->> 'tenant_id'))
    AND owner_id = auth.uid()::text
    AND org_id = (SELECT (auth.jwt() ->> 'org_id'))
  );
`;

  const diagnostics = lintRlsIndexes({
    file: "schema.zmodel",
    zmodelText: zmodel,
    policySql,
  });

  // org_id is covered by @@index([orgId, status]); tenant_id and owner_id lack leading indexes.
  expect(diagnostics).toHaveLength(2);
  expect(diagnostics.map((d) => d.code)).toEqual([
    "database-rls-missing-index",
    "database-rls-missing-index",
  ]);
  expect(diagnostics[0]?.message).toContain("owner_id");
  expect(diagnostics[1]?.message).toContain("tenant_id");
  expect(diagnostics[0]?.suggestion).toContain('CREATE INDEX CONCURRENTLY IF NOT EXISTS "idx_invoices_owner_id_rls"');
  expect(diagnostics[0]?.errorCode).toBe("SC4101");
});

test("lintRlsIndexes respects explicit CREATE INDEX SQL statements and ignores INSERT WITH CHECK-only predicates", () => {
  const diagnostics = lintRlsIndexes({
    policies: [
      {
        schema: "public",
        table: "orders",
        name: "orders_owner",
        usingExpr: "user_id = auth.uid()",
      },
      {
        schema: "public",
        table: "orders",
        name: "orders_insert_check",
        checkExpr: "state = 'draft' AND version = 1",
      },
    ],
    indexSql: `CREATE INDEX CONCURRENTLY idx_orders_user ON public.orders (user_id, created_at DESC);`,
  });

  expect(diagnostics).toHaveLength(0);
});

test("extractPredicateColumnsFromRlsExpr handles multi-level nested EXISTS with InitPlan subqueries cleanly", () => {
  const cols = extractPredicateColumnsFromRlsExpr(
    `(((SELECT auth.jwt()) IS NOT NULL) AND ("tenant_id" = (SELECT (auth.jwt() ->> 'tenantId'))) AND EXISTS (SELECT 1 FROM "public"."order_items" AS "_rel_0" WHERE ("_rel_0"."order_id" = "public"."orders"."id") AND (("_rel_0"."reviewer_id" = (SELECT (auth.jwt() ->> 'id'))) AND (NOT ("_rel_0"."qty" IN (0))))))`,
    "orders",
    new Set(["id", "tenant_id", "state"]),
  );
  // `id` is referenced inside correlated EXISTS (`_rel_0.order_id = orders.id`), `tenant_id` on outer table; `_rel_0.qty` & `_rel_0.reviewer_id` are ignored!
  expect(cols).toEqual(["id", "tenant_id"]);
});

test("runDeepGovernance projects ZModel policies into SC4101 and respects migration CREATE INDEX", async () => {
  const root = await mkdtemp(join(tmpdir(), "deep-gov-sc4101-"));
  try {
    await mkdir(join(root, "src"), { recursive: true });
    await mkdir(join(root, "zenstack"), { recursive: true });
    await mkdir(join(root, "migrations"), { recursive: true });
    const zmodel = `datasource db {
  provider = "postgresql"
  url = env("DATABASE_URL")
}
plugin policy {
  provider = "@zenstackhq/plugin-policy"
}
type Principal {
  id String
  tenantId String
  @@auth()
}
model Ticket {
  id String @id
  tenantId String @map("tenant_id")
  ownerId String @map("owner_id")
  @@map("tickets")
  @@allow("read", auth() != null && tenantId == auth().tenantId && ownerId == auth().id)
}
`;
    await writeFile(join(root, "zenstack/schema.zmodel"), zmodel, "utf8");
    const emptyGraph = { modules: [], externalTokens: [] };

    const beforeIndex = await runDeepGovernanceChecks({
      graph: emptyGraph,
      options: {
        rootDir: join(root, "src"),
        outDir: join(root, "generated"),
        zmodel: "zenstack/schema.zmodel",
      },
    });
    const sc4101Before = beforeIndex.filter((d) => d.errorCode === "SC4101");
    expect(sc4101Before.map((d) => d.message)).toEqual([
      expect.stringContaining('"owner_id"'),
      expect.stringContaining('"tenant_id"'),
    ]);

    // Add migration index on tenant_id -> only owner_id remains unindexed
    await writeFile(
      join(root, "migrations/001_idx.sql"),
      `CREATE INDEX IF NOT EXISTS "idx_tickets_tenant_id" ON "public"."tickets" ("tenant_id");\n`,
      "utf8",
    );
    const afterIndex = await runDeepGovernanceChecks({
      graph: emptyGraph,
      options: {
        rootDir: join(root, "src"),
        outDir: join(root, "generated"),
        zmodel: "zenstack/schema.zmodel",
      },
    });
    const sc4101After = afterIndex.filter((d) => d.errorCode === "SC4101");
    expect(sc4101After).toHaveLength(1);
    expect(sc4101After[0]?.message).toContain('"owner_id"');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("lintRlsIndexes skips platform-managed schemas such as storage.objects", () => {
  const diagnostics = lintRlsIndexes({
    file: "zenstack/schema.zmodel",
    policySql: `
      CREATE POLICY starter_attachment_read ON storage.objects FOR SELECT TO authenticated
        USING (bucket_id = 'review-attachments');
      CREATE POLICY starter_attachment_owner_fence ON storage.objects AS RESTRICTIVE FOR ALL TO authenticated
        USING (bucket_id <> 'review-attachments' OR split_part(name, '/', 1) = (SELECT auth.uid())::text);
    `,
  });

  expect(diagnostics.filter((d) => d.code === "database-rls-missing-index")).toHaveLength(0);
});

test("lintSplinterRules scopes SC4237 to exposed client roles and exempts restrictive-fenced row-lock UPDATE policies", () => {
  const diagnostics = lintSplinterRules({
    file: "zenstack/schema.zmodel",
    policySql: `
      -- Internal NOLOGIN backend roles should not trigger client-exposed 0024_rls_policy_always_true
      CREATE POLICY backend_insert ON public.starter_attachments FOR INSERT TO starter_review_http WITH CHECK (true);
      CREATE POLICY backend_update ON public.starter_reviews FOR UPDATE TO starter_review_http, starter_review_worker USING (true);

      -- Exposed role UPDATE USING (true) fenced by AS RESTRICTIVE ... WITH CHECK (false) is a read-only row lock
      CREATE POLICY auth_lock ON public.starter_application FOR UPDATE TO authenticated USING (true);
      CREATE POLICY auth_lock_immutable ON public.starter_application AS RESTRICTIVE FOR UPDATE TO authenticated USING (true) WITH CHECK (false);

      -- Genuine exposed client always-true write bypass must still trigger SC4237
      CREATE POLICY public_open_insert ON public.notes FOR INSERT TO authenticated WITH CHECK (true);
    `,
  });

  const alwaysTrue = diagnostics.filter((d) => d.code === "database-rls-policy-always-true");
  expect(alwaysTrue).toHaveLength(1);
  expect(alwaysTrue[0]?.message).toContain('"public_open_insert"');
  expect(alwaysTrue[0]?.message).toContain('role "authenticated"');
});

test("runDeepGovernance skips projected ZModel policies when database.sources.json sets policyRls to deferred", async () => {
  const root = await mkdtemp(join(tmpdir(), "supacloud-rls-deferred-"));
  try {
    await mkdir(join(root, "src"), { recursive: true });
    await mkdir(join(root, "zenstack"), { recursive: true });
    await mkdir(join(root, "migrations"), { recursive: true });
    await writeFile(
      join(root, "database.sources.json"),
      JSON.stringify({ version: 1, policyRls: "deferred" }, null, 2),
      "utf8",
    );
    await writeFile(
      join(root, "zenstack/schema.zmodel"),
      `
        model Review {
          id String @id
          ownerId String @map("owner_id")
          @@map("starter_reviews")
          @@allow("read", auth() != null)
        }
      `,
      "utf8",
    );
    await writeFile(
      join(root, "migrations/001_rls.sql"),
      `
        CREATE POLICY starter_review_read ON public.starter_reviews FOR SELECT TO authenticated
          USING (owner_id = (SELECT auth.uid())::text);
      `,
      "utf8",
    );

    const emptyGraph: ApplicationGraph = {
      modules: [],
      externalTokens: [],
      tokenNames: {},
    };

    const diagnostics = await runDeepGovernanceChecks({
      graph: emptyGraph,
      options: {
        rootDir: join(root, "src"),
        outDir: join(root, "generated"),
        zmodel: "zenstack/schema.zmodel",
      },
    });

    const multiplePermissive = diagnostics.filter(
      (d) => d.code === "database-rls-multiple-permissive-policies",
    );
    expect(multiplePermissive).toHaveLength(0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("SQL AST parsing handles -- inside string literals, $$ dollar-quoted bodies, and expression indexes like lower(email)", () => {
  // 1. `--` inside a string literal must not comment out the rest of the RLS predicate (`tenant_id` & unwrapped `auth.uid()`)
  const inlineDashExpr = `note <> 'foo -- bar' AND tenant_id = (SELECT auth.uid())::text`;
  expect(
    extractPredicateColumnsFromRlsExpr(inlineDashExpr, "notes", new Set(["id", "note", "tenant_id"])),
  ).toEqual(["note", "tenant_id"]);

  const unwrappedAfterDashSql = `
    CREATE POLICY notes_dash_select ON public.notes FOR SELECT TO authenticated
      USING (note <> 'foo -- bar' AND owner_id = auth.uid()::text);
  `;
  const splinterDashDiags = lintSplinterRules({ policySql: unwrappedAfterDashSql });
  expect(splinterDashDiags.some((d) => d.errorCode === "SC4235")).toBe(true);

  // 2. `$$...$$` dollar-quoted functions containing semicolons and fake CREATE POLICY text before real policies
  const dollarQuotedMigration = `
    CREATE OR REPLACE FUNCTION public.audit_helper() RETURNS text LANGUAGE plpgsql AS $$
    BEGIN
      -- Fake policy inside dollar-quoted body; must not be parsed as top-level DDL:
      RETURN 'CREATE POLICY fake_open ON public.users FOR INSERT TO authenticated WITH CHECK (true);';
    END;
    $$;

    CREATE INDEX idx_users_lower_email ON public.users (lower(email), tenant_id);

    CREATE POLICY users_email_lookup ON public.users FOR SELECT TO authenticated
      USING (lower(email) = (SELECT (auth.jwt() ->> 'email')) AND note <> $$line -- still string$$);
  `;

  // 3. Expression index `lower(email)` covers `email`, while `note` remains unindexed (only 1 SC4101 on `note`)
  const indexDiags = lintRlsIndexes({
    models: [
      {
        name: "User",
        schema: "public",
        table: "users",
        fields: [
          { name: "id", column: "id", kind: "scalar", id: true },
          { name: "email", column: "email", kind: "scalar" },
          { name: "tenantId", column: "tenant_id", kind: "scalar" },
          { name: "note", column: "note", kind: "scalar" },
        ],
      },
    ],
    indexSql: dollarQuotedMigration,
    policySql: dollarQuotedMigration,
  });
  expect(indexDiags.map((d) => d.message)).toEqual([
    expect.stringContaining('filters by "note"'),
  ]);

  // Dollar-quoted fake policy must NOT trigger SC4237 always-true policy
  const dollarSplinterDiags = lintSplinterRules({
    indexSql: dollarQuotedMigration,
    policySql: dollarQuotedMigration,
  });
  expect(dollarSplinterDiags.filter((d) => d.errorCode === "SC4237")).toEqual([]);
});
