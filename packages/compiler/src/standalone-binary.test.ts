import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AOT_DELIVERY_TIERS,
  StandaloneBunBinaryError,
  assertCompatibleRuntimeAbi,
  bundleStage1AotArtifact,
  checkBunAotCompatibility,
  compileDerivedDeliveryBinary,
  compileStandaloneBunBinary,
  compileSupacloudCompilerBinary,
  derivePgoOptimizedDeliveryBinary,
  detectHostRuntimeAbi,
  normalizePgoOrderForSandboxEntry,
  probeBunToolchainAbi,
  resolveAotDeliveryTier,
} from "./standalone-binary";
import {
  ZeroEvalBundleVerificationError,
  verifySelfContainedZeroEvalBundle,
} from "./zero-eval-bundle";

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

describe("Standalone Bun binary (--compile --bytecode --trim default) & Stage-2 sandboxed derived compilation", () => {
  test("defaults to --compile --bytecode --trim --format=esm and executes under JSC bytecode + FTL JIT", async () => {
    const dir = await mkdtemp(join(tmpdir(), "supacloud-bytecode-default-"));
    try {
      const entry = join(dir, "entry.ts");
      await writeFile(
        entry,
        [
          "const sum = [10, 20, 12].reduce((acc, n) => acc + n, 0);",
          'console.log(JSON.stringify({ ok: true, sum, runtime: "bun-bytecode-jit" }));',
        ].join("\n"),
        "utf8",
      );
      const out = join(dir, "app-bytecode-bin");
      const artifact = await compileStandaloneBunBinary({
        entrypoint: entry,
        outfile: out,
        cwd: dir,
        verifyZeroEval: true,
      });

      expect(artifact.mode).toBe("bytecode");
      expect(artifact.args).toContain("--bytecode");
      expect(artifact.args).toContain("--format=esm");
      expect(artifact.args).toContain("--trim");
      expect(artifact.args).toContain("--minify-whitespace");
      expect(artifact.args).toContain("--minify-syntax");
      expect(artifact.args).not.toContain("--minify");
      expect(artifact.args).not.toContain("--aot");
      expect(artifact.bytes).toBeGreaterThan(0);

      const execRes = spawnSync(artifact.outfile, [], { encoding: "utf8" });
      expect(execRes.status, execRes.stderr).toBe(0);
      expect(JSON.parse(execRes.stdout.trim())).toEqual({
        ok: true,
        sum: 42,
        runtime: "bun-bytecode-jit",
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 45_000);

  test("rejects --aot with cross-compilation --target while documenting --bytecode fallback", async () => {
    const hostAbi = detectHostRuntimeAbi();
    const foreignTarget = hostAbi.platform === "darwin"
      ? "bun-linux-x64-musl"
      : "bun-darwin-arm64";

    let caught: unknown;
    try {
      await compileStandaloneBunBinary({
        entrypoint: "entry.ts",
        outfile: "out-bin",
        mode: "aot",
        target: foreignTarget,
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(StandaloneBunBinaryError);
    expect((caught as StandaloneBunBinaryError).code).toBe("AOT_CROSS_COMPILE_UNSUPPORTED");
  });

  test("verifies zero-eval, no dynamic import, no native addons, and self-contained imports", () => {
    expect(
      verifySelfContainedZeroEvalBundle(
        'import { createHash } from "node:crypto";\nexport const h = createHash("sha256").update("ok").digest("hex");\n',
        { label: "clean-bundle", disallowElysiaAdapter: true },
      ).runtimeImports,
    ).toEqual(["node:crypto"]);

    // Strings mentioning new Function or eval inside error messages, as well as ordinary object methods (.eval / .Function), must not false-positive
    expect(() =>
      verifySelfContainedZeroEvalBundle(
        'export const msg = "new Function(\\"x\\") and eval(\\"y\\") are forbidden";\nexport const run = (redis) => redis.eval("RETURN 1") + redis.Function("noop");\n',
        { label: "string-and-method-safe", disallowElysiaAdapter: true },
      ),
    ).not.toThrow();

    const cases: Array<{ code: string; expectedCode: ZeroEvalBundleVerificationError["code"] }> = [
      { code: 'export const fn = new Function("a", "return a");', expectedCode: "DYNAMIC_FUNCTION_CONSTRUCTOR" },
      { code: 'export const fn = Function("a", "return a");', expectedCode: "DYNAMIC_FUNCTION_CONSTRUCTOR" },
      { code: 'export const fn = new globalThis.Function("a", "return a");', expectedCode: "DYNAMIC_FUNCTION_CONSTRUCTOR" },
      { code: 'export const fn = globalThis.Function("a", "return a");', expectedCode: "DYNAMIC_FUNCTION_CONSTRUCTOR" },
      { code: 'export const fn = (0, Function)("a", "return a");', expectedCode: "DYNAMIC_FUNCTION_CONSTRUCTOR" },
      { code: 'export const v = eval("1 + 1");', expectedCode: "DIRECT_EVAL_CALL" },
      { code: 'export const v = (0, eval)("1 + 1");', expectedCode: "DIRECT_EVAL_CALL" },
      { code: 'export const v = globalThis.eval("1 + 1");', expectedCode: "DIRECT_EVAL_CALL" },
      { code: 'import vm from "node:vm";\nexport { vm };', expectedCode: "VM_CODEGEN_IMPORT" },
      { code: 'export const lazy = () => import("./chunk.js");', expectedCode: "DYNAMIC_IMPORT" },
      { code: 'import { dlopen } from "bun:ffi";\nexport { dlopen };', expectedCode: "NATIVE_ADDON_LOAD" },
      { code: 'export const addon = process.dlopen({}, "/tmp/evil.node");', expectedCode: "NATIVE_ADDON_LOAD" },
      { code: 'import pg from "pg";\nexport { pg };', expectedCode: "EXTERNAL_PACKAGE_IMPORT" },
      { code: "export class ElysiaAdapter {}", expectedCode: "ELYSIA_RUNTIME_ADAPTER" },
    ];

    for (const testCase of cases) {
      let err: unknown;
      try {
        verifySelfContainedZeroEvalBundle(testCase.code, {
          label: "violation-fixture",
          disallowElysiaAdapter: true,
        });
      } catch (caught) {
        err = caught;
      }
      expect(err).toBeInstanceOf(ZeroEvalBundleVerificationError);
      expect((err as ZeroEvalBundleVerificationError).code).toBe(testCase.expectedCode);
    }
  });

  test("aot mode enforces zero-eval pre-verification by default", async () => {
    const dir = await mkdtemp(join(tmpdir(), "supacloud-aot-zero-eval-default-"));
    try {
      const entry = join(dir, "bad-entry.ts");
      await writeFile(
        entry,
        'export const fn = new Function("a", "return a");\n',
        "utf8",
      );
      await expect(
        compileStandaloneBunBinary({
          entrypoint: entry,
          outfile: join(dir, "bad-aot-bin"),
          cwd: dir,
          mode: "aot",
        }),
      ).rejects.toThrow(/new Function/);
      expect(existsSync(join(dir, "bad-aot-bin"))).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("pins Bun toolchain version/revision and blocks glibc-vs-musl or arch ABI mismatches", async () => {
    const toolchain = await probeBunToolchainAbi();
    expect(toolchain.bunVersion).toMatch(/^\d+\.\d+\.\d+/);
    expect(toolchain.platform).toBe(process.platform);

    // Matching ABI and version passes
    expect(() =>
      assertCompatibleRuntimeAbi(toolchain, {
        bunVersion: toolchain.bunVersion,
        runtimeAbi: {
          platform: toolchain.platform,
          arch: toolchain.arch,
          libc: toolchain.libc,
        },
      }),
    ).not.toThrow();

    // glibc host -> musl container mismatch fails closed with ABI_MISMATCH
    expect(() =>
      assertCompatibleRuntimeAbi(
        {
          bunVersion: "1.5.0",
          bunRevision: "9749a871a",
          platform: "linux",
          arch: "x64",
          libc: "glibc",
          cpuBaseline: "x86_64-v3",
        },
        {
          runtimeAbi: {
            platform: "linux",
            arch: "x64",
            libc: "musl",
          },
        },
      ),
    ).toThrow(StandaloneBunBinaryError);

    try {
      assertCompatibleRuntimeAbi(
        {
          bunVersion: "1.5.0",
          bunRevision: "9749a871a",
          platform: "linux",
          arch: "x64",
          libc: "glibc",
        },
        {
          bunVersion: "1.4.0",
        },
      );
      throw new Error("Expected version mismatch");
    } catch (err) {
      expect((err as StandaloneBunBinaryError).code).toBe("TOOLCHAIN_VERSION_MISMATCH");
    }
  });

  test("Stage-2 compileDerivedDeliveryBinary runs in isolated scrubbed sandbox, rejects tampered/unsafe bundles, and preserves Stage-1 DeliveryObject", async () => {
    const dir = await mkdtemp(join(tmpdir(), "supacloud-stage2-derived-"));
    const prevSecret = process.env["SUPACLOUD_TEST_STAGE2_SECRET"];
    process.env["SUPACLOUD_TEST_STAGE2_SECRET"] = "TOP_SECRET_DO_NOT_LEAK";
    try {
      await writeFile(join(dir, ".env"), "LEAKED_DOTENV=SHOULD_NEVER_BE_READ\n", "utf8");
      const stage1Dir = join(dir, "objects/sha256-demo/bundle");
      await mkdir(stage1Dir, { recursive: true });
      const stage1BundlePath = join(stage1Dir, "index.js");
      const cleanBundleSource = [
        'import { createHash } from "node:crypto";',
        'const digest = createHash("sha256").update("stage1-canonical").digest("hex").slice(0, 12);',
        "console.log(JSON.stringify({",
        "  digest,",
        '  compileTimeSecret: typeof process !== "undefined" ? (process.env.SUPACLOUD_TEST_STAGE2_SECRET ?? null) : null,',
        '  dotenvSecret: typeof process !== "undefined" ? (process.env.LEAKED_DOTENV ?? null) : null,',
        "}));",
      ].join("\n");
      await writeFile(stage1BundlePath, cleanBundleSource, "utf8");
      const expectedSha256 = sha256Hex(cleanBundleSource);

      // 1. Tampered digest fails closed BEFORE spawning Bun
      await expect(
        compileDerivedDeliveryBinary({
          bundlePath: stage1BundlePath,
          expectedSha256: "0".repeat(64),
          outfile: join(dir, "tampered-bin"),
        }),
      ).rejects.toMatchObject({ code: "BUNDLE_DIGEST_MISMATCH" });

      // 2. Unsafe bundle (new Function) even with matching SHA-256 fails closed BEFORE spawning Bun
      const unsafePath = join(dir, "unsafe-index.js");
      const unsafeCode = 'export const run = new Function("return 1");\n';
      await writeFile(unsafePath, unsafeCode, "utf8");
      await expect(
        compileDerivedDeliveryBinary({
          bundlePath: unsafePath,
          expectedSha256: sha256Hex(unsafeCode),
          outfile: join(dir, "unsafe-bin"),
        }),
      ).rejects.toMatchObject({ code: "BUNDLE_ZERO_EVAL_REJECTED" });

      // 3. Valid Stage-1 bundle derives default --bytecode --trim executable inside isolated sandbox
      const toolchain = await probeBunToolchainAbi();
      const derivedBytecode = await compileDerivedDeliveryBinary({
        bundlePath: stage1BundlePath,
        expectedSha256,
        objectId: "obj_stage1_canonical_01",
        outfile: join(dir, "derived/http-bytecode"),
        expectedBunVersion: toolchain.bunVersion,
        expectedRuntimeAbi: {
          platform: toolchain.platform,
          arch: toolchain.arch,
          libc: toolchain.libc,
        },
      });

      expect(derivedBytecode.mode).toBe("bytecode");
      expect(derivedBytecode.sandboxed).toBe(true);
      expect(derivedBytecode.objectId).toBe("obj_stage1_canonical_01");
      expect(derivedBytecode.sourceBundleSha256).toBe(expectedSha256);
      expect(derivedBytecode.runtimeImports).toEqual(["node:crypto"]);
      // Canonical Stage-1 bundle remains untouched on disk for instant fallback or alternate profile derivation
      expect(existsSync(stage1BundlePath)).toBe(true);
      expect(await readFile(stage1BundlePath, "utf8")).toBe(cleanBundleSource);

      // Run derived binary with empty env to confirm neither parent env secrets nor .env leaked into binary
      const runDerived = spawnSync(derivedBytecode.outfile, [], {
        encoding: "utf8",
        cwd: dir,
        env: { PATH: process.env["PATH"] ?? "" },
      });
      expect(runDerived.status, runDerived.stderr).toBe(0);
      expect(JSON.parse(runDerived.stdout.trim())).toEqual({
        digest: createHash("sha256").update("stage1-canonical").digest("hex").slice(0, 12),
        compileTimeSecret: null,
        dotenvSecret: null,
      });
    } finally {
      if (prevSecret === undefined) delete process.env["SUPACLOUD_TEST_STAGE2_SECRET"];
      else process.env["SUPACLOUD_TEST_STAGE2_SECRET"] = prevSecret;
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test("compileSupacloudCompilerBinary restricts supacloudc to bytecode mode only", async () => {
    const dir = await mkdtemp(join(tmpdir(), "supacloudc-mode-guard-"));
    try {
      await expect(
        compileSupacloudCompilerBinary({
          outfile: join(dir, "supacloudc"),
          ...({ mode: "aot" } as unknown as { mode?: "bytecode" }),
        }),
      ).rejects.toThrow(/supports only mode="bytecode"/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("zero-eval lexical stripper masks regex literals with quotes so /[\"']/ cannot hide eval() or desynchronize string quotes", () => {
    expect(() =>
      verifySelfContainedZeroEvalBundle(
        'const a = /["\']/;\neval("1 + 1");\nconst b = /[\'"]/;',
        { label: "regex-quote-eval-bypass", disallowEval: true },
      ),
    ).toThrow(ZeroEvalBundleVerificationError);

    // A regex with character-class quotes followed by an error string mentioning ElysiaAdapter must not false-positive
    const summary = verifySelfContainedZeroEvalBundle(
      'const re = /\\bfrom\\s*["\']bun:ffi["\']/u;\nif (re.test("x")) { throw new Error("ElysiaAdapter is not allowed"); }\n',
      { label: "regex-quote-clean", disallowEval: true, disallowElysiaAdapter: true },
    );
    expect(summary.runtimeImports).toEqual([]);
  });

  test("Stage-1 and Stage-2 standalone binary compilation reject non-portable parser WASM and host node_modules paths", async () => {
    const dir = await mkdtemp(join(tmpdir(), "supacloud-standalone-portable-"));
    try {
      const stage1Entry = join(dir, "wasm-entry.ts");
      await writeFile(
        stage1Entry,
        'console.log("libpg-query.wasm");\n',
        "utf8",
      );
      await expect(
        compileStandaloneBunBinary({
          entrypoint: stage1Entry,
          outfile: join(dir, "wasm-bin"),
          cwd: dir,
          mode: "aot",
        }),
      ).rejects.toThrow(/non-portable SQL parser asset reference/);
      expect(existsSync(join(dir, "wasm-bin"))).toBe(false);

      const stage2Bundle = join(dir, "stage1-leaky.js");
      const leakyBundleSource = 'const p = "/home/runner/work/supacloud/packages/db/node_modules/libpg-query/wasm";\nconsole.log(p);\n';
      await writeFile(stage2Bundle, leakyBundleSource, "utf8");
      const sha256 = createHash("sha256").update(leakyBundleSource).digest("hex");

      let caught: unknown;
      try {
        await compileDerivedDeliveryBinary({
          bundlePath: stage2Bundle,
          expectedSha256: sha256,
          outfile: join(dir, "derived-leaky-bin"),
          objectId: "api/leaky",
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(StandaloneBunBinaryError);
      expect((caught as StandaloneBunBinaryError).code).toBe("BUNDLE_ZERO_EVAL_REJECTED");
      expect((caught as Error).message).toMatch(/non-portable/);
      expect(existsSync(join(dir, "derived-leaky-bin"))).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("Stage-1 bundleStage1AotArtifact emits type-preserving index.aot.ts and Stage-2 derives native --aot and PGO --bytecode-order binaries without project sources", async () => {
    const dir = await mkdtemp(join(tmpdir(), "supacloud-stage1-aot-ts-"));
    try {
      const srcDir = join(dir, "project");
      await mkdir(srcDir, { recursive: true });
      await writeFile(
        join(srcDir, "tsconfig.json"),
        JSON.stringify({
          compilerOptions: {
            strict: true,
            target: "ESNext",
            module: "ESNext",
            moduleResolution: "bundler",
            types: [],
          },
        }),
        "utf8",
      );
      await writeFile(
        join(srcDir, "domain.ts"),
        [
          "export interface MetricSample {",
          "  readonly base: number;",
          "  readonly weight: number;",
          "}",
          "export function scoreMetric(sample: MetricSample): number {",
          "  return sample.base * sample.weight + 2;",
          "}",
        ].join("\n"),
        "utf8",
      );
      await writeFile(
        join(srcDir, "entry.ts"),
        [
          'import { scoreMetric, type MetricSample } from "./domain";',
          "const s: MetricSample = { base: 20, weight: 2 };",
          "console.log(JSON.stringify({ ok: true, score: scoreMetric(s) }));",
        ].join("\n"),
        "utf8",
      );

      const stage1Out = join(dir, "stage1-bundle");
      const stage1 = await bundleStage1AotArtifact({
        entrypoint: join(srcDir, "entry.ts"),
        outdir: stage1Out,
        cwd: srcDir,
        pureAot: true,
      });

      expect(existsSync(stage1.jsPath)).toBe(true);
      expect(stage1.aotTsPath).toBeDefined();
      expect(existsSync(stage1.aotTsPath!)).toBe(true);
      const aotTsContent = await readFile(stage1.aotTsPath!, "utf8");
      expect(aotTsContent).toContain("interface MetricSample");
      expect(aotTsContent).toContain("sample: MetricSample");

      // Delete the original TypeScript project directory completely to prove Stage-2 needs zero project sources!
      await rm(srcDir, { recursive: true, force: true });

      // 1. Stage-2 native `--aot` derived directly from type-preserving `index.aot.ts`
      const derivedAot = await compileDerivedDeliveryBinary({
        bundlePath: stage1.aotTsPath!,
        expectedSha256: stage1.aotTsSha256!,
        outfile: join(dir, "server-bin/app-aot"),
        mode: "aot",
        pureAot: true,
      });
      expect(derivedAot.mode).toBe("aot");
      expect(derivedAot.args.some((a) => a.endsWith("index.aot.ts"))).toBe(true);

      const runAot = spawnSync(derivedAot.outfile, [], { encoding: "utf8" });
      expect(runAot.status, runAot.stderr).toBe(0);
      expect(JSON.parse(runAot.stdout.trim())).toEqual({ ok: true, score: 42 });

      // 2. Stage-2 `--bytecode` + record PGO order (`BUN_BYTECODE_ORDER_OUT`) + rebuild with `--bytecode-order`
      const derivedBcInitial = await compileDerivedDeliveryBinary({
        bundlePath: stage1.jsPath,
        expectedSha256: stage1.jsSha256,
        outfile: join(dir, "server-bin/app-bc"),
        mode: "bytecode",
        pureAot: true,
      });
      const orderFile = join(dir, "pgo.order");
      const recordRun = spawnSync(derivedBcInitial.outfile, [], {
        encoding: "utf8",
        env: { PATH: process.env["PATH"] ?? "", BUN_BYTECODE_ORDER_OUT: orderFile },
      });
      expect(recordRun.status, recordRun.stderr).toBe(0);
      expect(existsSync(orderFile)).toBe(true);

      const derivedBcPgo = await compileDerivedDeliveryBinary({
        bundlePath: stage1.jsPath,
        expectedSha256: stage1.jsSha256,
        outfile: join(dir, "server-bin/app-bc-pgo"),
        mode: "bytecode",
        pureAot: true,
        bytecodeOrder: orderFile,
      });
      expect(derivedBcPgo.args.some((a) => a.startsWith("--bytecode-order="))).toBe(true);
      expect(derivedBcPgo.args).toContain("--minify-whitespace");
      expect(derivedBcPgo.args).toContain("--minify-syntax");
      expect(derivedBcPgo.args).not.toContain("--minify");
      expect(derivedAot.args).toContain("--minify");
      const runPgo = spawnSync(derivedBcPgo.outfile, [], { encoding: "utf8" });
      expect(runPgo.status, runPgo.stderr).toBe(0);
      expect(JSON.parse(runPgo.stdout.trim())).toEqual({ ok: true, score: 42 });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 90_000);

  test("bundleStage1AotArtifact resolves package 'aot' exports + untyped JS deps into index.aot.ts and derives working Stage-2 --aot application binary", async () => {
    const dir = await mkdtemp(join(tmpdir(), "supacloud-stage1-aot-export-ts-"));
    try {
      const srcDir = join(dir, "app-project");
      const hostPkgDir = join(srcDir, "node_modules", "@supacloud", "host");
      const untypedDepDir = join(srcDir, "node_modules", "untyped-helper");
      const typesOnlyDepDir = join(srcDir, "node_modules", "declaration-only-helper");
      await mkdir(join(hostPkgDir, "dist"), { recursive: true });
      await mkdir(untypedDepDir, { recursive: true });
      await mkdir(typesOnlyDepDir, { recursive: true });

      await writeFile(
        join(srcDir, "tsconfig.json"),
        JSON.stringify({
          compilerOptions: {
            strict: true,
            target: "ESNext",
            module: "ESNext",
            moduleResolution: "bundler",
            types: [],
          },
        }),
        "utf8",
      );

      // Fixture package mirrors a published host package with an explicit "aot" export condition.
      await writeFile(
        join(hostPkgDir, "package.json"),
        JSON.stringify({
          name: "@supacloud/host",
          version: "1.0.0",
          type: "module",
          exports: {
            ".": {
              aot: "./dist/index.aot.ts",
              types: "./dist/index.d.ts",
              import: "./dist/index.js",
              default: "./dist/index.js",
            },
          },
        }),
        "utf8",
      );
      await writeFile(
        join(hostPkgDir, "dist", "index.aot.ts"),
        [
          'import { formatLabel } from "untyped-helper";',
          'import type { ExternalMarker } from "declaration-only-helper";',
          "export interface AotHostRequest {",
          "  readonly id: string;",
          "}",
          "export interface AotHostResult {",
          "  readonly status: number;",
          "  readonly label: string;",
          "  readonly mode: string;",
          "  readonly marker?: ExternalMarker;",
          "}",
          "export interface AotHostOptions {",
          "  readonly minLength: number;",
          "}",
          "export function createAotHostApplication(options: AotHostOptions) {",
          "  return {",
          "    handle(request: AotHostRequest): AotHostResult {",
          "      const status = request.id.length < options.minLength ? 422 : 200;",
          "      return { status, label: formatLabel(request.id), mode: \"aot-export\" };",
          "    },",
          "  };",
          "}",
        ].join("\n"),
        "utf8",
      );
      await writeFile(
        join(hostPkgDir, "dist", "index.js"),
        [
          'import { formatLabel } from "untyped-helper";',
          "export function createAotHostApplication(options) {",
          "  return {",
          "    handle(request) {",
          "      const status = request.id.length < options.minLength ? 422 : 200;",
          '      return { status, label: formatLabel(request.id), mode: "import" };',
          "    },",
          "  };",
          "}",
        ].join("\n"),
        "utf8",
      );
      await writeFile(
        join(hostPkgDir, "dist", "index.d.ts"),
        [
          "export interface AotHostRequest { readonly id: string; }",
          "export interface AotHostResult { readonly status: number; readonly label: string; readonly mode: string; }",
          "export interface AotHostOptions { readonly minLength: number; }",
          "export declare function createAotHostApplication(options: AotHostOptions): { handle(request: AotHostRequest): AotHostResult };",
        ].join("\n"),
        "utf8",
      );

      // Untyped JS implementation with a matching .d.ts whose second parameter is optional.
      await writeFile(
        join(untypedDepDir, "package.json"),
        JSON.stringify({
          name: "untyped-helper",
          version: "1.0.0",
          type: "module",
          main: "./index.js",
          types: "./index.d.ts",
        }),
        "utf8",
      );
      await writeFile(
        join(untypedDepDir, "index.js"),
        'export function formatLabel(id, prefix) { return `${prefix ?? "item"}:${id}`; }\n',
        "utf8",
      );
      await writeFile(
        join(untypedDepDir, "index.d.ts"),
        "export declare function formatLabel(id: string, prefix?: string): string;\n",
        "utf8",
      );

      await writeFile(
        join(typesOnlyDepDir, "package.json"),
        JSON.stringify({
          name: "declaration-only-helper",
          version: "1.0.0",
          types: "./index.d.ts",
        }),
        "utf8",
      );
      await writeFile(
        join(typesOnlyDepDir, "index.d.ts"),
        "export interface ExternalMarker { readonly marker: string; }\n",
        "utf8",
      );

      await writeFile(
        join(srcDir, "server-entry.ts"),
        [
          'import { createAotHostApplication, type AotHostOptions } from "@supacloud/host";',
          "const options: AotHostOptions = { minLength: 2 };",
          "const app = createAotHostApplication(options);",
          "console.log(JSON.stringify({ ok: app.handle({ id: \"aot_42\" }), bad: app.handle({ id: \"x\" }) }));",
        ].join("\n"),
        "utf8",
      );

      const stage1Out = join(dir, "stage1-out");
      const stage1 = await bundleStage1AotArtifact({
        entrypoint: join(srcDir, "server-entry.ts"),
        outdir: stage1Out,
        cwd: srcDir,
        pureAot: true,
      });

      expect(stage1.aotTsPath).toBeDefined();
      expect(existsSync(stage1.aotTsPath!)).toBe(true);
      expect(stage1.aotTsBytes).toBeGreaterThan(500);
      const aotTsContent = await readFile(stage1.aotTsPath!, "utf8");
      expect(aotTsContent).toContain("AotHostOptions");
      expect(aotTsContent).toContain("aot-export");
      expect(aotTsContent).not.toContain('from "@supacloud/host"');
      expect(aotTsContent).not.toContain('from "declaration-only-helper"');

      // Remove project sources and node_modules before Stage-2 compilation.
      await rm(srcDir, { recursive: true, force: true });

      const derivedAot = await compileDerivedDeliveryBinary({
        bundlePath: stage1.aotTsPath!,
        expectedSha256: stage1.aotTsSha256!,
        outfile: join(dir, "derived-host-aot"),
        mode: "aot",
        pureAot: true,
      });

      const execAot = spawnSync(derivedAot.outfile, [], { encoding: "utf8" });
      expect(execAot.status, execAot.stderr).toBe(0);
      expect(JSON.parse(execAot.stdout.trim())).toEqual({
        ok: { status: 200, label: "item:aot_42", mode: "aot-export" },
        bad: { status: 422, label: "item:x", mode: "aot-export" },
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 120_000);
  test("enforces two-mode AotDeliveryTier (compatible, native-aot), Feature Switches, shared runtime (--no-compile-runtime), and bun check --aot analyzer", async () => {
    expect(resolveAotDeliveryTier("compatible")).toEqual(AOT_DELIVERY_TIERS.compatible);
    expect(resolveAotDeliveryTier("native-aot")).toEqual(AOT_DELIVERY_TIERS["native-aot"]);
    for (const legacy of ["l1-balanced", "l2-strict", "l3-native-aot", "elysia"]) {
      expect(() => resolveAotDeliveryTier(legacy as never)).toThrow(/Unsupported AotDeliveryTier/);
    }

    const dir = await mkdtemp(join(tmpdir(), "supacloud-tier-derive-"));
    try {
      const bundlePath = join(dir, "index.js");
      const bundleSource = [
        "const pure = typeof __SUPACLOUD_PURE_AOT__ !== 'undefined' && __SUPACLOUD_PURE_AOT__ === true;",
        "console.log(JSON.stringify({ ok: true, pure }));",
        "",
      ].join("\n");
      await writeFile(bundlePath, bundleSource, "utf8");
      const digestHex = sha256Hex(bundleSource);
      const aotBundlePath = join(dir, "index.aot.ts");
      const aotBundleSource = [
        "declare const __SUPACLOUD_PURE_AOT__: boolean | undefined;",
        "const pure: boolean = typeof __SUPACLOUD_PURE_AOT__ !== 'undefined' && __SUPACLOUD_PURE_AOT__ === true;",
        "console.log(JSON.stringify({ ok: true, pure }));",
        "",
      ].join("\n");
      await writeFile(aotBundlePath, aotBundleSource, "utf8");
      const aotDigestHex = sha256Hex(aotBundleSource);

      await expect(
        compileDerivedDeliveryBinary({
          bundlePath: aotBundlePath,
          expectedSha256: aotDigestHex,
          outfile: join(dir, "bad-mode"),
          tier: "compatible",
          mode: "aot",
        }),
      ).rejects.toThrow(/Tier "compatible" enforces mode="bytecode"/);

      await expect(
        compileDerivedDeliveryBinary({
          bundlePath,
          expectedSha256: digestHex,
          outfile: join(dir, "bad-conflict"),
          publishAot: true,
          tier: "compatible",
        }),
      ).rejects.toThrow(/publishAot: true conflicts with tier="compatible"/);

      await expect(
        compileDerivedDeliveryBinary({
          bundlePath,
          expectedSha256: digestHex,
          outfile: join(dir, "bad-elysia"),
          tier: "compatible",
          disallowElysiaAdapter: false,
        }),
      ).rejects.toThrow(/zero-Elysia pure bun-native/);

      await expect(
        compileDerivedDeliveryBinary({
          bundlePath: aotBundlePath,
          expectedSha256: aotDigestHex,
          outfile: join(dir, "bad-shared-locales"),
          tier: "native-aot",
          compileRuntime: false,
          invariantGlobalization: true,
        }),
      ).rejects.toThrow(/trimLocales \/ invariantGlobalization cannot be used with compileRuntime=false/);

      await expect(
        compileDerivedDeliveryBinary({
          bundlePath,
          expectedSha256: digestHex,
          outfile: join(dir, "bad-missing-aot-ts"),
          publishAot: true,
        }),
      ).rejects.toThrow(/requires the type-preserving '.aot.ts' bundle entrypoint/);

      // 1. Standalone compatible (bytecode + FTL JIT)
      const compatBin = await compileDerivedDeliveryBinary({
        bundlePath,
        expectedSha256: digestHex,
        outfile: join(dir, "out/app-compatible"),
        tier: "compatible",
      });
      expect(compatBin.tier).toBe("compatible");
      expect(compatBin.mode).toBe("bytecode");
      expect(compatBin.pureAot).toBe(false);
      expect(compatBin.compileRuntime).toBe(true);
      const compatExec = spawnSync(compatBin.outfile, [], { encoding: "utf8" });
      expect(compatExec.status, compatExec.stderr).toBe(0);
      expect(JSON.parse(compatExec.stdout.trim())).toEqual({ ok: true, pure: false });

      // 2. Standalone native-aot with .NET-style Feature Switches (CLI --publish-aot --invariant-globalization --external-sourcemap)
      const nativeOutPath = join(dir, "out/app-native");
      const cliRes = spawnSync(
        process.execPath,
        [
          join(import.meta.dir, "cli.ts"),
          "derive-binary",
          aotBundlePath,
          "--expected-sha256",
          aotDigestHex,
          "--publish-aot",
          "--invariant-globalization",
          "--external-sourcemap",
          "--out",
          nativeOutPath,
          "--json",
        ],
        { encoding: "utf8" },
      );
      expect(cliRes.status, cliRes.stderr).toBe(0);
      const parsedCli = JSON.parse(cliRes.stdout.trim()) as {
        ok: boolean;
        tier: string;
        mode: string;
        pureAot: boolean;
        compileRuntime: boolean;
        args: string[];
      };
      expect(parsedCli).toMatchObject({
        ok: true,
        tier: "native-aot",
        mode: "aot",
        pureAot: true,
        compileRuntime: true,
      });
      expect(parsedCli.args).toContain("--trim");
      expect(parsedCli.args).toContain("--disallow-code-generation-from-strings=strict");
      expect(parsedCli.args).toContain("--no-compile-function-source");
      expect(parsedCli.args).toContain("--trim-locales=en");
      expect(parsedCli.args).toContain("--sourcemap=external");
      const nativeExec = spawnSync(nativeOutPath, [], { encoding: "utf8" });
      expect(nativeExec.status, nativeExec.stderr).toBe(0);
      expect(JSON.parse(nativeExec.stdout.trim())).toEqual({ ok: true, pure: true });

      // 3. Shared-runtime Native AOT (`compileRuntime: false` -> `--no-compile-runtime`, omits `--trim`)
      const sharedOutPath = join(dir, "out/app-shared.aot");
      const sharedArtifact = await compileDerivedDeliveryBinary({
        bundlePath: aotBundlePath,
        expectedSha256: aotDigestHex,
        outfile: sharedOutPath,
        publishAot: true,
        compileRuntime: false,
      });
      expect(sharedArtifact.tier).toBe("native-aot");
      expect(sharedArtifact.mode).toBe("aot");
      expect(sharedArtifact.pureAot).toBe(true);
      expect(sharedArtifact.compileRuntime).toBe(false);
      expect(sharedArtifact.args).toContain("--no-compile-runtime");
      expect(sharedArtifact.args).toContain("--disallow-code-generation-from-strings=strict");
      expect(sharedArtifact.args).toContain("--no-compile-function-source");
      expect(sharedArtifact.args).not.toContain("--trim");
      const sharedExec = spawnSync(process.execPath, ["--aot-program-file", sharedOutPath], { encoding: "utf8" });
      expect(sharedExec.status, sharedExec.stderr).toBe(0);
      expect(JSON.parse(sharedExec.stdout.trim())).toEqual({ ok: true, pure: true });

      // 4. `.NET`-style build-time AOT analyzer (`checkBunAotCompatibility`)
      const goodTs = join(dir, "good.ts");
      const badTs = join(dir, "bad.ts");
      await writeFile(goodTs, "export const answer: number = 42;\nconsole.log(answer);\n", "utf8");
      await writeFile(badTs, 'export const broken: number = "oops";\n', "utf8");

      const goodCheck = await checkBunAotCompatibility({ entrypoint: goodTs, cwd: dir });
      expect(goodCheck.ok, goodCheck.stderr + goodCheck.stdout).toBe(true);
      expect(goodCheck.exitCode).toBe(0);
      expect(goodCheck.args).toContain("check");
      expect(goodCheck.args).toContain("--aot");

      const badCheck = await checkBunAotCompatibility({ entrypoint: badTs, cwd: dir });
      expect(badCheck.ok).toBe(false);
      expect(badCheck.exitCode).not.toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 120_000);

  test("synthesizeSelfContainedAotTsTypeStubs keeps typeof value stubs callable and preserves generic renamed types", async () => {
    const { synthesizeSelfContainedAotTsTypeStubs } = await import("./aot-dts-helpers");
    const dir = await mkdtemp(join(tmpdir(), "supacloud-aot-stubs-"));
    try {
      const inputPath = join(dir, "input.ts");
      await writeFile(
        inputPath,
        [
          "import { makePerm } from 'ext-auth';",
          "export interface Box<T, U = string> { value: T; label: U }",
          "export interface BaseAccess { readonly role: string }",
          "export interface AccessBox<TAccess extends BaseAccess = BaseAccess> { readonly access: TAccess }",
          "export const fn = () => makePerm();",
        ].join("\n"),
        "utf8",
      );
      const rawAot = [
        "// @bun",
        "interface Box<T, U = string> { value: T; label: U }",
        "interface BaseAccess { readonly role: string }",
        "interface AccessBox<TAccess extends BaseAccess = BaseAccess> { readonly access: TAccess }",
        "export type DerivedPerm = ReturnType<typeof makePerm>;",
        "export type RenamedBox = Box2<number, boolean>;",
        "export type RenamedBoxDefault = Box3<number>;",
        "export type RenamedAccessDefault = AccessBox2;",
        "export type RenamedAccessExplicit = AccessBox3<BaseAccess>;",
      ].join("\n");
      const out = await synthesizeSelfContainedAotTsTypeStubs(rawAot, [inputPath]);
      expect(out).toContain("declare const makePerm: __ScAotErasedExternal;");
      expect(out).not.toContain("Record<string, __ScAotErasedExternal>");
      expect(out).toContain("type Box2<T, U = string> = Box<T, U>;");
      expect(out).toContain("type Box3<T, U = string> = Box<T, U>;");
      expect(out).toContain("type AccessBox2<TAccess extends BaseAccess = BaseAccess> = AccessBox<TAccess>;");
      expect(out).toContain("type AccessBox3<TAccess extends BaseAccess = BaseAccess> = AccessBox<TAccess>;");

      const badTierRes = spawnSync(
        process.execPath,
        [
          join(import.meta.dir, "cli.ts"),
          "derive-binary",
          inputPath,
          "--expected-sha256",
          "0".repeat(64),
          "--tier",
          "invalid-tier",
          "--out",
          join(dir, "out"),
        ],
        { encoding: "utf8" },
      );
      expect(badTierRes.status).not.toBe(0);
      expect(badTierRes.stderr).toContain("Invalid --tier value: invalid-tier");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("normalizePgoOrderForSandboxEntry makes sandbox .order profiles portable across directories", () => {
    const raw = [
      "aot-order v1",
      "E /tmp/supacloud-stage2-sandbox-AAA/work/index.aot.ts",
      "M 0 /tmp/supacloud-stage2-sandbox-AAA/work/index.aot.ts",
      "F 0 0 b0 26396947 1:1",
    ].join("\n");
    const normalized = normalizePgoOrderForSandboxEntry(raw, "index.aot.ts");
    expect(normalized).toBe(
      "aot-order v1\nE index.aot.ts\nM 0 index.aot.ts\nF 0 0 b0 26396947 1:1\n",
    );
    expect(() => normalizePgoOrderForSandboxEntry("", "index.aot.ts")).toThrow(StandaloneBunBinaryError);
    expect(() => normalizePgoOrderForSandboxEntry("aot-order v1\0bad", "index.aot.ts")).toThrow(StandaloneBunBinaryError);
    expect(() => normalizePgoOrderForSandboxEntry(raw, "../evil.ts")).toThrow(StandaloneBunBinaryError);
  });

  test("derivePgoOptimizedDeliveryBinary executes 3-pass native-aot PGO feedback loop cleanly", async () => {
    const dir = await mkdtemp(join(tmpdir(), "supacloud-pgo-e2e-"));
    try {
      const entry = join(dir, "app.ts");
      await writeFile(
        entry,
        [
          "export interface PgoPayload { readonly ok: boolean; readonly total: number }",
          "function compute(limit: number): number {",
          "  let acc = 0;",
          "  for (let i = 0; i < limit; i += 1) acc += i;",
          "  return acc;",
          "}",
          "const out: PgoPayload = { ok: true, total: compute(100) };",
          "console.log(JSON.stringify(out));",
        ].join("\n"),
        "utf8",
      );
      const stage1 = await bundleStage1AotArtifact({
        entrypoint: entry,
        outdir: join(dir, "stage1"),
        cwd: dir,
        pureAot: true,
      });
      expect(stage1.aotTsPath).toBeDefined();
      expect(stage1.aotTsSha256).toBeDefined();
      const savedOrderPath = join(dir, "saved.aot.order");
      const outBin = join(dir, "app-pgo-bin");
      const derived = await derivePgoOptimizedDeliveryBinary({
        bundlePath: stage1.aotTsPath!,
        expectedSha256: stage1.aotTsSha256!,
        outfile: outBin,
        tier: "native-aot",
        saveOrderPath: savedOrderPath,
      });
      expect(derived.mode).toBe("aot");
      expect(derived.pgoOrderSha256).toMatch(/^[a-f0-9]{64}$/u);
      expect(derived.pgoOrderBytes).toBeGreaterThan(0);
      expect(derived.pgoRecordedSymbols).toBeGreaterThan(0);
      expect(derived.savedOrderPath).toBe(savedOrderPath);
      expect(derived.args).toContain("index.aot.ts");
      expect(derived.args.some((a) => a.startsWith("--aot-order="))).toBe(true);

      const savedText = await readFile(savedOrderPath, "utf8");
      expect(savedText).toContain("E index.aot.ts\n");
      expect(savedText).toContain("M 0 index.aot.ts\n");

      const execRes = spawnSync(derived.outfile, [], { encoding: "utf8" });
      expect(execRes.status, execRes.stderr).toBe(0);
      expect(JSON.parse(execRes.stdout.trim())).toEqual({ ok: true, total: 4950 });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test("bundleStage1AotArtifact deduplicates nested @supacloud/* package copies so index.aot.ts emits cleanly without TS2300", async () => {
    const dir = await mkdtemp(join(tmpdir(), "supacloud-stage1-aot-dedupe-"));
    try {
      const srcDir = join(dir, "app");
      const hostDir = join(srcDir, "node_modules", "@supacloud", "host");
      const topContractsDir = join(hostDir, "node_modules", "@supacloud", "contracts");
      const appDir = join(hostDir, "node_modules", "@supacloud", "app");
      const nestedContractsDir = join(appDir, "node_modules", "@supacloud", "contracts");
      await Promise.all([
        mkdir(join(hostDir, "dist"), { recursive: true }),
        mkdir(join(topContractsDir, "dist"), { recursive: true }),
        mkdir(join(appDir, "dist"), { recursive: true }),
        mkdir(join(nestedContractsDir, "dist"), { recursive: true }),
      ]);

      await writeFile(
        join(srcDir, "tsconfig.json"),
        JSON.stringify({
          compilerOptions: {
            strict: true,
            target: "ESNext",
            module: "ESNext",
            moduleResolution: "bundler",
            types: [],
          },
        }),
        "utf8",
      );

      const writeContractsCopy = async (pkgDir: string, version: string, tag: string): Promise<void> => {
        await writeFile(
          join(pkgDir, "package.json"),
          JSON.stringify({
            name: "@supacloud/contracts",
            version,
            type: "module",
            exports: {
              ".": { aot: "./dist/index.aot.ts", default: "./dist/index.aot.ts" },
              "./client": { aot: "./dist/client.aot.ts", default: "./dist/client.aot.ts" },
            },
          }),
          "utf8",
        );
        await writeFile(
          join(pkgDir, "dist", "_aot-contracts.aot.ts"),
          [
            "export type ValidationIssue = { readonly path: string; readonly message: string };",
            `export function makeIssue(path: string, message: string): ValidationIssue { return { path, message: message + ":${tag}" }; }`,
          ].join("\n"),
          "utf8",
        );
        await writeFile(
          join(pkgDir, "dist", "index.aot.ts"),
          'export { makeIssue } from "./_aot-contracts.aot";\nexport type { ValidationIssue } from "./_aot-contracts.aot";\n',
          "utf8",
        );
        await writeFile(
          join(pkgDir, "dist", "client.aot.ts"),
          'export { makeIssue } from "./_aot-contracts.aot";\nexport type { ValidationIssue } from "./_aot-contracts.aot";\n',
          "utf8",
        );
      };

      await writeContractsCopy(topContractsDir, "1.0.0", "top");
      await writeContractsCopy(nestedContractsDir, "1.0.1", "nested");

      await writeFile(
        join(appDir, "package.json"),
        JSON.stringify({
          name: "@supacloud/app",
          version: "1.0.0",
          type: "module",
          exports: { ".": { aot: "./dist/index.aot.ts", default: "./dist/index.aot.ts" } },
        }),
        "utf8",
      );
      await writeFile(
        join(appDir, "dist", "index.aot.ts"),
        [
          'import { makeIssue, type ValidationIssue } from "@supacloud/contracts/client";',
          "export function clientIssue(path: string): ValidationIssue { return makeIssue(path, \"client\"); }",
        ].join("\n"),
        "utf8",
      );

      await writeFile(
        join(hostDir, "package.json"),
        JSON.stringify({
          name: "@supacloud/host",
          version: "1.0.0",
          type: "module",
          exports: { ".": { aot: "./dist/index.aot.ts", default: "./dist/index.aot.ts" } },
        }),
        "utf8",
      );
      await writeFile(
        join(hostDir, "dist", "index.aot.ts"),
        [
          'import { makeIssue, type ValidationIssue } from "@supacloud/contracts";',
          'import { clientIssue } from "@supacloud/app";',
          "export function collectIssues(): readonly ValidationIssue[] {",
          '  return [makeIssue("root", "host"), clientIssue("nested")];',
          "}",
        ].join("\n"),
        "utf8",
      );

      const entry = join(srcDir, "entry.ts");
      await writeFile(
        entry,
        [
          'import { collectIssues } from "@supacloud/host";',
          "console.log(JSON.stringify({ ok: true, issues: collectIssues() }));",
        ].join("\n"),
        "utf8",
      );

      const stage1 = await bundleStage1AotArtifact({
        entrypoint: entry,
        outdir: join(dir, "stage1"),
        cwd: srcDir,
        pureAot: true,
      });
      expect(stage1.aotTsPath).toBeDefined();
      expect(stage1.aotTsSha256).toBeDefined();
      const aotText = await readFile(stage1.aotTsPath!, "utf8");
      const declMatches = aotText.match(/\btype\s+ValidationIssue\s*=/gu) ?? [];
      expect(declMatches).toHaveLength(1);

      const derived = await compileDerivedDeliveryBinary({
        bundlePath: stage1.aotTsPath!,
        expectedSha256: stage1.aotTsSha256!,
        outfile: join(dir, "dedupe-aot-bin"),
        mode: "aot",
        pureAot: true,
      });
      const execRes = spawnSync(derived.outfile, [], { encoding: "utf8" });
      expect(execRes.status, execRes.stderr).toBe(0);
      expect(JSON.parse(execRes.stdout.trim())).toEqual({
        ok: true,
        issues: [
          { path: "root", message: "host:top" },
          { path: "nested", message: "client:top" },
        ],
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
