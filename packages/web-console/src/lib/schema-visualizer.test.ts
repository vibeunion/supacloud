import { describe, expect, test } from "bun:test";
import { layoutSchemaGraph, parseSchemaGraph } from "./schema-visualizer";

describe("schema visualizer parser and layout", () => {
  test("groups tables, primary keys, and foreign-key edges deterministically", () => {
    const { tables, edges } = parseSchemaGraph([
      {
        table_schema: "public",
        table_name: "users",
        column_name: "id",
        data_type: "uuid",
        is_nullable: false,
        is_primary_key: true,
        target_schema: null,
        target_table: null,
        target_column: null,
      },
      {
        table_schema: "public",
        table_name: "orders",
        column_name: "id",
        data_type: "uuid",
        is_nullable: false,
        is_primary_key: true,
        target_schema: null,
        target_table: null,
        target_column: null,
      },
      {
        table_schema: "public",
        table_name: "orders",
        column_name: "user_id",
        data_type: "uuid",
        is_nullable: false,
        is_primary_key: false,
        target_schema: "public",
        target_table: "users",
        target_column: "id",
      },
      {
        table_schema: "public",
        table_name: "orders",
        column_name: "parent_order_id",
        data_type: "uuid",
        is_nullable: true,
        is_primary_key: false,
        target_schema: "public",
        target_table: "orders",
        target_column: "id",
      },
    ]);

    expect(tables).toHaveLength(2);
    expect(edges).toHaveLength(2);
    expect(tables[0]?.columns[0]?.isPrimaryKey).toBe(true);
    expect(tables[1]?.columns[1]?.isForeignKey).toBe(true);

    const layout = layoutSchemaGraph(tables, edges);
    expect(layout.tables).toHaveLength(2);
    expect(layout.edges).toHaveLength(2);
    expect(layout.edges[0]?.isSelfReferential).toBe(false);
    expect(layout.edges[1]?.isSelfReferential).toBe(true);
    expect(layout.edges.every((edge) => edge.path.startsWith("M "))).toBe(true);
    expect(layout.width).toBeGreaterThan(0);
    expect(layout.height).toBeGreaterThan(0);
  });

  test("handles empty schema rows gracefully", () => {
    const parsed = parseSchemaGraph([]);
    expect(parsed).toEqual({ tables: [], edges: [] });
    const emptyLayout = layoutSchemaGraph(parsed.tables, parsed.edges);
    expect(emptyLayout.tables).toEqual([]);
    expect(emptyLayout.edges).toEqual([]);
  });
});
