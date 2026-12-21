import { describe, expect, test } from "bun:test";
import { emitOutboxProjection, emitSoftDeleteProjection } from "./data-plane-codegen";
import { emitPolicyRls } from "./policy-rls";
import { adoptSqlMigrationsToZModel } from "./sql-to-zmodel";

describe("adoptSqlMigrationsToZModel + Outbox + SoftDelete (@supacloud/db Round 3)", () => {
  test("reverse-generates ZModel enums, composite PKs, FK @relation edges, standard @@allow, and lossless db/policies/*.sql files offline", () => {
    const adopted = adoptSqlMigrationsToZModel([
      {
        name: "001_init.sql",
        sql: `
          CREATE TYPE public.case_stage AS ENUM ('intake', 'active', 'closed');

          CREATE TABLE public.example_cases (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            tenant_id text NOT NULL,
            owner_id text NOT NULL,
            title text NOT NULL,
            stage public.case_stage NOT NULL DEFAULT 'intake',
            updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
          );

          CREATE TABLE public.example_case_notes (
            tenant_id text NOT NULL,
            note_id text NOT NULL,
            case_id uuid NOT NULL REFERENCES public.example_cases (id),
            content text,
            tags text[] NOT NULL,
            PRIMARY KEY (tenant_id, note_id)
          );

          CREATE POLICY "example_cases_tenant_read" ON public.example_cases
            FOR SELECT TO authenticated
            USING (((SELECT auth.jwt()) IS NOT NULL) AND (tenant_id = (SELECT (auth.jwt() ->> 'tenantId'))));

          CREATE POLICY "example_cases_complex_guard" ON public.example_cases
            FOR UPDATE TO authenticated
            USING (EXISTS (SELECT 1 FROM public.example_case_members m WHERE m.case_id = example_cases.id AND m.user_id = auth.uid()));
        `,
      },
      {
        name: "002_alter.sql",
        sql: `
          ALTER TABLE public.example_cases ADD COLUMN priority integer NOT NULL DEFAULT 1;
        `,
      },
    ]);

    expect(adopted.enums).toEqual(["CaseStage"]);
    expect(adopted.models.map((m) => m.modelName)).toEqual(["ExampleCase", "ExampleCaseNote"]);
    expect(adopted.zmodel).toContain("type Auth {");
    expect(adopted.zmodel).toContain("tenantId String");
    expect(adopted.zmodel).toContain("enum CaseStage {");
    expect(adopted.zmodel).toContain('id String @id @default(uuid())');
    expect(adopted.zmodel).toContain('priority Int @default(1)');
    expect(adopted.zmodel).toContain('@@allow("read", auth() != null && tenantId == auth().tenantId)');
    expect(adopted.zmodel).toContain('@@meta("supacloud:rls", "sql")');
    expect(adopted.zmodel).toContain("@@id([tenantId, noteId])");
    expect(adopted.zmodel).toContain("@relation(fields: [caseId], references: [id])");
    expect(adopted.customPolicyFiles["db/policies/example_cases.sql"]).toContain("example_cases_complex_guard");

    // Round-trip verification: the generated ZModel + customPoliciesSql compiles cleanly through emitPolicyRls!
    const roundTrip = emitPolicyRls(adopted.zmodel, {
      roles: ["authenticated"],
      customPoliciesSql: {
        "public.example_cases": adopted.customPolicyFiles["db/policies/example_cases.sql"]!,
      },
    });
    expect(roundTrip.policies.some((p) => p.name === "example_cases_select")).toBe(true);
    expect(roundTrip.policies.some((p) => p.name === "example_cases_complex_guard")).toBe(true);
  });

  test("projects transactional Outbox CloudEvents trigger with PII masking and Soft-Delete RESTRICTIVE RLS + RPCs", () => {
    const zmodel = `
      type Auth {
        id String @id
        tenantId String
        @@auth()
      }

      model CustomerOrder {
        id String @id
        tenantId String @map("tenant_id")
        /// @pii.mask("email")
        buyerEmail String @map("buyer_email")
        amount Int
        deletedAt DateTime? @map("deleted_at")
        @@map("customer_orders")
        @@meta("supacloud:outbox", "queue=orders_events;events=insert,update")
        @@meta("supacloud:softDelete", "deletedAt")
        @@allow("all", auth() != null && tenantId == auth().tenantId)
      }
    `;

    const rls = emitPolicyRls(zmodel, { roles: ["authenticated"] });
    const sdPolicy = rls.policies.find((p) => p.name === "customer_orders_soft_delete");
    expect(sdPolicy).toBeDefined();
    expect(sdPolicy?.permissive).toBe(false);
    expect(sdPolicy?.command).toBe("select");
    expect(sdPolicy?.usingExpr).toBe(`(("deleted_at" IS NULL) OR ((SELECT COALESCE(pg_catalog.current_setting('supacloud.include_deleted', true), '')) = 'on'))`);
    expect(rls.sql).toContain(
      `CREATE POLICY "customer_orders_soft_delete" ON "public"."customer_orders" AS RESTRICTIVE FOR SELECT TO "authenticated" USING ((("deleted_at" IS NULL) OR ((SELECT COALESCE(pg_catalog.current_setting('supacloud.include_deleted', true), '')) = 'on')));`,
    );

    const outbox = emitOutboxProjection(zmodel);
    expect(outbox.models).toEqual([
      {
        modelName: "CustomerOrder",
        schema: "public",
        table: "customer_orders",
        queueName: "orders_events",
        events: ["insert", "update"],
        piiColumns: ["buyer_email"],
      },
    ]);
    const allOutboxSql = outbox.ddlArtifacts.map((a) => a.sql).join("\n");
    expect(allOutboxSql).toContain(`CREATE TABLE IF NOT EXISTS "public"."supacloud_outbox_events"`);
    expect(allOutboxSql).toContain(`'buyer_email', CASE WHEN NEW."buyer_email" IS NULL THEN NULL ELSE '[REDACTED]' END`);
    expect(allOutboxSql).toContain(`AFTER INSERT OR UPDATE ON "public"."customer_orders"`);

    const softDel = emitSoftDeleteProjection(zmodel);
    expect(softDel.models[0]?.softDeleteRpc).toBe("soft_delete_customer_orders");
    expect(softDel.models[0]?.restoreRpc).toBe("restore_customer_orders");
    expect(softDel.ddlArtifacts[0]?.sql).toContain(`WHERE ("deleted_at" IS NULL)`);
  });
});
