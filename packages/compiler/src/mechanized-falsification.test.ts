import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { compileContractValidator, type ContractValidatorSpec } from "./contract-codegen";
import {
  createDeterministicPrng,
  evaluateContractSpecReference,
  falsifyGovernancePermissionMatrix,
  generateArbitraryForContractSpec,
  generateArbitraryJsonFromSchema,
  parseCramTranscript,
  runPropertyFalsification,
  shrinkJsonCounterexample,
  verifyCramTranscript,
} from "./mechanized-falsification";
import { compileStaticResponseSerializer } from "./response-serializer-aot";
import { expandNonRecursiveJsonRefs } from "./route-schema-aot";
import type { ApplicationGraph } from "./types";

describe("mechanized falsification & verification ladder", () => {
  test("runPropertyFalsification shrinks numeric and object counterexamples deterministically", () => {
    const first = runPropertyFalsification({
      seed: 42,
      iterations: 500,
      generate: (prng) => ({ count: prng.nextInt(0, 1000), label: "x".repeat(prng.nextInt(1, 12)) }),
      shrink: shrinkJsonCounterexample,
      predicate: (v) => {
        const rec = v as { count?: unknown };
        if (typeof rec.count === "number" && rec.count >= 50) {
          return { ok: false, reason: `count ${rec.count} exceeded 49` };
        }
        return true;
      },
    });
    const second = runPropertyFalsification({
      seed: 42,
      iterations: 500,
      generate: (prng) => ({ count: prng.nextInt(0, 1000), label: "x".repeat(prng.nextInt(1, 12)) }),
      shrink: shrinkJsonCounterexample,
      predicate: (v) => {
        const rec = v as { count?: unknown };
        if (typeof rec.count === "number" && rec.count >= 50) {
          return { ok: false, reason: `count ${rec.count} exceeded 49` };
        }
        return true;
      },
    });

    expect(first.ok).toBe(false);
    expect(first.minimalCounterexample).toEqual({ count: 50 });
    expect(first.shrinkSteps).toBeGreaterThan(0);
    expect(second).toEqual(first);
  });

  test("TypeBox AOT response serializer matches Value.Check and JSON roundtrip under mixed adversarial probes", async () => {
    const RawSchema = Type.Object(
      {
        id: Type.String({ format: "uuid" }),
        email: Type.String({ format: "email" }),
        amount: Type.Integer({ minimum: 0, maximum: 500 }),
        status: Type.Union([Type.Literal("draft"), Type.Literal("paid")]),
        note: Type.Optional(Type.String({ minLength: 1, maxLength: 32 })),
      },
      { additionalProperties: false },
    );
    const expanded = expandNonRecursiveJsonRefs(RawSchema);
    expect(expanded).toBeDefined();
    const compiled = compileStaticResponseSerializer(expanded!, { exportName: "SerializeInvoice" });

    const dir = await mkdtemp(join(tmpdir(), "sc-fuzz-serializer-"));
    try {
      const filePath = join(dir, "ser.ts");
      await writeFile(filePath, compiled.code, "utf8");
      const mod = (await import(pathToFileURL(filePath).href)) as {
        SerializeInvoice: (value: unknown) => string | undefined;
      };

      const check = runPropertyFalsification({
        seed: 20261229,
        iterations: 300,
        generate: (prng) =>
          generateArbitraryJsonFromSchema(expanded as unknown as Record<string, unknown>, prng, {
            mode: "mixed",
          }),
        shrink: shrinkJsonCounterexample,
        predicate: (payload) => {
          const valid = Value.Check(RawSchema, payload);
          const serialized = mod.SerializeInvoice(payload);
          if (valid) {
            if (typeof serialized !== "string") {
              return { ok: false, reason: "valid payload rejected by AOT serializer" };
            }
            const parsed = JSON.parse(serialized) as unknown;
            if (!Value.Check(RawSchema, parsed)) {
              return { ok: false, reason: "serialized JSON failed Value.Check roundtrip" };
            }
          } else if (serialized !== undefined) {
            return { ok: false, reason: "invalid payload accepted by AOT serializer" };
          }
          return true;
        },
      });
      expect(check.ok).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("compiled ContractValidatorSpec matches evaluateContractSpecReference across flat and HTTP envelope payloads", async () => {
    const spec: ContractValidatorSpec = {
      name: "transferFunds",
      fields: [
        { path: "accountId", required: true, uuid: true },
        { path: "amount", required: true, integer: true, min: 1, max: 10000 },
        { path: "minLimit", integer: true, nonNegative: true, lessThanOrEqualField: "maxLimit" },
        { path: "maxLimit", integer: true, nonNegative: true },
        { path: "currency", required: true, oneOf: ["USD", "EUR", "JPY"] },
        { path: "items[].qty", integer: true, positive: true },
      ],
    };
    const artifact = compileContractValidator(spec);
    expect(artifact.diagnostics.filter((d) => d.severity === "error")).toHaveLength(0);

    const dir = await mkdtemp(join(tmpdir(), "sc-fuzz-contract-"));
    try {
      const filePath = join(dir, "contract.ts");
      await writeFile(filePath, artifact.code, "utf8");
      const mod = (await import(pathToFileURL(filePath).href)) as {
        validateTransferFundsContract: (input: unknown) => readonly { path: string; message: string }[];
      };

      const res = runPropertyFalsification({
        seed: 777,
        iterations: 300,
        generate: (prng) => {
          const payload = generateArbitraryForContractSpec(spec, prng, { mode: "mixed" });
          if (prng.nextBool(0.35)) {
            return { body: payload, params: {}, query: {} };
          }
          return payload;
        },
        predicate: (input) => {
          const ref = evaluateContractSpecReference(spec, input, "precondition");
          const compiledViolations = mod.validateTransferFundsContract(input);
          const compiledOk = compiledViolations.length === 0;
          if (compiledOk !== ref.ok) {
            return {
              ok: false,
              reason: `divergence: compiledOk=${compiledOk} (${compiledViolations.length}) vs refOk=${ref.ok} (${ref.violationPaths.join(",")})`,
            };
          }
          return true;
        },
      });
      expect(res.ok).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("falsifyGovernancePermissionMatrix catches unprotected mutating routes and least-privilege escalation", () => {
    const graph: ApplicationGraph = {
      externalTokens: [],
      modules: [
        {
          name: "billing",
          className: "BillingModule",
          file: "src/billing/billing.module.ts",
          line: 1,
          imports: [],
          exports: [],
          providers: [],
          queries: [],
          controllers: [
            {
              className: "BillingController",
              file: "src/billing/billing.controller.ts",
              importPath: "./billing.controller",
              path: "/billing",
              scope: "application",
              deps: [],
              routes: [
                { method: "POST", path: "/refund", handler: "refund", auth: "public" },
                { method: "DELETE", path: "/invoice/:id", handler: "remove", permission: "billing:read" },
                { method: "POST", path: "/charge", handler: "charge", permission: "billing:charge", command: "billing.charge" },
              ],
            },
          ],
          commands: [
            {
              name: "billing.charge",
              className: "ChargeCommand",
              file: "src/billing/charge.command.ts",
              permission: "billing:charge",
              transaction: "required",
              idempotency: "required",
              audit: "billing.charged",
            },
            {
              name: "billing.unsafe",
              className: "UnsafeCommand",
              file: "src/billing/unsafe.command.ts",
              transaction: "none",
              idempotency: "none",
            },
          ],
        },
      ],
    };

    const report = falsifyGovernancePermissionMatrix(graph);
    expect(report.ok).toBe(false);
    expect(report.counterexamples.some((c) => c.kind === "unprotected-mutating-route" && c.operation === "POST /billing/refund")).toBe(true);
    expect(report.counterexamples.some((c) => c.kind === "wildcard-actor-escalation" && c.operation === "DELETE /billing/invoice/:id")).toBe(true);
    expect(report.counterexamples.some((c) => c.kind === "command-missing-permission" && c.operation === "billing.unsafe")).toBe(true);
    expect(report.counterexamples.some((c) => c.kind === "command-missing-transaction" && c.operation === "billing.unsafe")).toBe(true);
  });

  test("verifyCramTranscript checks literal/glob/regex lines and regenerates transcripts when update=true", async () => {
    const transcript = [
      "CLI check transcript:",
      "",
      "  $ supacloud-compiler version",
      "  version=1.5.* (glob)",
      "  $ supacloud-compiler fail",
      "  error: code=SC\\d+ (re)",
      "  [1]",
      "",
    ].join("\n");

    const blocks = parseCramTranscript(transcript);
    expect(blocks).toHaveLength(2);
    expect(blocks[1]?.expectedExitCode).toBe(1);

    const passRes = await verifyCramTranscript(transcript, (cmd) => {
      if (cmd.includes("version")) return { stdout: "version=1.5.0\n", stderr: "", exitCode: 0 };
      return { stdout: "", stderr: "error: code=SC4035\n", exitCode: 1 };
    });
    expect(passRes.ok).toBe(true);

    const outdated = await verifyCramTranscript(
      "  $ echo hi\n  old-output\n",
      () => ({ stdout: "new-output\n", stderr: "", exitCode: 0 }),
      { update: true },
    );
    expect(outdated.ok).toBe(false);
    expect(outdated.updatedTranscript).toBe("  $ echo hi\n  new-output\n");
    expect(createDeterministicPrng(1).nextUint32()).toBe(createDeterministicPrng(1).nextUint32());
  });
});
