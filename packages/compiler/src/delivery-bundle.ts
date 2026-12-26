import { isBuiltin } from "node:module";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import * as ts from "@supacloud/db/typescript";
import { digest, exists, inside } from "./delivery-files";
import { staticDeliveryImports } from "./delivery-imports";
import { parseDeliveryBundleResponse, type DeliveryBundleRequest } from "./delivery-bundle-protocol";
import type { DeliveryOptions } from "./delivery-schema";
import {
  createAotDtsJsOptionalParamsPlugin,
  createAotPackageDedupePlugin,
  synthesizeSelfContainedAotTsTypeStubs,
} from "./aot-dts-helpers";
import {
  assertPortableBundle,
  verifySelfContainedZeroEvalBundle,
  ZeroEvalBundleVerificationError,
} from "./zero-eval-bundle";
import { applyKnownZeroEvalBundledOutputShims } from "./zero-eval-package-shims";
import {
  AOT_ESM_FIRST_CONDITIONS,
  AOT_SHIM_NAMESPACE,
  AOT_WEBCRYPTO_NAMESPACE,
  createAotCompatBundlerPlugin,
} from "./aot-compat-registry";

const AOT_DTS_REFLECT_PRELUDE = `declare global {
  namespace Reflect {
    function decorate(decorators: readonly ((...args: never[]) => unknown)[], target: object, key?: PropertyKey, desc?: PropertyDescriptor | null): unknown;
    function metadata(metadataKey: unknown, metadataValue: unknown): (...args: never[]) => unknown;
  }
}
`;

const KNOWN_METADATA_ONLY_CLASS_DECORATORS = new Set([
  "Module",
  "Controller",
  "Injectable",
  "Command",
  "Job",
  "Schedule",
  "InfraResource",
  "UseGuards",
  "RequirePermission",
  "Pipe",
  "Data",
  "Title",
  "CanDeactivate",
  "Resolve",
]);

function decoratorRootName(dec: ts.Decorator): string | undefined {
  let expr: ts.Expression = dec.expression;
  while (ts.isCallExpression(expr)) {
    expr = expr.expression;
  }
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr)) return expr.name.text;
  return undefined;
}

async function resolveCanonicalWithMissingTail(targetPath: string): Promise<string> {
  const absolute = resolve(targetPath);
  const tail: string[] = [];
  let probe = absolute;
  while (!(await exists(probe))) {
    const parent = dirname(probe);
    if (parent === probe) return absolute;
    tail.unshift(basename(probe));
    probe = parent;
  }
  const canonicalBase = await realpath(probe);
  return tail.length === 0 ? canonicalBase : join(canonicalBase, ...tail);
}

