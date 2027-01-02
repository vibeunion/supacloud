import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { runDeepGovernanceChecks } from "./deep-governance";
import { applyDiagnosticFix } from "./fixes";
import { createDiagnosticRepairPlan } from "./repair-plan";
import { extractPredicateColumnsFromRlsExpr, lintLinqQueryIndexes, lintRlsIndexes, lintSplinterRules } from "./rls-index-lint";
import { clearRustAstEngineCache, disposeRustAstWorker } from "./rust-ast-engine";
import { extractStaticSqlQueriesFromSource } from "./sql-prepare-verify";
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
  expect(diagnostics[0]?.errorCode).toBe("SC4109");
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

test("runDeepGovernance projects ZModel policies into SC4109 and respects migration CREATE INDEX", async () => {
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
    const sc4101Before = beforeIndex.filter((d) => d.errorCode === "SC4109");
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
    const sc4101After = afterIndex.filter((d) => d.errorCode === "SC4109");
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
  expect(splinterDashDiags.some((d) => d.errorCode === "SC4239")).toBe(true);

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

  // 3. Expression index `lower(email)` covers `email`, while `note` remains unindexed (only 1 SC4109 on `note`)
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

test("lintLinqQueryIndexes bridges Rust Oxc .linq WHERE/ORDER BY/JOIN extraction with B-tree E-S-R composite index checks (SC4255)", async () => {
  const zmodel = `
datasource db {
  provider = "postgresql"
}
enum OrderStatus {
  draft
  paid
}
model Customer {
  id   String @id
  name String @map("display_name")
  @@map("customers")
}
model Order {
  id         String      @id
  tenantId   String      @map("tenant_id")
  customerId String      @map("customer_id")
  status     OrderStatus
  totalCents Int         @map("total_cents")
  createdAt  DateTime    @map("created_at")
  note       String?

  @@index([tenantId])
  @@map("orders")
}
model OrderItem {
  id      String @id
  orderId String @map("order_id")
  sku     String
  @@map("order_items")
}
`;

  const highValueOrdersLinq = [
    'from("Order")',
    '  .leftJoin("Customer", (o, c) => o.customerId === c.id)',
    '  .where((o, c, p) => o.tenantId === p.tenantId && o.totalCents >= p.minTotal && o.note !== null && c.name.startsWith(p.prefix))',
    '  .orderByDesc((o) => o.totalCents)',
    '  .limit(25)',
    '  .select((o, c) => ({ id: o.id, customerName: c.name }))',
    '',
  ].join("\n");

  const orderItemsJoinLinq = [
    'from("Order")',
    '  .innerJoin("OrderItem", (o, item) => o.id === item.orderId)',
    '  .where((o, _item, p) => o.id === p.orderId)',
    '  .select((o, item) => ({ id: o.id, sku: item.sku }))',
    '',
  ].join("\n");

  try {
    const rustDiags = await lintLinqQueryIndexes({
      linqFiles: [
        { file: "src/queries/high-value-orders.linq", content: highValueOrdersLinq },
        { file: "src/queries/order-items.linq", content: orderItemsJoinLinq },
      ],
      zmodelText: zmodel,
    });

    // 1. Customer is probed by @id unique PK (rows=1 short-circuit) so c.name.startsWith does NOT demand (id, display_name);
    //    Order demands composite (tenant_id, total_cents) [line 3], and OrderItem demands (order_id) on JOIN [line 2].
    expect(rustDiags).toHaveLength(2);
    expect(rustDiags[0]).toMatchObject({
      severity: "warn",
      code: "linq-missing-composite-index",
      errorCode: "SC4255",
      file: "src/queries/high-value-orders.linq",
      line: 3,
    });
    expect(rustDiags[0]?.suggestion).toContain("@@index([tenantId, totalCents])");
    expect(rustDiags[0]?.suggestion).toContain(
      'CREATE INDEX CONCURRENTLY IF NOT EXISTS "idx_orders_tenant_id_total_cents_linq" ON "public"."orders" ("tenant_id", "total_cents" DESC);',
    );
    expect(rustDiags[1]).toMatchObject({
      severity: "warn",
      code: "linq-missing-composite-index",
      errorCode: "SC4255",
      file: "src/queries/order-items.linq",
      line: 2,
    });
    expect(rustDiags[1]?.suggestion).toContain("@@index([orderId])");

    // 2. strict=true promotes SC4255 to error
    const strictDiags = await lintLinqQueryIndexes({
      linqFiles: [{ file: "src/queries/high-value-orders.linq", content: highValueOrdersLinq }],
      zmodelText: zmodel,
      strict: true,
    });
    expect(strictDiags[0]?.severity).toBe("error");

    // 3. Pure-JS fallback parity when SUPACLOUD_DISABLE_RUST_AST=1
    process.env["SUPACLOUD_DISABLE_RUST_AST"] = "1";
    clearRustAstEngineCache();
    const jsFallbackDiags = await lintLinqQueryIndexes({
      linqFiles: [
        { file: "src/queries/high-value-orders.linq", content: highValueOrdersLinq },
        { file: "src/queries/order-items.linq", content: orderItemsJoinLinq },
      ],
      zmodelText: zmodel,
    });
    expect(jsFallbackDiags).toEqual(rustDiags);
    delete process.env["SUPACLOUD_DISABLE_RUST_AST"];
    clearRustAstEngineCache();

    // 4. Covered via SQL migration DDL (CREATE INDEX CONCURRENTLY)
    const coveredBySql = await lintLinqQueryIndexes({
      linqFiles: [
        { file: "src/queries/high-value-orders.linq", content: highValueOrdersLinq },
        { file: "src/queries/order-items.linq", content: orderItemsJoinLinq },
      ],
      zmodelText: zmodel,
      indexSql: `
        CREATE INDEX CONCURRENTLY idx_orders_tenant_total ON public.orders (tenant_id, total_cents DESC);
        CREATE INDEX CONCURRENTLY idx_order_items_order_id ON public.order_items (order_id);
      `,
    });
    expect(coveredBySql).toEqual([]);

    // 5. Permuted Equality prefix + E-S-R vs E-R-S composite coverage
    const multiEqSortRangeLinq = [
      'from("Order")',
      '  .where((o, p) => o.tenantId === p.tenantId && o.status === "paid" && o.totalCents >= p.minTotal)',
      '  .orderByDesc((o) => o.createdAt)',
      '  .select((o) => ({ id: o.id }))',
      '',
    ].join("\n");

    // Missing `status` in equality prefix -> emits SC4255
    const partialMiss = await lintLinqQueryIndexes({
      linqFiles: [{ file: "src/q.linq", content: multiEqSortRangeLinq }],
      zmodelText: zmodel,
      indexSql: `CREATE INDEX idx_partial ON public.orders (tenant_id, created_at DESC);`,
    });
    expect(partialMiss).toHaveLength(1);
    expect(partialMiss[0]?.suggestion).toContain("@@index([tenantId, status, createdAt, totalCents])");

    // Permuted E-S-R `(status, tenant_id, created_at DESC, total_cents)` -> covered
    const coveredPermutedEsr = await lintLinqQueryIndexes({
      linqFiles: [{ file: "src/q.linq", content: multiEqSortRangeLinq }],
      zmodelText: zmodel,
      indexSql: `CREATE INDEX idx_esr ON public.orders (status, tenant_id, created_at DESC, total_cents);`,
    });
    expect(coveredPermutedEsr).toEqual([]);

    // Range-selective E-R-S `(tenant_id, status, total_cents, created_at DESC)` -> covered
    const coveredErs = await lintLinqQueryIndexes({
      linqFiles: [{ file: "src/q.linq", content: multiEqSortRangeLinq }],
      zmodelText: zmodel,
      indexSql: `CREATE INDEX idx_ers ON public.orders (tenant_id, status, total_cents, created_at DESC);`,
    });
    expect(coveredErs).toEqual([]);
  } finally {
    delete process.env["SUPACLOUD_DISABLE_RUST_AST"];
    clearRustAstEngineCache();
    disposeRustAstWorker();
  }
});

test("SC4255 unifies .read.sql (:namedParam) & inline SELECT SQL access plans and repairs schema.zmodel via add_zmodel_composite_index QuickFix", async () => {
  const root = await mkdtemp(join(tmpdir(), "sc4255-sql-quickfix-"));
  try {
    await mkdir(join(root, "src", "queries"), { recursive: true });
    const zmodel = [
      "datasource db {",
      '  provider = "postgresql"',
      "}",
      "model Customer {",
      "  id   String @id",
      '  name String @map("display_name")',
      '  @@map("customers")',
      "}",
      "model Order {",
      "  id         String   @id",
      '  tenantId   String   @map("tenant_id")',
      '  customerId String   @map("customer_id")',
      "  status     String",
      '  totalCents Int      @map("total_cents")',
      '  createdAt  DateTime @map("created_at")',
      "  @@index([tenantId])",
      '  @@map("orders")',
      "}",
      "",
    ].join("\n");
    await writeFile(join(root, "schema.zmodel"), zmodel, "utf8");

    const readSql = [
      "WITH active_statuses AS (",
      "  SELECT 'paid'::text AS status_code",
      ")",
      "SELECT o.id, o.total_cents, c.display_name, $$colon :notAParam inside dollar quote$$ AS note",
      "FROM public.orders o",
      "LEFT JOIN public.customers c ON o.customer_id = c.id",
      "WHERE o.tenant_id = :tenantId::uuid",
      "  AND o.status IN ('paid', 'settled')",
      "  AND o.total_cents >= :minTotal::int",
      "ORDER BY o.created_at DESC",
      "LIMIT 20;",
      "",
    ].join("\n");

    const inlineTsSource = [
      'export async function fetchRecentOrders(db: { query: (sql: string, params: unknown[]) => Promise<unknown> }, tenantId: string) {',
      '  return db.query("SELECT id, total_cents FROM public.orders WHERE tenant_id = $1 AND total_cents >= $2 ORDER BY total_cents DESC LIMIT 10", [tenantId, 5000]);',
      "}",
      "",
    ].join("\n");
    const inlineSqlQueries = extractStaticSqlQueriesFromSource([
      { file: "src/orders.repo.ts", content: inlineTsSource },
    ]);
    expect(inlineSqlQueries).toHaveLength(1);

    const diags = await lintLinqQueryIndexes({
      readSqlFiles: [{ file: "src/queries/recent-orders.read.sql", content: readSql }],
      sqlQueries: inlineSqlQueries,
      zmodelText: zmodel,
      zmodelFile: "schema.zmodel",
    });

    expect(diags).toHaveLength(2);
    expect(diags[0]).toMatchObject({
      errorCode: "SC4255",
      file: "src/queries/recent-orders.read.sql",
      fix: {
        type: "add_zmodel_composite_index",
        targetFile: "schema.zmodel",
        modelName: "Order",
        fields: ["tenantId", "status", "createdAt", "totalCents"],
      },
    });
    expect(diags[1]).toMatchObject({
      errorCode: "SC4255",
      file: "src/orders.repo.ts",
      line: 2,
      fix: {
        type: "add_zmodel_composite_index",
        targetFile: "schema.zmodel",
        modelName: "Order",
        fields: ["tenantId", "totalCents"],
      },
    });

    const repairPlan = createDiagnosticRepairPlan(diags);
    expect(repairPlan.every((a) => a.readiness === "preview")).toBe(true);

    const preview = await applyDiagnosticFix(diags[0]!.fix!, {
      rootDir: join(root, "src"),
      dryRun: true,
    });
    expect(preview.changed).toBe(true);
    expect(preview.content).toContain("@@index([tenantId, status, createdAt, totalCents])");
    expect(await readFile(join(root, "schema.zmodel"), "utf8")).toBe(zmodel);

    const appliedFirst = await applyDiagnosticFix(diags[0]!.fix!, {
      rootDir: join(root, "src"),
      dryRun: false,
    });
    expect(appliedFirst.changed).toBe(true);

    const idempotentRepeat = await applyDiagnosticFix(diags[0]!.fix!, {
      rootDir: join(root, "src"),
      dryRun: false,
    });
    expect(idempotentRepeat.changed).toBe(false);

    const appliedSecond = await applyDiagnosticFix(diags[1]!.fix!, {
      rootDir: join(root, "src"),
      dryRun: false,
    });
    expect(appliedSecond.changed).toBe(true);

    const updatedZmodel = await readFile(join(root, "schema.zmodel"), "utf8");
    expect(updatedZmodel).toContain("@@index([tenantId, status, createdAt, totalCents])");
    expect(updatedZmodel).toContain("@@index([tenantId, totalCents])");

    const afterDiags = await lintLinqQueryIndexes({
      readSqlFiles: [{ file: "src/queries/recent-orders.read.sql", content: readSql }],
      sqlQueries: inlineSqlQueries,
      zmodelText: updatedZmodel,
      zmodelFile: "schema.zmodel",
    });
    expect(afterDiags).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("SC4255 validates GROUP BY, SELECT DISTINCT, uniform Keyset Cursors, and mixed-direction ASC/DESC B-tree indexes", async () => {
  const zmodel = [
    "datasource db {",
    '  provider = "postgresql"',
    "}",
    "model Order {",
    "  id         String   @id",
    '  tenantId   String   @map("tenant_id")',
    '  customerId String   @map("customer_id")',
    "  status     String",
    '  totalCents Int      @map("total_cents")',
    '  createdAt  DateTime @map("created_at")',
    "  @@index([tenantId])",
    '  @@map("orders")',
    "}",
    "",
  ].join("\n");

  const groupLinq = [
    'from("Order")',
    "  .where((o, p) => o.tenantId === p.tenantId)",
    "  .groupBy((o) => ({ status: o.status, customerId: o.customerId }))",
    "  .having((o, g, p) => g.count() >= p.minOrders)",
    "  .select((o, g) => ({ status: g.key.status, customerId: o.customerId, total: g.sum(o.totalCents) }))",
    "",
  ].join("\n");

  const distinctLinq = [
    'from("Order")',
    "  .where((o, p) => o.tenantId === p.tenantId)",
    "  .distinct()",
    "  .select((o) => ({ status: o.status }))",
    "",
  ].join("\n");

  const uniformCursorLinq = [
    'from("Order")',
    "  .where((o, p) => o.tenantId === p.tenantId)",
    "  .orderByDesc((o) => o.totalCents)",
    "  .thenByDesc((o) => o.id)",
    "  .afterCursor()",
    "  .limit(20)",
    "",
  ].join("\n");

  const mixedCursorLinq = [
    'from("Order")',
    "  .where((o, p) => o.tenantId === p.tenantId)",
    "  .orderByDesc((o) => o.createdAt)",
    "  .thenBy((o) => o.id)",
    "  .afterCursor()",
    "  .limit(20)",
    "",
  ].join("\n");

  try {
    const uncovered = await lintLinqQueryIndexes({
      linqFiles: [
        { file: "src/group.linq", content: groupLinq },
        { file: "src/distinct.linq", content: distinctLinq },
        { file: "src/cursor-uniform.linq", content: uniformCursorLinq },
        { file: "src/cursor-mixed.linq", content: mixedCursorLinq },
      ],
      zmodelText: zmodel,
      zmodelFile: "schema.zmodel",
    });

    expect(uncovered).toHaveLength(4);
    expect(uncovered[0]?.message).toContain("GROUP BY (status, customer_id)");
    expect(uncovered[0]?.fix).toEqual({
      type: "add_zmodel_composite_index",
      targetFile: "schema.zmodel",
      modelName: "Order",
      fields: ["tenantId", "status", "customerId"],
    });

    expect(uncovered[1]?.message).toContain("SELECT DISTINCT (status)");
    expect(uncovered[1]?.fix).toEqual({
      type: "add_zmodel_composite_index",
      targetFile: "schema.zmodel",
      modelName: "Order",
      fields: ["tenantId", "status"],
    });

    // Uniform DESC/DESC cursor CAN use ZModel @@index([tenantId, totalCents, id]) via Backward Index Scan!
    expect(uncovered[2]?.message).toContain("KEYSET CURSOR (total_cents DESC, id DESC)");
    expect(uncovered[2]?.fix).toEqual({
      type: "add_zmodel_composite_index",
      targetFile: "schema.zmodel",
      modelName: "Order",
      fields: ["tenantId", "totalCents", "id"],
    });

    // Mixed DESC/ASC cursor CANNOT be fixed by an all-ASC ZModel @@index; fix is omitted & directional SQL DDL suggested!
    expect(uncovered[3]?.message).toContain("KEYSET CURSOR (created_at DESC, id ASC)");
    expect(uncovered[3]?.fix).toBeUndefined();
    expect(uncovered[3]?.suggestion).toContain('("tenant_id", "created_at" DESC, "id")');

    // Verify an all-ASC index on (tenant_id, created_at, id) still flags mixed-direction cursor,
    // while covering permuted GROUP BY, SELECT DISTINCT, and uniform Backward Index Scan cursor!
    const afterAscIndexes = await lintLinqQueryIndexes({
      linqFiles: [
        { file: "src/group.linq", content: groupLinq },
        { file: "src/distinct.linq", content: distinctLinq },
        { file: "src/cursor-uniform.linq", content: uniformCursorLinq },
        { file: "src/cursor-mixed.linq", content: mixedCursorLinq },
      ],
      zmodelText: zmodel,
      indexSql: `
        CREATE INDEX idx_orders_group ON public.orders (tenant_id, customer_id, status);
        CREATE INDEX idx_orders_uniform_cursor ON public.orders (tenant_id, total_cents, id);
        CREATE INDEX idx_orders_all_asc ON public.orders (tenant_id, created_at, id);
      `,
    });
    // Note: idx_orders_group doesn't start with (tenant_id, status), so let's add (tenant_id, status) or check!
    expect(afterAscIndexes.map((d) => d.file)).toEqual([
      "src/distinct.linq",
      "src/cursor-mixed.linq",
    ]);

    // Adding (tenant_id, status, customer_id) + directional (tenant_id, created_at DESC, id ASC) clears all 4!
    const allCovered = await lintLinqQueryIndexes({
      linqFiles: [
        { file: "src/group.linq", content: groupLinq },
        { file: "src/distinct.linq", content: distinctLinq },
        { file: "src/cursor-uniform.linq", content: uniformCursorLinq },
        { file: "src/cursor-mixed.linq", content: mixedCursorLinq },
      ],
      zmodelText: zmodel,
      indexSql: `
        CREATE INDEX idx_orders_status_cust ON public.orders (tenant_id, status, customer_id);
        CREATE INDEX idx_orders_uniform_cursor ON public.orders (tenant_id, total_cents, id);
        CREATE INDEX idx_orders_mixed_cursor ON public.orders (tenant_id, created_at DESC, id ASC);
      `,
    });
    expect(allCovered).toEqual([]);
  } finally {
    clearRustAstEngineCache();
    disposeRustAstWorker();
  }
});
