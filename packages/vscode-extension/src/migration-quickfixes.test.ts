import { describe, expect, test } from "bun:test";
import { findPlatformMigrationFixes, rangesOverlap } from "./migration-quickfixes";

describe("platform migration Quick Fixes (#3647)", () => {
  test("rewrites OPENAPI_JSON imports to serializeOpenApiDocument and call sites to serializeOpenApiDocument()", () => {
    const source = [
      'import { OPENAPI_JSON } from "./generated/openapi";',
      "export function serveSpec() {",
      "  return new Response(OPENAPI_JSON);",
      "}",
    ].join("\n");
    const fixes = findPlatformMigrationFixes(source);
    expect(fixes).toHaveLength(2);
    expect(fixes[0]?.code).toBe("SC_MIGRATE_OPENAPI_JSON");
    expect(fixes[0]?.replacement).toBe("serializeOpenApiDocument");
    expect(fixes[0]?.range.start.line).toBe(0);
    expect(fixes[1]?.code).toBe("SC_MIGRATE_OPENAPI_JSON");
    expect(fixes[1]?.replacement).toBe("serializeOpenApiDocument()");
    expect(fixes[1]?.range.start.line).toBe(2);
  });

  test("migrates x-project-ref header and retired /v1/storage & /v1/projects/{ref}/database/sql routes", () => {
    const source = [
      'const headers = { "x-project-ref": ref };',
      'const storagePath = "/v1/storage/buckets/avatars";',
      'const sqlPath = `/v1/projects/${ref}/database/sql`;',
    ].join("\n");
    const fixes = findPlatformMigrationFixes(source);
    expect(fixes.map((f) => f.code)).toEqual([
      "SC_MIGRATE_PROJECT_REF_HEADER",
      "SC_MIGRATE_RETIRED_STORAGE_ROUTE",
      "SC_MIGRATE_RETIRED_DATABASE_SQL_ROUTE",
    ]);
    expect(fixes[0]?.replacement).toBe("x-supacloud-project-ref");
    expect(fixes[1]?.replacement).toBe("/storage/v1");
    expect(fixes[2]?.replacement).toBe("/query");

    expect(
      rangesOverlap(fixes[1]!.range, {
        start: { line: 1, character: 0 },
        end: { line: 1, character: 5 },
      }),
    ).toBe(false);
    expect(
      rangesOverlap(fixes[1]!.range, {
        start: { line: 1, character: 22 },
        end: { line: 1, character: 26 },
      }),
    ).toBe(true);
  });
});
