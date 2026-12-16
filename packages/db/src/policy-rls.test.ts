import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { databaseSources, type DatabaseSourcesConfig } from "./source-contracts";
import { diffPolicyRlsMigrationsAst, emitPolicyRls, PolicyRlsError, policyRlsDivergence } from "./policy-rls";
import { emitDatabaseSourceRls } from "./source-contracts";
import { normalizePgPolicyExpr, reconcilePolicyRls } from "./reconcile";
import type { DatabaseCatalog } from "./catalog";
import { modelCommandTemplateFiles } from "../../cli/src/shared/tools/app-model-command-starter";
import { compileModel } from "../../db-zenstack/src/model";

const orders = `datasource db {
  provider = "postgresql"
  url = env("DATABASE_URL")
}
plugin policy {
  provider = "@zenstackhq/plugin-policy"
}
type Principal {
  id String
  tenantId String
  canApprove Boolean
  @@auth()
}
model Order {
  tenantId String @map("tenant_id")
  id String @id
  @@map("model_orders")
  @@allow("read", auth() != null && tenantId == auth().tenantId)
  @@deny("update", tenantId != auth().tenantId)
}
`;

test("emits authenticated RLS from row policy and fails closed on relations", () => {
  const emitted = emitPolicyRls(orders);
  expect(emitted.role).toBe("authenticated");
  expect(emitted.statements.some(statement => statement.includes('CREATE POLICY "model_orders_select"'))).toBe(true);
  expect(emitted.statements.some(statement => statement.includes("AS RESTRICTIVE") && statement.includes('FOR UPDATE'))).toBe(true);
  expect(emitted.sql).toContain("auth.jwt()");
  expect(emitted.sql).not.toContain("model_orders_app");
  const relation = `type Principal { id String @@auth() }
model Review {
  id String @id
  ownerId String
  @@allow("read", auth() != null)
}
model Attachment {
  id String @id
  review Review
  @@allow("read", review.ownerId == auth().id)
}
`;
  expect(() => emitPolicyRls(relation)).toThrow(PolicyRlsError);
  expect(() => emitPolicyRls(`model Note { id String @id @@allow("read", now() == 1) }`)).toThrow(/cannot be emitted/);
  expect(() => emitPolicyRls(orders, { role: "ModelOrders" })).toThrow(PolicyRlsError);
});

test("migration divergence ignores host policies and fails when the projection changes", () => {
  const emitted = emitPolicyRls(orders);
  const host = `CREATE POLICY model_orders_host ON public.model_orders TO model_orders_app USING (true);`;
  expect(policyRlsDivergence(emitted, [host, ...emitted.statements])).toEqual([]);
  expect(policyRlsDivergence(emitted, [emitted.statements.join("\n").replace("tenantId", "tenant")])).not.toEqual([]);
  const spaced = emitted.statements.map(statement => statement.replaceAll(" ", "\n  ")).join("\n");
  expect(policyRlsDivergence(emitted, [spaced])).toEqual([]);
});

