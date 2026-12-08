import { expect, test } from "bun:test";
import {
  mapGovernanceError,
  omitUndefined,
  STANDARD_GOVERNANCE_ERRORS,
  withStandardErrors,
} from "./governance_errors";

test("STANDARD_GOVERNANCE_ERRORS covers core auth, permission, conflict, and availability tags", () => {
  const tags = STANDARD_GOVERNANCE_ERRORS.map((entry) => entry.tag);
  expect(tags).toContain("AUTHENTICATION_REQUIRED");
  expect(tags).toContain("PERMISSION_DENIED");
  expect(tags).toContain("COMMAND_REJECTED");
  expect(tags).toContain("VERSION_CONFLICT");
  expect(tags).toContain("COMMAND_IDEMPOTENCY_CONFLICT");
  expect(tags).toContain("COMMAND_OUTCOME_UNKNOWN");
  expect(tags).toContain("COMMAND_UNAVAILABLE");
  const unknownEntry = STANDARD_GOVERNANCE_ERRORS.find((e) => e.tag === "COMMAND_OUTCOME_UNKNOWN");
  expect(unknownEntry?.outcomeUnknown).toBe(true);
});

test("withStandardErrors merges domain errors and lets domain overrides win by tag", () => {
  const merged = withStandardErrors([
    { tag: "ORDER_CLOSED", status: 409, code: "ORDER_CLOSED" },
    { tag: "VERSION_CONFLICT", status: 412, code: "ORDER_STALE_VERSION" },
  ]);
  expect(merged.find((e) => e.tag === "ORDER_CLOSED")).toEqual({
    tag: "ORDER_CLOSED",
    status: 409,
    code: "ORDER_CLOSED",
  });
  expect(merged.find((e) => e.tag === "VERSION_CONFLICT")?.status).toBe(412);
  expect(merged.filter((e) => e.tag === "VERSION_CONFLICT")).toHaveLength(1);
});

test("mapGovernanceError maps _tag and code and fails closed to COMMAND_UNAVAILABLE", () => {
  expect(mapGovernanceError({ _tag: "PERMISSION_DENIED" })).toEqual({ _tag: "PERMISSION_DENIED" });
  expect(mapGovernanceError(Object.assign(new Error("denied"), { code: "COMMAND_REJECTED" }))).toEqual({
    _tag: "COMMAND_REJECTED",
  });
  expect(mapGovernanceError(new Error("boom"))).toEqual({ _tag: "COMMAND_UNAVAILABLE" });
  expect(mapGovernanceError("raw-string")).toEqual({ _tag: "COMMAND_UNAVAILABLE" });
});

test("omitUndefined strips undefined keys while keeping falsy defined values", () => {
  expect(omitUndefined({ a: 1, b: undefined, c: false, d: "", e: 0, f: null })).toEqual({
    a: 1,
    c: false,
    d: "",
    e: 0,
    f: null,
  });
});
