import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import {
  CURRENT_EDGE_RUNTIME_COMPAT_EPOCH,
  parseEdgeRuntimeCompatConfig,
  resolveEdgeRuntimeCompatFlagsForEpoch,
  type EdgeRuntimeCompatConfig,
  type EdgeRuntimeCompatFlag,
  type ResolvedEdgeRuntimeCompatFlags,
} from "./runtime-compat";

const MODULE_STUB = "supacloud-edge:module-stub";
const MODULE_STUB_NAMESPACE = "supacloud-edge-module-stub";
const FILE_TYPE_STUB_NAMESPACE = "supacloud-edge-file-type-stub";
const PG_STUB_NAMESPACE = "supacloud-edge-pg-stub";
const WEBCRYPTO_NAMESPACE = "supacloud-edge-webcrypto-stub";
const SOURCE_FILE_PATTERN = /\.(?:cjs|js|jsx|mjs|ts|tsx)$/u;
const FORBIDDEN_EDGE_IMPORT =
  /^(?:node:)?(?:child_process|cluster|worker_threads|fs|fs\/promises|inspector|module|v8|vm)$/u;
const DYNAMIC_IMPORT_PATTERN = /\bimport\s*\(/u;
const NATIVE_REQUIRE_CALL_PATTERN = /\b(?:createRequire|__require)\s*\(/u;
const DYNAMIC_FUNCTION_CONSTRUCTOR_PATTERN = /\bnew\s+Function\s*\(/u;
const DIRECT_EVAL_CALL_PATTERN = /(?:^|[^.\w$])eval\s*\(/u;
const ELYSIA_RUNTIME_MARKER_PATTERN = /\bElysiaAdapter\b/u;

export type EdgeFileTypeMode = "stub" | "memory-only";

export interface EdgeBundleOptions {
  /** Entrypoint path (absolute or relative to `cwd`). */
  readonly entrypoint: string;
  /** Logical Function slug used in diagnostic messages. */
  readonly slug?: string;
  /** Project directory used for relative module resolution (defaults to `dirname(entrypoint)`). */
  readonly cwd?: string;
  /** Minify output bundle (defaults to `true`). */
  readonly minify?: boolean;
  /**
   * Discrete Edge Runtime compatibility epoch stamped onto the built artifact metadata.
   * Defaults to `CURRENT_EDGE_RUNTIME_COMPAT_EPOCH` for newly compiled bundles.
   */
  readonly compatEpoch?: number;
  /** Optional explicit Edge Runtime compatibility flags overriding the epoch defaults. */
  readonly compatFlags?: readonly EdgeRuntimeCompatFlag[];
  /**
   * How to handle `file-type` in the multi-tenant Edge Runtime:
   * - `"stub"` (default): replaces `fileTypeFromBlob` with an inert `undefined` resolver.
   * - `"memory-only"`: preserves in-memory/Blob MIME detection while stripping dynamic filesystem `import()`.
   */
  readonly fileTypeMode?: EdgeFileTypeMode;
  /** Replace optional `pg` driver imports with an inert type-parser shim for Bun SQL dialects (defaults to `true`). */
  readonly stubPgDriver?: boolean;
  /** Additional Bun bundler plugins prepended ahead of the Edge safety plugins (for example Elysia AOT). */
  readonly plugins?: readonly Bun.BunPlugin[];
  /**
   * Fail closed if the bundled Edge Function retains `new Function(...)`, direct `eval(...)`,
   * or runtime `ElysiaAdapter` dependencies (enforces zero-eval AOT execution).
   */
  readonly verifyZeroEval?: boolean;
  /** Optional output file path to persist the single-file bundle. */
  readonly outfile?: string;
}

export interface EdgeBundleArtifact {
  readonly slug: string;
  readonly code: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly runtimeCompat: EdgeRuntimeCompatConfig;
  readonly resolvedCompatFlags: ResolvedEdgeRuntimeCompatFlags;
  readonly outfile?: string;
}

function sha256Hex(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

function tryResolveFrom(specifier: string, baseDir: string): string | null {
  try {
    return Bun.resolveSync(specifier, baseDir);
  } catch {
    return null;
  }
}

/**
 * Rewrites Elysia's `syncRequire(import.meta.url)` fallback into static ESM
 * imports so multi-tenant Edge isolates never encounter a native CJS loader.
 */
function rewriteElysiaSyncRequire(filePath: string, source: string): string | null {
  const loaderImport = /^import \{ syncRequire \} from "\.\.?\/sync-require\.mjs";$/mu;
  const loaderCall = "syncRequire(import.meta.url)";
  if (!loaderImport.test(source) || source.split(loaderCall).length !== 2) {
    return null;
  }
  const modules = filePath.endsWith("typebox-type.mjs")
    ? ["typebox/type", "typebox/system"]
    : filePath.endsWith("typebox-value.mjs")
      ? ["typebox/value", "typebox/schema", "typebox/compile"]
      : filePath.endsWith("typebox-system-require.mjs")
        ? ["typebox/system"]
        : ["exact-mirror"];
  const imports = modules
    .map((specifier, index) => `import * as __supacloudStaticDep${index} from ${JSON.stringify(specifier)};`)
    .join("\n");
  const entries = modules
    .map((specifier, index) => `${JSON.stringify(specifier)}: __supacloudStaticDep${index}`)
    .join(", ");
  const staticLoader = `((specifier) => ({ ${entries} })[specifier])`;
  return source.replace(loaderImport, imports).replace(loaderCall, staticLoader);
}

/**
 * Creates the official set of Bun bundler plugins that sanitize Elysia,
 * TypeBox, ZenStack/Bun-SQL, `file-type`, `fflate`, `cuid`, and `@noble/hashes`
 * dependencies for execution inside `@supacloud/edge-runtime`.
 */
export function createEdgeRuntimePlugins(options: {
  readonly baseDir: string;
  readonly fileTypeMode?: EdgeFileTypeMode;
  readonly stubPgDriver?: boolean;
}): Bun.BunPlugin[] {
  const { baseDir, fileTypeMode = "stub", stubPgDriver = true } = options;
  const fflateBrowserPath = tryResolveFrom("fflate/browser", baseDir);
  const fileTypePath = fileTypeMode === "memory-only" ? tryResolveFrom("file-type", baseDir) : null;
  const cuidEntryPath = tryResolveFrom("cuid", baseDir);
  const cuidBrowserCandidate = cuidEntryPath
    ? tryResolveFrom("./dist/cuid.js", dirname(cuidEntryPath))
    : null;

  const moduleLoaderPlugin: Bun.BunPlugin = {
    name: "supacloud-edge-module-loader-stub",
    setup(build) {
      build.onResolve({ filter: /^supacloud-edge:module-stub$/u }, () => ({
        path: "module",
        namespace: MODULE_STUB_NAMESPACE,
      }));
      build.onLoad({ filter: /.*/u, namespace: MODULE_STUB_NAMESPACE }, () => ({
        contents: [
          "export const createRequire = () => () => {",
          '  throw new Error("native module loader is disabled in the Edge Runtime");',
          "};",
          "export default { createRequire };",
        ].join("\n"),
        loader: "js",
      }));
      build.onLoad({ filter: SOURCE_FILE_PATTERN }, async (args) => {
        if (args.namespace !== "file") return undefined;
        const normalizedPath = args.path.replaceAll("\\", "/");
        if (
          /\/elysia\/dist\/type\/(?:typebox-(?:type|value|system-require)|validator\/exact-mirror)\.mjs$/u.test(
            normalizedPath,
          )
        ) {
          const elysiaSource = readFileSync(args.path, "utf8");
          const rewritten = rewriteElysiaSyncRequire(normalizedPath, elysiaSource);
          if (rewritten !== null) {
            return {
              contents: rewritten,
              loader: "js",
              resolveDir: dirname(args.path),
            };
          }
        }
        const source = await Bun.file(args.path).text();
        if (!/["'](?:node:)?module["']/u.test(source)) return undefined;
        const contents = source
          .replace(/(\bfrom\s*)(["'])(?:node:)?module\2/gu, `$1$2${MODULE_STUB}$2`)
          .replace(/(\bimport\s*)(["'])(?:node:)?module\2/gu, `$1$2${MODULE_STUB}$2`)
          .replace(/(\brequire\s*\(\s*)(["'])(?:node:)?module\2/gu, `$1$2${MODULE_STUB}$2`);
        return {
          contents,
          loader: args.path.endsWith("ts") || args.path.endsWith("tsx") ? "ts" : "js",
        };
      });
    },
  };

  const dependencySanitizerPlugin: Bun.BunPlugin = {
    name: "supacloud-edge-runtime-dependencies",
    setup(build) {
      if (fileTypeMode === "memory-only" && fileTypePath) {
        build.onResolve({ filter: /^file-type$/u }, () => ({
          path: fileTypePath,
          namespace: FILE_TYPE_STUB_NAMESPACE,
        }));
        build.onLoad({ filter: /.*/u, namespace: FILE_TYPE_STUB_NAMESPACE }, (args) => {
          const source = readFileSync(args.path, "utf8");
          const runtimeImport = "function importAtRuntime(specifier) {\n\treturn import(specifier);\n}";
          if (!source.includes(runtimeImport)) {
            return {
              contents: "export const fileTypeFromBlob = () => Promise.resolve(undefined);\nexport const fileTypeFromBuffer = () => Promise.resolve(undefined);",
              loader: "js",
            };
          }
          return {
            contents: source.replace(
              runtimeImport,
              'function importAtRuntime() {\n\treturn Promise.reject(new Error("Filesystem file-type entry is disabled in the Edge Runtime"));\n}',
            ),
            loader: "js",
            resolveDir: dirname(args.path),
          };
        });
      } else {
        build.onResolve({ filter: /^file-type$/u }, () => ({
          path: "file-type",
          namespace: FILE_TYPE_STUB_NAMESPACE,
        }));
        build.onLoad({ filter: /.*/u, namespace: FILE_TYPE_STUB_NAMESPACE }, () => ({
          contents:
            "export const fileTypeFromBlob = () => Promise.resolve(undefined);\nexport const fileTypeFromBuffer = () => Promise.resolve(undefined);",
          loader: "js",
        }));
      }

      if (fflateBrowserPath) {
        build.onResolve({ filter: /^fflate$/u }, () => ({ path: fflateBrowserPath }));
      }

      if (cuidBrowserCandidate) {
        build.onResolve({ filter: /^cuid$/u }, () => ({ path: cuidBrowserCandidate }));
      }

      build.onResolve({ filter: /^@noble\/hashes\/(?:crypto|cryptoNode)(?:\.js)?$/u }, () => ({
        path: "supacloud-webcrypto",
        namespace: WEBCRYPTO_NAMESPACE,
      }));
      build.onLoad({ filter: /.*/u, namespace: WEBCRYPTO_NAMESPACE }, () => ({
        contents: "export const crypto = globalThis.crypto;\nexport default crypto;\n",
        loader: "js",
      }));

      if (stubPgDriver) {
        build.onResolve({ filter: /^pg$/u }, () => ({
          path: "pg",
          namespace: PG_STUB_NAMESPACE,
        }));
        build.onLoad({ filter: /.*/u, namespace: PG_STUB_NAMESPACE }, () => ({
          contents:
            "export const types = { builtins: { TIMESTAMP: 1114, DATE: 1082 }, setTypeParser() {} };\nexport default { types };\n",
          loader: "js",
        }));
      }
    },
  };

  return [moduleLoaderPlugin, dependencySanitizerPlugin];
}

/**
 * Neutralizes inert `var __require = import.meta.require;` declarations emitted
 * by Bun for CommonJS wrappers and verifies that the final bundle contains no
 * dynamic `import()`, active native module loaders, or forbidden Node builtins.
 */
export function sanitizeAndVerifyEdgeBundle(rawCode: string, slug: string): string {
  const code = rawCode.replace(
    /\b(?:var|let|const)\s+__require\s*=\s*import\.meta\.require\s*;/gu,
    "var __require = undefined;",
  );
  if (DYNAMIC_IMPORT_PATTERN.test(code)) {
    throw new Error(`Function '${slug}' contains a dynamic import unsupported by the Edge Runtime`);
  }
  if (NATIVE_REQUIRE_CALL_PATTERN.test(code)) {
    throw new Error(`Function '${slug}' retains a native module loader call unsupported by the Edge Runtime`);
  }
  for (const imported of new Bun.Transpiler({ loader: "js" }).scanImports(code)) {
    if (FORBIDDEN_EDGE_IMPORT.test(imported.path)) {
      throw new Error(
        `Function '${slug}' imports '${imported.path}', which the Edge Runtime rejects before execution`,
      );
    }
  }
  return code;
}

/**
 * Masks comments and non-interpolated string characters with spaces while keeping
 * `${...}` template expression payloads intact so zero-eval pattern scans never
 * false-positive on error messages or string literals.
 */
function stripJsCommentsAndStringPayloads(source: string): string {
  const out: string[] = [];
  const templateBraceDepths: number[] = [];
  let braceDepth = 0;
  let i = 0;
  const len = source.length;

  const consumeTemplateBody = (): void => {
    while (i < len) {
      const c = source[i]!;
      if (c === "\\") {
        out.push("  ");
        i += 2;
        continue;
      }
      if (c === "`") {
        out.push("`");
        i += 1;
        return;
      }
      if (c === "$" && source[i + 1] === "{") {
        out.push("${");
        i += 2;
        templateBraceDepths.push(braceDepth);
        braceDepth += 1;
        return;
      }
      out.push(c === "\n" ? "\n" : " ");
      i += 1;
    }
  };

  while (i < len) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (ch === "/" && next === "/") {
      out.push("  ");
      i += 2;
      while (i < len && source[i] !== "\n") {
        out.push(" ");
        i += 1;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      out.push("  ");
      i += 2;
      while (i < len && !(source[i] === "*" && source[i + 1] === "/")) {
        out.push(source[i] === "\n" ? "\n" : " ");
        i += 1;
      }
      if (i < len) {
        out.push("  ");
        i += 2;
      }
      continue;
    }
    if (ch === "\"" || ch === "'") {
      const quote = ch;
      out.push(quote);
      i += 1;
      while (i < len) {
        const cur = source[i]!;
        if (cur === "\\") {
          out.push("  ");
          i += 2;
          continue;
        }
        if (cur === quote) {
          out.push(quote);
          i += 1;
          break;
        }
        out.push(cur === "\n" ? "\n" : " ");
        i += 1;
      }
      continue;
    }
    if (ch === "`") {
      out.push("`");
      i += 1;
      consumeTemplateBody();
      continue;
    }
    if (ch === "{") {
      braceDepth += 1;
      out.push(ch);
      i += 1;
      continue;
    }
    if (ch === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
      if (
        templateBraceDepths.length > 0
        && templateBraceDepths[templateBraceDepths.length - 1] === braceDepth
      ) {
        templateBraceDepths.pop();
        out.push("}");
        i += 1;
        consumeTemplateBody();
        continue;
      }
      out.push(ch);
      i += 1;
      continue;
    }
    out.push(ch);
    i += 1;
  }
  return out.join("");
}

/**
 * Asserts that a bundled Edge Function artifact is 100% free of runtime code
 * generation (`new Function`, direct `eval`) and legacy Elysia runtime adapters.
 */
export function verifyZeroEvalEdgeBundle(code: string, slug: string): void {
  const executableCode = stripJsCommentsAndStringPayloads(code);
  if (DYNAMIC_FUNCTION_CONSTRUCTOR_PATTERN.test(executableCode)) {
    throw new Error(
      `Function '${slug}' retains dynamic 'new Function(...)' code generation forbidden under verifyZeroEval`,
    );
  }
  if (DIRECT_EVAL_CALL_PATTERN.test(executableCode)) {
    throw new Error(
      `Function '${slug}' retains direct 'eval(...)' execution forbidden under verifyZeroEval`,
    );
  }
  if (ELYSIA_RUNTIME_MARKER_PATTERN.test(executableCode)) {
    throw new Error(
      `Function '${slug}' bundles runtime ElysiaAdapter code forbidden under verifyZeroEval; use @supacloud/elysia/bun-native`,
    );
  }
}

/**
 * Bundles a TypeScript/JavaScript Function entrypoint into a verified single-file
 * Edge Runtime artifact with deterministic SHA-256 and compatibility epoch metadata.
 */
export async function bundleEdgeFunctionArtifact(options: EdgeBundleOptions): Promise<EdgeBundleArtifact> {
  const runtimeCompat = parseEdgeRuntimeCompatConfig({
    compat_epoch: options.compatEpoch ?? CURRENT_EDGE_RUNTIME_COMPAT_EPOCH,
    ...(options.compatFlags && options.compatFlags.length > 0
      ? { compat_flags: [...options.compatFlags] }
      : {}),
  });
  const resolvedCompatFlags = resolveEdgeRuntimeCompatFlagsForEpoch(
    runtimeCompat.compat_epoch,
    runtimeCompat.compat_flags,
  );
  const baseDir = options.cwd ? resolve(options.cwd) : dirname(resolve(options.entrypoint));
  const entrypointPath = resolve(baseDir, options.entrypoint);
  const slug = options.slug?.trim() || "function";
  const entrySource = readFileSync(entrypointPath, "utf8");
  if (DYNAMIC_IMPORT_PATTERN.test(entrySource)) {
    throw new Error(`Function '${slug}' contains a dynamic import unsupported by the Edge Runtime`);
  }

  const buildResult = await Bun.build({
    entrypoints: [entrypointPath],
    target: "bun",
    format: "esm",
    splitting: false,
    sourcemap: "none",
    minify: options.minify ?? true,
    env: "disable",
    conditions: ["browser"],
    plugins: [
      ...(options.plugins ?? []),
      ...createEdgeRuntimePlugins({
        baseDir,
        ...(options.fileTypeMode === undefined ? {} : { fileTypeMode: options.fileTypeMode }),
        ...(options.stubPgDriver === undefined ? {} : { stubPgDriver: options.stubPgDriver }),
      }),
    ],
  });

  if (!buildResult.success) {
    throw new Error(
      `Failed to bundle Edge Function '${slug}': ${buildResult.logs.map((log) => log.message).filter(Boolean).join("\n")}`,
    );
  }
  const entryOutput = buildResult.outputs.find((output) => output.kind === "entry-point") ?? buildResult.outputs[0];
  if (!entryOutput || buildResult.outputs.length !== 1) {
    throw new Error(`Edge Function '${slug}' must produce a single-file bundle (got ${buildResult.outputs.length})`);
  }

  const rawCode = await entryOutput.text();
  const code = sanitizeAndVerifyEdgeBundle(rawCode, slug);
  if (options.verifyZeroEval === true) {
    verifyZeroEvalEdgeBundle(code, slug);
  }
  const bytes = Buffer.byteLength(code, "utf8");
  const sha256 = sha256Hex(code);

  let resolvedOutfile: string | undefined;
  if (options.outfile) {
    resolvedOutfile = resolve(baseDir, options.outfile);
    await mkdir(dirname(resolvedOutfile), { recursive: true });
    await writeFile(resolvedOutfile, code, "utf8");
  }

  return {
    slug,
    code,
    bytes,
    sha256,
    runtimeCompat,
    resolvedCompatFlags,
    ...(resolvedOutfile === undefined ? {} : { outfile: resolvedOutfile }),
  };
}
