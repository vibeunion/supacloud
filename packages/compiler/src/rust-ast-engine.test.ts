import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  type LegacyAotImportAutofixKind,
  scanLegacyAotPackageAndCjsViolations,
  scanMonomorphicShapeViolations,
} from "./aot-compat-registry";
import { lintArchitectureRules, lintEnvContract } from "./architecture-governance";
import { computeApplicationCodeMetrics } from "./code-metrics";
import { checkGovernanceRatchet } from "./governance-ratchet";
import {
  clearRustAstEngineCache,
  countTestAssertionsWithRustSync,
  getRustArchSourceSummarySync,
  isRustAstEngineAvailable,
  parseSupacloudConfigTreeWithRustSync,
  resolveRustAstEngineCommand,
  RUST_AST_BATCH_SCHEMA,
  runRustAstBatchAsync,
  runRustAstBatchSync,
  type RustArchImportRef,
} from "./rust-ast-engine";
import { searchSyntaxPatternInSource } from "./syntax-pattern-search";
import type { ApplicationGraph } from "./types";
import {
  assertPortableBundle,
  verifySelfContainedZeroEvalBundle,
  ZeroEvalBundleVerificationError,
} from "./zero-eval-bundle";

interface GoldenVectorsContract {
  readonly schema: string;
  readonly archSummaryCases: ReadonlyArray<{
    readonly name: string;
    readonly file: string;
    readonly code: string;
    readonly expect: {
      readonly parsedOk: boolean;
      readonly imports?: ReadonlyArray<RustArchImportRef>;
      readonly nonExemptServiceRoleLines?: readonly number[];
      readonly envReads?: ReadonlyArray<{ readonly name: string; readonly line: number }>;
      readonly exportedModuleClassName?: string;
      readonly processImmediatelyTrueLine?: number;
      readonly dbModelWrites?: ReadonlyArray<{ readonly model: string; readonly line: number }>;
    };
  }>;
  readonly monomorphicShapeCases: ReadonlyArray<{
    readonly name: string;
    readonly file: string;
    readonly code: string;
    readonly expectedKinds: readonly ("delete-property" | "divergent-return-shape")[];
  }>;
  readonly legacyAotCases: ReadonlyArray<{
    readonly name: string;
    readonly file: string;
    readonly code: string;
    readonly expectedCount: number;
    readonly expectedFirstAutofixKind?: LegacyAotImportAutofixKind;
  }>;
  readonly testAssertionCases: ReadonlyArray<{
    readonly name: string;
    readonly code: string;
    readonly assertions: number;
    readonly skips: number;
  }>;
  readonly metricsCases: ReadonlyArray<{
    readonly name: string;
    readonly file: string;
    readonly code: string;
    readonly constructorParams: number;
    readonly method: string;
    readonly cyclomaticComplexity: number;
    readonly statements: number;
  }>;
  readonly syntaxSearchCases: ReadonlyArray<{
    readonly name: string;
    readonly file: string;
    readonly code: string;
    readonly pattern: string;
    readonly expectedMatches: number;
    readonly firstBindings?: Readonly<Record<string, string>>;
  }>;
}

const VECTORS_PATH = resolve(
  import.meta.dir,
  "../../../crates/contracts/contracts/app-compiler-ast.vectors.json",
);

const savedDisableFlag = process.env["SUPACLOUD_DISABLE_RUST_AST"];

afterEach(() => {
  if (savedDisableFlag === undefined) {
    delete process.env["SUPACLOUD_DISABLE_RUST_AST"];
  } else {
    process.env["SUPACLOUD_DISABLE_RUST_AST"] = savedDisableFlag;
  }
  clearRustAstEngineCache();
});

async function withRustAstMode<T>(mode: "rust" | "js-fallback", fn: () => Promise<T> | T): Promise<T> {
  const prev = process.env["SUPACLOUD_DISABLE_RUST_AST"];
  if (mode === "js-fallback") {
    process.env["SUPACLOUD_DISABLE_RUST_AST"] = "1";
  } else {
    delete process.env["SUPACLOUD_DISABLE_RUST_AST"];
  }
  clearRustAstEngineCache();
  try {
    return await fn();
  } finally {
    if (prev === undefined) {
      delete process.env["SUPACLOUD_DISABLE_RUST_AST"];
    } else {
      process.env["SUPACLOUD_DISABLE_RUST_AST"] = prev;
    }
    clearRustAstEngineCache();
  }
}

