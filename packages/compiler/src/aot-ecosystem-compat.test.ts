import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Type } from "typebox";
import { renderCompilerLlmsTxt } from "./agent-surface";
import {
  isHardAotRuntimeBlockerPackage,
  lintAotDependencyCompatibility,
} from "./aot-compat-lint";
import {
  AOT_ES3_NATIVE_SHIM_REGISTRY,
  AOT_ESM_FIRST_CONDITIONS,
  BACKEND_LEGACY_AOT_PACKAGE_CATALOG,
  applyAotCompatSourceTransforms,
  createAotCompatBundlerPlugin,
  resolveAotNativeShimBySpecifier,
  scanLegacyAotPackageAndCjsViolations,
  scanMonomorphicShapeViolations,
} from "./aot-compat-registry";
import { lintArchitectureRules } from "./architecture-governance";
import {
  defineSupacloudConfig,
  lowerControllerFabricsFromGraph,
  lowerModuleFabricsFromGraph,
  resolveEffectiveAotGovernanceProfile,
} from "./config";
import { bundleDeliveryTargetInProcess } from "./delivery-bundle";
import { bundleEdgeFunctionArtifact } from "./edge-bundle";
import { applyDiagnosticFix } from "./fixes";
import { checkGovernanceRatchet } from "./governance-ratchet";
import type { AotCoverageReport } from "./route-schema-aot";
import {
  AOT_DELIVERY_TIERS,
  compileDerivedDeliveryBinary,
  explainBunAotSlowPaths,
  parseBunAotExplainJsonOutput,
} from "./standalone-binary";
import { compileCanonicalObjectMaterializer } from "./typebox-aot";
import type { ApplicationGraph } from "./types";
import { verifySelfContainedZeroEvalBundle } from "./zero-eval-bundle";
import { KNOWN_ZERO_EVAL_PACKAGE_SHIMS } from "./zero-eval-package-shims";

function makeMinimalGraph(overrides?: {
  readonly moduleFabric?: ApplicationGraph["modules"][number]["fabric"];
  readonly controllerFabric?: ApplicationGraph["modules"][number]["controllers"][number]["fabric"];
  readonly includeVendorAdapter?: boolean;
}): ApplicationGraph {
  return {
    externalTokens: [],
    modules: [
      {
        name: "billing",
        className: "BillingModule",
        file: "billing.module.ts",
        line: 1,
        imports: [],
        providers: [],
        queries: [],
        exports: [],
        ...(overrides?.moduleFabric ? { fabric: overrides.moduleFabric } : {}),
        controllers: [
          {
            className: "BillingController",
            path: "/billing",
            scope: "application",
            deps: [],
            file: "billing.controller.ts",
            importPath: "./billing.controller",
            ...(overrides?.controllerFabric ? { fabric: overrides.controllerFabric } : {}),
            routes: [
              {
                method: "GET",
                path: "/summary",
                handler: "summary",
              },
            ],
          },
        ],
        commands: [],
        jobs: [],
      },
      ...(overrides?.includeVendorAdapter
        ? [
            {
              name: "vendor-adapter",
              className: "VendorAdapterModule",
              file: "vendor.module.ts",
              line: 1,
              imports: [],
              providers: [],
              queries: [],
              exports: [],
              controllers: [],
              commands: [],
              jobs: [],
            },
          ]
        : []),
    ],
  };
}