test("source contract check fails closed without writing and accepts a matching ledger", async () => {
  const adapter = join(import.meta.dir, "../node_modules/@supacloud");
  await mkdir(adapter, { recursive: true });
  await symlink(join(import.meta.dir, "../../db-zenstack"), join(adapter, "db-zenstack"), "dir").catch((error: unknown) => {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "EEXIST") throw error;
  });
  const root = await mkdtemp(join(tmpdir(), "policy-rls-"));
  const emitted = emitPolicyRls(orders);
  const config: DatabaseSourcesConfig = {
    version: 1, schema: ["zenstack/schema.zmodel"], functions: "db/functions", migrations: "migrations",
    contracts: "db/contracts", audit: "output/database-audit", consumers: ["src"], auditConsumers: [],
    trustedHosts: ["src/host"], role: "service_role",
  };
  const write = async (path: string, text: string) => {
    const { mkdir, writeFile } = await import("node:fs/promises");
    const { dirname } = await import("node:path");
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  };
  try {
    await write("database.sources.json", JSON.stringify(config));
    await write("zenstack/schema.zmodel", orders);
    await write("migrations/001.sql", "SELECT 1;");
    await write("src/host/db.ts", "export const host = true;\n");
    const functionSql = `CREATE FUNCTION public.lookup(p_id bigint, p_values numeric[] DEFAULT '{}')
RETURNS jsonb LANGUAGE sql AS $$ SELECT '{}'::jsonb $$;
REVOKE ALL ON FUNCTION public.lookup(bigint,numeric[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.lookup(bigint,numeric[]) TO service_role;`;
    await write("db/functions/lookup.sql", functionSql);
    await compileModel(join(root, "zenstack/schema.zmodel"), join(root, "zenstack/generated"));
    const blocked = await databaseSources(root, "generate");
    expect(blocked.ok).toBe(false);
    expect(blocked.written).toEqual([]);
    expect(blocked.findings.some(item => item.code === "policy-rls-mismatch")).toBe(true);
    expect(blocked.findings.some(item => item.code === "function-contract")).toBe(false);
    await write("migrations/002.sql", `${emitted.statements.join("\n")}\n`);
    await compileModel(join(root, "zenstack/schema.zmodel"), join(root, "zenstack/generated"));
    const generated = await databaseSources(root, "generate");
    expect(generated.findings.filter(item => item.code.startsWith("policy-rls"))).toEqual([]);
    expect(generated.ok).toBe(true);
    expect(generated.written).toContain("db/contracts/policy-rls.sql");
    const artifact = await readFile(join(root, "db/contracts/policy-rls.sql"), "utf8");
    expect(artifact).toContain('CREATE POLICY "model_orders_select"');
    await write("zenstack/schema.zmodel", orders.replace("tenantId == auth().tenantId", "false"));
    await compileModel(join(root, "zenstack/schema.zmodel"), join(root, "zenstack/generated"));
    const drifted = await databaseSources(root, "check");
    expect(drifted.ok).toBe(false);
    expect(drifted.findings.some(item => item.code === "policy-rls-mismatch")).toBe(true);
    expect(await readFile(join(root, "migrations/002.sql"), "utf8")).toContain('CREATE POLICY "model_orders_select"');
    await write("database.sources.json", JSON.stringify({ ...config, policyRls: "deferred" }));
    await write("zenstack/schema.zmodel", `type Principal { id String @@auth() }
model Note {
  id String @id
  review Order
  @@allow("read", review.id == auth().id)
}
`);
    const deferred = await databaseSources(root, "check");
    expect(deferred.findings.some(item => item.code.startsWith("policy-rls"))).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("model-command migration contains the emitted authenticated projection", () => {
  const files = modelCommandTemplateFiles("orders", { "@supacloud/js": "0.0.0", "@supabase/supabase-js": "0.0.0" });
  const emitted = emitPolicyRls(files["zenstack/schema.zmodel"] ?? "");
  const migration = files["migrations/002-model-orders.sql"] ?? "";
  expect(policyRlsDivergence(emitted, [migration])).toEqual([]);
  expect(migration).toContain("model_orders_host");
  expect(files["db/modules.ts"]).toContain("model_orders_select");
  expect(files["database.sources.json"]).not.toContain("policyRls");
});

test("projects explicit @relation predicates, unconditional field @deny, forceRls, and column-scoped grants", () => {
  const schema = `type Principal {
  id String
  tenantId String
  @@auth()
}
model Order {
  id String @id
  tenantId String @map("tenant_id") @deny("update", true)
  ownerId String @map("owner_id")
  internalNotes String @map("internal_notes") @deny("read", true)
  @@map("orders")
  @@allow("read", auth() != null && tenantId == auth().tenantId)
  @@allow("update", auth() != null && ownerId == auth().id)
}
model Item {
  id String @id
  orderId String @map("order_id")
  order Order @relation(fields: [orderId], references: [id])
  @@map("order_items")
  @@allow("read", auth() != null && order.ownerId == auth().id)
}
`;
  const emitted = emitPolicyRls(schema, { forceRls: true, grants: true });
  expect(emitted.forceRls).toBe(true);
  expect(emitted.statements).toContain('ALTER TABLE "public"."orders" FORCE ROW LEVEL SECURITY;');
  expect(emitted.statements).toContain('REVOKE UPDATE ("tenant_id") ON "public"."orders" FROM "authenticated";');
  expect(emitted.statements).toContain('REVOKE SELECT ("internal_notes") ON "public"."orders" FROM "authenticated";');
  expect(emitted.statements).toContain('GRANT SELECT ("id", "tenant_id", "owner_id") ON "public"."orders" TO "authenticated";');
  expect(emitted.statements).toContain('GRANT UPDATE ("id", "owner_id", "internal_notes") ON "public"."orders" TO "authenticated";');
  expect(emitted.columnDenies).toHaveLength(2);
  expect(emitted.policies.some(policy =>
    policy.name === "order_items_select"
    && policy.usingExpr?.includes('EXISTS (SELECT 1 FROM "public"."orders" AS "_rel_0" WHERE ("_rel_0"."id" = "public"."order_items"."order_id") AND ("_rel_0"."owner_id" = (SELECT (auth.jwt() ->> \'id\'))))'),
  )).toBe(true);

  const conditionalFieldDeny = `type Principal { id String @@auth() }
model Secret {
  id String @id
  token String @deny("read", id != auth().id)
  @@allow("read", auth() != null)
}
`;
  expect(() => emitPolicyRls(conditionalFieldDeny)).toThrow(PolicyRlsError);
});

test("projects in operator, 1-to-many ?[...] / ![...] EXISTS subqueries, and reconciles pg_get_expr ANY(ARRAY)", () => {
  const schema = `type Principal {
  id String
  tenantId String
  role String
  @@auth()
}
enum OrderState {
  draft
  approved
  cancelled
}
model Order {
  id String @id
  tenantId String @map("tenant_id")
  state OrderState
  items OrderItem[]
  @@map("orders")
  @@allow("read", auth() != null && tenantId == auth().tenantId && state in ["draft", "approved"] && items?[reviewerId == auth().id && !(qty in [0])])
  @@allow("update", auth() != null && auth().role in ["admin", "approver"] && items![approved == true])
}
model OrderItem {
  id String @id
  orderId String @map("order_id")
  order Order @relation(fields: [orderId], references: [id])
  reviewerId String @map("reviewer_id")
  qty Int
  approved Boolean @default(false)
  @@map("order_items")
  @@allow("read", auth() != null && order.state in ["draft", "approved"])
}
`;
  const emitted = emitPolicyRls(schema, { forceRls: true });
  const orderSelect = emitted.policies.find(p => p.name === "orders_select");
  const orderUpdate = emitted.policies.find(p => p.name === "orders_update");
  const itemSelect = emitted.policies.find(p => p.name === "order_items_select");

  expect(orderSelect?.usingExpr).toContain(`("state" IN ('draft', 'approved'))`);
  expect(orderSelect?.usingExpr).toContain(
    `EXISTS (SELECT 1 FROM "public"."order_items" AS "_rel_0" WHERE ("_rel_0"."order_id" = "public"."orders"."id") AND (("_rel_0"."reviewer_id" = (SELECT (auth.jwt() ->> 'id'))) AND (NOT ("_rel_0"."qty" IN (0)))))`,
  );
  expect(orderUpdate?.usingExpr).toContain(`((SELECT (auth.jwt() ->> 'role')) IN ('admin', 'approver'))`);
  expect(orderUpdate?.usingExpr).toContain(
    `(NOT EXISTS (SELECT 1 FROM "public"."order_items" AS "_rel_0" WHERE ("_rel_0"."order_id" = "public"."orders"."id") AND (NOT ("_rel_0"."approved" = TRUE))))`,
  );
  expect(itemSelect?.usingExpr).toContain(`("_rel_0"."state" IN ('draft', 'approved'))`);

  // Verify reconcilePolicyRls matches PostgreSQL pg_get_expr output (`= ANY (ARRAY['draft'::"OrderState", ...])` & `SELECT auth.jwt() AS jwt`)
  const pgGetExprUsing = `((( SELECT auth.jwt() AS jwt) IS NOT NULL) AND (tenant_id = ( SELECT (auth.jwt() ->> 'tenantId'::text))) AND (state = ANY (ARRAY['draft'::"OrderState", 'approved'::"OrderState"])) AND (EXISTS ( SELECT 1 FROM public.order_items _rel_0 WHERE ((_rel_0.order_id = orders.id) AND (_rel_0.reviewer_id = ( SELECT (auth.jwt() ->> 'id'::text))) AND (NOT (_rel_0.qty = ANY (ARRAY[0])))))))`;
  expect(normalizePgPolicyExpr(pgGetExprUsing)).toBe(normalizePgPolicyExpr(orderSelect!.usingExpr!.replaceAll('"public"."orders".', 'orders.').replaceAll('"public"."order_items" AS "_rel_0"', 'public.order_items _rel_0')));

  const catalog: DatabaseCatalog = {
    tables: [
      { schema: "public", name: "orders", rlsEnabled: true, rlsForced: true },
      { schema: "public", name: "order_items", rlsEnabled: true, rlsForced: true },
    ],
    policies: emitted.policies.map(p => ({
      schema: p.schema,
      table: p.table,
      name: p.name,
      command: p.command,
      roles: [p.role],
      permissive: p.permissive,
      ...(p.usingExpr !== undefined
        ? { usingExpr: p.usingExpr.replace(`("state" IN ('draft', 'approved'))`, `(state = ANY (ARRAY['draft'::"OrderState", 'approved'::"OrderState"]))`) }
        : {}),
      ...(p.checkExpr !== undefined ? { checkExpr: p.checkExpr } : {}),
    })),
    functions: [],
    triggers: [],
    grants: [],
  };
  expect(reconcilePolicyRls(emitted, catalog).ok).toBe(true);

  // Fail-closed checks: empty `in []`, mismatched types, ambiguous unnamed 1-to-many relations
  expect(() => emitPolicyRls(`model A { id String @id @@allow("read", id in []) }`)).toThrow(PolicyRlsError);
  expect(() => emitPolicyRls(`model A { id String @id @@allow("read", id in [1, 2]) }`)).toThrow(PolicyRlsError);
  const ambiguousRel = `model Parent {
  id String @id
  children Child[]
  @@allow("read", children?[active == true])
}
model Child {
  id String @id
  p1Id String
  p2Id String
  p1 Parent @relation("r1", fields: [p1Id], references: [id])
  p2 Parent @relation("r2", fields: [p2Id], references: [id])
  active Boolean
}
`;
  expect(() => emitPolicyRls(ambiguousRel)).toThrow(PolicyRlsError);
});

test("projects multi-role anon + authenticated policies via NNF specialization without leaking authenticated rows", () => {
  const schema = `type Principal {
  id String
  tenantId String
  @@auth()
}
model Article {
  id String @id
  tenantId String @map("tenant_id")
  isPublic Boolean @default(false) @map("is_public")
  isDeleted Boolean @default(false) @map("is_deleted")
  secretToken String @map("secret_token") @deny("read", true)
  @@map("articles")
  @@allow("read", isPublic || (auth() != null && tenantId == auth().tenantId))
  @@allow("create", auth() != null && tenantId == auth().tenantId)
  @@deny("read", isDeleted)
}
model AuditRecord {
  id String @id
  tenantId String @map("tenant_id")
  @@map("audit_records")
  @@allow("read", auth() != null && !(tenantId != auth().tenantId))
}
`;
  const emitted = emitPolicyRls(schema, {
    roles: ["anon", "authenticated"],
    forceRls: true,
    grants: true,
  });

  expect(emitted.roles).toEqual(["anon", "authenticated"]);
  const anonArticleRead = emitted.policies.find(p => p.table === "articles" && p.role === "anon" && p.permissive);
  const anonArticleDeny = emitted.policies.find(p => p.table === "articles" && p.role === "anon" && !p.permissive);
  const anonArticleCreate = emitted.policies.find(p => p.table === "articles" && p.role === "anon" && p.command === "insert");
  const anonAuditAny = emitted.policies.filter(p => p.table === "audit_records" && p.role === "anon");

  expect(anonArticleRead?.name).toBe("articles_select_anon");
  expect(anonArticleRead?.usingExpr).toBe(`(("is_public" = TRUE))`);
  expect(anonArticleDeny?.name).toBe("articles_select_anon_deny");
  expect(anonArticleDeny?.usingExpr).toBe(`(NOT (("is_deleted" = TRUE)))`);
  expect(anonArticleCreate).toBeUndefined();
  expect(anonAuditAny).toHaveLength(0);

  // Column-scoped GRANT SELECT omits secret_token for BOTH anon and authenticated; audit_records revokes ALL from anon.
  expect(emitted.statements).toContain(`REVOKE SELECT ("secret_token") ON "public"."articles" FROM "anon";`);
  expect(emitted.statements).toContain(`GRANT SELECT ("id", "tenant_id", "is_public", "is_deleted") ON "public"."articles" TO "anon";`);
  expect(emitted.statements).toContain(`REVOKE ALL ON "public"."audit_records" FROM "anon";`);
});

test("supports composite @@meta('supacloud:rls', 'sql') + db/policies/*.sql and libpg-query AST incremental migration generation", async () => {
  const root = await mkdtemp(join(tmpdir(), "policy-rls-composite-"));
  const write = async (path: string, text: string) => {
    const { dirname } = await import("node:path");
    const { writeFile } = await import("node:fs/promises");
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text, "utf8");
  };
  try {
    const initialZmodel = `datasource db {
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
model Order {
  id String @id
  tenantId String @map("tenant_id")
  state String @default("draft")
  @@map("orders")
  @@allow("read", auth() != null && tenantId == auth().tenantId)
}
model Case {
  id String @id
  tenantId String @map("tenant_id")
  @@map("example_cases")
  @@meta("supacloud:rls", "sql")
}
`;
    await write("database.sources.json", JSON.stringify({
      version: 1,
      schema: ["zenstack/schema.zmodel"],
      functions: "db/functions",
      policies: "db/policies",
      migrations: "migrations",
      contracts: "db/contracts",
      audit: "output/database-audit",
      consumers: ["src"],
      auditConsumers: [],
      trustedHosts: ["src/host"],
      role: "service_role",
      policyRls: { roles: ["anon", "authenticated"], forceRls: true, grants: true },
    }));
    await write("zenstack/schema.zmodel", initialZmodel);
    await write(
      "db/policies/example_cases.sql",
      `CREATE POLICY "example_cases_tree_read" ON "public"."example_cases" FOR SELECT TO "authenticated" USING ("tenant_id" = (SELECT (auth.jwt() ->> 'tenantId')));`,
    );
    await write("migrations/001_init.sql", `CREATE TABLE public.orders (id text primary key, tenant_id text not null, state text not null); CREATE TABLE public.example_cases (id text primary key, tenant_id text not null);`);

    // 1) Initial emit-rls writes full RLS + composite SQL migration cleanly without chicken-and-egg deadlock
    const firstEmit = await emitDatabaseSourceRls(root, {
      writeMigration: true,
      outFile: "migrations/002_rls_sync.sql",
    });
    expect(firstEmit.hasChanges).toBe(true);
    expect(firstEmit.addedPolicies).toContain("public.orders:orders_select");
    expect(firstEmit.addedPolicies).toContain("public.example_cases:example_cases_tree_read");
    expect(firstEmit.writtenMigration).toBe("migrations/002_rls_sync.sql");

    // Re-running emitDatabaseSourceRls immediately yields zero remaining changes
    const cleanCheck = await emitDatabaseSourceRls(root);
    expect(cleanCheck.hasChanges).toBe(false);

    // 2) Modify existing `orders_select` predicate in ZModel -> AST differ detects expression update!
    const updatedZmodel = initialZmodel.replace(
      `@@allow("read", auth() != null && tenantId == auth().tenantId)`,
      `@@allow("read", auth() != null && tenantId == auth().tenantId && state in ["draft", "open"])`,
    );
    await write("zenstack/schema.zmodel", updatedZmodel);
    const secondEmit = await emitDatabaseSourceRls(root, {
      writeMigration: true,
      outFile: "migrations/003_rls_update.sql",
    });
    expect(secondEmit.hasChanges).toBe(true);
    expect(secondEmit.updatedPolicies).toEqual(["public.orders:orders_select"]);
    expect(secondEmit.addedPolicies).toEqual([]);
    expect(secondEmit.diffSql).toContain(`DROP POLICY IF EXISTS "orders_select" ON "public"."orders";`);
    expect(secondEmit.diffSql).toContain(`("state" IN ('draft', 'open'))`);
    expect(secondEmit.diffSql).not.toContain("example_cases_tree_read");

    const afterSecond = await emitDatabaseSourceRls(root);
    expect(afterSecond.hasChanges).toBe(false);

    // Reject tampering with other tables inside db/policies/example_cases.sql
    expect(() =>
      emitPolicyRls(initialZmodel, {
        customPoliciesSql: {
          "public.example_cases": `CREATE POLICY "rogue" ON "public"."orders" FOR SELECT TO "authenticated" USING (true);`,
        },
      }),
    ).toThrow(PolicyRlsError);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
