import { expect, test } from "bun:test";
import { compilePiiRedactor } from "./pii-codegen";

function evaluateCompiledRedactor<T>(code: string, exportName: string, input: T) {
  const transpiler = new Bun.Transpiler({ loader: "ts" });
  const js = transpiler.transformSync(code).replace(`export function ${exportName}`, `function ${exportName}`);
  const fn = new Function(`${js}; return ${exportName};`)() as (
    v: T,
  ) => { readonly value: T; readonly redactedFields: readonly string[] };
  return fn(input);
}

test("compilePiiRedactor emits flat zero-reflection TypeScript code supporting nested objects and array items", () => {
  const artifact = compilePiiRedactor({
    name: "UserProfile",
    fields: [
      { path: "email", strategy: "mask_email" },
      { path: "profile.phone", strategy: "mask_phone" },
      { path: "tokens[].secret", strategy: "redact" },
      { path: "nationalId", strategy: "hash_sha256" },
      { path: "legacySecret", strategy: "nullify" },
    ],
    knownPaths: ["id", "email", "profile.phone", "tokens[].secret", "nationalId", "legacySecret"],
  });

  expect(artifact.diagnostics).toHaveLength(0);
  expect(artifact.exportName).toBe("redactUserProfile");
  expect(artifact.code).not.toContain("Object.entries");
  expect(artifact.code).not.toContain("node:crypto");

  const original = {
    id: "u_1",
    email: "alice@example.com",
    profile: { phone: "13800138000", city: "Shanghai" },
    tokens: [{ id: "t1", secret: "sk_live_abc" }],
    nationalId: "310101199001011234",
    legacySecret: "old-pass",
  };
  const { value, redactedFields } = evaluateCompiledRedactor(artifact.code, artifact.exportName, original);

  expect(value.email).toBe("a***@example.com");
  expect(value.profile.phone).toBe("*******8000");
  expect(value.profile.city).toBe("Shanghai");
  expect(value.tokens[0]?.secret).toBe("[REDACTED]");
  expect(value.tokens[0]?.id).toBe("t1");
  expect(value.nationalId).toMatch(/^[a-f0-9]{64}$/);
  expect(value.legacySecret).toBeNull();
  expect(redactedFields).toEqual([
    "email",
    "profile.phone",
    "tokens[0].secret",
    "nationalId",
    "legacySecret",
  ]);
  // Original object must remain untouched
  expect(original.email).toBe("alice@example.com");
});

test("compilePiiRedactor emits SC6012 on unknown schema paths and SC6013 on malformed paths", () => {
  const artifact = compilePiiRedactor({
    name: "Order",
    fields: [
      { path: "missingField", strategy: "redact" },
      { path: "bad..path", strategy: "redact" },
    ],
    knownPaths: ["id", "email"],
  });

  expect(artifact.diagnostics.map((d) => d.errorCode)).toEqual(["SC6012", "SC6013"]);
});