describe("AOT ecosystem compatibility, monomorphic shape governance, and ratchets", () => {
  test("1. AotCompatRegistry zeroes ES3/ES5 ghost polyfills and strictly delegates zero-eval shims to the closed allowlist", async () => {
    expect(AOT_ESM_FIRST_CONDITIONS).toEqual(["aot", "bun", "import", "module"]);
    expect(AOT_ES3_NATIVE_SHIM_REGISTRY.length).toBeGreaterThanOrEqual(17);
    expect(KNOWN_ZERO_EVAL_PACKAGE_SHIMS.map((s) => s.id)).toEqual([
      "pg-transitive-function-bind",
      "zenstack-transitive-zod-v4-jitless",
    ]);
    expect(BACKEND_LEGACY_AOT_PACKAGE_CATALOG.some((p) => p.packageName === "depd")).toBe(true);

    // Closed zero-eval delegation: zod v4 (platform transitive dep) is shimmed; arbitrary third-party depd and user code are NEVER rewritten
    const zodInput = 'export function compile() { const F = Function; return new F("return 1"); }';
    const zodRes = applyAotCompatSourceTransforms("/proj/node_modules/zod/v4/core/compile.js", zodInput);
    expect(zodRes.appliedRuleIds).toEqual(["zero-eval-package-shim"]);
    expect(zodRes.code).not.toContain("const F = Function;");

    const depdInput = [
      "function wrapfunction (fn, message) {",
      "  if (typeof fn !== 'function') throw new TypeError('argument fn must be a function');",
      "  return eval('(function () { log.call(deprecate, message, site); return fn.apply(this, arguments); })');",
      "}",
      "module.exports = wrapfunction;",
    ].join("\n");
    const depdRes = applyAotCompatSourceTransforms("/proj/node_modules/depd/index.js", depdInput);
    expect(depdRes.appliedRuleIds).toEqual([]);
    expect(depdRes.code).toBe(depdInput);

    const userInput = 'const F = Function; export const bad = new F("return 1");';
    const userRes = applyAotCompatSourceTransforms("/proj/src/user-code.ts", userInput);
    expect(userRes.appliedRuleIds).toEqual([]);
    expect(userRes.code).toBe(userInput);

    // Bundle all ES3/ES5 shims via Bun.build + createAotCompatBundlerPlugin and verify runtime behavior
    const tempDir = mkdtempSync(join(tmpdir(), "supacloud-aot-shims-"));
    try {
      const entryPath = join(tempDir, "entry.ts");
      const entryLines = [
        'import bind from "function-bind";',
        'import hasOwn from "hasown";',
        'import has from "has";',
        'import assign from "object-assign";',
        'import isArray from "isarray";',
        'import keys from "object-keys";',
        'import entries from "object.entries";',
        'import values from "object.values";',
        'import fromEntries from "object.fromentries";',
        'import includes from "array-includes";',
        'import trim from "string.prototype.trim";',
        'import setProto from "setprototypeof";',
        'import xtend from "xtend";',
        'import inherits from "inherits";',
        'import deprecate from "util-deprecate";',
        'import { Buffer as SafeBuf } from "safe-buffer";',
        'import gt from "globalthis";',
        "class Base { greet() { return 'hi'; } }",
        "class Sub {}",
        "inherits(Sub, Base);",
        "const fn = function (this: { x: number }, y: number) { return this.x + y; };",
        "const wrapped = deprecate((n: number) => n * 2, 'deprecated');",
        "export const results = {",
        "  bound: (bind.call(fn, { x: 40 }) as (y: number) => number)(2),",
        "  hasOwn: hasOwn({ a: 1 }, 'a'),",
        "  has: has({ a: 1 }, 'a'),",
        "  assign: assign({}, { a: 1 }, { b: 2 }),",
        "  isArray: isArray([1, 2]),",
        "  keys: keys({ a: 1, b: 2 }),",
        "  entries: entries({ a: 1 }),",
        "  values: values({ a: 1 }),",
        "  fromEntries: fromEntries([['k', 'v']]),",
        "  includes: includes([1, 2, 3], 2),",
        "  trim: trim('  ok  '),",
        "  proto: typeof setProto,",
        "  xtend: xtend({ a: 1 }, { b: 2 }),",
        "  inherited: new (Sub as unknown as new () => Base)().greet(),",
        "  safeBufLen: SafeBuf.from('ok').length,",
        "  globalEq: gt === globalThis,",
        "  deprecateType: typeof wrapped,",
        "};",
      ];
      writeFileSync(entryPath, entryLines.join("\n"), "utf8");

      const appliedRules: string[] = [];
      const built = await Bun.build({
        entrypoints: [entryPath],
        target: "bun",
        format: "esm",
        packages: "bundle",
        splitting: false,
        conditions: [...AOT_ESM_FIRST_CONDITIONS],
        plugins: [
          createAotCompatBundlerPlugin({
            baseDir: tempDir,
            onApplied: (rec) => appliedRules.push(rec.ruleId),
          }),
        ],
        throw: false,
      });
      expect(built.success).toBe(true);
      const outText = await built.outputs[0]!.text();
      verifySelfContainedZeroEvalBundle(outText, {
        label: "aot-shims-entry.js",
        disallowEval: true,
        disallowDynamicImport: true,
        disallowNativeAddons: true,
        requireSelfContained: true,
      });
      expect(appliedRules).toContain("shim:function-bind");
      expect(appliedRules).toContain("shim:hasown");
      expect(appliedRules).toContain("shim:safe-buffer");
      expect(resolveAotNativeShimBySpecifier("function-bind/implementation.js")?.id).toBe("function-bind");

      const outFile = join(tempDir, "bundle.mjs");
      writeFileSync(outFile, outText, "utf8");
      const loaded = (await import(pathToFileURL(outFile).href)) as { results: Record<string, unknown> };
      expect(loaded.results["bound"]).toBe(42);
      expect(loaded.results["hasOwn"]).toBe(true);
      expect(loaded.results["has"]).toBe(true);
      expect(loaded.results["assign"]).toEqual({ a: 1, b: 2 });
      expect(loaded.results["isArray"]).toBe(true);
      expect(loaded.results["keys"]).toEqual(["a", "b"]);
      expect(loaded.results["entries"]).toEqual([["a", 1]]);
      expect(loaded.results["values"]).toEqual([1]);
      expect(loaded.results["fromEntries"]).toEqual({ k: "v" });
      expect(loaded.results["includes"]).toBe(true);
      expect(loaded.results["trim"]).toBe("ok");
      expect(loaded.results["xtend"]).toEqual({ a: 1, b: 2 });
      expect(loaded.results["inherited"]).toBe("hi");
      expect(loaded.results["safeBufLen"]).toBe(2);
      expect(loaded.results["globalEq"]).toBe(true);
      expect(loaded.results["deprecateType"]).toBe("function");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("2. SC4253 detects legacy backend packages and CJS syntax, supports allowModules, and applies replace_legacy_aot_import quickfixes", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "supacloud-sc4253-"));
    try {
      const legacySource = [
        'import "dotenv/config";',
        'import { v4 as genId } from "uuid";',
        'import nodeFetch from "node-fetch";',
        'import bcrypt from "bcrypt";',
        'import jwt from "jsonwebtoken";',
        'import depd from "depd";',
        'import type { Something } from "lodash";',
        "export const cjsVal = require('axios');",
        "module.exports = { genId, nodeFetch, bcrypt, jwt, depd, cjsVal };",
        "export type Keep = Something;",
      ].join("\n");

      const directViolations = scanLegacyAotPackageAndCjsViolations({
        file: "billing.controller.ts",
        content: legacySource,
      });
      expect(directViolations.some((v) => v.packageName === "lodash")).toBe(false);
      expect(directViolations.some((v) => v.specifier === "dotenv/config" && v.autofix?.kind === "strip-dotenv-config")).toBe(true);
      expect(directViolations.some((v) => v.specifier === "uuid" && v.autofix?.kind === "uuid-v4-to-webcrypto")).toBe(true);
      expect(directViolations.some((v) => v.specifier === "node-fetch" && v.autofix?.kind === "fetch-polyfill-to-globalthis")).toBe(true);
      expect(directViolations.some((v) => v.packageName === "bcrypt")).toBe(true);
      expect(directViolations.some((v) => v.packageName === "jsonwebtoken")).toBe(true);
      expect(directViolations.some((v) => v.packageName === "depd")).toBe(true);
      expect(directViolations.some((v) => v.kind === "cjs-syntax" && v.message.includes("require"))).toBe(true);
      expect(directViolations.some((v) => v.kind === "cjs-syntax" && v.message.includes("module.exports"))).toBe(true);

      // Module + Controller Fabric lowering produces SC4253 diagnostics, while allowModules isolates vendor adapter
      const graph = makeMinimalGraph({
        moduleFabric: { verify: { forbidLegacyAotPackages: true } },
        includeVendorAdapter: true,
      });
      const lowered = lowerModuleFabricsFromGraph(graph);
      const archDiags = lintArchitectureRules({
        graph,
        rules: [
          ...lowered.architectureRules,
          {
            id: "isolated-vendor-rule",
            kind: "forbid-legacy-aot-packages",
            allowModules: ["vendor-adapter"],
          },
        ],
        sourceFiles: [
          { file: "billing.controller.ts", content: legacySource },
          { file: "vendor.module.ts", content: 'import jwt from "jsonwebtoken";\nexport const v = jwt;' },
        ],
      });
      expect(archDiags.filter((d) => d.errorCode === "SC4253" && d.file === "vendor.module.ts")).toHaveLength(0);
      expect(archDiags.some((d) => d.errorCode === "SC4253" && d.file === "billing.controller.ts")).toBe(true);

      // Apply AST quickfixes in sequence (reverse line order keeps line numbers stable)
      const fixableFile = join(tempDir, "service.ts");
      const fixableContent = [
        'import "dotenv/config";',
        'import { v4 as genId } from "uuid";',
        'import nodeFetch from "node-fetch";',
        "export const run = () => [genId(), typeof nodeFetch];",
      ].join("\n");
      writeFileSync(fixableFile, fixableContent, "utf8");

      const fileDiags = lintArchitectureRules({
        graph: makeMinimalGraph(),
        rules: [{ id: "no-legacy", kind: "forbid-legacy-aot-packages" }],
        sourceFiles: [{ file: "billing.controller.ts", content: fixableContent }],
      });
      const fixTarget = join(tempDir, "billing.controller.ts");
      writeFileSync(fixTarget, fixableContent, "utf8");
      const orderedFixes = fileDiags
        .filter((d) => d.fix?.type === "replace_legacy_aot_import")
        .sort((a, b) => (b.line ?? 0) - (a.line ?? 0));
      expect(orderedFixes).toHaveLength(3);
      for (const diag of orderedFixes) {
        await applyDiagnosticFix(diag.fix!, { rootDir: tempDir, dryRun: false });
      }
      const rewritten = readFileSync(fixTarget, "utf8");
      expect(rewritten).not.toContain('import "dotenv/config"');
      expect(rewritten).toContain('import { randomUUID as genId } from "node:crypto";');
      expect(rewritten).toContain("const nodeFetch = globalThis.fetch;");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("3. SC4254 detects delete and divergent return shapes, safely reorders pure literals only, and emits monomorphic materializer", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "supacloud-sc4254-"));
    try {
      const shapeSource = [
        "export function pureFormatter(flag: boolean, id: string, status: string) {",
        "  if (flag) {",
        "    return { id, status };",
        "  }",
        "  return { status, id };",
        "}",
        "export function impureFormatter(flag: boolean, a: () => number, b: () => number) {",
        "  if (flag) {",
        "    return { x: a(), y: b() };",
        "  }",
        "  return { y: b(), x: a() };",
        "}",
        "export function mutate(obj: Record<string, unknown>) {",
        "  delete obj.temp;",
        "  return obj;",
        "}",
        "export const separateClosure = () => {",
        "  return { status: 'ok', id: '1' };",
        "};",
      ].join("\n");

      const violations = scanMonomorphicShapeViolations({
        file: "billing.controller.ts",
        content: shapeSource,
      });
      expect(violations.some((v) => v.kind === "delete-property" && v.line === 14)).toBe(true);
      const pureDiv = violations.find((v) => v.kind === "divergent-return-shape" && v.line === 5);
      expect(pureDiv?.canonicalKeys).toEqual(["id", "status"]);
      expect(pureDiv?.pureValues).toBe(true);
      const impureDiv = violations.find((v) => v.kind === "divergent-return-shape" && v.line === 11);
      expect(impureDiv?.pureValues).toBe(false);
      // Separate closure must not collide with outer function scopes
      expect(violations.some((v) => v.line === 18)).toBe(false);

      const graph = makeMinimalGraph({
        controllerFabric: { verify: { requireMonomorphicAotShapes: true } },
      });
      const loweredCtrl = lowerControllerFabricsFromGraph(graph);
      const diags = lintArchitectureRules({
        graph,
        rules: loweredCtrl.architectureRules,
        sourceFiles: [{ file: "billing.controller.ts", content: shapeSource }],
      });
      const pureDiag = diags.find((d) => d.errorCode === "SC4254" && d.line === 5);
      const impureDiag = diags.find((d) => d.errorCode === "SC4254" && d.line === 11);
      expect(pureDiag?.fix?.type).toBe("canonicalize_object_shape");
      expect(impureDiag?.fix).toBeUndefined();

      // Apply pure quickfix
      const targetPath = join(tempDir, "billing.controller.ts");
      writeFileSync(targetPath, shapeSource, "utf8");
      const applied = await applyDiagnosticFix(pureDiag!.fix!, { rootDir: tempDir, dryRun: false });
      expect(applied.changed).toBe(true);
      expect(readFileSync(targetPath, "utf8")).toContain("return { id, status };\n}\nexport function impureFormatter");

      // Refuse impure reordering even if manually invoked
      await expect(
        applyDiagnosticFix(
          { type: "canonicalize_object_shape", targetFile: "billing.controller.ts", line: 11, canonicalKeys: ["x", "y"] },
          { rootDir: tempDir, dryRun: true },
        ),
      ).rejects.toThrow("side effects");

      // compileCanonicalObjectMaterializer emits zero-eval fixed-order TS materializer
      const schema = Type.Object({
        id: Type.String(),
        meta: Type.Optional(
          Type.Object({
            region: Type.String(),
            tag: Type.Optional(Type.String()),
          }),
        ),
        items: Type.Array(
          Type.Object({
            sku: Type.String(),
            qty: Type.Number(),
          }),
        ),
      });
      const materializer = compileCanonicalObjectMaterializer(schema, { exportName: "shapeOrder" });
      expect(materializer.fields).toEqual(["id", "meta", "items"]);
      expect(materializer.code).not.toContain("delete ");
      expect(materializer.code).toContain("meta: input.meta !== undefined ?");
      const matFile = join(tempDir, "materializer.ts");
      writeFileSync(matFile, materializer.code, "utf8");
      const mod = (await import(pathToFileURL(matFile).href)) as {
        shapeOrder: (input: Record<string, unknown>) => Record<string, unknown>;
      };
      const outA = mod.shapeOrder({
        items: [{ qty: 2, sku: "A" }],
        meta: { tag: "vip", region: "us" },
        id: "ord_1",
      });
      const outB = mod.shapeOrder({
        items: [{ qty: 1, sku: "B" }],
        id: "ord_2",
      });
      expect(Object.keys(outA)).toEqual(["id", "meta", "items"]);
      expect(Object.keys(outB)).toEqual(["id", "meta", "items"]);
      expect(Object.keys(outA["meta"] as Record<string, unknown>)).toEqual(["region", "tag"]);
      expect(Object.keys((outA["items"] as Record<string, unknown>[])[0]!)).toEqual(["sku", "qty"]);
      expect(outB["meta"]).toBeUndefined();
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("4. SC4230 & SC4235 AOT ratchets block regressions and /llms.txt surfaces Backend AOT rules", () => {
    const baseConfig = `
      export default {
        publishAot: true,
        aotProfile: "strict",
        pureAot: true,
        requireStaticAot: true,
        warnOnAotFallback: true,
        architectureRules: [
          { id: "no-legacy", kind: "forbid-legacy-aot-packages" },
          { id: "mono-shapes", kind: "require-monomorphic-aot-shapes" },
        ],
        fabrics: [
          {
            id: "aot-core",
            verify: {
              forbidLegacyAotPackages: true,
              requireMonomorphicAotShapes: true,
            },
          },
        ],
      };
    `;
    const weakenedConfig = `
      export default {
        publishAot: false,
        aotProfile: "compatible",
        pureAot: false,
        requireStaticAot: false,
        warnOnAotFallback: false,
        architectureRules: [
          { id: "no-legacy", kind: "forbid-legacy-aot-packages", forbidCjsSyntax: false, allowPackages: ["uuid"] },
          { id: "mono-shapes", kind: "require-monomorphic-aot-shapes", checkDeleteOperator: false },
        ],
        fabrics: [
          {
            id: "aot-core",
            verify: {
              forbidLegacyAotPackages: false,
              requireMonomorphicAotShapes: false,
            },
          },
        ],
      };
    `;
    const configRatchet = checkGovernanceRatchet({
      baseConfigSource: baseConfig,
      currentConfigSource: weakenedConfig,
    });
    expect(configRatchet.ok).toBe(false);
    const messages = configRatchet.diagnostics.map((d) => d.message).join("\n");
    expect(messages).toContain("publishAot");
    expect(messages).toContain("aotProfile");
    expect(messages).toContain("pureAot");
    expect(messages).toContain("requireStaticAot");
    expect(messages).toContain("warnOnAotFallback");
    expect(messages).toContain("forbidCjsSyntax");
    expect(messages).toContain("allowPackages");
    expect(messages).toContain("checkDeleteOperator");
    expect(messages).toContain("forbidLegacyAotPackages");
    expect(messages).toContain("requireMonomorphicAotShapes");

    // SC4235 net fallback count ratchet catches newly added routes that introduce fallbacks
    const baseCoverage: AotCoverageReport = {
      routes: [
        {
          module: "billing",
          controller: "BillingController",
          method: "GET",
          path: "/billing/summary",
          handler: "summary",
          executionMode: "direct",
          pipelineReasons: [],
          staticValidators: [],
          staticDecoders: [],
          staticSerializers: [],
          fallbacks: [],
        },
      ],
      jobs: [],
      summary: {
        totalRoutes: 1,
        directFastRoutes: 1,
        pipelineRoutes: 0,
        fullyStaticRoutes: 1,
        fallbackRoutes: 0,
        totalJobs: 0,
        fullyStaticJobs: 0,
        fallbackJobs: 0,
      },
    };
    const currCoverage: AotCoverageReport = {
      routes: [
        ...baseCoverage.routes,
        {
          module: "billing",
          controller: "BillingController",
          method: "POST",
          path: "/billing/dynamic",
          handler: "dynamic",
          executionMode: "pipeline",
          pipelineReasons: ["route-aspects"],
          staticValidators: [],
          staticDecoders: [],
          staticSerializers: [],
          fallbacks: [{ boundary: "body", symbol: "DynamicBody", reason: "dynamic-expression" }],
        },
      ],
      jobs: [],
      summary: {
        totalRoutes: 2,
        directFastRoutes: 1,
        pipelineRoutes: 1,
        fullyStaticRoutes: 1,
        fallbackRoutes: 1,
        totalJobs: 0,
        fullyStaticJobs: 0,
        fallbackJobs: 0,
      },
    };
    const aotRatchet = checkGovernanceRatchet({
      baseAotCoverage: baseCoverage,
      currentAotCoverage: currCoverage,
    });
    expect(aotRatchet.ok).toBe(false);
    expect(aotRatchet.diagnostics.some((d) => d.errorCode === "SC4235" && d.message.includes("POST /billing/dynamic"))).toBe(true);

    // /llms.txt surfaces Backend AOT & Monomorphic Codegen Rules
    const llmsTxt = renderCompilerLlmsTxt(makeMinimalGraph(), { name: "Billing" });
    expect(llmsTxt).toContain("## Backend AOT & Monomorphic Codegen Rules");
    expect(llmsTxt).toContain("Bun.password");
    expect(llmsTxt).toContain("jose");
    expect(llmsTxt).toContain("compileCanonicalObjectMaterializer");
    expect(llmsTxt).toContain('publishAot: "compatible"');
    expect(llmsTxt).toContain("aot-compatible");
    expect(llmsTxt).toContain("explain-aot");
  });

  test("5. Virtual ES3/ES5 shims support CommonJS require() and require.resolve() in Bun.build and edge-bundle", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "supacloud-aot-cjs-shims-"));
    try {
      const cjsEntry = join(tempDir, "cjs-entry.cjs");
      writeFileSync(
        cjsEntry,
        [
          'const bind = require("function-bind");',
          'const hasOwn = require("hasown");',
          'const objectKeys = require("object-keys");',
          'const { Buffer: SafeBuf } = require("safe-buffer");',
          'const bound = bind.call(function (y) { return this.x + y; }, { x: 40 });',
          'module.exports = {',
          '  bindType: typeof bind,',
          '  bound: bound(2),',
          '  hasOwn: hasOwn({ ok: true }, "ok"),',
          '  keys: objectKeys({ a: 1, b: 2 }),',
          '  bufHex: SafeBuf.from("hi").toString("hex"),',
          '};',
        ].join("\n"),
        "utf8",
      );

      const built = await Bun.build({
        entrypoints: [cjsEntry],
        target: "bun",
        format: "esm",
        packages: "bundle",
        splitting: false,
        conditions: [...AOT_ESM_FIRST_CONDITIONS],
        plugins: [createAotCompatBundlerPlugin({ baseDir: tempDir })],
        throw: false,
      });
      expect(built.success).toBe(true);
      const outFile = join(tempDir, "cjs-out.mjs");
      writeFileSync(outFile, await built.outputs[0]!.text(), "utf8");
      const loaded = (await import(pathToFileURL(outFile).href)) as { default: Record<string, unknown> };
      expect(loaded.default["bindType"]).toBe("function");
      expect(loaded.default["bound"]).toBe(42);
      expect(loaded.default["hasOwn"]).toBe(true);
      expect(loaded.default["keys"]).toEqual(["a", "b"]);
      expect(loaded.default["bufHex"]).toBe("6869");

      const edgeEntry = join(tempDir, "edge-fn.ts");
      writeFileSync(
        edgeEntry,
        [
          'import bind from "function-bind";',
          'const cjsBind = require("function-bind") as typeof bind;',
          'const cjsKeys = require("object-keys") as (obj: object) => string[];',
          'const cjsHasOwn = require("hasown") as (obj: object, k: PropertyKey) => boolean;',
          'export const probe = {',
          '  sameType: typeof cjsBind === "function" && typeof bind === "function",',
          '  bound: (cjsBind.call(function (this: { v: number }, n: number) { return this.v + n; }, { v: 10 }) as (n: number) => number)(5),',
          '  keys: cjsKeys({ x: 1, y: 2 }),',
          '  hasX: cjsHasOwn({ x: 1 }, "x"),',
          '};',
          "export default { fetch() { return new Response(JSON.stringify(probe)); } };",
        ].join("\n"),
        "utf8",
      );
      const edgeArtifact = await bundleEdgeFunctionArtifact({
        entrypoint: edgeEntry,
        cwd: tempDir,
        slug: "cjs-shim-edge",
        minify: false,
        verifyZeroEval: true,
      });
      expect(edgeArtifact.zeroEvalVerified).toBe(true);
      const edgeOut = join(tempDir, "edge-out.mjs");
      writeFileSync(edgeOut, edgeArtifact.code, "utf8");
      const edgeMod = (await import(pathToFileURL(edgeOut).href)) as {
        default: { fetch: () => Response };
      };
      const edgePayload = (await edgeMod.default.fetch().json()) as Record<string, unknown>;
      expect(edgePayload["sameType"]).toBe(true);
      expect(edgePayload["bound"]).toBe(15);
      expect(edgePayload["keys"]).toEqual(["x", "y"]);
      expect(edgePayload["hasX"]).toBe(true);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("6. Hybrid aot-compatible profile, SC4108 split, Stage-1/Stage-2 derivation, explain-aot, and 3-step SC4230 ratchet", async () => {
    // 6a. Config resolution & conflict checks
    expect(resolveEffectiveAotGovernanceProfile({ publishAot: "compatible" })).toBe("aot-compatible");
    expect(resolveEffectiveAotGovernanceProfile({ publishAot: "compatible", aotProfile: "aot-compatible" })).toBe("aot-compatible");
    expect(() => resolveEffectiveAotGovernanceProfile({ publishAot: "compatible", aotProfile: "strict" })).toThrow(/conflicts/);
    expect(() => resolveEffectiveAotGovernanceProfile({ publishAot: "compatible", aotProfile: "compatible" })).toThrow(/conflicts/);
    expect(() => resolveEffectiveAotGovernanceProfile({ publishAot: true, aotProfile: "aot-compatible" })).toThrow(/conflicts/);
    expect(() => resolveEffectiveAotGovernanceProfile({ publishAot: false, aotProfile: "aot-compatible" })).toThrow(/conflicts/);
    expect(() => defineSupacloudConfig({ aotProfile: "aot-compatible", warnOnAotFallback: false })).toThrow(/aot-compatible/);
    expect(() => defineSupacloudConfig({ aotProfile: "aot-compatible", pureAot: true })).toThrow(/requireStaticAot/);

    // 6b. Hard-vs-soft SC4108 classification under aot-compatible
    expect(isHardAotRuntimeBlockerPackage("ajv")).toBe(true);
    expect(isHardAotRuntimeBlockerPackage("bcrypt")).toBe(true);
    expect(isHardAotRuntimeBlockerPackage("depd")).toBe(true);
    expect(isHardAotRuntimeBlockerPackage("node:vm")).toBe(true);
    expect(isHardAotRuntimeBlockerPackage("reflect-metadata")).toBe(false);
    expect(isHardAotRuntimeBlockerPackage("typeorm")).toBe(false);
    expect(BACKEND_LEGACY_AOT_PACKAGE_CATALOG.find((p) => p.packageName === "bcrypt")?.aotBlockerKind).toBe("hard-runtime-blocker");
    expect(BACKEND_LEGACY_AOT_PACKAGE_CATALOG.find((p) => p.packageName === "depd")?.aotBlockerKind).toBe("hard-runtime-blocker");
    expect(BACKEND_LEGACY_AOT_PACKAGE_CATALOG.find((p) => p.packageName === "superagent")?.aotBlockerKind).toBe("soft-slow-path");

    const tempDir = mkdtempSync(join(tmpdir(), "supacloud-hybrid-aot-"));
    try {
      writeFileSync(
        join(tempDir, "deps.ts"),
        [
          'import Ajv from "ajv";',
          'import bcrypt from "bcrypt";',
          'import depd from "depd";',
          'import vm from "node:vm";',
          'import "reflect-metadata";',
          'import { DataSource } from "typeorm";',
          "export const used = [Ajv, bcrypt, depd, vm, DataSource];",
        ].join("\n"),
        "utf8",
      );
      const hybridDiags = await lintAotDependencyCompatibility({
        graph: makeMinimalGraph(),
        options: { rootDir: tempDir, outDir: join(tempDir, "out"), aotProfile: "aot-compatible" },
      });
      const sevByPkg = (pkg: string) => hybridDiags.find((d) => d.message.includes(`(${pkg})`))?.severity;
      expect(sevByPkg("ajv")).toBe("error");
      expect(sevByPkg("bcrypt")).toBe("error");
      expect(sevByPkg("depd")).toBe("error");
      expect(sevByPkg("node:vm")).toBe("error");
      expect(sevByPkg("reflect-metadata")).toBe("warn");
      expect(sevByPkg("typeorm")).toBe("warn");

      // 6c. Stage-1 opportunistic bundle/index.aot.ts preserves fallback branch when pureAot: false
      const hybridSource = [
        "declare const __SUPACLOUD_PURE_AOT__: boolean | undefined;",
        "export const fallbackEnabled = typeof __SUPACLOUD_PURE_AOT__ === 'undefined' || __SUPACLOUD_PURE_AOT__ !== true;",
        "export function runHybrid(flag: boolean): string {",
        "  return flag ? `fallback:${String(fallbackEnabled)}` : 'ok';",
        "}",
        "console.log(runHybrid(true));",
      ].join("\n");
      const bundled = await bundleDeliveryTargetInProcess(
        "hybrid-api",
        hybridSource,
        tempDir,
        tempDir,
        { version: 1 },
        { pureAot: false, emitAotTsEntrypoint: true },
      );
      expect(bundled.files.has("bundle/index.js")).toBe(true);
      expect(bundled.files.has("bundle/index.aot.ts")).toBe(true);
      const aotTsBytes = bundled.files.get("bundle/index.aot.ts")!;
      const aotTsText = new TextDecoder().decode(aotTsBytes);
      expect(aotTsText).toContain("__SUPACLOUD_PURE_AOT__");

      // 6d. Stage-2 aot-compatible binary compiles & runs with --aot and pureAot: false
      expect(AOT_DELIVERY_TIERS["aot-compatible"]).toMatchObject({
        tier: "aot-compatible",
        publishAot: "compatible",
        mode: "aot",
        pureAot: false,
        disallowCodeGenerationFromStrings: "strict",
        stripFunctionSource: false,
        verifyZeroEval: true,
      });
      const bundleFile = join(tempDir, "index.aot.ts");
      writeFileSync(bundleFile, aotTsBytes);
      const bundleSha = createHash("sha256").update(aotTsBytes).digest("hex");
      const outfile = join(tempDir, "hybrid-bin");
      const derived = await compileDerivedDeliveryBinary({
        bundlePath: bundleFile,
        expectedSha256: bundleSha,
        outfile,
        tier: "aot-compatible",
      });
      expect(derived.mode).toBe("aot");
      expect(derived.tier).toBe("aot-compatible");
      expect(derived.pureAot).toBe(false);
      expect(derived.args).toContain("--aot");
      expect(derived.args).toContain("--disallow-code-generation-from-strings=strict");
      expect(derived.args).not.toContain("--no-compile-function-source");
      const runChild = Bun.spawn([derived.outfile], { stdout: "pipe", stderr: "pipe" });
      const [runOut, runErr, runCode] = await Promise.all([
        new Response(runChild.stdout).text(),
        new Response(runChild.stderr).text(),
        runChild.exited,
      ]);
      expect(runCode).toBe(0);
      expect(runErr).toBe("");
      expect(runOut.trim()).toBe("fallback:true");

      // 6e. parseBunAotExplainJsonOutput & live explainBunAotSlowPaths
      const parsedSample = parseBunAotExplainJsonOutput(
        [
          "compiled binary in 120ms",
          JSON.stringify({
            accesses: { byName: 2, tested: 1, free: 1, testedSlotOnly: 0, provenWithoutAnyTest: 1, needNoFix: 0 },
            dependencyAccesses: { byName: 0, tested: 0, free: 0, testedSlotOnly: 0, provenWithoutAnyTest: 0, needNoFix: 0 },
            calls: { unknown: 0, guarded: 0, proven: 1 },
            causes: 2,
          }),
          JSON.stringify({ rank: 2, level: "note", runs: "once", reason: "dep-cause", file: "node_modules/x/index.js", inDependency: true, message: "dep", function: "depFn" }),
          JSON.stringify({ rank: 1, level: "note", runs: "per-call", reason: "unknown-object", file: "src/slow.ts", line: 4, column: 18, inDependency: false, message: "shape changed", why: "changed-shape", function: "slow" }),
        ].join("\n"),
        { includeDependencies: false, limit: 10 },
      );
      expect(parsedSample.totalCauses).toBe(2);
      expect(parsedSample.appCausesCount).toBe(1);
      expect(parsedSample.dependencyCausesCount).toBe(1);
      expect(parsedSample.causes).toHaveLength(1);
      expect(parsedSample.causes[0]?.functionName).toBe("slow");
      expect(parsedSample.causes[0]?.reason).toBe("unknown-object");

      const slowFile = join(tempDir, "slow-explain.ts");
      writeFileSync(
        slowFile,
        [
          "export function slow(obj: Record<string, unknown>, k: string) {",
          "  delete obj[k];",
          "  return (obj as { a?: number }).a ?? 0;",
          "}",
          "const input: Record<string, unknown> = JSON.parse(process.argv[2] ?? '{\"a\":1,\"b\":2}');",
          "console.log(slow(input, process.argv[3] ?? 'b'));",
        ].join("\n"),
        "utf8",
      );
      const explainReport = await explainBunAotSlowPaths({
        entrypoint: slowFile,
        cwd: tempDir,
        includeDependencies: false,
        limit: 5,
      });
      expect(explainReport.ok).toBe(true);
      expect(explainReport.totalCauses).toBeGreaterThanOrEqual(1);
      expect(explainReport.causes.length).toBeGreaterThanOrEqual(1);
      expect(explainReport.causes.some((c) => c.functionName === "slow" && c.why === "changed-shape")).toBe(true);

      // 6f. 3-step SC4230 ratchet: compatible -> aot-compatible -> strict
      const compatCfg = `export default { publishAot: false, aotProfile: "compatible" };`;
      const hybridCfg = `export default { publishAot: "compatible", aotProfile: "aot-compatible" };`;
      const strictCfg = `export default { publishAot: true, aotProfile: "strict" };`;
      expect(checkGovernanceRatchet({ baseConfigSource: compatCfg, currentConfigSource: hybridCfg }).ok).toBe(true);
      expect(checkGovernanceRatchet({ baseConfigSource: hybridCfg, currentConfigSource: strictCfg }).ok).toBe(true);
      const downgradeStrictToHybrid = checkGovernanceRatchet({ baseConfigSource: strictCfg, currentConfigSource: hybridCfg });
      expect(downgradeStrictToHybrid.ok).toBe(false);
      expect(downgradeStrictToHybrid.diagnostics.some((d) => d.errorCode === "SC4230")).toBe(true);
      const downgradeHybridToCompat = checkGovernanceRatchet({ baseConfigSource: hybridCfg, currentConfigSource: compatCfg });
      expect(downgradeHybridToCompat.ok).toBe(false);
      expect(downgradeHybridToCompat.diagnostics.some((d) => d.errorCode === "SC4230")).toBe(true);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }, 60_000);
});
