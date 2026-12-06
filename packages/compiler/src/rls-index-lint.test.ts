import { expect, test } from "bun:test";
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
    "invoices"."tenant_id" = (auth.jwt() ->> 'tenant_id')
    AND owner_id = auth.uid()::text
    AND org_id = (auth.jwt() ->> 'org_id')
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

test("lintRlsIndexes respects explicit CREATE INDEX SQL statements", () => {
  const diagnostics = lintRlsIndexes({
    policies: [
      {
        schema: "public",
        table: "orders",
        name: "orders_owner",
        usingExpr: "user_id = auth.uid()",
      },
    ],
    indexSql: `CREATE INDEX CONCURRENTLY idx_orders_user ON public.orders (user_id, created_at DESC);`,
  });

  expect(diagnostics).toHaveLength(0);
});

test("extractPredicateColumnsFromRlsExpr handles correlated EXISTS subqueries cleanly", () => {
  const cols = extractPredicateColumnsFromRlsExpr(
    `EXISTS (SELECT 1 FROM "public"."memberships" m WHERE m.org_id = "projects"."org_id" AND m.user_id = auth.uid())`,
    "projects",
    new Set(["id", "org_id", "name"]),
  );
  expect(cols).toEqual(["org_id"]);
});
