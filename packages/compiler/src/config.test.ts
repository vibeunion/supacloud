import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compileProject } from "./compile";
import {
  AOT_GOVERNANCE_PROFILES,
  compileOptionsFromConfig,
  defineSupacloudConfig,
  resolveAotGovernanceProfile,
  resolveEffectiveAotGovernanceProfile,
  resolveSupacloudConfig,
} from "./config";
import { bundleDeliveryTargetInProcess } from "./delivery-bundle";
import { GOOD_PROJECT_FILES } from "./fixtures/good-project";
import { writeFixtureProject } from "./fixtures/helpers";

describe("SupaCloud default configuration", () => {
  test("provides a strict zero-config project baseline", () => {
    expect(defineSupacloudConfig()).toMatchObject({
      root: "src",
      outDir: "generated",
      strict: true,
      requireRouteContracts: true,
      requireRoutePermissions: false,
      generateClient: true,
      generatePermissions: true,
      treeShakeUnusedProviders: true,
      disallowControllerDirectDb: true,
      detectOrphanModules: true,
      moduleBoundaryPreset: "modular-monolith",
      graphql: false,
      effect: {
        requireRouteEffects: true,
        requireErrorMappings: true,
        requireDependencies: true,
        requireTaggedErrorTypes: true,
        requireExactDependencyTypes: true,
        requireTimeoutForDependencies: true,
        forbidDirectRuntimeExecution: true,
        forbidDirectThrows: true,
        requireRetryPolicy: true,
        defaultRetry: "none",
      },
    });
  });

  test("existing projects remain optional while configured query contracts are preserved", () => {
    expect(compileOptionsFromConfig({}, "/workspace").graphql).toBeUndefined();
    expect(compileOptionsFromConfig({
      graphql: { schema: "graphql/schema.graphql" },
    }, "/workspace").graphql).toEqual({
      schema: "/workspace/graphql/schema.graphql",
    });
    expect(compileOptionsFromConfig({ graphql: false }, "/workspace").graphql).toBeUndefined();
  });

  test("allows explicit values to override safe defaults", () => {
    expect(resolveSupacloudConfig({
      root: "app",
      outDir: "dist/app",
      strict: false,
      generateClient: false,
      moduleBoundaryPreset: "clean-architecture",
    }, "/workspace")).toMatchObject({
      rootDir: "/workspace/app",
      outDir: "/workspace/dist/app",
      strict: false,
      generateClient: false,
      generatePermissions: true,
      moduleBoundaryPreset: "clean-architecture",
    });
  });

  test("rejects retired permission syntax override because dot syntax is unconditional", () => {
    expect(() => defineSupacloudConfig({ permissions: { syntax: "dot" } } as never)).toThrow();
    expect(compileOptionsFromConfig({}, "/workspace")).not.toHaveProperty("permissions");
  });

  test("passes opt-in route permission enforcement through the standard configuration", () => {
    expect(compileOptionsFromConfig({ requireRoutePermissions: true }, "/workspace")).toMatchObject({
      requireRoutePermissions: true,
    });
    expect(compileOptionsFromConfig({}, "/workspace")).toMatchObject({
      requireRoutePermissions: false,
    });
  });

  test("passes command execution capabilities to compiler validation", () => {
    const config = defineSupacloudConfig({
      commandCapabilities: {
        permission: true,
        audit: false,
        idempotency: false,
        transaction: "rpc-only",
      },
    });

    expect(compileOptionsFromConfig(config, "/workspace/app").commandCapabilities).toEqual({
      permission: true,
      audit: false,
      idempotency: false,
      transaction: "rpc-only",
    });
  });
  test("passes customer boundary and type safety rules through the standard configuration", () => {
    const config = defineSupacloudConfig({
      moduleBoundaries: [{
        sourceTag: "type:feature",
        bannedDependenciesWithTags: ["type:feature"],
      }],
      typeSafety: {
        exclude: ["legacy/**"],
        allowAlternativeLibraries: ["graphql-request"],
      },
      allowRouteCommandBindings: false,
      disallowControllerDirectDb: true,
      detectOrphanModules: true,
    });
    const resolved = compileOptionsFromConfig(config, "/workspace");
    expect(resolved.moduleBoundaries).toEqual(config.moduleBoundaries);
    expect(resolved.typeSafety).toEqual(config.typeSafety);
    expect(resolved.allowRouteCommandBindings).toBe(false);
    expect(resolved.disallowControllerDirectDb).toBe(true);
    expect(resolved.detectOrphanModules).toBe(true);
    expect(compileOptionsFromConfig({}, "/workspace")).not.toHaveProperty("moduleBoundaries");
    expect(compileOptionsFromConfig({}, "/workspace")).not.toHaveProperty("typeSafety");
    expect(compileOptionsFromConfig({}, "/workspace")).toMatchObject({
      requireRouteContracts: true,
      disallowControllerDirectDb: true,
      detectOrphanModules: true,
    });
    expect(compileOptionsFromConfig({ moduleBoundaries: [] }, "/workspace").moduleBoundaries).toEqual([]);
    expect(compileOptionsFromConfig({
      disallowControllerDirectDb: false, detectOrphanModules: false,
      requireRouteContracts: false,
    }, "/workspace")).toMatchObject({
      requireRouteContracts: false, disallowControllerDirectDb: false, detectOrphanModules: false,
    });
  });

  test("passes Effect governance through the standard configuration", () => {
    expect(compileOptionsFromConfig({
      effect: {
        requireRouteEffects: true,
        requireErrorMappings: true,
        requireDependencies: true,
        requireTaggedErrorTypes: true,
        requireExactDependencyTypes: true,
        requireTimeoutForDependencies: true,
        forbidDirectRuntimeExecution: true,
        forbidDirectThrows: true,
        requireRetryPolicy: true,
        defaultRetry: "none",
      },
    }, "/workspace/app").effect).toEqual({
      requireRouteEffects: true,
      requireErrorMappings: true,
      requireDependencies: true,
      requireTaggedErrorTypes: true,
      requireExactDependencyTypes: true,
      requireTimeoutForDependencies: true,
      forbidDirectRuntimeExecution: true,
      forbidDirectThrows: true,
      requireRetryPolicy: true,
      defaultRetry: "none",
    });
  });

  test("keeps Effect governance enabled when only part of the policy is overridden", () => {
    expect(compileOptionsFromConfig({
      effect: { requireRouteEffects: false },
    }, "/workspace/app").effect).toEqual({
      requireRouteEffects: false,
      requireErrorMappings: true,
      requireDependencies: true,
      requireTaggedErrorTypes: true,
      requireExactDependencyTypes: true,
      requireTimeoutForDependencies: true,
      forbidDirectRuntimeExecution: true,
      forbidDirectThrows: true,
      requireRetryPolicy: true,
      defaultRetry: "none",
    });
  });

  test("rejects explicit as a project-level default retry policy", () => {
    expect(() => defineSupacloudConfig({
      effect: { defaultRetry: "explicit" as never },
    })).toThrow("effect.defaultRetry must be \"none\"");
  });

  test("accepts deeply readonly `as const` configurations without unsafe casts", () => {
    const constConfig = {
      root: "app",
      outDir: "app/generated",
      include: ["**/*.module.ts", "**/*.ts"],
      moduleBoundaries: [
        { sourceTag: "type:feature", bannedDependenciesWithTags: ["type:feature"] },
        { sourceTag: "type:root", onlyDependOnLibsWithTags: ["type:feature"] },
      ],
      typeSafety: {
        exclude: ["**/*.generated.ts"],
        allowAlternativeLibraries: ["custom-stream"],
      },
      databaseGovernance: {
        mode: "check",
        schemas: ["public"],
      },
      openApi: {
        title: "Example API",
        servers: [{ url: "https://api.example.test" }],
      },
      graphql: {
        schema: "graphql/schema.graphql",
        documents: ["**/*.graphql"],
      },
    } as const;

    const options = compileOptionsFromConfig(constConfig, "/workspace");
    expect("hostTarget" in options).toBe(false);
    expect(options.include).toEqual(["**/*.module.ts", "**/*.ts"]);
    expect(options.moduleBoundaries).toHaveLength(2);
    expect(options.databaseGovernance?.schemas).toEqual(["public"]);
  });

  test("resolves warnOnAotFallback, requireStaticAot, and rejects retired hostTarget option", () => {
    const resolved = resolveSupacloudConfig({
      warnOnAotFallback: true,
      requireStaticAot: true,
    }, "/workspace");
    expect("hostTarget" in resolved).toBe(false);
    expect(resolved.warnOnAotFallback).toBe(true);
    expect(resolved.requireStaticAot).toBe(true);
    expect(() => defineSupacloudConfig({ hostTarget: "elysia" } as never)).toThrow(/hostTarget has been retired/);
    expect(() => defineSupacloudConfig({ hostTarget: "bun-native" } as never)).toThrow(/hostTarget has been retired/);
    expect(() => defineSupacloudConfig({ warnOnAotFallback: "yes" as unknown as boolean })).toThrow("warnOnAotFallback must be a boolean.");
    expect(() => defineSupacloudConfig({ requireStaticAot: 1 as unknown as boolean })).toThrow("requireStaticAot must be a boolean.");
  });

  test("enforces pure bun-native three-tier AOT governance (publishAot toggle, compatible/aot-compatible/strict) and rejects retired balanced alias or hostTarget", () => {
    expect(resolveAotGovernanceProfile("compatible")).toEqual(AOT_GOVERNANCE_PROFILES.compatible);
    expect(resolveAotGovernanceProfile("aot-compatible")).toEqual(AOT_GOVERNANCE_PROFILES["aot-compatible"]);
    expect(resolveAotGovernanceProfile("strict")).toEqual(AOT_GOVERNANCE_PROFILES.strict);
    expect(resolveEffectiveAotGovernanceProfile({ publishAot: false })).toBe("compatible");
    expect(resolveEffectiveAotGovernanceProfile({ publishAot: "compatible" })).toBe("aot-compatible");
    expect(resolveEffectiveAotGovernanceProfile({ publishAot: true })).toBe("strict");
    expect(resolveEffectiveAotGovernanceProfile({})).toBeUndefined();

    const compat = resolveSupacloudConfig({ publishAot: false }, "/workspace");
    expect(compat).toMatchObject({
      publishAot: false,
      warnOnAotFallback: true,
      requireStaticAot: false,
      omitRuntimeSchemas: true,
      pureAot: false,
    });

    const hybridCompat = resolveSupacloudConfig({ publishAot: "compatible" }, "/workspace");
    expect(hybridCompat).toMatchObject({
      publishAot: "compatible",
      warnOnAotFallback: true,
      requireStaticAot: false,
      omitRuntimeSchemas: true,
      pureAot: false,
      generateRouteValidators: true,
      generateRouteDecoders: true,
      generateResponseSerializers: true,
    });

    const strict = resolveSupacloudConfig({ publishAot: true }, "/workspace");
    expect(strict).toMatchObject({
      publishAot: true,
      warnOnAotFallback: true,
      requireStaticAot: true,
      omitRuntimeSchemas: true,
      pureAot: true,
      generateRouteValidators: true,
      generateRouteDecoders: true,
      generateResponseSerializers: true,
    });

    expect(() => defineSupacloudConfig({ aotProfile: "legacy" as never })).toThrow(/Unsupported aotProfile/);
    expect(() => defineSupacloudConfig({ aotProfile: "balanced" as never })).toThrow(/Unsupported aotProfile/);
    expect(() => resolveAotGovernanceProfile("balanced" as never)).toThrow(/Unsupported aotProfile/);
    expect(() => defineSupacloudConfig({ publishAot: "yes" as unknown as boolean })).toThrow("publishAot must be a boolean.");
    expect(() => defineSupacloudConfig({ publishAot: true, aotProfile: "compatible" })).toThrow(/conflicts with aotProfile/);
    expect(() => defineSupacloudConfig({ publishAot: "compatible", aotProfile: "compatible" })).toThrow(/conflicts with aotProfile/);
    expect(() => defineSupacloudConfig({ publishAot: false, aotProfile: "strict" })).toThrow(/conflicts with aotProfile/);
    expect(() => defineSupacloudConfig({ publishAot: false, hostTarget: "elysia" } as never)).toThrow(/hostTarget has been retired/);
    expect(() => defineSupacloudConfig({ publishAot: true, hostTarget: "bun-native" } as never)).toThrow(/hostTarget has been retired/);
    expect(() => defineSupacloudConfig({ aotProfile: "compatible", hostTarget: "bun-native" } as never)).toThrow(/hostTarget has been retired/);
    expect(() => defineSupacloudConfig({ aotProfile: "strict", hostTarget: "elysia" } as never)).toThrow(/hostTarget has been retired/);
    expect(() => defineSupacloudConfig({ pureAot: true, hostTarget: "bun-native" } as never)).toThrow(/hostTarget has been retired/);
    expect(() => defineSupacloudConfig({
      publishAot: false,
      delivery: { version: 1, build: { legacyAllowRuntimeEval: true } } as never,
    })).toThrow();
    expect(() => defineSupacloudConfig({ publishAot: true, requireStaticAot: false })).toThrow(/forbids weakening static AOT invariant/);
    expect(() => defineSupacloudConfig({ aotProfile: "strict", requireStaticAot: false })).toThrow(/forbids weakening static AOT invariant/);
    expect(() => defineSupacloudConfig({ aotProfile: "strict", omitRuntimeSchemas: false })).toThrow(/forbids weakening static AOT invariant/);
    expect(() => defineSupacloudConfig({ publishAot: true, pureAot: false })).toThrow(/forbids disabling "pureAot: false"/);
  });

  test("publishAot: false warns per-route fallback without blocking compilation while publishAot: true rejects fallback and Stage-1 pureAot tree-shakes dead fallback branches", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "supacloud-aot-profile-"));
    const outDir = join(rootDir, "generated");
    try {
      const dynamicContracts = GOOD_PROJECT_FILES["src/features/case/contracts.ts"]!.replace(
        'export const CreateCaseBody = {\n  type: "object",\n  properties: { title: { type: "string" } },\n} as const;',
        'const makeDynamicSchema = () => ({ type: "object", properties: { title: { type: "string" } } } as const);\nexport const CreateCaseBody = makeDynamicSchema();',
      );
      await writeFixtureProject(rootDir, {
        ...GOOD_PROJECT_FILES,
        "src/features/case/contracts.ts": dynamicContracts,
      });

      const compatibleResult = await compileProject({
        rootDir,
        outDir,
        strict: true,
        publishAot: false,
        generateClient: false,
        generateOpenApi: false,
        generatePermissions: false,
      });
      const compatibleFallbacks = compatibleResult.diagnostics.filter((d) => d.code === "aot-schema-fallback");
      expect(compatibleFallbacks.length).toBeGreaterThan(0);
      expect(compatibleFallbacks.every((d) => d.severity === "warn")).toBe(true);
      expect(compatibleFallbacks.every((d) => !(d.suggestion ?? "").includes("elysia"))).toBe(true);
      expect(compatibleResult.diagnostics.filter((d) => d.severity === "error")).toHaveLength(0);

      const strictResult = await compileProject({
        rootDir,
        outDir,
        strict: true,
        publishAot: true,
        generateClient: false,
        generateOpenApi: false,
        generatePermissions: false,
      });
      const strictFallbacks = strictResult.diagnostics.filter((d) => d.code === "aot-schema-fallback");
      expect(strictFallbacks.length).toBeGreaterThan(0);
      expect(strictFallbacks.every((d) => d.severity === "error")).toBe(true);
      expect(strictResult.written).toEqual([]);

      // Verify Stage-1 pureAot defines __SUPACLOUD_PURE_AOT__=true and tree-shakes fallback code
      const stage1EntrySource = [
        "declare const __SUPACLOUD_PURE_AOT__: boolean | undefined;",
        "const IS_PURE = typeof __SUPACLOUD_PURE_AOT__ !== 'undefined' && __SUPACLOUD_PURE_AOT__ === true;",
        'export const runtimePath = IS_PURE ? "pure-aot-fastpath" : "LEGACY_RUNTIME_FALLBACK_BRANCH";',
      ].join("\n");
      await writeFile(join(rootDir, "package.json"), '{"name":"pure-stage1-test","type":"module"}\n', "utf8");
      const bundledPure = await bundleDeliveryTargetInProcess(
        "api",
        stage1EntrySource,
        rootDir,
        outDir,
        { version: 1 },
        { pureAot: true },
      );
      const indexJs = new TextDecoder().decode(bundledPure.files.get("bundle/index.js")!);
      expect(indexJs).toContain("pure-aot-fastpath");
      expect(indexJs).not.toContain("LEGACY_RUNTIME_FALLBACK_BRANCH");
    } finally {
      await rm(rootDir, { recursive: true, force: true });
    }
  }, 30_000);

  test("rejects compatible+pureAot without requireStaticAot", async () => {
    expect(() =>
      defineSupacloudConfig({ aotProfile: "compatible", pureAot: true }),
    ).toThrow(/requireStaticAot/);
    expect(() =>
      defineSupacloudConfig({ aotProfile: "compatible", pureAot: true, requireStaticAot: true }),
    ).not.toThrow();
    const dir = await mkdtemp(join(tmpdir(), "supacloud-pure-aot-validate-"));
    try {
      await expect(
        compileProject({
          rootDir: dir,
          outDir: join(dir, "gen"),
          aotProfile: "compatible",
          pureAot: true,
        }),
      ).rejects.toThrow(/requireStaticAot/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
