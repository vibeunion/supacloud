import { expect, test } from "bun:test";
import type { SQL } from "bun";
import { readMissingRlsIndexIssues, runDatabaseLinter } from "../../src/services/database-linter.service";

test("readMissingRlsIndexIssues flags RLS predicate columns lacking a leading B-tree index", async () => {
  const fakeDb = {
    async unsafe(sql: string) {
      if (sql.includes("FROM pg_policies")) {
        return [
          {
            tablename: "documents",
            policyname: "docs_tenant_isolation",
            qual: "(tenant_id = (auth.jwt() ->> 'tenant_id') AND owner_id = auth.uid()::text)",
            with_check: "",
          },
        ];
      }
      if (sql.includes("FROM pg_class c")) {
        return [
          { table_name: "documents", column_name: "id", has_leading_index: true },
          { table_name: "documents", column_name: "tenant_id", has_leading_index: false },
          { table_name: "documents", column_name: "owner_id", has_leading_index: true },
        ];
      }
      return [];
    },
  } as unknown as SQL;

  const issues = await readMissingRlsIndexIssues(fakeDb, "public");
  expect(issues).toHaveLength(1);
  expect(issues[0]?.type).toBe("rls_missing_index");
  expect(issues[0]?.column_name).toBe("tenant_id");
  expect(issues[0]?.fix_sql).toContain('CREATE INDEX CONCURRENTLY IF NOT EXISTS "idx_documents_tenant_id_rls"');

  const all = await runDatabaseLinter(fakeDb, "public");
  expect(all.some((issue) => issue.type === "rls_missing_index")).toBe(true);
});
