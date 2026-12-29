import { describe, expect, test } from "bun:test";
import {
  buildDatabaseGovernanceLock,
  emitHybridSearchProjection,
  emitModelTriggers,
  emitOutboxProjection,
  emitPolicyRls,
  emitRealtimeProjection,
  emitSoftDeleteProjection,
  inferDatabaseModule,
  lintModule,
  lintSql,
  lintSqlAst,
  parseZModelFsmTransitions,
  parseZModelIr,
  reconcileModule,
  renderDatabaseGovernanceLock,
  renderRpcSourceTypes,
  renderRpcValidatorsModule,
  rpcContractToFunctionDecl,
  rpcSourceContract,
  suggestOperationOwnership,
  verifyDatabaseGovernanceLock,
} from "./index";

const FIRST_CLASS_ZMODEL = `
type Auth {
  id String
  tenantId String
  @@auth()
}

enum OrderStatus {
  draft
  submitted
  approved
  rejected
}

model Order {
  id String @id
  tenantId String @map("tenant_id")
  status OrderStatus
  /// @pii.mask("email")
  customerEmail String @map("customer_email")
  title String
  content String
  version Int
  updatedAt DateTime @updatedAt @map("updated_at")
  deletedAt DateTime? @map("deleted_at")

  @@map("orders")
  @@allow("read", auth().tenantId == tenantId)
  @@fsm(field: "status", transitions: ["draft->submitted", "submitted->approved|rejected"])
  @@outbox(queue: "order_events", events: ["insert", "update"])
  @@hybridSearch(fields: ["title", "content"], dim: 1024, ftsConfig: "simple")
  @@softDelete(field: "deletedAt")
  @@optimisticLock(mode: "strict")
  @@audit()
  @@realtime(mode: "full", channel: "orders:{auth.tenantId}")
}

model PublicArticle {
  id String @id
  slug String @unique
  body String

  @@map("public_articles")
  @@allow("read", true)
  @@allow("create,update", auth() != null)
}
`;

