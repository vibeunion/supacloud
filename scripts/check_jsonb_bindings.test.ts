import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { scanJsonbBindings, scanProjectJsonbBindings } from "./check_jsonb_bindings";

const RULE = "a serialized JSON string bound with a bare json/jsonb cast";

describe("jsonb binding guard", () => {
  test("flags a serialized string bound directly to jsonb or json", () => {
    const jsonb = scanJsonbBindings("await db`INSERT INTO t (p) VALUES (${JSON.stringify(payload)}::jsonb)`;", "a.ts");
    expect(jsonb).toHaveLength(1);
    expect(jsonb[0]?.reason).toContain(RULE);
    expect(jsonb[0]?.line).toBe(1);

    const json = scanJsonbBindings("await db`SELECT ${JSON.stringify({ a: 1 })}::json`;", "a.ts");
    expect(json).toHaveLength(1);
  });

  test("flags conditional bindings whose non-null branch is serialized", () => {
    const findings = scanJsonbBindings(
      "await db`UPDATE t SET body = ${input.body === undefined ? null : JSON.stringify(input.body)}::jsonb`;",
      "a.ts",
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]?.line).toBe(1);
  });

  test("accepts the text cast and object bindings", () => {
    expect(scanJsonbBindings("await db`SELECT ${JSON.stringify(p)}::text::jsonb`;", "a.ts")).toHaveLength(0);
    expect(scanJsonbBindings("await db`SELECT ${policy}::jsonb`;", "a.ts")).toHaveLength(0);
    expect(scanJsonbBindings("await db`SELECT '{}'::jsonb AS p`;", "a.ts")).toHaveLength(0);
  });

  test("honours the jsonb-param-ok opt-out and reports the offending line", () => {
    const suppressed = scanJsonbBindings([
      "// jsonb-param-ok: psql literal, not a driver-bound parameter",
      "await db`SELECT ${JSON.stringify(p)}::jsonb`;",
    ].join("\n"), "a.ts");
    expect(suppressed).toHaveLength(0);

    const findings = scanJsonbBindings([
      "const a = 1;",
      "const b = 2;",
      "await db`SELECT ${JSON.stringify(p)}::jsonb`;",
    ].join("\n"), "a.ts");
    expect(findings).toHaveLength(1);
    expect(findings[0]?.line).toBe(3);
    expect(findings[0]?.text).toContain("::jsonb");
  });

  test("the current tree contains no unflagged binding", () => {
    expect(scanProjectJsonbBindings(resolve(import.meta.dir, ".."))).toEqual([]);
  });
});