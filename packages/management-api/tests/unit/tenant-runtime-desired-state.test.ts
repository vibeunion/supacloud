import { expect, test } from "bun:test";
import { InvalidPostrustDesiredStateError, parsePostrustDesiredState } from "../../src/services/tenant-runtime-desired-state";

test("explicit desired state is authoritative and only missing legacy values use valid project status", () => {
  for (const status of ["active", "creating", "paused", "deleted"]) {
    expect(parsePostrustDesiredState({ status, postrust_desired: "running" })).toBe("running");
    expect(parsePostrustDesiredState({ status, postrust_desired: "stopped" })).toBe("stopped");
    for (const project of [{ status }, { status, postrust_desired: undefined }, { status, postrust_desired: null }]) {
      expect(parsePostrustDesiredState(project)).toBe(status === "active" ? "running" : "stopped");
    }
  }
  expect(parsePostrustDesiredState({ postrust_desired: "running" })).toBe("running");
  const plain: unknown = Object.assign(Object.create(null), { status: "paused" });
  expect(parsePostrustDesiredState(plain)).toBe("stopped");
});

test("invalid desired values never fall back to active or stopped", () => {
  for (const postrust_desired of ["", "RUNNING", " running", "stopped ", "unknown", 0, false, {}, [], NaN]) {
    for (const status of ["active", "paused"]) {
      expect(() => parsePostrustDesiredState({ status, postrust_desired }))
        .toThrow(InvalidPostrustDesiredStateError);
    }
  }
  for (const status of [undefined, null, "", "ACTIVE", " active", "unknown", 1, true, [], {}]) {
    expect(() => parsePostrustDesiredState({ status })).toThrow(InvalidPostrustDesiredStateError);
  }
  for (const project of [null, undefined, [], new Date(), 1, "active", Object.create({ status: "active" })]) {
    expect(() => parsePostrustDesiredState(project)).toThrow(InvalidPostrustDesiredStateError);
  }
});

test("does not execute accessors or coerce status and sanitizes reflection failures", () => {
  let reads = 0;
  const getter = () => { reads++; return "active"; };
  const status = { toString() { reads++; return "active"; } };
  const projects: unknown[] = [
    { status },
    Object.defineProperty({}, "status", { get: getter }),
    Object.defineProperty({ status: "active" }, "postrust_desired", { get: getter }),
    new Proxy({}, { getPrototypeOf() { throw new Error("private fixture context"); } }),
  ];
  for (const project of projects) {
    expect(() => parsePostrustDesiredState(project)).toThrow("Invalid persisted Postrust desired state");
  }
  expect(reads).toBe(0);
});
