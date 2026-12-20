import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { backgroundFunctionWorker } from "../../src/services/rust-platformd";

describe("background-function-worker Rust supervisor delegation contract", () => {
  test("exposes single-track Rust worker-supervisor cancellation hook", () => {
    expect(typeof backgroundFunctionWorker.cancel).toBe("function");
  });

  test("pins task lease, cancellation, and fencing ownership in crates/worker-supervisor", () => {
    const rustScheduler = readFileSync(
      path.resolve(import.meta.dir, "../../../../crates/worker-supervisor/src/async_scheduler/mod.rs"),
      "utf8",
    );
    expect(rustScheduler).toContain("ActiveTaskAbortRegistry");
  });
});
