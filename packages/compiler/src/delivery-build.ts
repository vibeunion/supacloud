import { mkdir, mkdtemp, readFile, realpath, rename, rm } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import * as ts from "@supacloud/db/typescript";
import { checkProject } from "./compile";
import { resolveEffectiveAotGovernanceProfile } from "./config";
import { createDeliveryPlan } from "./delivery-plan";
import { parseDeliveryOptions, type DeliveryDiagnostic } from "./delivery-schema";
import { deliveryObjectDigest, parseDeliveryBuildManifest, parseDeliveryBuildResult, type DeliveryBuildResult, type DeliveryObject } from "./delivery-build-schema";
import { ExecutionManifestValidationError } from "./execution-manifest";
import { renderDeliveryTarget } from "./delivery-render";
import { bundleDeliveryTarget } from "./delivery-bundle";
import { renderDeliveryHttpEntry } from "./delivery-http";
import { renderDeliveryWorkerEntry } from "./delivery-worker";
import { renderDeliveryFunctionEntry, renderStandaloneFunctionEntry } from "./delivery-function";
import { prepareDeliveryMigrations } from "./delivery-migrations";
import { artifactInventory, canonical, digest, exists, inside, noLinks, publishPointer, readOwned, reserveOutput, sourceInventory, writeArtifact } from "./delivery-files";
import { scanGeneratedArtifacts } from "./type-safety";
import { normalizePgoOrderForSandboxEntry } from "./standalone-binary";
import type { CompileOptions } from "./types";

const producer = "@supacloud/compiler/delivery-build-v1" as const;

