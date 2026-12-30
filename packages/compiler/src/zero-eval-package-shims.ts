export interface ZeroEvalPackageShimSpec {
  readonly id: string;
  readonly packageName: string;
  readonly ownerDependency: string;
  readonly reason: string;
  readonly pathPattern: RegExp;
  readonly signatureMarker?: string;
  readonly applySource: (contents: Uint8Array) => Uint8Array | undefined;
  readonly applyBundledOutput?: (bundledSourceText: string) => string;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const ZOD_V4_JIT_PROBE = "const F = Function;";
const ZOD_V4_JIT_PROBE_PATTERN = /\b(?:const|let|var)\s+F\s*=\s*(?:globalThis\.)?Function\s*;/gu;
const ZOD_V4_JITLESS_STUB =
  'const F = function () { throw new Error("Zod JIT disabled under zero-eval policy"); };';

/**
 * Closed, declarative allowlist of zero-eval compatibility shims strictly for
 * mandatory platform-stack transitive dependencies.
 *
 * Architectural boundary:
 * - Never add arbitrary user-facing third-party npm packages here.
 * - Gate incompatible third-party dependencies via `SC4108` (`aot-compat-lint.ts`)
 *   and keep `publishAot: false` (`compatible` mode on JSC FTL JIT) for dynamic ecosystems.
 * - Bundled-output shims only run when `inputPaths` explicitly contains a file
 *   matching `pathPattern`, so user code containing dynamic `Function`/`eval` is
 *   never silently rewritten and always fails `verifySelfContainedZeroEvalBundle`.
 */
export const KNOWN_ZERO_EVAL_PACKAGE_SHIMS: readonly ZeroEvalPackageShimSpec[] = Object.freeze([
  Object.freeze({
    id: "pg-transitive-function-bind",
    packageName: "function-bind",
    ownerDependency: "pg (via hasown)",
    reason:
      "ES3 polyfill constructs Function(\"binder\", ...) even though Function.prototype.bind is built into Bun/JSC.",
    pathPattern: /\/node_modules\/(?:.*\/)?function-bind\/(?:index|implementation)\.js$/u,
    applySource: () => textEncoder.encode("module.exports = Function.prototype.bind;\n"),
  }),
  Object.freeze({
    id: "zenstack-transitive-zod-v4-jitless",
    packageName: "zod",
    ownerDependency: "@zenstackhq/orm",
    reason:
      "Zod v4 probes `const F = Function; new F(\"\")` and falls back to its built-in jitless zero-eval path on throw.",
    pathPattern: /\/node_modules\/(?:.*\/)?zod\/(?:dist\/(?:esm|cjs)\/|src\/)?v4\/core\/(?:util|doc|compile)\.(?:[cm]?js|ts)$/u,
    signatureMarker: "Function",
    applySource: (contents: Uint8Array) => {
      const decoded = textDecoder.decode(contents);
      if (!ZOD_V4_JIT_PROBE_PATTERN.test(decoded)) return undefined;
      ZOD_V4_JIT_PROBE_PATTERN.lastIndex = 0;
      return textEncoder.encode(decoded.replace(ZOD_V4_JIT_PROBE_PATTERN, ZOD_V4_JITLESS_STUB));
    },
    applyBundledOutput: (bundledSourceText: string) => {
      if (!ZOD_V4_JIT_PROBE_PATTERN.test(bundledSourceText)) {
        return bundledSourceText.includes(ZOD_V4_JIT_PROBE)
          ? bundledSourceText.replaceAll(ZOD_V4_JIT_PROBE, ZOD_V4_JITLESS_STUB)
          : bundledSourceText;
      }
      ZOD_V4_JIT_PROBE_PATTERN.lastIndex = 0;
      return bundledSourceText.replace(ZOD_V4_JIT_PROBE_PATTERN, ZOD_V4_JITLESS_STUB);
    },
  }),
]);

function normalizeModulePath(filePath: string): string {
  return filePath.replaceAll("\\", "/");
}

/**
 * Applies a matching platform-owned zero-eval shim to a single module source file
 * during delivery bundling. Returns `undefined` when no registered shim applies.
 */
export function applyKnownZeroEvalSourceShim(
  filePath: string,
  contents: Uint8Array,
): Uint8Array | undefined {
  const normalizedPath = normalizeModulePath(filePath);
  for (const shim of KNOWN_ZERO_EVAL_PACKAGE_SHIMS) {
    if (!shim.pathPattern.test(normalizedPath)) continue;
    const replaced = shim.applySource(contents);
    if (replaced !== undefined) return replaced;
  }
  return undefined;
}

/**
 * Applies matching platform-owned zero-eval shims to a bundled `.aot.ts` output
 * ONLY when `inputPaths` proves the corresponding transitive package module was
 * actually bundled. User application code is never rewritten.
 */
export function applyKnownZeroEvalBundledOutputShims(
  bundledSourceText: string,
  inputPaths: readonly string[],
): string {
  if (inputPaths.length === 0) return bundledSourceText;
  const normalizedInputs = inputPaths.map(normalizeModulePath);
  let output = bundledSourceText;
  for (const shim of KNOWN_ZERO_EVAL_PACKAGE_SHIMS) {
    if (!shim.applyBundledOutput || !shim.signatureMarker) continue;
    if (!output.includes(shim.signatureMarker)) continue;
    if (!normalizedInputs.some((inputPath) => shim.pathPattern.test(inputPath))) continue;
    output = shim.applyBundledOutput(output);
  }
  return output;
}