describe("Unified ZModelIR & first-class typed data-plane directives", () => {
  test("parses first-class directives into ZModelDocumentIR and drives all data-plane generators", () => {
    const ir = parseZModelIr(FIRST_CLASS_ZMODEL);
    expect(ir.enums.has("OrderStatus")).toBe(true);
    expect(ir.authFields.get("tenantId")).toBe("string");

    const order = ir.modelsByName.get("Order")!;
    expect(order.table).toBe("orders");
    expect(order.piiColumns).toEqual(["customer_email"]);
    expect(order.directives.audit).toBe(true);
    expect(order.directives.softDeleteColumn).toBe("deleted_at");
    expect(order.directives.optimisticLock).toEqual({ mode: "strict", column: "version" });
    expect(order.directives.fsm[0]?.transitions).toEqual({
      draft: ["submitted"],
      submitted: ["approved", "rejected"],
    });
    expect(order.directives.outbox[0]).toEqual({
      queueName: "order_events",
      events: ["insert", "update"],
    });
    expect(order.directives.hybridSearch?.dimensions).toBe(1024);

    // Verify seamless projection across RLS, triggers, outbox, soft-delete, hybrid search, and realtime
    const rls = emitPolicyRls(FIRST_CLASS_ZMODEL, { roles: ["anon", "authenticated"], forceRls: true, grants: true });
    expect(rls.sql).toContain('CREATE POLICY "orders_soft_delete" ON "public"."orders" AS RESTRICTIVE FOR SELECT');
    expect(rls.sql).toContain("FORCE ROW LEVEL SECURITY;");

    const triggers = emitModelTriggers(FIRST_CLASS_ZMODEL);
    expect(triggers.updatedAtTables).toEqual(["public.orders"]);
    expect(triggers.optimisticLockTables).toEqual(["public.orders"]);
    expect(triggers.auditedTables).toEqual(["public.orders"]);
    expect(triggers.fsmTables).toEqual(["public.orders"]);

    const fsm = parseZModelFsmTransitions(FIRST_CLASS_ZMODEL);
    expect(fsm.get("Order")?.[0]?.columnName).toBe("status");

    const outbox = emitOutboxProjection(FIRST_CLASS_ZMODEL);
    expect(outbox.models[0]?.queueName).toBe("order_events");
    expect(outbox.models[0]?.piiColumns).toEqual(["customer_email"]);

    const softDel = emitSoftDeleteProjection(FIRST_CLASS_ZMODEL);
    expect(softDel.models[0]?.softDeleteRpc).toBe("soft_delete_orders");

    const hybrid = emitHybridSearchProjection(FIRST_CLASS_ZMODEL);
    expect(hybrid.models[0]?.dimensions).toBe(1024);
    expect(hybrid.models[0]?.rpcName).toBe("match_orders_hybrid");

    const rt = emitRealtimeProjection(FIRST_CLASS_ZMODEL);
    expect(rt.publicationTables).toEqual(["public.orders"]);
    expect(rt.channelPolicies.policies.some((p) => p.table === "messages")).toBe(true);
  });

  test("ignores @@rlsSql / @@customRlsSql / @@softDelete inside comments & string literals, splits inline @@ directives, and preserves PolicyRlsError inheritance", async () => {
    const { normalizeZModelFirstClassRlsAttributes, PolicyRlsError, ZModelIrParseError } = await import("./index");
    const sample = `
      // @@rlsSql() and @@softDelete() in line comment
      /* @@customRlsSql() in block comment */
      /// Doc comment mentioning @@rlsSql()
      model InlineNote {
        id String @id @default("@@rlsSql()")
        tag String @default('@@customRlsSql()')
        deletedAt DateTime? @@softDelete('deletedAt') @@allow("read", true)
      }
    `;
    const normalized = normalizeZModelFirstClassRlsAttributes(sample);
    expect(normalized).toContain("// @@rlsSql() and @@softDelete() in line comment");
    expect(normalized).toContain("/* @@customRlsSql() in block comment */");
    expect(normalized).toContain("/// Doc comment mentioning @@rlsSql()");
    expect(normalized).toContain('@default("@@rlsSql()")');
    expect(normalized).toContain("@default('@@customRlsSql()')");
    expect(normalized).toContain('@@meta("supacloud:softDelete", "deletedAt")');

    const ir = parseZModelIr(sample);
    const model = ir.modelsByName.get("InlineNote")!;
    expect(model.directives.customSqlRls).toBe(false);
    expect(model.directives.softDeleteField).toBe("deletedAt");
    expect(model.policyRules).toEqual([{ kind: "allow", operations: ["read"], condition: "true" }]);

    const err = new ZModelIrParseError("bad directive");
    expect(err instanceof PolicyRlsError).toBe(true);
  });
});

describe("Comment/literal-safe & PostgreSQL 18 AST SQL Lint", () => {
  test("ignores forbidden patterns inside SQL comments, string literals, and function bodies", async () => {
    const safeSql = `
-- Never run: grant select on public.orders to public;
/* drop table old_orders; create policy bad_pol on public.orders using (true); */
ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS orders_select ON public.orders;
CREATE POLICY orders_select ON public.orders FOR SELECT TO authenticated USING ('grant to public' <> '');
CREATE FUNCTION public.safe_fn() RETURNS text LANGUAGE sql SECURITY INVOKER AS $$
  SELECT 'security definer grant all to public drop table x'::text;
$$;
`;
    expect(lintSql(safeSql, "safe.sql")).toEqual([]);
    const astRes = await lintSqlAst(safeSql, "safe.sql");
    expect(astRes.issues).toEqual([]);
    expect(astRes.enablesRls).toBe(true);
  });

  test("catches real multi-function SECURITY DEFINER missing search_path via libpg-query AST", async () => {
    const multiFnSql = `
CREATE FUNCTION public.good_definer() RETURNS int LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$ SELECT 1 $$;
CREATE FUNCTION public.bad_definer() RETURNS int LANGUAGE sql SECURITY DEFINER AS $$ SELECT 2 $$;
`;
    // Regex-only checks would have been fooled by `SET search_path` on the first function; AST catches the second!
    const astRes = await lintSqlAst(multiFnSql, "multi.sql");
    expect(astRes.issues.map((i) => i.code)).toEqual(["definer-no-search-path"]);
    expect(astRes.issues[0]?.line).toBe(3);
  });
});

