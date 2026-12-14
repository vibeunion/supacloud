import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { runDeepGovernanceChecks } from "./deep-governance";
import { extractPredicateColumnsFromRlsExpr, lintRlsIndexes } from "./rls-index-lint";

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