describe("Rust Oxc multi-threaded AST data-plane engine (`supacloud-app-compiler`)", () => {
  test("discovers native Rust AST engine and honours SUPACLOUD_DISABLE_RUST_AST fallback toggle", async () => {
    await withRustAstMode("rust", () => {
      expect(isRustAstEngineAvailable()).toBe(true);
      const cmd = resolveRustAstEngineCommand();
      expect(cmd).not.toBeNull();
    });

    await withRustAstMode("js-fallback", () => {
      expect(isRustAstEngineAvailable()).toBe(false);
      expect(resolveRustAstEngineCommand()).toBeNull();
    });
  });

  test("executes multi-file single-parse multi-pass batch and persistent NDJSON worker protocol", async () => {
    await withRustAstMode("rust", async () => {
      const batchFiles = [
        {
          file: "src/orders/orders.controller.ts",
          content: [
            "import { Controller, Post } from '@supacloud/app/core';",
            "@Controller('/orders')",
            "export class OrdersController {",
            "  constructor(private readonly svc: unknown) {}",
            "  @Post('/create')",
            "  async create(flag: boolean) {",
            "    const api = process.env.ORDERS_URL;",
            "    if (flag && api) { return { id: '1', ok: true }; }",
            "    return { id: '2', ok: false };",
            "  }",
            "}",
          ].join("\n"),
        },
        {
          file: "src/orders/orders.test.ts",
          content: "test('creates order', () => { expect(1 + 1).toBe(2); });",
        },
      ];

      const syncRes = runRustAstBatchSync(batchFiles, {
        archSummary: true,
        classMetrics: true,
        valueImports: true,
        testAssertions: true,
        monomorphicShapes: { checkDeleteOperator: true, checkReturnFieldOrder: true },
      });
      expect(syncRes).not.toBeNull();
      expect(syncRes).toHaveLength(2);
      expect(syncRes?.[0]?.archSummary?.envReads).toEqual([{ name: "ORDERS_URL", line: 7 }]);
      expect(syncRes?.[0]?.classMetrics?.classes[0]?.constructorParamCount).toBe(1);
      expect(syncRes?.[0]?.classMetrics?.classes[0]?.methods["create"]?.cyclomaticComplexity).toBe(3);
      expect(syncRes?.[0]?.monomorphicShapeViolations).toEqual([]);
      expect(syncRes?.[1]?.testAssertions).toEqual({ assertions: 1, skips: 0 });

      const asyncRes = await runRustAstBatchAsync(batchFiles, {
        syntaxPattern: "process.env.$(key)",
      });
      expect(asyncRes?.[0]?.syntaxMatches).toHaveLength(1);
      expect(asyncRes?.[0]?.syntaxMatches?.[0]?.bindings["key"]).toBe("ORDERS_URL");

      // Persistent NDJSON stdio `worker` mode roundtrip check
      const cmd = resolveRustAstEngineCommand();
      expect(cmd).not.toBeNull();
      const [exe, ...prefixArgs] = cmd ?? [];
      if (!exe) throw new Error("Expected resolved Rust AST executable");
      const ndjsonInput = [
        JSON.stringify({
          requestId: "req-1",
          files: [{ file: "a.ts", content: "const x = process.env.PORT;" }],
          ops: { archSummary: true },
        }),
        JSON.stringify({
          requestId: "req-2",
          files: [{ file: "b.test.ts", content: "it.skip('wip', () => { expect(true).toBe(true); });" }],
          ops: { testAssertions: true },
        }),
      ].join("\n") + "\n";

      const workerOut = spawnSync(exe, [...prefixArgs, "worker"], {
        input: ndjsonInput,
        encoding: "utf8",
      });
      expect(workerOut.status).toBe(0);
      const lines = workerOut.stdout.trim().split("\n");
      expect(lines).toHaveLength(2);
      const r1 = JSON.parse(lines[0] ?? "{}") as { schema: string; requestId: string; files: Array<{ archSummary?: { envReads: Array<{ name: string }> } }> };
      const r2 = JSON.parse(lines[1] ?? "{}") as { schema: string; requestId: string; files: Array<{ testAssertions?: { assertions: number; skips: number } }> };
      expect(r1.schema).toBe(RUST_AST_BATCH_SCHEMA);
      expect(r1.requestId).toBe("req-1");
      expect(r1.files[0]?.archSummary?.envReads[0]?.name).toBe("PORT");
      expect(r2.requestId).toBe("req-2");
      expect(r2.files[0]?.testAssertions).toEqual({ assertions: 1, skips: 1 });
    });
  });

  test("matches 100% of cross-language app-compiler-ast.vectors.json golden vectors across Rust Oxc and JS fallback", async () => {
    const contract = JSON.parse(readFileSync(VECTORS_PATH, "utf8")) as GoldenVectorsContract;
    expect(contract.schema).toBe("supacloud.app-compiler-ast-vectors.v1");

    for (const c of contract.archSummaryCases) {
      await withRustAstMode("rust", () => {
        const summary = getRustArchSourceSummarySync(c.file, c.code);
        expect(summary).not.toBeNull();
        expect(summary?.parsedOk).toBe(c.expect.parsedOk);
        if (c.expect.imports) expect(summary?.imports).toEqual(c.expect.imports);
        if (c.expect.nonExemptServiceRoleLines) {
          expect(summary?.nonExemptServiceRoleLines).toEqual(c.expect.nonExemptServiceRoleLines);
        }
        if (c.expect.envReads) expect(summary?.envReads).toEqual(c.expect.envReads);
        if (c.expect.exportedModuleClassName !== undefined) {
          expect(summary?.exportedModuleClassName).toBe(c.expect.exportedModuleClassName);
        }
        if (c.expect.processImmediatelyTrueLine !== undefined) {
          expect(summary?.processImmediatelyTrueLine).toBe(c.expect.processImmediatelyTrueLine);
        }
        if (c.expect.dbModelWrites) expect(summary?.dbModelWrites).toEqual(c.expect.dbModelWrites);
      });
    }

    for (const mode of ["rust", "js-fallback"] as const) {
      await withRustAstMode(mode, async () => {
        for (const c of contract.monomorphicShapeCases) {
          const violations = scanMonomorphicShapeViolations({ file: c.file, content: c.code });
          expect(violations.map((v) => v.kind)).toEqual([...c.expectedKinds]);
        }

        for (const c of contract.legacyAotCases) {
          const violations = scanLegacyAotPackageAndCjsViolations({ file: c.file, content: c.code });
          expect(violations).toHaveLength(c.expectedCount);
          if (c.expectedFirstAutofixKind !== undefined) {
            expect(violations[0]?.autofix?.kind).toBe(c.expectedFirstAutofixKind);
          }
        }

        for (const c of contract.metricsCases) {
          const graph: ApplicationGraph = {
            modules: [
              {
                name: "orders",
                className: "OrdersModule",
                file: c.file,
                line: 1,
                imports: [],
                exports: [],
                providers: [],
                commands: [],
                queries: [],
                jobs: [],
                controllers: [
                  {
                    className: "OrdersController",
                    file: c.file,
                    path: "/orders",
                    scope: "application",
                    importPath: "./orders.controller",
                    deps: [],
                    aspects: [],
                    routes: [
                      {
                        method: "POST",
                        path: "/handle",
                        handler: c.method,
                        aspects: [],
                      },
                    ],
                  },
                ],
              },
            ],
            externalTokens: [],
            diagnostics: [],
          };
          const report = await computeApplicationCodeMetrics({
            graph,
            sourceFiles: [{ file: c.file, content: c.code }],
          });
          expect(report.classes[0]?.constructorDeps).toBe(c.constructorParams);
          const op = report.operations.find((o) => o.handlerMethod === c.method);
          expect(op?.cyclomaticComplexity).toBe(c.cyclomaticComplexity);
          expect(op?.statements).toBe(c.statements);
        }

        for (const c of contract.syntaxSearchCases) {
          const matches = await searchSyntaxPatternInSource(c.file, c.code, c.pattern);
          expect(matches).toHaveLength(c.expectedMatches);
          if (c.firstBindings) {
            expect(matches[0]?.bindings).toEqual(c.firstBindings);
          }
        }
      });
    }

    for (const c of contract.testAssertionCases) {
      await withRustAstMode("rust", () => {
        expect(countTestAssertionsWithRustSync(c.code)).toEqual({
          assertions: c.assertions,
          skips: c.skips,
        });
      });
    }
  });

  test("preserves bit-identical diagnostics across Rust Oxc and JS fallback for governance, ratchet, zero-eval, and portability", async () => {
    const configBase = `
      const tier = "enterprise" as const;
      export default defineSupacloudConfig({
        governance: tier,
        strict: true,
        db: { mode: "enforce", ownership: "enforce" },
      });
    `;
    const configWeakened = `
      export default defineSupacloudConfig({
        governance: "starter",
        strict: false,
        db: { mode: "off", ownership: "off" },
      });
    `;

    const runSuite = async () => {
      const configTree = parseSupacloudConfigTreeWithRustSync(configBase);
      const ratchet = checkGovernanceRatchet({
        baseConfigSource: configBase,
        currentConfigSource: configWeakened,
        changedFiles: ["src/orders/service.ts"],
        baseTestSourcesByFile: {
          "src/orders/service.test.ts": "test('ok', () => { expect(1).toBe(1); expect(2).toBe(2); });",
        },
        currentTestSourcesByFile: {
          "src/orders/service.test.ts": "test.skip('ok', () => { expect(1).toBe(1); });",
        },
      });

      const envDiags = lintEnvContract({
        envSchema: {
          API_URL: { required: true },
          DB_SECRET: { required: true, secret: true },
        },
        providedEnv: { API_URL: "https://api.example.com", DB_SECRET: "s3cr3t" },
        sourceFiles: [
          {
            file: "web/src/App.svelte",
            content: "<script lang=\"ts\">\nconst s = process.env.DB_SECRET;\nconst u = process.env.UNDECLARED_KEY;\n</script>",
          },
        ],
      });

      const emptyGraph: ApplicationGraph = { modules: [], externalTokens: [], diagnostics: [] };
      const archDiags = lintArchitectureRules({
        graph: emptyGraph,
        rules: [
          { id: "aot-pkg", kind: "forbid-legacy-aot-packages" },
          { id: "aot-shape", kind: "require-monomorphic-aot-shapes" },
        ],
        sourceFiles: [
          {
            file: "src/orders/legacy.ts",
            content: "import axios from 'axios';\nexport function f(obj: Record<string, unknown>) { delete obj.a; return axios; }\n",
          },
        ],
      });

      const okZeroEval = verifySelfContainedZeroEvalBundle(
        "import { createHash } from 'node:crypto';\nexport const h = (s) => createHash('sha256').update(s).digest('hex');",
        { label: "clean-bundle.js" },
      );

      let evalErrCode = "";
      try {
        verifySelfContainedZeroEvalBundle("const g = globalThis; const fn = g['Func' + 'tion'];", {
          label: "sneaky.js",
        });
      } catch (err) {
        if (err instanceof ZeroEvalBundleVerificationError) {
          evalErrCode = err.code;
        }
      }

      let portableErr = "";
      try {
        assertPortableBundle(
          "// /Users/alice/app/node_modules/foo/index.js\nexport const p = '/Users/alice/app/node_modules/foo/index.js';",
          { label: "portable.js" },
        );
      } catch (err) {
        portableErr = err instanceof Error ? err.message : String(err);
      }

      assertPortableBundle(
        "// Comment mentioning /Users/alice/app/node_modules/foo/index.js is harmless\nexport const ok = 1;",
        { label: "comment-only.js" },
      );

      return {
        hasRustConfigTree: configTree !== null,
        ratchetCodes: ratchet.diagnostics.map((d) => d.errorCode).sort(),
        envCodes: envDiags.map((d) => `${d.errorCode}:${String(d.line)}`).sort(),
        archCodes: archDiags.map((d) => `${d.errorCode}:${String(d.line)}`).sort(),
        runtimeImports: okZeroEval.runtimeImports,
        evalErrCode,
        portableErr,
      };
    };

    const rustRun = await withRustAstMode("rust", runSuite);
    const jsRun = await withRustAstMode("js-fallback", runSuite);

    expect(rustRun.hasRustConfigTree).toBe(true);
    expect(jsRun.hasRustConfigTree).toBe(false);
    expect(rustRun.ratchetCodes).toEqual(jsRun.ratchetCodes);
    expect(rustRun.ratchetCodes).toContain("SC4230");
    expect(rustRun.ratchetCodes).toContain("SC4236");
    expect(rustRun.envCodes).toEqual(jsRun.envCodes);
    expect(rustRun.archCodes).toEqual(jsRun.archCodes);
    expect(rustRun.runtimeImports).toEqual(["node:crypto"]);
    expect(rustRun.runtimeImports).toEqual(jsRun.runtimeImports);
    expect(rustRun.evalErrCode).toBe("DYNAMIC_FUNCTION_CONSTRUCTOR");
    expect(rustRun.portableErr).toContain("non-portable build-host node_modules path");
    expect(rustRun.portableErr).toBe(jsRun.portableErr);
  });
});