describe("Single-source SQL RPC headers, RETURNS TABLE typing & zero-eval AOT validators", () => {
  const tableRpcSql = `-- @supacloud security=invoker permission=orders.search idempotency=none transaction=none test=db/tests/match_orders.sql
CREATE FUNCTION public.match_orders(p_query text, p_limit integer DEFAULT 10)
RETURNS TABLE (order_id uuid, title text, score double precision, tags text[])
LANGUAGE sql STABLE SECURITY INVOKER AS $$
  SELECT gen_random_uuid(), p_query, 0.95::float8, ARRAY['a']::text[];
$$;
REVOKE ALL ON FUNCTION public.match_orders(text, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.match_orders(text, integer) TO authenticated;
`;

  test("types RETURNS TABLE columns accurately without collapsing to unknown and converts to FunctionDecl", async () => {
    const contract = await rpcSourceContract(tableRpcSql, "authenticated");
    expect(contract.callable).toBe(true);
    expect(contract.returnsSet).toBe(true);
    expect(contract.returnColumns).toEqual([
      { name: "order_id", sqlType: "uuid" },
      { name: "title", sqlType: "text" },
      { name: "score", sqlType: "double precision" },
      { name: "tags", sqlType: "text[]" },
    ]);
    expect(contract.governance).toEqual({
      security: "invoker",
      permission: "orders.search",
      idempotency: "none",
      transaction: "none",
      tests: ["db/tests/match_orders.sql"],
    });

    const fnDecl = rpcContractToFunctionDecl(contract, "db/functions/match_orders.sql");
    expect(fnDecl).toEqual({
      name: "public.match_orders",
      signature: "public.match_orders(text, integer)",
      source: "db/functions/match_orders.sql",
      security: "invoker",
      permission: "orders.search",
      idempotency: "none",
      transaction: "none",
      tests: ["db/tests/match_orders.sql"],
    });

    const renderedTypes = renderRpcSourceTypes([contract]);
    expect(renderedTypes).not.toContain("unknown");
    expect(renderedTypes).toContain(
      'result: Array<{ "order_id": string | null; "title": string | null; "score": number | null; "tags": Array<string | null> | null }>',
    );

    const validatorsCode = renderRpcValidatorsModule([contract]);
    expect(validatorsCode).not.toMatch(/\beval\s*\(/);
    expect(validatorsCode).not.toContain("new Function");
    const transpiler = new Bun.Transpiler({ loader: "ts" });
    const jsCode = transpiler.transformSync(validatorsCode);
    const dataUrl = `data:text/javascript;base64,${Buffer.from(jsCode, "utf8").toString("base64")}`;
    const mod = await import(dataUrl) as {
      RPC_STATIC_VALIDATORS: Record<string, { validateArgs: (v: unknown) => boolean; validateResult: (v: unknown) => boolean }>;
    };
    const validator = mod.RPC_STATIC_VALIDATORS["public.match_orders"]!;
    expect(validator.validateArgs({ p_query: "capacitor" })).toBe(true);
    expect(validator.validateArgs({ p_query: "capacitor", p_limit: 20 })).toBe(true);
    expect(validator.validateArgs({ p_query: 123 })).toBe(false);
    expect(validator.validateArgs({ p_query: "ok", extra: true })).toBe(false);

    expect(validator.validateResult([
      {
        order_id: "550e8400-e29b-41d4-a716-446655440000",
        title: "Order 1",
        score: 0.98,
        tags: ["rush", null],
      },
    ])).toBe(true);
    expect(validator.validateResult([{ order_id: "not-a-uuid", title: "Order 1", score: 0.98, tags: [] }])).toBe(false);
  });

  test("rejects contradicting @supacloud security header vs SQL SECURITY DEFINER", async () => {
    const badHeaderSql = `-- @supacloud security=invoker
CREATE FUNCTION public.bad_sec() RETURNS integer LANGUAGE sql SECURITY DEFINER SET search_path = '' AS $$ SELECT 1 $$;
REVOKE ALL ON FUNCTION public.bad_sec() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.bad_sec() TO authenticated;
`;
    await expect(rpcSourceContract(badHeaderSql, "authenticated")).rejects.toThrow("contradicts SQL SECURITY DEFINER");
  });
});

describe("Convention + Exception inferDatabaseModule & governance lockfile", () => {
  test("infers complete DatabaseModule from ZModel + commandTables + overrides and verifies lockfile drift", async () => {
    const rpc = await rpcSourceContract(
      `-- @supacloud security=invoker permission=orders.archive test=db/tests/archive.sql
CREATE FUNCTION public.archive_order(p_id uuid) RETURNS integer LANGUAGE sql SECURITY INVOKER AS $$ SELECT 1 $$;
REVOKE ALL ON FUNCTION public.archive_order(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.archive_order(uuid) TO authenticated;`,
      "authenticated",
    );

    const mod = inferDatabaseModule({
      name: "commerce",
      zmodel: FIRST_CLASS_ZMODEL,
      commandTables: ["Order"],
      overrides: {
        "public_articles.delete": "governed-sql-rpc",
      },
      rpcContracts: [{ source: "db/functions/archive_order.sql", contract: rpc }],
      defaultPolicyTests: ["db/tests/rls.sql"],
    });

    expect(mod.tables).toEqual(["public.orders", "public.public_articles"]);
    expect(mod.functions.map((f) => f.name)).toEqual(["public.archive_order"]);
    // Every single table operation across both models is deterministically classified (0 unknown/ambiguous)!
    const suggestions = suggestOperationOwnership([mod]);
    expect(suggestions.every((s) => s.status === "declared")).toBe(true);

    const ownershipMap = Object.fromEntries(
      (mod.operationOwnership ?? []).map((o) => [`${o.table}.${o.operation}`, o.owner]),
    );
    expect(ownershipMap).toEqual({
      "public.orders.select": "postrust-data-api",
      "public.orders.insert": "durable-command",
      "public.orders.update": "durable-command",
      "public.orders.delete": "durable-command",
      "public.public_articles.select": "postrust-data-api",
      "public.public_articles.insert": "postrust-data-api",
      "public.public_articles.update": "postrust-data-api",
      "public.public_articles.delete": "governed-sql-rpc",
    });

    const lockJson = renderDatabaseGovernanceLock([mod]);
    expect(verifyDatabaseGovernanceLock([mod], lockJson).ok).toBe(true);

    const mutatedMod = inferDatabaseModule({
      name: "commerce",
      zmodel: FIRST_CLASS_ZMODEL,
      commandTables: ["Order"],
      overrides: {
        "public_articles.delete": "durable-command",
      },
    });
    const drift = verifyDatabaseGovernanceLock([mutatedMod], lockJson);
    expect(drift.ok).toBe(false);
    expect(drift.reason).toContain("lockfile drift");
    expect(buildDatabaseGovernanceLock([mod]).modules[0]?.policyCount).toBeGreaterThan(0);
    expect(typeof lintModule).toBe("function");
    expect(typeof reconcileModule).toBe("function");
  });
});
