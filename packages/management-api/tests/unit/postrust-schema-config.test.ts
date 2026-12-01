import { describe, expect, test } from "bun:test";
import {
  effectivePostrustSchemas,
  normalizeCustomPostrustSchemas,
  postrustSchemasRevision,
  projectCustomPostrustSchemas,
} from "../../src/utils/postrust-schema-config";

describe("Postrust schema configuration", () => {
  test("normalizes project-owned schemas deterministically", () => {
    expect(normalizeCustomPostrustSchemas(["RPC", " api ", "rpc"])).toEqual(["api", "rpc"]);
    expect(projectCustomPostrustSchemas({ postrust: { exposed_schemas: ["workflow", "api"] } }))
      .toEqual(["api", "workflow"]);
    expect(effectivePostrustSchemas(["api"], true)).toEqual([
      "public", "storage", "pgmq_public", "api",
    ]);
  });

  test("rejects reserved, quoted, and platform-owned schemas", () => {
    for (const schema of ["auth", "pg_catalog", "pg_secret", "supabase_demo", "supacloud_demo", "Api-V2"]) {
      expect(() => normalizeCustomPostrustSchemas([schema])).toThrow();
    }
  });

  test("binds revisions to the normalized schema set", () => {
    const first = normalizeCustomPostrustSchemas(["rpc", "api"]);
    const second = normalizeCustomPostrustSchemas(["api", "rpc"]);
    expect(postrustSchemasRevision(first)).toBe(postrustSchemasRevision(second));
    expect(postrustSchemasRevision(first)).not.toBe(postrustSchemasRevision(["api"]));
  });
});
