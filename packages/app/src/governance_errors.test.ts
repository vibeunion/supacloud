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
  expect(tags).toContain("PAYLOAD_TOO_LARGE");
  expect(tags).toContain("UNSUPPORTED_MEDIA_TYPE");
  expect(tags).toContain("COMMAND_OUTCOME_UNKNOWN");
  expect(tags).toContain("COMMAND_UNAVAILABLE");
  const unknownEntry = STANDARD_GOVERNANCE_ERRORS.find((e) => e.tag === "COMMAND_OUTCOME_UNKNOWN");
  expect(unknownEntry?.outcomeUnknown).toBe(true);
  expect(STANDARD_GOVERNANCE_ERRORS.find((e) => e.tag === "PAYLOAD_TOO_LARGE")?.status).toBe(413);
  expect(STANDARD_GOVERNANCE_ERRORS.find((e) => e.tag === "UNSUPPORTED_MEDIA_TYPE")?.status).toBe(415);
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

test("mapGovernanceError maps _tag, code, and HTTP status without collapsing 413/415 to 503", () => {
  expect(mapGovernanceError({ _tag: "PERMISSION_DENIED" })).toEqual({ _tag: "PERMISSION_DENIED" });
  expect(mapGovernanceError(Object.assign(new Error("denied"), { code: "COMMAND_REJECTED" }))).toEqual({
    _tag: "COMMAND_REJECTED",
  });
  expect(mapGovernanceError(Object.assign(new Error("Payload too large"), { status: 400, statusCode: "413" }))).toEqual({
    _tag: "PAYLOAD_TOO_LARGE",
  });
  expect(mapGovernanceError(Object.assign(new Error("Payload too large"), { status: 413 }))).toEqual({
    _tag: "PAYLOAD_TOO_LARGE",
  });
  expect(mapGovernanceError(Object.assign(new Error("too big"), { code: "UPLOAD_TOO_LARGE" }))).toEqual({
    _tag: "PAYLOAD_TOO_LARGE",
  });
  expect(mapGovernanceError(Object.assign(new Error("bad mime"), { statusCode: "415" }))).toEqual({
    _tag: "UNSUPPORTED_MEDIA_TYPE",
  });
  expect(mapGovernanceError(Object.assign(new Error("unauthorized"), { status: 401 }))).toEqual({
    _tag: "AUTHENTICATION_REQUIRED",
  });
  expect(mapGovernanceError(Object.assign(new Error("forbidden"), { status: 403 }))).toEqual({
    _tag: "PERMISSION_DENIED",
  });
  expect(mapGovernanceError(Object.assign(new Error("missing"), { status: 404 }))).toEqual({
    _tag: "FEATURE_NOT_FOUND",
  });
  expect(mapGovernanceError(Object.assign(new Error("conflict"), { status: 409 }))).toEqual({
    _tag: "VERSION_CONFLICT",
  });
  expect(mapGovernanceError(Object.assign(new Error("bad input"), { status: 400 }))).toEqual({
    _tag: "COMMAND_INPUT_INVALID",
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
