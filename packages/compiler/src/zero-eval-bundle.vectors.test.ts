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

  test("blocks post-paren regex quote bypass, string setTimeout/setInterval, computed eval, and Async/GeneratorFunction constructors", () => {
    const expectCode = (code: string, expectedCode: ZeroEvalBundleVerificationError["code"]): void => {
      let caught: unknown;
      try {
        verifySelfContainedZeroEvalBundle(code, { label: "security-regression.js" });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ZeroEvalBundleVerificationError);
      expect((caught as ZeroEvalBundleVerificationError).code).toBe(expectedCode);
    };

    // 1. Regex after `)` containing `"` must never mask subsequent eval(...) as a fake string literal
    expectCode('if (x) /"/; eval(payload); /"/;', "DIRECT_EVAL_CALL");

    // 2. String-argument setTimeout / setInterval and computed window["eval"]
    expectCode('setTimeout("alert(1)", 0);', "DIRECT_EVAL_CALL");
    expectCode('globalThis.setInterval(`run(${1})`, 100);', "DIRECT_EVAL_CALL");
    expectCode('window["eval"]("1");', "DIRECT_EVAL_CALL");
    expectCode("Reflect.apply(eval, globalThis, ['1 + 1']);", "DIRECT_EVAL_CALL");

    // 3. AsyncFunction / GeneratorFunction / prototype .constructor codegen vectors
    expectCode('new AsyncFunction("return 1");', "DYNAMIC_FUNCTION_CONSTRUCTOR");
    expectCode('(async () => {}).constructor("return 1");', "DYNAMIC_FUNCTION_CONSTRUCTOR");
    expectCode('(function* () {}).constructor("yield 1");', "DYNAMIC_FUNCTION_CONSTRUCTOR");

    // 4. Valid function-callback timers and post-paren regexes pass cleanly
    expect(() =>
      verifySelfContainedZeroEvalBundle("setTimeout(() => {}, 10);\nif (x) /\"/; const ok = 1; /\"/;\n", {
        label: "valid-timers-and-regex.js",
      }),
    ).not.toThrow();
  });
});