/** Build immutable factories or explicit process hosts; never activate remote services. */
export async function buildDeliveryProject(
  options: CompileOptions,
  delivery?: unknown,
): Promise<DeliveryBuildResult> {
  const bundledTargets: string[] = [];
  let resultDiagnostics: DeliveryDiagnostic[] = [];
  const failed = (diagnostics: DeliveryDiagnostic[]): DeliveryBuildResult => {
    resultDiagnostics = [...diagnostics];
    return { ok: false, manifest: null, diagnostics: resultDiagnostics, written: [], bundledTargets };
  };
  let phase = "configuration";
  let output: Awaited<ReturnType<typeof reserveOutput>> | undefined;
  const temporary: string[] = [];
  try {
    const settings = parseDeliveryOptions(delivery);
    const effectiveAotProfile = resolveEffectiveAotGovernanceProfile(options);
    const effectivePureAot = options.pureAot === true || effectiveAotProfile === "strict";
    const effectiveEmitAotTs =
      effectivePureAot
      || effectiveAotProfile === "compatible"
      || effectiveAotProfile === "balanced"
      || effectiveAotProfile === "aot-compatible";
    if (effectiveAotProfile !== undefined && options.hostTarget !== undefined && options.hostTarget !== "bun-native") {
      throw new Error(`AOT governance ("${options.aotProfile ?? `publishAot=${String(options.publishAot)}`}") enforces pure "bun-native" hostTarget.`);
    }
    if (typeof Bun === "undefined") throw new Error("Independent delivery builds require Bun.");
    const configPath = ts.findConfigFile(resolve(options.rootDir), ts.sys.fileExists);
    if (!configPath) throw new Error("Independent delivery builds require a project tsconfig.json.");
    const lexicalProject = dirname(configPath);
    const project = await realpath(lexicalProject);
    const sourceRoot = await realpath(options.rootDir);
    if (!inside(project, sourceRoot)) throw new Error("Application sources must be inside the project.");
    const requested = resolve(options.outDir, "delivery");
    if (!inside(lexicalProject, requested)) throw new Error("Output must be inside the application project.");
    const buildRoot = resolve(project, relative(lexicalProject, requested));
    const generatedRoot = resolve(project, relative(lexicalProject, options.outDir));
    if (inside(generatedRoot, sourceRoot)) throw new Error("Output must not contain the application source root.");
    const configInputs = new Map<string, string>();
    const parsedConfig = (await ts.getParsedCommandLineOfConfigFile(await realpath(configPath), {}, {
      ...ts.sys,
      readFile(path) {
        const contents = readFileSync(path, "utf8");
        configInputs.set(resolve(path), digest(contents));
        return contents;
      },
      onUnRecoverableConfigFileDiagnostic() { throw new Error("Invalid project TypeScript configuration."); },
    }));
    if (!parsedConfig || parsedConfig.errors.length > 0) throw new Error("Invalid project TypeScript configuration.");

    phase = "compiler-checks";
    const sources = await sourceInventory(sourceRoot, generatedRoot);
    const checked = await checkProject(options);
    const planned = createDeliveryPlan({ ...checked.graph, diagnostics: checked.diagnostics }, settings, options);
    if (!planned.ok) return failed(planned.diagnostics);
    if (options.graphql && checked.mismatches.some((mismatch) => mismatch.startsWith("graphql"))) {
      throw new Error("Refresh GraphQL artifacts with compile before building independent targets.");
    }
    const assets = settings.build?.assets ?? [];
    for (const asset of assets) {
      if (!planned.plan.targets.some((target) => target.name === asset.target)) {
        throw new Error("An asset refers to an unknown delivery target.");
      }
    }
    const assetOwners = assets.map((asset) => `${asset.target}/${asset.path}`);
    if (new Set(assetOwners).size !== assetOwners.length) throw new Error("Duplicate target asset path.");
    const pgoOrders = settings.build?.pgoOrders ?? [];
    for (const pgoOrder of pgoOrders) {
      if (!planned.plan.targets.some((target) => target.name === pgoOrder.target)) {
        throw new Error("A pgoOrder entry refers to an unknown delivery target.");
      }
    }
    const httpApplications = settings.build?.httpApplications ?? [];
    const workerApplications = settings.build?.workerApplications ?? [];
    const hosts = new Map<string, {
      path: string; hash: string; kind: "http" | "worker" | "function"; database: boolean;
    }>();
    for (const [kind, applications] of [["http", httpApplications], ["worker", workerApplications]] as const) {
      for (const app of applications) {
        if (hosts.has(app.target)) throw new Error("Duplicate delivery application host.");
        const target = planned.plan.targets.find((target) => target.name === app.target);
        if (!target || (kind === "worker" ? target.kind !== "jobs" : target.kind === "jobs")) {
          throw new Error("Delivery host kind does not match its target.");
        }
        const path = resolve(sourceRoot, app.source);
        if (inside(generatedRoot, path) || !/\.[cm]?ts$/.test(path)) throw new Error("Hosts require application TypeScript source.");
        hosts.set(app.target, {
          path, kind, database: app.database === true, hash: digest(await readOwned(sourceRoot, path)),
        });
      }
    }
    for (const target of planned.plan.targets) {
      if (target.kind !== "function" || target.modules.length === 0 || target.function === undefined) continue;
      if (hosts.has(target.name)) throw new Error("Duplicate delivery application host.");
      const path = resolve(sourceRoot, target.function.entrypoint);
      if (inside(generatedRoot, path) || !/\.[cm]?ts$/.test(path)) {
        throw new Error("Function hosts require application TypeScript source.");
      }
      hosts.set(target.name, { path, kind: "function", database: false, hash: digest(await readOwned(sourceRoot, path)) });
    }

    phase = "migration-inputs";
    const migrations = await prepareDeliveryMigrations(project, generatedRoot, settings.build?.migrations);

    phase = "output-ownership";
    output = await reserveOutput(project, buildRoot);
    const objectRoot = join(output.path, "objects");
    await noLinks(output.path, objectRoot);
    await mkdir(objectRoot, { recursive: true });
    const pointer = join(output.path, "delivery.manifest.json");
    const previous = await exists(pointer)
      ? parseDeliveryBuildManifest(JSON.parse(new TextDecoder().decode(await readOwned(output.path, pointer))))
      : undefined;
    const objects: DeliveryObject[] = [];
    const candidates: Array<{ path: string; object: DeliveryObject }> = [];
    const snapshots = new Map([...sources, ...configInputs]);
    for (const [path, hash] of migrations.inputs) {
      const previous = snapshots.get(path);
      if (previous !== undefined && previous !== hash) throw new Error("Migration changed during analysis.");
      snapshots.set(path, hash);
    }
    for (const host of hosts.values()) {
      const previous = snapshots.get(host.path);
      if (previous !== undefined && previous !== host.hash) throw new Error("Delivery host changed during analysis.");
      snapshots.set(host.path, host.hash);
    }

    // Configuration and dependency resolution inputs invalidate every affected build.
    // Bun resolves afresh on every invocation; there is no persisted "skip bundler" cache.
    const configuration: Record<string, string> = {};
    let directory = project;
    while (true) {
      for (const name of ["package.json", "bun.lock", "bun.lockb", "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bunfig.toml", "tsconfig.json"]) {
        const path = join(directory, name);
        if (await exists(path)) {
          const bytes = await readFile(path);
          const before = snapshots.get(path);
          if (before !== undefined && before !== digest(bytes)) throw new Error("Configuration changed during analysis; retry.");
          snapshots.set(path, digest(bytes));
          configuration[relative(project, path).split(sep).join("/")] = digest(bytes);
        }
      }
      const parent = dirname(directory);
      if (parent === directory) break;
      directory = parent;
    }
    const toolchain = {
      producer, bun: Bun.version, revision: Bun.revision,
      compiler: digest(canonical(Object.fromEntries(
        [...await sourceInventory(import.meta.dir, join(import.meta.dir, "node_modules"))]
          .map(([path, hash]) => [relative(import.meta.dir, path), hash]),
      ))),
    };

    for (const target of planned.plan.targets) {
      phase = `target:${target.name}`;
      const stage = await mkdtemp(join(objectRoot, ".build-"));
      temporary.push(stage);
      // Same depth as the immutable object directory; no random staging names enter source imports.
      const generatedDirectory = join(objectRoot, "0".repeat(64), "generated");
      const host = hosts.get(target.name);
      const standaloneFunction = target.kind === "function" && target.modules.length === 0;
      const rendered = standaloneFunction ? undefined : renderDeliveryTarget(checked.graph, target, {
        ...options, rootDir: sourceRoot, outDir: generatedDirectory,
      });
      let entryKind: DeliveryObject["entryKind"];
      let applicationCode: string;
      let generated: Record<string, string>;
      if (standaloneFunction) {
        if (target.function === undefined) throw new Error("Function target requires an entrypoint descriptor.");
        const entrypointPath = resolve(sourceRoot, target.function.entrypoint);
        if (inside(generatedRoot, entrypointPath) || !/\.[cm]?ts$/.test(entrypointPath)) {
          throw new Error("Standalone Function entrypoints require application TypeScript source.");
        }
        entryKind = "bun-function-application";
        applicationCode = renderStandaloneFunctionEntry(generatedDirectory, entrypointPath);
        generated = { "function.ts": applicationCode };
      } else {
        if (target.kind === "function" && host?.kind !== "function") {
          throw new Error("Module-backed Function targets require an entrypoint host.");
        }
        entryKind = target.kind === "function" ? "bun-function-application"
          : host?.kind === "http" ? "bun-http-application"
            : host?.kind === "worker" ? "bun-worker-application" : "compiled-module-factory";
        applicationCode = rendered!.applicationCode
          + (host?.kind === "http" ? renderDeliveryHttpEntry(generatedDirectory, host.path, host.database)
            : host?.kind === "worker" ? renderDeliveryWorkerEntry(generatedDirectory, host.path, host.database)
              : host?.kind === "function" ? renderDeliveryFunctionEntry(generatedDirectory, host.path, target.function?.databaseSecret) : "");
        generated = {
          "application.ts": applicationCode,
          ...(rendered!.validatorsCode === undefined ? {} : { "validators.ts": rendered!.validatorsCode }),
          ...(rendered!.clientCode === undefined ? {} : { "client.ts": rendered!.clientCode }),
          ...(rendered!.permissionsCode === undefined ? {} : { "permissions.ts": rendered!.permissionsCode }),
          ...(rendered!.permissionsManifestJson === undefined ? {} : { "permissions.manifest.json": rendered!.permissionsManifestJson }),
        };
      }
      const unsafe = (await scanGeneratedArtifacts(generated, true));
      if (unsafe.some((item) => item.severity === "error")) return failed(unsafe);
      for (const [name, contents] of Object.entries(generated)) await writeArtifact(stage, `generated/${name}`, contents);

      {
        // Widen only the emit-path boundary to include compiler-owned source.
        // All application strictness and project-reference settings are preserved.
        await using program = await ts.createProgram( [...parsedConfig.fileNames.filter((path) => !inside(generatedRoot, path)),
            ...Object.keys(generated).map((name) => join(stage, "generated", name))],
          { ...parsedConfig.options, rootDir: project }, {
          ...(parsedConfig.projectReferences ? { projectReferences: parsedConfig.projectReferences } : {}),
        });
        const diagnostics = (await ts.getPreEmitDiagnostics(program));
        if (diagnostics.some((item) => item.category === ts.DiagnosticCategory.Error)) {
          return failed(diagnostics.filter((item) => item.category === ts.DiagnosticCategory.Error).map((item) => ({
            severity: "error", code: "delivery-generated-type-error",
            message: ts.flattenDiagnosticMessageText(item.messageText, "\n"),
            ...(item.file ? { file: item.file.fileName } : {}),
          })));
        }
      }

      phase = `target:${target.name}:bundle`;
      const bundled = await bundleDeliveryTarget(
        target.name,
        applicationCode,
        project,
        generatedDirectory,
        settings,
        effectivePureAot || effectiveEmitAotTs
          ? {
              ...(effectivePureAot ? { pureAot: true } : {}),
              ...(effectiveEmitAotTs ? { emitAotTsEntrypoint: true } : {}),
            }
          : undefined,
      );
      phase = `target:${target.name}:host-resolution`;
      if (host && bundled.inputs.get(host.path) !== host.hash) {
        throw new Error("Delivery host resolution did not match its declared source.");
      }
      bundledTargets.push(target.name);
      phase = `target:${target.name}:inventory`;
      for (const [path, hash] of bundled.inputs) {
        const previousHash = snapshots.get(path);
        if (previousHash !== undefined && previousHash !== hash) throw new Error("Shared source changed between target builds; retry.");
        snapshots.set(path, hash);
      }
      for (const [path, bytes] of bundled.files) await writeArtifact(stage, path, bytes);
      await writeArtifact(stage, "bundle/package.json", canonical({ type: "module", private: true }));
      if (target.kind === "function" && target.function !== undefined) {
        await writeArtifact(stage, "bundle/function.json", canonical(target.function));
      }
      if (rendered !== undefined) {
        await writeArtifact(stage, "bundle/app.manifest.json", rendered.manifestJson);
        await writeArtifact(stage, "bundle/execution-context.json", rendered.executionSnapshot);
        await writeArtifact(stage, "bundle/application-development.json", rendered.applicationDevelopment);
      }
      const effectiveHostTarget = options.hostTarget ?? "bun-native";
      const aotFallbackCount = rendered?.aotFallbackCount ?? 0;
      await writeArtifact(stage, "bundle/aot.json", canonical({
        schemaVersion: 1,
        hostTarget: effectiveHostTarget,
        aotProfile: effectiveAotProfile ?? null,
        pureAot: effectivePureAot,
        pureAotCompatible: aotFallbackCount === 0 && effectiveHostTarget === "bun-native",
        aotFallbackCount,
        hasAotTsEntrypoint: bundled.files.has("bundle/index.aot.ts"),
      }));
      for (const [path, bytes] of migrations.files) await writeArtifact(stage, path, bytes);
      await writeArtifact(stage, "bundle/target.json", canonical({
        target, entryKind, deploymentReady: false,
      }));
      const assetInputs: Record<string, string> = {};
      for (const asset of assets.filter((asset) => asset.target === target.name)) {
        const path = resolve(sourceRoot, asset.source);
        const bytes = await readOwned(sourceRoot, path);
        const hash = digest(bytes);
        const previousHash = snapshots.get(path);
        if (previousHash !== undefined && previousHash !== hash) throw new Error("Asset changed during build; retry.");
        snapshots.set(path, hash);
        assetInputs[asset.source] = hash;
        await writeArtifact(stage, `bundle/assets/${asset.path}`, bytes);
      }
      const pgoOrderSpec = pgoOrders.find((item) => item.target === target.name);
      const pgoOrderInputs: Record<string, string> = {};
      if (pgoOrderSpec?.aotOrderSource) {
        const path = resolve(sourceRoot, pgoOrderSpec.aotOrderSource);
        const bytes = await readOwned(sourceRoot, path);
        const hash = digest(bytes);
        const previousHash = snapshots.get(path);
        if (previousHash !== undefined && previousHash !== hash) throw new Error("PGO order changed during build; retry.");
        snapshots.set(path, hash);
        pgoOrderInputs["aotOrderSource"] = hash;
        const normalized = normalizePgoOrderForSandboxEntry(
          new TextDecoder("utf-8", { fatal: true }).decode(bytes),
          "index.aot.ts",
        );
        await writeArtifact(stage, "bundle/pgo.aot.order", normalized);
      }
      if (pgoOrderSpec?.bytecodeOrderSource) {
        const path = resolve(sourceRoot, pgoOrderSpec.bytecodeOrderSource);
        const bytes = await readOwned(sourceRoot, path);
        const hash = digest(bytes);
        const previousHash = snapshots.get(path);
        if (previousHash !== undefined && previousHash !== hash) throw new Error("PGO order changed during build; retry.");
        snapshots.set(path, hash);
        pgoOrderInputs["bytecodeOrderSource"] = hash;
        const normalized = normalizePgoOrderForSandboxEntry(
          new TextDecoder("utf-8", { fatal: true }).decode(bytes),
          "index.js",
        );
        await writeArtifact(stage, "bundle/pgo.bytecode.order", normalized);
      }
      const inputDigest = digest(canonical({
        target, generated, toolchain, configuration,
        build: { minify: settings.build?.minify ?? true,
          ...(effectivePureAot ? { pureAot: true } : {}),
          environmentContract: settings.build?.environmentContract,
          migrations: settings.build?.migrations,
          httpApplication: httpApplications.find((app) => app.target === target.name),
          workerApplication: workerApplications.find((app) => app.target === target.name),
          assets: assets.filter((asset) => asset.target === target.name) },
        inputs: Object.fromEntries([...bundled.inputs].map(([path, hash]) =>
          [relative(project, path).split(sep).join("/"), hash])),
        assets: assetInputs,
        ...(Object.keys(pgoOrderInputs).length > 0 ? { pgoOrder: pgoOrderInputs } : {}),
        ...(migrations.entries.length ? { migrations: migrations.entries } : {}),
      }));
      const files = await artifactInventory(stage);
      const object: DeliveryObject = {
        name: target.name, inputDigest,
        objectId: deliveryObjectDigest({ inputDigest, files, entryKind }),
        entrypoint: "bundle/index.js", entryKind,
        runtimeImports: bundled.runtimeImports, files,
      };
      objects.push(object);
      candidates.push({ path: stage, object });
    }

    phase = "source-consistency";
    if (canonical(Object.fromEntries(sources)) !== canonical(Object.fromEntries(
      await sourceInventory(sourceRoot, generatedRoot),
    ))) throw new Error("Application sources changed during analysis; retry.");
    for (const [path, hash] of snapshots) {
      if (digest(await readFile(path)) !== hash) throw new Error("Build inputs changed before publication; retry.");
    }
    const manifest = parseDeliveryBuildManifest({
      schemaVersion: 1, producer, deploymentReady: false, plan: planned.plan, objects,
      routes: planned.plan.targets.flatMap((target) => target.routes.map((route) =>
        ({
          method: route.method,
          path: route.path,
          target: target.name,
          ...(route.idempotency === undefined ? {} : { idempotency: route.idempotency }),
        }))),
      jobs: planned.plan.targets.flatMap((target) => target.jobs.map((job) => ({ name: job.name, target: target.name }))),
    });
    phase = "artifact-integrity";
    for (const candidate of candidates) {
      const destination = join(objectRoot, candidate.object.objectId);
      await noLinks(output.path, destination);
      if (await exists(destination) && canonical(await artifactInventory(destination)) !== canonical(candidate.object.files)) {
        throw new Error("An immutable artifact was modified. Refusing to overwrite it.");
      }
    }
    const written: string[] = [];
    for (const candidate of candidates) {
      const destination = join(objectRoot, candidate.object.objectId);
      if (!await exists(destination)) {
        await rename(candidate.path, destination);
        written.push(...candidate.object.files.map((file) => join(destination, file.path)));
      }
    }
    // Only this pointer defines the active local build. Earlier immutable objects
    // remain available for rollback; failure never switches this pointer.
    phase = "manifest-publication";
    if (await publishPointer(output.path, canonical(manifest) + "\n")) written.push(pointer);
    const unchangedTargets = objects.filter((object) =>
      previous?.objects.some((old) => old.name === object.name && old.objectId === object.objectId)).map((object) => object.name);
    resultDiagnostics = [...planned.diagnostics];
    return parseDeliveryBuildResult({
      ok: true, manifest, diagnostics: resultDiagnostics, written, bundledTargets,
      unchangedTargets,
      changedTargets: objects.filter((object) => !unchangedTargets.includes(object.name)).map((object) => object.name),
      removedTargets: previous?.objects.filter((old) => !objects.some((object) => object.name === old.name)).map((old) => old.name) ?? [],
    });
  } catch (error) {
    if (error instanceof ExecutionManifestValidationError) return failed(error.diagnostics);
    // Build errors can contain source snippets or values. Return the phase, not rejected data.
    return failed([{
      severity: "error", code: "delivery-build-failed",
      message: `Independent delivery build failed during ${phase}.`,
      suggestion: phase === "configuration" ? "Use Bun, a project tsconfig, valid delivery options and a project-local output directory."
        : phase === "output-ownership" ? "Use an empty output namespace or this project's owned directory; resolve locks and symlinks explicitly."
        : "Check compiler/type diagnostics, static imports, declared asset paths and artifact integrity; retry only after resolving the failure.",
    }]);
  } finally {
    const cleaned = await Promise.allSettled(temporary.map((path) => rm(path, { recursive: true, force: true })));
    try { await output?.release(); } catch {
      resultDiagnostics.push({ severity: "warn", code: "delivery-cleanup-failed", message: "Output lock cleanup failed; inspect the owned build directory before retrying." });
    }
    if (cleaned.some((result) => result.status === "rejected")) {
      resultDiagnostics.push({ severity: "warn", code: "delivery-cleanup-failed", message: "Some inactive staging directories could not be removed." });
    }
  }
}
