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
    expect(sdk).toContain('table: "orders"');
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
});