async function rewriteClassDecoratorsForAotDts(path: string, text: string): Promise<string> {
  if (!text.includes("@")) return text;
  const sf = await ts.createSourceFile(path, text);
  const edits: Array<{ start: number; end: number; replacement: string }> = [];
  function visit(node: ts.Node): void {
    if (ts.isClassDeclaration(node) && node.name) {
      const className = node.name.text;
      const classDecs: ts.Decorator[] = [];
      for (const mod of node.modifiers ?? []) {
        if (mod.kind === ts.SyntaxKind.Decorator) {
          classDecs.push(mod as ts.Decorator);
        }
      }
      const ctorParamDecs: Array<{ readonly paramIndex: number; readonly dec: ts.Decorator }> = [];
      for (const member of node.members) {
        if (member.kind === ts.SyntaxKind.Constructor) {
          const ctor = member as ts.ConstructorDeclaration;
          if (!ctor.body) continue;
          ctor.parameters.forEach((param, paramIndex) => {
            for (const mod of param.modifiers ?? []) {
              if (mod.kind === ts.SyntaxKind.Decorator) {
                ctorParamDecs.push({ paramIndex, dec: mod as ts.Decorator });
              }
            }
          });
        }
      }

      // Preserve custom class decorators that may return a replacement constructor.
      const onlyKnownClassDecorators = classDecs.every((dec) => {
        const name = decoratorRootName(dec);
        return name !== undefined && KNOWN_METADATA_ONLY_CLASS_DECORATORS.has(name);
      });
      if (onlyKnownClassDecorators && (classDecs.length > 0 || ctorParamDecs.length > 0)) {
        for (const dec of classDecs) {
          edits.push({ start: dec.getStart(sf), end: dec.end, replacement: "" });
        }
        for (const { dec } of ctorParamDecs) {
          edits.push({ start: dec.getStart(sf), end: dec.end, replacement: "" });
        }
        // Preserve exact TypeScript experimentalDecorators evaluation & application order
        // (class decorators + constructor parameter decorators evaluate top-to-bottom,
        // then apply bottom-to-top onto ClassName) without emitting `ClassName = ...` (TS2629).
        const wrappedExprs = [
          ...classDecs.map(
            (dec) => `((${dec.expression.getText(sf)}) as (target: typeof ${className}) => unknown)`,
          ),
          ...ctorParamDecs.map(
            ({ paramIndex, dec }) =>
              `((target: typeof ${className}) => ((${dec.expression.getText(sf)}) as (t: typeof ${className}, k: undefined, i: number) => unknown)(target, undefined, ${String(paramIndex)}))`,
          ),
        ];
        const applyStmt = wrappedExprs.length === 1
          ? `\n;${wrappedExprs[0]}(${className});`
          : `\n;{ const __decs = [${wrappedExprs.join(", ")}]; for (let __i = __decs.length - 1; __i >= 0; __i -= 1) __decs[__i]!(${className}); }`;
        edits.push({ start: node.end, end: node.end, replacement: applyStmt });
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  if (edits.length === 0) return text;
  edits.sort((a, b) => b.start - a.start);
  let output = text;
  for (const edit of edits) {
    output = output.slice(0, edit.start) + edit.replacement + output.slice(edit.end);
  }
  return output;
}

async function linkAncestorNodeModules(realProject: string, stageProject: string): Promise<void> {
  const nmDirs: string[] = [];
  let cursor = realProject;
  while (true) {
    const candidate = join(cursor, "node_modules");
    if (await exists(candidate)) {
      nmDirs.push(await realpath(candidate).catch(() => candidate));
    }
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  if (nmDirs.length === 0) return;
  const stageNm = join(stageProject, "node_modules");
  if (nmDirs.length === 1) {
    await symlink(nmDirs[0]!, stageNm, "dir");
    return;
  }
  await mkdir(stageNm, { recursive: true });
  const linked = new Set<string>();
  for (const nmDir of nmDirs) {
    const entries = await readdir(nmDir, { withFileTypes: true }).catch(() => []);
    for (const ent of entries) {
      if (ent.name.startsWith(".")) continue;
      if (ent.name.startsWith("@")) {
        const scopeSrc = join(nmDir, ent.name);
        const scopeDst = join(stageNm, ent.name);
        await mkdir(scopeDst, { recursive: true });
        const scopedEntries = await readdir(scopeSrc).catch(() => []);
        for (const pkgName of scopedEntries) {
          const key = `${ent.name}/${pkgName}`;
          if (linked.has(key)) continue;
          linked.add(key);
          await symlink(join(scopeSrc, pkgName), join(scopeDst, pkgName)).catch(() => undefined);
        }
      } else if (!linked.has(ent.name)) {
        linked.add(ent.name);
        await symlink(join(nmDir, ent.name), join(stageNm, ent.name)).catch(() => undefined);
      }
    }
  }
}

async function tryEmitPureAotTsBundle(params: {
  readonly name: string;
  readonly code: string;
  readonly project: string;
  readonly entry: string;
  readonly inputs: ReadonlyMap<string, string>;
  readonly pureAot: boolean;
}): Promise<{ readonly bytes: Uint8Array; readonly runtimeImports: readonly string[] } | undefined> {
  const realProject = await resolveCanonicalWithMissingTail(params.project);
  const realEntry = await resolveCanonicalWithMissingTail(params.entry);
  if (!inside(realProject, realEntry)) return undefined;

  const dtsRoot = await realpath(await mkdtemp(join(tmpdir(), "supacloud-delivery-dts-")));
  const stageProject = join(dtsRoot, "project");
  const dtsOutDir = join(dtsRoot, "out");
  await mkdir(stageProject, { recursive: true });
  await mkdir(dtsOutDir, { recursive: true });

  try {
    await linkAncestorNodeModules(realProject, stageProject);

    const stagedRealPaths = new Set<string>();
    const ambientDtsRelPaths: string[] = [];

    for (const [inputPath, expectedHash] of params.inputs) {
      const realInput = await resolveCanonicalWithMissingTail(inputPath);
      if (realInput.split(sep).includes("node_modules") || !inside(realProject, realInput)) {
        continue;
      }
      const rawBytes = await readFile(inputPath);
      if (digest(rawBytes) !== expectedHash) {
        throw new Error("Source changed during bundling; retry the build.");
      }
      stagedRealPaths.add(realInput);
      const sanitizedBytes = await staticDeliveryImports(realInput, rawBytes);
      const destPath = join(stageProject, relative(realProject, realInput));
      await mkdir(dirname(destPath), { recursive: true });
      if (/\.[cm]?tsx?$/iu.test(realInput)) {
        const decoded = new TextDecoder().decode(sanitizedBytes);
        const rewritten = await rewriteClassDecoratorsForAotDts(realInput, decoded);
        await writeFile(destPath, rewritten, "utf8");
      } else {
        await writeFile(destPath, sanitizedBytes);
      }
    }

    // Stage type-only `.ts` / `.d.ts` / `.json` modules inside `realProject` that `Bun.build`
    // elided during JS bundling (e.g. `import type { ... } from "./types"`) so `--dts` resolves them.
    const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "objects", ".turbo", ".next", ".svelte-kit"]);
    const stageTypeSupportTree = async (dir: string): Promise<void> => {
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const ent of entries) {
        if (ent.name.startsWith(".build-") || SKIP_DIRS.has(ent.name)) continue;
        const fullPath = join(dir, ent.name);
        if (ent.isDirectory()) {
          await stageTypeSupportTree(fullPath);
          continue;
        }
        if (!ent.isFile()) continue;
        if (/\.(?:test|spec)\.[cm]?[jt]sx?$/iu.test(ent.name)) continue;
        if (!/\.(?:d\.[cm]?ts|[cm]?tsx?|json)$/iu.test(ent.name)) continue;
        if (ent.name === "tsconfig.json" || ent.name === "package.json") continue;
        const realFile = await resolveCanonicalWithMissingTail(fullPath);
        if (stagedRealPaths.has(realFile) || realFile === realEntry) continue;
        stagedRealPaths.add(realFile);
        const relFile = relative(realProject, realFile);
        const destPath = join(stageProject, relFile);
        await mkdir(dirname(destPath), { recursive: true });
        if (/\.d\.[cm]?ts$/iu.test(ent.name)) {
          const relPosix = relFile.split(sep).join("/");
          if (relPosix.startsWith("src/") || relPosix.startsWith("generated/")) {
            ambientDtsRelPaths.push(relPosix);
          }
          await writeFile(destPath, await readFile(fullPath));
        } else if (/\.[cm]?tsx?$/iu.test(ent.name)) {
          const rawText = await readFile(fullPath, "utf8");
          const rewritten = await rewriteClassDecoratorsForAotDts(realFile, rawText);
          await writeFile(destPath, rewritten, "utf8");
        } else {
          await writeFile(destPath, await readFile(fullPath));
        }
      }
    };
    await stageTypeSupportTree(realProject);

    const entryRelPosix = relative(realProject, realEntry).split(sep).join("/");
    const mirroredEntry = join(stageProject, relative(realProject, realEntry));
    await mkdir(dirname(mirroredEntry), { recursive: true });
    const rewrittenEntry = await rewriteClassDecoratorsForAotDts(realEntry, params.code);
    await writeFile(mirroredEntry, `${AOT_DTS_REFLECT_PRELUDE}${rewrittenEntry}`, "utf8");

    const projectTsconfigPath = join(realProject, "tsconfig.json");
    const rootFiles = [entryRelPosix, ...ambientDtsRelPaths.sort()];
    if (await exists(projectTsconfigPath)) {
      await writeFile(
        join(stageProject, "tsconfig.json"),
        JSON.stringify(
          {
            extends: projectTsconfigPath,
            compilerOptions: {
              rootDir: ".",
              noEmit: false,
              skipLibCheck: true,
            },
            files: rootFiles,
            include: [],
            exclude: ["node_modules"],
          },
          null,
          2,
        ),
      );
    } else {
      await writeFile(
        join(stageProject, "tsconfig.json"),
        JSON.stringify({
          compilerOptions: {
            target: "ES2022",
            module: "ESNext",
            moduleResolution: "bundler",
            strict: true,
            experimentalDecorators: true,
            skipLibCheck: true,
          },
          files: rootFiles,
          exclude: ["node_modules"],
        }),
      );
    }

    const projectPkgPath = join(realProject, "package.json");
    let pkgJson: Record<string, unknown> = { name: "supacloud-delivery-aot-stage", private: true };
    if (await exists(projectPkgPath)) {
      try {
        const parsedPkg: unknown = JSON.parse(await readFile(projectPkgPath, "utf8"));
        if (parsedPkg && typeof parsedPkg === "object" && !Array.isArray(parsedPkg)) {
          pkgJson = { ...(parsedPkg as Record<string, unknown>) };
        }
      } catch {
        // Keep minimal synthetic package.json fallback.
      }
    }
    const existingCompilerOpts = (
      pkgJson["compilerOptions"] && typeof pkgJson["compilerOptions"] === "object" && !Array.isArray(pkgJson["compilerOptions"])
        ? (pkgJson["compilerOptions"] as Record<string, unknown>)
        : {}
    );
    pkgJson["type"] = "module";
    pkgJson["compilerOptions"] = {
      strict: true,
      experimentalDecorators: true,
      ...existingCompilerOpts,
    };
    await writeFile(join(stageProject, "package.json"), JSON.stringify(pkgJson, null, 2));

    const dtsBuild = await Bun.build({
      entrypoints: [mirroredEntry],
      outdir: dtsOutDir,
      target: "bun",
      format: "esm",
      packages: "bundle",
      splitting: false,
      sourcemap: "none",
      env: "disable",
      conditions: [...AOT_ESM_FIRST_CONDITIONS],
      dts: true,
      tsconfig: join(stageProject, "tsconfig.json"),
      ...(params.pureAot ? { define: { __SUPACLOUD_PURE_AOT__: "true" } } : {}),
      plugins: [
        createAotCompatBundlerPlugin({ baseDir: realProject, handleFileTransforms: false }),
        createAotPackageDedupePlugin({ cwd: realProject }),
        createAotDtsJsOptionalParamsPlugin(),
      ],
      metafile: true,
      throw: false,
    });
    if (!dtsBuild.success) {
      return undefined;
    }
    const stem = basename(mirroredEntry).replace(/\.[cm]?[jt]sx?$/iu, "");
    const expectedFileName = `${stem}.aot.ts`;
    const directCandidates = [
      join(dtsOutDir, expectedFileName),
      join(dtsOutDir, relative(stageProject, mirroredEntry).replace(/\.[cm]?[jt]sx?$/iu, ".aot.ts")),
    ];
    let resolvedAotTs: string | undefined;
    for (const candidate of directCandidates) {
      if (await exists(candidate)) {
        resolvedAotTs = candidate;
        break;
      }
    }
    if (resolvedAotTs === undefined) {
      const matchedOutput = dtsBuild.outputs.find((o) => o.path.endsWith(".aot.ts"));
      if (matchedOutput !== undefined && await exists(matchedOutput.path)) {
        resolvedAotTs = matchedOutput.path;
      }
    }
    if (resolvedAotTs === undefined) {
      const findInOut = async (dir: string): Promise<string | undefined> => {
        const items = await readdir(dir, { withFileTypes: true }).catch(() => []);
        for (const item of items) {
          const full = join(dir, item.name);
          if (item.isFile() && item.name === expectedFileName) return full;
          if (item.isDirectory()) {
            const nested = await findInOut(full);
            if (nested !== undefined) return nested;
          }
        }
        return undefined;
      };
      resolvedAotTs = await findInOut(dtsOutDir);
    }
    if (resolvedAotTs === undefined) {
      return undefined;
    }

    const rawAotText = await readFile(resolvedAotTs, "utf8");
    const dtsDirName = basename(dtsRoot).replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    const dtsStagePrefixRe = new RegExp(`(?:(?:\\.\\.\\/)+|\\/[^\\s]*\\/)${dtsDirName}\\/project\\/`, "gu");
    const dtsRootPrefixRe = new RegExp(`(?:(?:\\.\\.\\/)+|\\/[^\\s]*\\/)${dtsDirName}\\/`, "gu");
    const escapedStage = stageProject.replaceAll("\\", "/");
    const escapedRoot = dtsRoot.replaceAll("\\", "/");
    const normalizedText = rawAotText
      .split("\n")
      .map((line) =>
        line.startsWith("// ")
          ? line
              .replaceAll(escapedStage, ".")
              .replaceAll(escapedRoot, ".")
              .replace(dtsStagePrefixRe, "./")
              .replace(dtsRootPrefixRe, "./")
          : line,
      )
      .join("\n");

    const dtsInputPaths = Object.keys(dtsBuild.metafile?.inputs ?? {}).map((inputPath) =>
      resolve(process.cwd(), inputPath),
    );
    const shimmedText = applyKnownZeroEvalBundledOutputShims(normalizedText, dtsInputPaths);
    const finalAotText = await synthesizeSelfContainedAotTsTypeStubs(shimmedText, dtsInputPaths);
    const verified = verifySelfContainedZeroEvalBundle(finalAotText, {
      label: `${params.name}:index.aot.ts`,
      requireSelfContained: true,
      disallowDynamicImport: true,
      disallowNativeAddons: true,
      disallowEval: true,
      disallowElysiaAdapter: true,
    });
    assertPortableBundle(finalAotText, {
      label: `${params.name}:index.aot.ts`,
      inputPaths: dtsInputPaths,
    });
    return {
      bytes: new TextEncoder().encode(finalAotText),
      runtimeImports: verified.runtimeImports,
    };
  } catch (error) {
    if (error instanceof ZeroEvalBundleVerificationError) {
      if (params.pureAot) throw error;
      return undefined;
    }
    if (
      error instanceof Error
      && (error.message === "Source changed during bundling; retry the build."
        || error.message.includes("non-portable"))
    ) {
      throw error;
    }
    return undefined;
  } finally {
    await rm(dtsRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}

export interface BundledDeliveryTarget {
  files: Map<string, Uint8Array>;
  inputs: Map<string, string>;
  runtimeImports: string[];
}

export interface DeliveryBundleCompileOptions {
  /** Inject `__SUPACLOUD_PURE_AOT__=true` to tree-shake runtime TypeBox `Value.Check`/`Value.Clean` fallbacks. */
  readonly pureAot?: boolean;
  /** Emit type-preserving `bundle/index.aot.ts` even when `pureAot` is false (Hybrid `aot-compatible`). */
  readonly emitAotTsEntrypoint?: boolean;
}

export async function bundleDeliveryTarget(
  name: string,
  code: string,
  project: string,
  generatedDirectory: string,
  options: DeliveryOptions,
  compileOptions?: DeliveryBundleCompileOptions,
): Promise<BundledDeliveryTarget> {
  const worker = join(import.meta.dir, `delivery-bundle-worker.${import.meta.path.endsWith(".ts") ? "ts" : "js"}`);
  const environment: Record<string, string> = {};
  for (const name of ["PATH", "HOME", "TMPDIR", "TMP", "TEMP", "SystemRoot"]) {
    const value = process.env[name];
    if (value !== undefined) environment[name] = value;
  }
  // Keep Bun's resolver independent of the caller's TypeScript analysis/cache.
  const child = Bun.spawn([process.execPath, "--no-env-file", worker], {
    cwd: project, env: environment, stdin: "pipe", stdout: "pipe", stderr: "pipe",
  });
  let interrupted = false;
  const terminate = () => { interrupted = true; child.kill("SIGTERM"); };
  process.on("SIGINT", terminate);
  process.on("SIGTERM", terminate);
  const timeout = setTimeout(() => { interrupted = true; child.kill("SIGKILL"); }, 300_000);
  try {
    const request: DeliveryBundleRequest = {
      parentPid: process.pid,
      name,
      code,
      project,
      generatedDirectory,
      options,
      ...(compileOptions?.pureAot === true ? { pureAot: true } : {}),
      ...(compileOptions?.emitAotTsEntrypoint === true ? { emitAotTsEntrypoint: true } : {}),
    };
    child.stdin.write(JSON.stringify(request));
    child.stdin.end();
    const [stdout, , status] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ]);
    if (interrupted || status !== 0) throw new Error("Isolated delivery bundle failed.");
    const response = parseDeliveryBundleResponse(JSON.parse(stdout));
    if (!response.ok) throw new Error("Isolated delivery bundle failed.");
    return {
      files: new Map(response.files.map(([path, bytes]) => [path, new Uint8Array(Buffer.from(bytes, "base64"))])),
      inputs: new Map(response.inputs),
      runtimeImports: response.runtimeImports,
    };
  } finally {
    clearTimeout(timeout);
    process.removeListener("SIGINT", terminate);
    process.removeListener("SIGTERM", terminate);
    if (child.exitCode === null) { child.kill("SIGKILL"); await child.exited; }
  }
}

export async function bundleDeliveryTargetInProcess(
  name: string,
  code: string,
  project: string,
  generatedDirectory: string,
  options: DeliveryOptions,
  compileOptions?: DeliveryBundleCompileOptions,
): Promise<BundledDeliveryTarget> {
  const pureAot = compileOptions?.pureAot === true;
  const emitAotTs = pureAot || compileOptions?.emitAotTsEntrypoint === true;
  const inputs = new Map<string, string>();
  const workingDirectory = process.cwd();
  const entry = resolve(generatedDirectory, `delivery-${name}.ts`);
  const entryPattern = new RegExp(`^${entry.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`);
  const result = await Bun.build({
    entrypoints: [entry],
    root: project,
    target: "bun",
    format: "esm",
    packages: "bundle",
    splitting: false,
    sourcemap: "none",
    env: "disable",
    minify: options.build?.minify ?? true,
    ...(pureAot ? { define: { __SUPACLOUD_PURE_AOT__: "true" } } : {}),
    naming: { entry: "index.js", asset: "assets/[name]-[hash].[ext]", chunk: "chunks/[name]-[hash].[ext]" },
    metafile: true,
    throw: false,
    plugins: [
      createAotCompatBundlerPlugin({ baseDir: project, handleFileTransforms: false }),
      {
        name: "supacloud-delivery-inputs",
        setup(build) {
          // A stable file-namespace entry lets Bun own normal package resolution.
          // Broad resolver callbacks can interfere with dependency re-exports.
          build.onResolve({ filter: entryPattern }, () => ({ path: entry, namespace: "file" }));
          build.onLoad({ filter: /.*/, namespace: "file" }, async (args) => {
            if (args.path === entry) return { contents: code, loader: "ts" };
            const bytes = await readFile(args.path);
            inputs.set(resolve(args.path), digest(bytes));
            return { contents: (await staticDeliveryImports(args.path, bytes)), loader: args.loader };
          });
        },
      },
    ],
  });
  if (!result.success || !result.metafile) throw new Error("Independent bundle failed or has no dependency metadata.");
  const runtimeImports = new Set<string>();
  for (const [path, metadata] of Object.entries(result.metafile.inputs)) {
    const isVirtualAotShim =
      path.startsWith(`${AOT_SHIM_NAMESPACE}:`)
      || path.startsWith(`${AOT_WEBCRYPTO_NAMESPACE}:`);
    // Metafile paths are relative to the invoking process, not BuildConfig.root.
    if (!isVirtualAotShim && resolve(workingDirectory, path) !== entry && !inputs.has(resolve(workingDirectory, path))) {
      throw new Error("Bundler reported an input that was not captured by the delivery snapshot.");
    }
    // Bun's input metadata can label tree-shaken re-exports and optional missing
    // requires as external. Check emitted code instead of rejecting those inputs.
    for (const imported of metadata.imports) {
      if (imported.external && (isBuiltin(imported.path) || imported.path === "bun" || imported.path.startsWith("bun:"))) {
        runtimeImports.add(imported.path);
      }
    }
  }
  const legacyAllowRuntimeEval = options.build?.legacyAllowRuntimeEval === true;
  const files = new Map<string, Uint8Array>();
  for (const output of result.outputs) {
    const path = output.path.replace(/^\.\//, "");
    // Every bundler output is inside this target; no shared external chunks.
    if (path.startsWith("/") || path.split("/").some((part) => part === "..")) {
      throw new Error("Bundler output escapes the target package.");
    }
    const bytes = new Uint8Array(await output.arrayBuffer());
    if (/\.[cm]?js$/.test(path)) {
      const decodedText = new TextDecoder().decode(bytes);
      const verified = verifySelfContainedZeroEvalBundle(decodedText, {
        label: `${name}:${path}`,
        requireSelfContained: true,
        disallowDynamicImport: true,
        disallowNativeAddons: true,
        disallowEval: true,
        disallowElysiaAdapter: true,
      });
      assertPortableBundle(decodedText, {
        label: `${name}:${path}`,
        inputPaths: inputs.keys(),
      });
      for (const rtImport of verified.runtimeImports) {
        runtimeImports.add(rtImport);
      }
    }
    files.set(`bundle/${path}`, bytes);
  }
  if (!files.has("bundle/index.js")) throw new Error("Independent bundle has no index.js entrypoint.");
  if (emitAotTs) {
    const aotTsBundle = await tryEmitPureAotTsBundle({
      name,
      code,
      project,
      entry,
      inputs,
      pureAot,
    });
    if (aotTsBundle !== undefined) {
      files.set("bundle/index.aot.ts", aotTsBundle.bytes);
      for (const rtImport of aotTsBundle.runtimeImports) {
        runtimeImports.add(rtImport);
      }
    }
  }
  // Some native loaders do not appear as normal module imports. Their emitted assets
  // are included above, but deployment still has to attest the destination platform.
  for (const [path, hash] of inputs) {
    if (digest(await readFile(path)) !== hash) throw new Error("Source changed during bundling; retry the build.");
  }
  return { files, inputs, runtimeImports: [...runtimeImports].sort() };
}
