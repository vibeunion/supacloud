import { describe, expect, test } from "bun:test";
import {
  generateDurableCommandSnippet,
  generateFlutterClientSnippet,
  generateGoClientSnippet,
  generatePythonClientSnippet,
  generateTypeBoxContract,
  generateTypedSdkSnippet,
  parseCreateTableSql,
} from "./schema-codegen";

describe("schema-codegen", () => {
  test("parses CREATE TABLE DDL and emits TypeBox, Durable Command, and Typed SDK snippets", () => {
    const sql = `
      CREATE TABLE IF NOT EXISTS public.orders (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id uuid NOT NULL,
        total_cents integer NOT NULL,
        notes text,
        created_at timestamptz NOT NULL DEFAULT now()
      );
    `;
    const specs = parseCreateTableSql(sql);
    expect(specs).toHaveLength(1);
    const orders = specs[0]!;
    expect(orders.schema).toBe("public");
    expect(orders.table).toBe("orders");
    expect(orders.columns.map((c) => c.name)).toEqual(["id", "user_id", "total_cents", "notes", "created_at"]);

    const typebox = generateTypeBoxContract(orders);
    expect(typebox).toContain("export const OrdersRowSchema = Type.Object(");
    expect(typebox).toContain('user_id: Type.String({ format: "uuid" })');
    expect(typebox).toContain("total_cents: Type.Integer()");
    expect(typebox).toContain("notes: Type.Optional(Type.Union([Type.String(), Type.Null()]))");

    const command = generateDurableCommandSnippet(orders);
    expect(command).toContain("export const createOrdersCommand = defineCommand(");
    expect(command).toContain("input: CreateOrdersInput;");
    expect(command).toContain("INSERT INTO public.orders");
    expect(command).toContain("transaction.db.query");

    const sdk = generateTypedSdkSnippet(orders, "https://demo.supacloud.dev");
    expect(sdk).toContain('createClient("https://demo.supacloud.dev"');
    expect(sdk).toContain('.channel("invalidation:public:orders")');
    expect(sdk).toContain('.on("broadcast", { event: "table_invalidated" }');
    expect(sdk).toContain("subscribeOrders");

    const py = generatePythonClientSnippet(orders, "https://demo.supacloud.dev");
    expect(py).toContain("class Orders:");
    expect(py).toContain("def list_orders");

    const go = generateGoClientSnippet(orders, "https://demo.supacloud.dev");
    expect(go).toContain("type Orders struct {");
    expect(go).toContain("func ListOrders");

    const dart = generateFlutterClientSnippet(orders, "https://demo.supacloud.dev");
    expect(dart).toContain("class Orders {");
    expect(dart).toContain("Future<List<Orders>> listOrders");
  });

  test("accurately parses comments with commas, escaped '' quotes, $$ dollar-quoted defaults, typmods/arrays, and composite table-level constraints via pgsql-ast-parser", () => {
    const sql = `
      -- Leading script comment, with commas, and CREATE TABLE fake(x int)
      CREATE EXTENSION IF NOT EXISTS pgcrypto;

      CREATE TABLE IF NOT EXISTS "billing"."invoice_items" (
        "invoice_id" uuid NOT NULL, -- inline comment, with, commas, and (parens)
        "line_no" serial,
        /* block comment, with, commas, and 'quotes' */
        "label" varchar(120) NOT NULL DEFAULT 'it''s ok, really',
        "template" text DEFAULT $$hello, world; it's dollar-quoted$$,
        "unit_amount" numeric(12, 2) NOT NULL DEFAULT 0,
        "tags" text[] NOT NULL DEFAULT '{}',
        "optional_memo" text,
        CONSTRAINT "pk_invoice_items" PRIMARY KEY ("invoice_id", "line_no"),
        FOREIGN KEY ("invoice_id") REFERENCES "billing"."invoices" ("id") ON DELETE CASCADE,
        CHECK ("unit_amount" >= 0)
      );

      CREATE INDEX idx_invoice_items_tags ON "billing"."invoice_items" USING gin ("tags");
      ALTER TABLE "billing"."invoice_items" ENABLE ROW LEVEL SECURITY;
    `;

    const specs = parseCreateTableSql(sql);
    expect(specs).toHaveLength(1);
    const tableSpec = specs[0]!;
    expect(tableSpec.schema).toBe("billing");
    expect(tableSpec.table).toBe("invoice_items");
    expect(tableSpec.columns).toEqual([
      {
        name: "invoice_id",
        type: "uuid",
        nullable: false,
        hasDefault: false,
        isPrimaryKey: true,
      },
      {
        name: "line_no",
        type: "serial",
        nullable: false,
        hasDefault: true,
        isPrimaryKey: true,
      },
      {
        name: "label",
        type: "varchar(120)",
        nullable: false,
        hasDefault: true,
        isPrimaryKey: false,
      },
      {
        name: "template",
        type: "text",
        nullable: true,
        hasDefault: true,
        isPrimaryKey: false,
      },
      {
        name: "unit_amount",
        type: "numeric(12, 2)",
        nullable: false,
        hasDefault: true,
        isPrimaryKey: false,
      },
      {
        name: "tags",
        type: "text[]",
        nullable: false,
        hasDefault: true,
        isPrimaryKey: false,
      },
      {
        name: "optional_memo",
        type: "text",
        nullable: true,
        hasDefault: false,
        isPrimaryKey: false,
      },
    ]);

    const contract = generateTypeBoxContract(tableSpec);
    expect(contract).toContain("tags: Type.Array(Type.String())");
    expect(contract).toContain("unit_amount: Type.Number()");
  });
});
