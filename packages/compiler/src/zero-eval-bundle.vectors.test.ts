import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  ZeroEvalBundleVerificationError,
  verifySelfContainedZeroEvalBundle,
} from "./zero-eval-bundle";

describe("Stage-1 (@supacloud/compiler) <-> Stage-2 (supacloud-opsd) zero-eval parity", () => {
  test("conforms to shared crates/contracts/contracts/zero-eval-bundle.vectors.json", () => {
    const vectorsPath = resolve(
      import.meta.dir,
      "../../../crates/contracts/contracts/zero-eval-bundle.vectors.json",
    );
    const vectors = JSON.parse(readFileSync(vectorsPath, "utf8")) as {
      cases: Array<{
        name: string;
        filename?: string;
        code: string;
        expected: "ok" | "reject_zero_eval" | "reject_elysia";
      }>;
    };

    for (const testCase of vectors.cases) {
      let actual: "ok" | "reject_zero_eval" | "reject_elysia" = "ok";
      try {
        verifySelfContainedZeroEvalBundle(testCase.code, {
          label: testCase.filename ?? `${testCase.name}.js`,
        });
      } catch (err) {
        if (
          err instanceof ZeroEvalBundleVerificationError
          && err.code === "ELYSIA_RUNTIME_ADAPTER"
        ) {
          actual = "reject_elysia";
        } else {
          actual = "reject_zero_eval";
        }
      }
      expect(actual).toBe(testCase.expected);
    }
  });
});
