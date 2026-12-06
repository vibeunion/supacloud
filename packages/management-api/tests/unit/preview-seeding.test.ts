import { describe, expect, test } from "bun:test";
import {
  applyPreviewSeeding,
  buildAnonymizationSql,
  PreviewSeedingValidationError,
  validatePreviewSeedSql,
} from "../../src/services/preview-seeding.service";

describe("PR preview anonymized seeding", () => {
  test("buildAnonymizationSql emits safe PostgreSQL masking SQL for PII columns", () => {
    const stmts = buildAnonymizationSql([
      { schema: "public", table: "users", column: "email", strategy: "email_hash" },
      { table: "customers", column: "phone", strategy: "phone_mask" },
      { table: "customers", column: "ssn", strategy: "nullify" },
    ]);

    expect(stmts).toHaveLength(3);
    expect(stmts[0]).toContain(`UPDATE "public"."users" SET "email" = CASE`);
    expect(stmts[0]).toContain(`@preview.local`);
    expect(stmts[1]).toContain(`UPDATE "public"."customers" SET "phone" = CASE`);
    expect(stmts[2]).toBe(`UPDATE "public"."customers" SET "ssn" = NULL;`);
  });

  test("validatePreviewSeedSql rejects privileged SQL and oversized inputs", () => {
    expect(() => validatePreviewSeedSql("ALTER SYSTEM SET log_statement = 'all';")).toThrow(
      PreviewSeedingValidationError,
    );
    expect(() => validatePreviewSeedSql("COPY users FROM PROGRAM 'id';")).toThrow(
      PreviewSeedingValidationError,
    );
    expect(validatePreviewSeedSql("INSERT INTO public.demo (name) VALUES ('ok');")).toContain("INSERT INTO");
  });

  test("applyPreviewSeeding runs anonymization SQL before seed SQL", async () => {
    const executed: string[] = [];
    const res = await applyPreviewSeeding({
      dbName: "supa_branch_pr12",
      config: {
        enabled: true,
        anonymize_columns: [{ table: "users", column: "email", strategy: "email_hash" }],
        seed_sql: "INSERT INTO public.users (email) VALUES ('qa@preview.local');",
      },
      executeSql: async (stmt) => {
        executed.push(stmt);
      },
    });
    expect(res).toEqual({ applied: true, anonymizedColumns: 1, executedSeedSql: true });
    expect(executed).toHaveLength(2);
    expect(executed[0]).toContain("UPDATE");
    expect(executed[1]).toContain("INSERT INTO");
  });
});
