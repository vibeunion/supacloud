import { expect, test } from "bun:test";
import { normalizePermissionSyntax } from "./permission-syntax";

test("normalizes explicit permission authority separators without touching already-matching tokens", () => {
  expect(normalizePermissionSyntax("case.create", "colon")).toBe("case:create");
  expect(normalizePermissionSyntax("case:create", "colon")).toBe("case:create");
  expect(normalizePermissionSyntax("case:create", "dot")).toBe("case.create");
  expect(normalizePermissionSyntax("case.create", "dot")).toBe("case.create");
  expect(normalizePermissionSyntax("wildcard", "colon")).toBe("wildcard");
});
