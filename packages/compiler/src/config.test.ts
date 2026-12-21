import { describe, expect, test } from "bun:test";
import {
  compileOptionsFromConfig,
  defineSupacloudConfig,
  resolveSupacloudConfig,
} from "./config";

describe("SupaCloud default configuration", () => {
  test("provides a strict zero-config project baseline", () => {
    expect(defineSupacloudConfig()).toMatchObject({
      hostTarget: "bun-native",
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

  test("passes explicit permission syntax governance through the standard configuration", () => {
    expect(compileOptionsFromConfig({ permissions: { syntax: "dot" } }, "/workspace")).toMatchObject({
      permissions: { syntax: "dot" },
    });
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
        scanProductionSource: true,
        noAnyInGenerated: true,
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
    expect(options.hostTarget).toBe("bun-native");
    expect(options.include).toEqual(["**/*.module.ts", "**/*.ts"]);
    expect(options.moduleBoundaries).toHaveLength(2);
    expect(options.databaseGovernance?.schemas).toEqual(["public"]);
  });

  test("resolves warnOnAotFallback, requireStaticAot, and explicit elysia compatibility hostTarget", () => {
    const resolved = resolveSupacloudConfig({
      hostTarget: "elysia",
      warnOnAotFallback: true,
      requireStaticAot: true,
    }, "/workspace");
    expect(resolved.hostTarget).toBe("elysia");
    expect(resolved.warnOnAotFallback).toBe(true);
    expect(resolved.requireStaticAot).toBe(true);
    expect(() => defineSupacloudConfig({ warnOnAotFallback: "yes" as unknown as boolean })).toThrow("warnOnAotFallback must be a boolean.");
    expect(() => defineSupacloudConfig({ requireStaticAot: 1 as unknown as boolean })).toThrow("requireStaticAot must be a boolean.");
  });
});
