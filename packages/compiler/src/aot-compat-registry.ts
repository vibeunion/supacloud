/**
 * Unified backend AOT ecosystem compatibility registry and static scanners.
 *
 * Enforces SupaCloud's 4-pillar AOT strategy:
 * 1. ESM-first bundler resolution (`["aot", "bun", "import", "module"]`)
 * 2. ES3/ES5 transitive ghost polyfill virtual module zeroing (`AOT_ES3_NATIVE_SHIM_REGISTRY`)
 * 3. Strict delegation to closed platform-owned zero-eval shims (`./zero-eval-package-shims`)
 * 4. Source-level guards & pure-AST quickfix metadata for legacy non-AOT packages / CJS
 *    (`SC4253`) and JSC Hidden-Class / Structure-ID degradation (`SC4254`).
 *
 * Zero runtime `eval`, zero dynamic `import()`/`require()`, and zero silent rewriting of
 * user business method bodies or arbitrary third-party npm packages.
 */
import { readFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { BunPlugin } from "bun";
import { scanLegacyAotWithRustSync, scanMonomorphicShapesWithRustSync } from "./rust-ast-engine";
import { stripJsComments, stripJsCommentsAndStringPayloads } from "./zero-eval-bundle";
import { applyKnownZeroEvalSourceShim } from "./zero-eval-package-shims";

export const AOT_ESM_FIRST_CONDITIONS = ["aot", "bun", "import", "module"] as const;

export const AOT_SHIM_NAMESPACE = "supacloud-aot-native-shim";
export const AOT_WEBCRYPTO_NAMESPACE = "supacloud-aot-webcrypto";

export interface AotNativeShimSpec {
  readonly id: string;
  readonly specifiers: readonly string[];
  readonly nodeModulesPathPattern: RegExp;
  readonly esmSource: string;
  readonly cjsSource: string;
  readonly rationale: string;
}

export const AOT_ES3_NATIVE_SHIM_REGISTRY: readonly AotNativeShimSpec[] = Object.freeze([
  Object.freeze({
    id: "function-bind",
    specifiers: Object.freeze(["function-bind", "function-bind/implementation", "function-bind/implementation.js"]),
    nodeModulesPathPattern: /\/node_modules\/function-bind\/(?:index|implementation)\.js$/u,
    esmSource: "export default Function.prototype.bind;\n",
    cjsSource: "module.exports = Function.prototype.bind;\n",
    rationale: "ES3 Function.prototype.bind polyfill constructs Function('binder', ...); Bun/JSC always provides native bind.",
  }),
  Object.freeze({
    id: "hasown",
    specifiers: Object.freeze(["hasown"]),
    nodeModulesPathPattern: /\/node_modules\/hasown\/index\.js$/u,
    esmSource: "const hasOwn = Function.prototype.call.bind(Object.prototype.hasOwnProperty);\nexport default hasOwn;\n",
    cjsSource: "module.exports = Function.prototype.call.bind(Object.prototype.hasOwnProperty);\n",
    rationale: "Replaces ES3 hasown shim chain (function-bind) with native bound Object.prototype.hasOwnProperty.",
  }),
  Object.freeze({
    id: "has",
    specifiers: Object.freeze(["has", "has/src"]),
    nodeModulesPathPattern: /\/node_modules\/has\/src\/index\.js$/u,
    esmSource: "const hasOwn = Function.prototype.call.bind(Object.prototype.hasOwnProperty);\nexport default hasOwn;\n",
    cjsSource: "module.exports = Function.prototype.call.bind(Object.prototype.hasOwnProperty);\n",
    rationale: "Replaces legacy `has` shim package with native bound Object.prototype.hasOwnProperty.",
  }),
  Object.freeze({
    id: "object-assign",
    specifiers: Object.freeze(["object-assign"]),
    nodeModulesPathPattern: /\/node_modules\/object-assign\/index\.js$/u,
    esmSource: "export default Object.assign;\n",
    cjsSource: "module.exports = Object.assign;\n",
    rationale: "ES5 Object.assign polyfill is unnecessary in Bun/JSC ES2022+ runtimes.",
  }),
  Object.freeze({
    id: "isarray",
    specifiers: Object.freeze(["isarray"]),
    nodeModulesPathPattern: /\/node_modules\/isarray\/index\.js$/u,
    esmSource: "export default Array.isArray;\n",
    cjsSource: "module.exports = Array.isArray;\n",
    rationale: "ES3 Array.isArray polyfill is unnecessary in Bun/JSC runtimes.",
  }),
  Object.freeze({
    id: "object-keys",
    specifiers: Object.freeze(["object-keys"]),
    nodeModulesPathPattern: /\/node_modules\/object-keys\/index\.js$/u,
    esmSource: "export default Object.keys;\n",
    cjsSource: "module.exports = Object.keys;\n",
    rationale: "ES5 Object.keys polyfill with IE8 bug workarounds is unnecessary in Bun/JSC.",
  }),
  Object.freeze({
    id: "object.entries",
    specifiers: Object.freeze(["object.entries"]),
    nodeModulesPathPattern: /\/node_modules\/object\.entries\/index\.js$/u,
    esmSource: "export default Object.entries;\n",
    cjsSource: "module.exports = Object.entries;\n",
    rationale: "Replaces ES5 object.entries shim chain with native Object.entries.",
  }),
  Object.freeze({
    id: "object.values",
    specifiers: Object.freeze(["object.values"]),
    nodeModulesPathPattern: /\/node_modules\/object\.values\/index\.js$/u,
    esmSource: "export default Object.values;\n",
    cjsSource: "module.exports = Object.values;\n",
    rationale: "Replaces ES5 object.values shim chain with native Object.values.",
  }),
  Object.freeze({
    id: "object.fromentries",
    specifiers: Object.freeze(["object.fromentries"]),
    nodeModulesPathPattern: /\/node_modules\/object\.fromentries\/index\.js$/u,
    esmSource: "export default Object.fromEntries;\n",
    cjsSource: "module.exports = Object.fromEntries;\n",
    rationale: "Replaces ES5 object.fromentries shim chain with native Object.fromEntries.",
  }),
  Object.freeze({
    id: "array-includes",
    specifiers: Object.freeze(["array-includes"]),
    nodeModulesPathPattern: /\/node_modules\/array-includes\/index\.js$/u,
    esmSource: "export default function includes(arr, searchElement, fromIndex) { return Array.prototype.includes.call(arr, searchElement, fromIndex); }\n",
    cjsSource: "module.exports = function includes(arr, searchElement, fromIndex) { return Array.prototype.includes.call(arr, searchElement, fromIndex); };\n",
    rationale: "Replaces ES5 array-includes shim chain with native Array.prototype.includes.",
  }),
  Object.freeze({
    id: "string.prototype.trim",
    specifiers: Object.freeze(["string.prototype.trim"]),
    nodeModulesPathPattern: /\/node_modules\/string\.prototype\.trim\/index\.js$/u,
    esmSource: "export default function trim(value) { return String.prototype.trim.call(value); }\n",
    cjsSource: "module.exports = function trim(value) { return String.prototype.trim.call(value); };\n",
    rationale: "Replaces ES5 string.prototype.trim shim chain with native String.prototype.trim.",
  }),
  Object.freeze({
    id: "setprototypeof",
    specifiers: Object.freeze(["setprototypeof"]),
    nodeModulesPathPattern: /\/node_modules\/setprototypeof\/index\.js$/u,
    esmSource: "export default Object.setPrototypeOf;\n",
    cjsSource: "module.exports = Object.setPrototypeOf;\n",
    rationale: "Replaces __proto__ fallback shim with native Object.setPrototypeOf.",
  }),
  Object.freeze({
    id: "xtend",
    specifiers: Object.freeze(["xtend"]),
    nodeModulesPathPattern: /\/node_modules\/xtend\/immutable\.js$/u,
    esmSource: "export default function extend(...sources) { return Object.assign({}, ...sources); }\n",
    cjsSource: "module.exports = function extend() { const out = {}; for (let i = 0; i < arguments.length; i++) Object.assign(out, arguments[i]); return out; };\n",
    rationale: "Replaces legacy ES5 xtend shallow merge shim with native Object.assign.",
  }),
  Object.freeze({
    id: "inherits",
    specifiers: Object.freeze(["inherits"]),
    nodeModulesPathPattern: /\/node_modules\/inherits\/inherits(?:_browser)?\.js$/u,
    esmSource: "export default function inherits(ctor, superCtor) { if (superCtor) { ctor.super_ = superCtor; Object.setPrototypeOf(ctor.prototype, superCtor.prototype); } }\n",
    cjsSource: "module.exports = function inherits(ctor, superCtor) { if (superCtor) { ctor.super_ = superCtor; Object.setPrototypeOf(ctor.prototype, superCtor.prototype); } };\n",
    rationale: "Replaces ES3 Object.create fallback inherits helper with pure ES6 Object.setPrototypeOf.",
  }),
  Object.freeze({
    id: "util-deprecate",
    specifiers: Object.freeze(["util-deprecate"]),
    nodeModulesPathPattern: /\/node_modules\/util-deprecate\/(?:node|browser)\.js$/u,
    esmSource: "export default function deprecate(fn, msg) { let warned = false; return function deprecated() { if (!warned) { warned = true; console.warn(msg); } return Reflect.apply(fn, this, arguments); }; }\n",
    cjsSource: "module.exports = function deprecate(fn, msg) { let warned = false; return function deprecated() { if (!warned) { warned = true; console.warn(msg); } return Reflect.apply(fn, this, arguments); }; };\n",
    rationale: "Zero-eval pure JS one-shot deprecation wrapper using Reflect.apply without browser/node branching.",
  }),
  Object.freeze({
    id: "safe-buffer",
    specifiers: Object.freeze(["safe-buffer", "safer-buffer"]),
    nodeModulesPathPattern: /\/node_modules\/safe(?:r)?-buffer\/index\.js$/u,
    esmSource: 'export { Buffer, SlowBuffer, kMaxLength, kStringMaxLength } from "node:buffer";\n',
    cjsSource: 'module.exports = require("node:buffer");\n',
    rationale: "Maps legacy Node <6 safe-buffer/safer-buffer shims directly to builtin node:buffer.",
  }),
  Object.freeze({
    id: "globalthis",
    specifiers: Object.freeze(["globalthis", "global-this"]),
    nodeModulesPathPattern: /\/node_modules\/global-?this\/index\.js$/u,
    esmSource: "export default globalThis;\n",
    cjsSource: "module.exports = globalThis;\n",
    rationale: "Maps ES5 globalThis detection shims directly to native globalThis.",
  }),
]);

const SHIM_BY_SPECIFIER = new Map<string, AotNativeShimSpec>();
for (const spec of AOT_ES3_NATIVE_SHIM_REGISTRY) {
  for (const specifier of spec.specifiers) {
    SHIM_BY_SPECIFIER.set(specifier, spec);
  }
}

export function resolveAotNativeShimBySpecifier(specifier: string): AotNativeShimSpec | undefined {
  return SHIM_BY_SPECIFIER.get(specifier);
}

export function resolveAotNativeShimByPath(filePath: string): AotNativeShimSpec | undefined {
  const normalized = filePath.replaceAll("\\", "/");
  for (const spec of AOT_ES3_NATIVE_SHIM_REGISTRY) {
    if (spec.nodeModulesPathPattern.test(normalized)) {
      return spec;
    }
  }
  return undefined;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/**
 * Applies ES3/ES5 native shim redirects for known prototype polyfills and strictly
 * delegates any zero-eval source transformation to the closed platform allowlist
 * (`applyKnownZeroEvalSourceShim` in `./zero-eval-package-shims`). User code and
 * arbitrary third-party packages are never silently rewritten.
 */
export function applyAotCompatSourceTransforms(
  filePath: string,
  sourceText: string,
): { readonly code: string; readonly appliedRuleIds: readonly string[] } {
  const normalizedPath = filePath.replaceAll("\\", "/");
  const shim = resolveAotNativeShimByPath(normalizedPath);
  if (shim) {
    return {
      code: shim.cjsSource,
      appliedRuleIds: [`shim:${shim.id}`],
    };
  }
  const shimmedBytes = applyKnownZeroEvalSourceShim(normalizedPath, textEncoder.encode(sourceText));
  if (shimmedBytes !== undefined) {
    return {
      code: textDecoder.decode(shimmedBytes),
      appliedRuleIds: ["zero-eval-package-shim"],
    };
  }
  return { code: sourceText, appliedRuleIds: [] };
}

export interface AotCompatAppliedRecord {
  readonly kind: "virtual-shim" | "source-patch" | "redirect";
  readonly ruleId: string;
  readonly target: string;
}

export interface CreateAotCompatBundlerPluginOptions {
  readonly baseDir?: string;
  readonly enableWebCryptoRedirect?: boolean;
  readonly enableFflateBrowserRedirect?: boolean;
  /**
   * When true (default), attaches a `file`-namespace `onLoad` handler to apply
   * `applyAotCompatSourceTransforms` (ES3/ES5 native shims + closed
   * `applyKnownZeroEvalSourceShim`) on `node_modules` sources. Set `false` when
   * composed with a bundler plugin that already owns `file` loading (for example
   * `delivery-bundle.ts`, which invokes `staticDeliveryImports`).
   */
  readonly handleFileTransforms?: boolean;
  readonly onApplied?: (record: AotCompatAppliedRecord) => void;
}

function tryResolveSyncFrom(specifier: string, baseDir: string): string | null {
  if (typeof Bun === "undefined" || typeof Bun.resolveSync !== "function") return null;
  try {
    return Bun.resolveSync(specifier, baseDir);
  } catch {
    return null;
  }
}

function escapeRegExpLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

export const AOT_SHIM_SPECIFIER_FILTER = new RegExp(
  `^(?:${AOT_ES3_NATIVE_SHIM_REGISTRY.flatMap((s) => s.specifiers).map(escapeRegExpLiteral).join("|")})$`,
  "u",
);

export const AOT_COMPAT_RESOLVE_FILTER = new RegExp(
  `^(?:${[
    ...AOT_ES3_NATIVE_SHIM_REGISTRY.flatMap((s) => s.specifiers).map(escapeRegExpLiteral),
    "@noble/hashes/(?:crypto|cryptoNode)(?:\\.js)?",
    "fflate",
  ].join("|")})$`,
  "u",
);

export function createAotCompatBundlerPlugin(
  options: CreateAotCompatBundlerPluginOptions = {},
): BunPlugin {
  const baseDir = options.baseDir ?? process.cwd();
  const enableWebCryptoRedirect = options.enableWebCryptoRedirect !== false;
  const enableFflateBrowserRedirect = options.enableFflateBrowserRedirect !== false;
  const handleFileTransforms = options.handleFileTransforms !== false;

  return {
    name: "supacloud-aot-compat-registry",
    setup(build) {
      build.onResolve({ filter: AOT_COMPAT_RESOLVE_FILTER }, (args) => {
        const shim = resolveAotNativeShimBySpecifier(args.path);
        if (shim) {
          options.onApplied?.({
            kind: "virtual-shim",
            ruleId: `shim:${shim.id}`,
            target: args.path,
          });
          return {
            path: args.kind === "require-call" || args.kind === "require-resolve" ? `${shim.id}:cjs` : shim.id,
            namespace: AOT_SHIM_NAMESPACE,
          };
        }
        if (enableWebCryptoRedirect && /^@noble\/hashes\/(?:crypto|cryptoNode)(?:\.js)?$/u.test(args.path)) {
          options.onApplied?.({
            kind: "redirect",
            ruleId: "redirect:noble-hashes-webcrypto",
            target: args.path,
          });
          return {
            path: "supacloud-webcrypto",
            namespace: AOT_WEBCRYPTO_NAMESPACE,
          };
        }
        if (enableFflateBrowserRedirect && args.path === "fflate") {
          const fflateBrowserPath = tryResolveSyncFrom("fflate/browser", args.resolveDir || baseDir);
          if (fflateBrowserPath) {
            options.onApplied?.({
              kind: "redirect",
              ruleId: "redirect:fflate-browser",
              target: args.path,
            });
            return { path: fflateBrowserPath };
          }
        }
        return undefined;
      });

      build.onLoad({ filter: /.*/u, namespace: AOT_SHIM_NAMESPACE }, (args) => {
        const isCjs = args.path.endsWith(":cjs");
        const shimId = isCjs ? args.path.slice(0, -4) : args.path;
        const spec = AOT_ES3_NATIVE_SHIM_REGISTRY.find((entry) => entry.id === shimId);
        if (!spec) {
          return {
            contents: isCjs ? "module.exports = undefined;\n" : "export default undefined;\n",
            loader: "js",
          };
        }
        return {
          contents: isCjs ? spec.cjsSource : spec.esmSource,
          loader: "js",
        };
      });

      build.onLoad({ filter: /.*/u, namespace: AOT_WEBCRYPTO_NAMESPACE }, () => ({
        contents: "export const crypto = globalThis.crypto;\nexport default crypto;\n",
        loader: "js",
      }));

      if (handleFileTransforms) {
        build.onLoad({ filter: /\/node_modules\/.*\.[cm]?[jt]sx?$/iu, namespace: "file" }, async (args) => {
          const normalizedPath = args.path.replaceAll("\\", "/");
          const raw = await readFile(args.path, "utf8");
          const result = applyAotCompatSourceTransforms(normalizedPath, raw);
          if (result.appliedRuleIds.length === 0) return undefined;
          for (const ruleId of result.appliedRuleIds) {
            options.onApplied?.({
              kind: ruleId.startsWith("shim:") ? "virtual-shim" : "source-patch",
              ruleId,
              target: args.path,
            });
          }
          const loader = /\.tsx$/iu.test(normalizedPath)
            ? "tsx"
            : /\.[cm]?ts$/iu.test(normalizedPath)
              ? "ts"
              : /\.jsx$/iu.test(normalizedPath)
                ? "jsx"
                : "js";
          return {
            contents: result.code,
            loader,
            resolveDir: dirname(args.path),
          };
        });
      }
    },
  };
}

export type LegacyAotPackageCategory =
  | "native-addon"
  | "legacy-cjs-crypto"
  | "legacy-cjs-http"
  | "legacy-cjs-util"
  | "runtime-eval-schema"
  | "dynamic-eval"
  | "external-state-client";

export type LegacyAotImportAutofixKind =
  | "uuid-v4-to-webcrypto"
  | "strip-dotenv-config"
  | "fetch-polyfill-to-globalthis";

export interface LegacyAotPackageReplacementSpec {
  readonly packageName: string;
  readonly category: LegacyAotPackageCategory;
  readonly aotBlockerKind: "hard-runtime-blocker" | "soft-slow-path";
  readonly replacement: string;
  readonly suggestion: string;
  readonly autofixKind?: LegacyAotImportAutofixKind;
}

export const BACKEND_LEGACY_AOT_PACKAGE_CATALOG: readonly LegacyAotPackageReplacementSpec[] = Object.freeze([
  Object.freeze({
    packageName: "bcrypt",
    category: "native-addon",
    aotBlockerKind: "hard-runtime-blocker",
    replacement: "Bun.password",
    suggestion: "Replace native C++ addon `bcrypt` with built-in `Bun.password.hash()` / `Bun.password.verify()`.",
  }),
  Object.freeze({
    packageName: "bcryptjs",
    category: "legacy-cjs-crypto",
    aotBlockerKind: "soft-slow-path",
    replacement: "Bun.password",
    suggestion: "Replace slow CJS `bcryptjs` with built-in `Bun.password.hash()` / `Bun.password.verify()`.",
  }),
  Object.freeze({
    packageName: "argon2",
    category: "native-addon",
    aotBlockerKind: "hard-runtime-blocker",
    replacement: "Bun.password",
    suggestion: "Replace native C++ addon `argon2` with built-in `Bun.password.hash(pw, { algorithm: 'argon2id' })`.",
  }),
  Object.freeze({
    packageName: "jsonwebtoken",
    category: "legacy-cjs-crypto",
    aotBlockerKind: "soft-slow-path",
    replacement: "jose",
    suggestion: "Replace legacy CJS `jsonwebtoken` with Pure-ESM WebCrypto `jose` (`SignJWT` / `jwtVerify`).",
  }),
  Object.freeze({
    packageName: "uuid",
    category: "legacy-cjs-util",
    aotBlockerKind: "soft-slow-path",
    replacement: "crypto.randomUUID() / Bun.randomUUIDv7()",
    suggestion: "Replace `uuid` with native `crypto.randomUUID()` or `Bun.randomUUIDv7()`.",
    autofixKind: "uuid-v4-to-webcrypto",
  }),
  Object.freeze({
    packageName: "cuid",
    category: "legacy-cjs-util",
    aotBlockerKind: "soft-slow-path",
    replacement: "crypto.randomUUID() / Bun.randomUUIDv7()",
    suggestion: "Replace legacy `cuid` with native `crypto.randomUUID()` or `Bun.randomUUIDv7()`.",
  }),
  Object.freeze({
    packageName: "axios",
    category: "legacy-cjs-http",
    aotBlockerKind: "soft-slow-path",
    replacement: "fetch",
    suggestion: "Replace CJS-heavy `axios` with native `fetch` wrapped in governed Effect timeout/retry policies.",
  }),
  Object.freeze({
    packageName: "got",
    category: "legacy-cjs-http",
    aotBlockerKind: "soft-slow-path",
    replacement: "fetch",
    suggestion: "Replace `got` with native `fetch` wrapped in governed Effect timeout/retry policies.",
  }),
  Object.freeze({
    packageName: "superagent",
    category: "legacy-cjs-http",
    aotBlockerKind: "soft-slow-path",
    replacement: "fetch",
    suggestion: "Replace legacy CJS `superagent` with native `fetch` wrapped in governed Effect timeout/retry policies.",
  }),
  Object.freeze({
    packageName: "node-fetch",
    category: "legacy-cjs-http",
    aotBlockerKind: "soft-slow-path",
    replacement: "globalThis.fetch",
    suggestion: "Remove `node-fetch` polyfill and use built-in `globalThis.fetch`.",
    autofixKind: "fetch-polyfill-to-globalthis",
  }),
  Object.freeze({
    packageName: "cross-fetch",
    category: "legacy-cjs-http",
    aotBlockerKind: "soft-slow-path",
    replacement: "globalThis.fetch",
    suggestion: "Remove `cross-fetch` polyfill and use built-in `globalThis.fetch`.",
    autofixKind: "fetch-polyfill-to-globalthis",
  }),
  Object.freeze({
    packageName: "isomorphic-fetch",
    category: "legacy-cjs-http",
    aotBlockerKind: "soft-slow-path",
    replacement: "globalThis.fetch",
    suggestion: "Remove `isomorphic-fetch` polyfill and use built-in `globalThis.fetch`.",
    autofixKind: "fetch-polyfill-to-globalthis",
  }),
  Object.freeze({
    packageName: "dotenv",
    category: "legacy-cjs-util",
    aotBlockerKind: "soft-slow-path",
    replacement: "envSchema / supacloud.environments.json",
    suggestion: "Remove runtime `dotenv` file loading; declare variables via `envSchema` and static environment bindings.",
    autofixKind: "strip-dotenv-config",
  }),
  Object.freeze({
    packageName: "ajv",
    category: "runtime-eval-schema",
    aotBlockerKind: "hard-runtime-blocker",
    replacement: "typebox",
    suggestion: "Replace `new Function`-based `ajv` with `typebox` static schemas compiled via `typebox-aot`.",
  }),
  Object.freeze({
    packageName: "joi",
    category: "runtime-eval-schema",
    aotBlockerKind: "soft-slow-path",
    replacement: "typebox",
    suggestion: "Replace polymorphic `joi` validators with `typebox` static schemas compiled via `typebox-aot`.",
  }),
  Object.freeze({
    packageName: "yup",
    category: "runtime-eval-schema",
    aotBlockerKind: "soft-slow-path",
    replacement: "typebox",
    suggestion: "Replace polymorphic `yup` validators with `typebox` static schemas compiled via `typebox-aot`.",
  }),
  Object.freeze({
    packageName: "lodash",
    category: "legacy-cjs-util",
    aotBlockerKind: "soft-slow-path",
    replacement: "ES2022+ builtins / lodash-es",
    suggestion: "Replace CJS `lodash` with native ES2022+ methods or Pure-ESM `lodash-es`.",
  }),
  Object.freeze({
    packageName: "moment",
    category: "legacy-cjs-util",
    aotBlockerKind: "soft-slow-path",
    replacement: "Intl.DateTimeFormat / date-fns",
    suggestion: "Replace legacy CJS `moment` with `Intl.DateTimeFormat`, `Temporal`, or Pure-ESM `date-fns`.",
  }),
  Object.freeze({
    packageName: "ioredis",
    category: "external-state-client",
    aotBlockerKind: "soft-slow-path",
    replacement: "READ_CACHE_STORE_PORT / RATE_LIMIT_STORE_PORT",
    suggestion: "Use platform-governed `READ_CACHE_STORE_PORT` / `RATE_LIMIT_STORE_PORT` (`pgredis`) instead of `ioredis`.",
  }),
  Object.freeze({
    packageName: "bull",
    category: "external-state-client",
    aotBlockerKind: "soft-slow-path",
    replacement: "@Job (PGMQ)",
    suggestion: "Use governed `@Job` handlers backed by PGMQ instead of `bull`.",
  }),
  Object.freeze({
    packageName: "bullmq",
    category: "external-state-client",
    aotBlockerKind: "soft-slow-path",
    replacement: "@Job (PGMQ)",
    suggestion: "Use governed `@Job` handlers backed by PGMQ instead of `bullmq`.",
  }),
  Object.freeze({
    packageName: "depd",
    category: "dynamic-eval",
    aotBlockerKind: "hard-runtime-blocker",
    replacement: "native console.warn / compiler @Deprecated metadata",
    suggestion: "Replace `eval`/`new Function`-based `depd` with native `console.warn` or compiler `@Deprecated` metadata.",
  }),
]);

export interface LegacyAotPackageAutofix {
  readonly kind: LegacyAotImportAutofixKind;
  readonly localIdentifier?: string;
  readonly specifier: string;
}

export interface LegacyAotViolation {
  readonly file: string;
  readonly line: number;
  readonly kind: "legacy-package" | "cjs-syntax";
  readonly specifier?: string;
  readonly packageName?: string;
  readonly replacement?: string;
  readonly message: string;
  readonly suggestion: string;
  readonly autofix?: LegacyAotPackageAutofix;
}

export interface ScanLegacyAotPackageInput {
  readonly file: string;
  readonly content: string;
  readonly allowPackages?: ReadonlySet<string>;
  readonly extraPackages?: Readonly<Record<string, string>>;
  readonly forbidCjsSyntax?: boolean;
}

function lineNumberAt(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i += 1) {
    if (text[i] === "\n") line += 1;
  }
  return line;
}

function matchPackageRoot(specifier: string, packageName: string): boolean {
  return specifier === packageName || specifier.startsWith(`${packageName}/`);
}

function isTypeOnlyImportOrExportClause(clauseRaw: string): boolean {
  const clause = clauseRaw.trim();
  if (/^type\b/u.test(clause)) {
    // Handles `import type Foo from ...`, `import type { A } from ...`, `export type { A } from ...`
    return true;
  }
  // Handles `import { type A, type B } from ...` (all specifiers type-only)
  const namedOnly = /^\{([\s\S]*)\}$/u.exec(clause);
  if (!namedOnly) return false;
  const inner = (namedOnly[1] ?? "").trim();
  if (!inner) return true;
  const parts = inner.split(",").map((part) => part.trim()).filter(Boolean);
  return parts.length > 0 && parts.every((part) => /^type\s+/u.test(part));
}

function deriveImportAutofix(
  statementKind: "import" | "export" | "require" | "side-effect-import",
  clauseRaw: string,
  specifier: string,
  autofixKind: LegacyAotImportAutofixKind | undefined,
): LegacyAotPackageAutofix | undefined {
  if (!autofixKind) return undefined;
  if (autofixKind === "strip-dotenv-config") {
    if (statementKind === "side-effect-import" && specifier === "dotenv/config") {
      return { kind: "strip-dotenv-config", specifier };
    }
    return undefined;
  }
  if (autofixKind === "uuid-v4-to-webcrypto") {
    if (statementKind !== "import" || specifier !== "uuid") return undefined;
    const namedMatch = /^\{\s*v4(?:\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*))?\s*\}$/u.exec(clauseRaw.trim());
    if (!namedMatch) return undefined;
    const localIdentifier = namedMatch[1] ?? "v4";
    return { kind: "uuid-v4-to-webcrypto", localIdentifier, specifier };
  }
  if (autofixKind === "fetch-polyfill-to-globalthis") {
    if (statementKind !== "import") return undefined;
    if (specifier !== "node-fetch" && specifier !== "cross-fetch" && specifier !== "isomorphic-fetch") {
      return undefined;
    }
    const defaultMatch = /^([A-Za-z_$][A-Za-z0-9_$]*)$/u.exec(clauseRaw.trim());
    if (!defaultMatch || !defaultMatch[1]) return undefined;
    return {
      kind: "fetch-polyfill-to-globalthis",
      localIdentifier: defaultMatch[1],
      specifier,
    };
  }
  return undefined;
}

export function scanLegacyAotPackageAndCjsViolations(
  input: ScanLegacyAotPackageInput,
): LegacyAotViolation[] {
  const rustResult = scanLegacyAotWithRustSync(input);
  if (rustResult !== null) return rustResult;
  const violations: LegacyAotViolation[] = [];
  const allowPackages = input.allowPackages ?? new Set<string>();
  const forbidCjsSyntax = input.forbidCjsSyntax !== false;

  const catalogByPackage = new Map<string, LegacyAotPackageReplacementSpec>();
  for (const spec of BACKEND_LEGACY_AOT_PACKAGE_CATALOG) {
    catalogByPackage.set(spec.packageName, spec);
  }
  if (input.extraPackages) {
    for (const [pkg, replacement] of Object.entries(input.extraPackages)) {
      catalogByPackage.set(pkg, {
        packageName: pkg,
        category: "legacy-cjs-util",
        aotBlockerKind: "soft-slow-path",
        replacement,
        suggestion: `Replace forbidden package \`${pkg}\` with \`${replacement}\`.`,
      });
    }
  }

  const withoutComments = stripJsComments(input.content);
  const findSpec = (specifier: string): LegacyAotPackageReplacementSpec | undefined => {
    for (const [pkgName, spec] of catalogByPackage.entries()) {
      if (allowPackages.has(pkgName) || allowPackages.has(specifier)) continue;
      if (matchPackageRoot(specifier, pkgName)) return spec;
    }
    return undefined;
  };

  // Match static import ... from "spec", export { ... } / export * from "spec", and import "spec".
  const staticImportRe =
    /(?:^|\n)[ \t]*(?:(import)\s+([^;]+?)\s+from\s+["']([^"']+)["']|(export)\s+((?:type\s+)?(?:\*(?:\s+as\s+[A-Za-z_$][A-Za-z0-9_$]*)?|\{[^}]*\}))\s+from\s+["']([^"']+)["']|(import)\s+["']([^"']+)["'])/gu;
  let match: RegExpExecArray | null;
  while ((match = staticImportRe.exec(withoutComments)) !== null) {
    const stmtOffset = match.index + (match[0].startsWith("\n") ? 1 : 0);
    const line = lineNumberAt(withoutComments, stmtOffset);
    if (match[1] !== undefined && match[3] !== undefined) {
      const clause = match[2] ?? "";
      const specifier = match[3];
      if (isTypeOnlyImportOrExportClause(clause)) continue;
      const spec = findSpec(specifier);
      if (!spec) continue;
      const autofix = deriveImportAutofix("import", clause, specifier, spec.autofixKind);
      violations.push({
        file: input.file,
        line,
        kind: "legacy-package",
        specifier,
        packageName: spec.packageName,
        replacement: spec.replacement,
        message: `Legacy non-AOT package "${specifier}" is forbidden; replace with ${spec.replacement}.`,
        suggestion: spec.suggestion,
        ...(autofix ? { autofix } : {}),
      });
    } else if (match[4] !== undefined && match[6] !== undefined) {
      const clause = match[5] ?? "";
      const specifier = match[6];
      if (isTypeOnlyImportOrExportClause(clause)) continue;
      const spec = findSpec(specifier);
      if (!spec) continue;
      violations.push({
        file: input.file,
        line,
        kind: "legacy-package",
        specifier,
        packageName: spec.packageName,
        replacement: spec.replacement,
        message: `Legacy non-AOT re-export "${specifier}" is forbidden; replace with ${spec.replacement}.`,
        suggestion: spec.suggestion,
      });
    } else if (match[7] !== undefined && match[8] !== undefined) {
      const specifier = match[8];
      const spec = findSpec(specifier);
      if (!spec) continue;
      const autofix = deriveImportAutofix("side-effect-import", "", specifier, spec.autofixKind);
      violations.push({
        file: input.file,
        line,
        kind: "legacy-package",
        specifier,
        packageName: spec.packageName,
        replacement: spec.replacement,
        message: `Legacy non-AOT side-effect import "${specifier}" is forbidden; replace with ${spec.replacement}.`,
        suggestion: spec.suggestion,
        ...(autofix ? { autofix } : {}),
      });
    }
  }

  const requireLiteralRe = /(?:^|[^.\w$])require\s*\(\s*["']([^"']+)["']\s*\)/gu;
  while ((match = requireLiteralRe.exec(withoutComments)) !== null) {
    const specifier = match[1];
    if (!specifier) continue;
    const spec = findSpec(specifier);
    if (!spec) continue;
    const line = lineNumberAt(withoutComments, match.index);
    violations.push({
      file: input.file,
      line,
      kind: "legacy-package",
      specifier,
      packageName: spec.packageName,
      replacement: spec.replacement,
      message: `Legacy non-AOT CommonJS dependency "${specifier}" is forbidden; replace with ${spec.replacement}.`,
      suggestion: spec.suggestion,
    });
  }

  if (forbidCjsSyntax) {
    const executableOnly = stripJsCommentsAndStringPayloads(input.content);
    const cjsCallRe = /(?:^|[^.\w$])(require)\s*\(/gu;
    while ((match = cjsCallRe.exec(executableOnly)) !== null) {
      const prefix = executableOnly.slice(Math.max(0, match.index - 24), match.index + match[0].length);
      if (/\b(?:function|async|class|public|private|protected|readonly|static)\s+require\s*\($/u.test(prefix)) {
        continue;
      }
      const line = lineNumberAt(executableOnly, match.index + (match[0].length - match[1]!.length - 1));
      violations.push({
        file: input.file,
        line,
        kind: "cjs-syntax",
        message: "CommonJS `require(...)` syntax is forbidden in Pure-ESM AOT backend sources.",
        suggestion: "Replace `require(...)` with static ESM `import` declarations.",
      });
    }

    const moduleExportsRe = /(?:^|[^\w$])module\.exports\b/gu;
    while ((match = moduleExportsRe.exec(executableOnly)) !== null) {
      const line = lineNumberAt(executableOnly, match.index);
      violations.push({
        file: input.file,
        line,
        kind: "cjs-syntax",
        message: "CommonJS `module.exports` assignment is forbidden in Pure-ESM AOT backend sources.",
        suggestion: "Replace `module.exports` with ESM `export` / `export default` declarations.",
      });
    }

    const exportsAssignRe = /(?:^|[^\w$])exports\.[A-Za-z_$][A-Za-z0-9_$]*\s*=/gu;
    while ((match = exportsAssignRe.exec(executableOnly)) !== null) {
      const line = lineNumberAt(executableOnly, match.index);
      violations.push({
        file: input.file,
        line,
        kind: "cjs-syntax",
        message: "CommonJS `exports.<name> = ...` assignment is forbidden in Pure-ESM AOT backend sources.",
        suggestion: "Replace `exports.<name> = ...` with named ESM `export const` / `export function` declarations.",
      });
    }
  }

  return violations.sort((a, b) => a.line - b.line || a.kind.localeCompare(b.kind));
}

export interface MonomorphicShapeViolation {
  readonly file: string;
  readonly line: number;
  readonly kind: "delete-property" | "divergent-return-shape";
  readonly message: string;
  readonly suggestion: string;
  readonly canonicalKeys?: readonly string[];
  readonly actualKeys?: readonly string[];
  readonly firstLine?: number;
  readonly pureValues?: boolean;
}

export interface ScanMonomorphicShapeInput {
  readonly file: string;
  readonly content: string;
  readonly checkDeleteOperator?: boolean;
  readonly checkReturnFieldOrder?: boolean;
}

interface LexToken {
  readonly kind: "id" | "str" | "num" | "regex" | "punct" | "tmpl";
  readonly text: string;
  readonly line: number;
}

const REGEX_PRECEDING_KEYWORDS_LOCAL = new Set([
  "return",
  "throw",
  "case",
  "delete",
  "void",
  "typeof",
  "instanceof",
  "in",
  "of",
  "new",
  "yield",
  "await",
  "else",
  "do",
]);

const NON_FUNCTION_PAREN_KEYWORDS = new Set([
  "if",
  "for",
  "while",
  "switch",
  "catch",
  "with",
]);

const IMPURE_VALUE_KEYWORDS = new Set([
  "new",
  "await",
  "yield",
  "delete",
  "function",
  "class",
  "async",
  "typeof",
  "void",
]);

const MULTI_CHAR_PUNCTS = [
  "===",
  "!==",
  "...",
  "??=",
  "&&=",
  "||=",
  ">>>",
  "==",
  "!=",
  "<=",
  ">=",
  "=>",
  "&&",
  "||",
  "??",
  "?.",
  "++",
  "--",
  "+=",
  "-=",
  "*=",
  "/=",
] as const;

function tokenizeJsForShapeScan(source: string): LexToken[] {
  const tokens: LexToken[] = [];
  const templateBraceDepths: number[] = [];
  let braceDepth = 0;
  let line = 1;
  let i = 0;
  const len = source.length;

  const canStartRegex = (): boolean => {
    const prev = tokens[tokens.length - 1];
    if (!prev) return true;
    if (prev.kind === "id") return REGEX_PRECEDING_KEYWORDS_LOCAL.has(prev.text);
    if (prev.kind === "punct") {
      if (prev.text === "++" || prev.text === "--" || prev.text === ")" || prev.text === "]" || prev.text === "}") {
        return false;
      }
      return "([{:;,=?!&|^~<>+-*%".includes(prev.text[prev.text.length - 1] ?? "");
    }
    return false;
  };

  const scanTemplateBody = (): void => {
    const startLine = line;
    let body = "`";
    while (i < len) {
      const c = source[i]!;
      if (c === "\n") line += 1;
      if (c === "\\") {
        body += c;
        if (i + 1 < len) {
          if (source[i + 1] === "\n") line += 1;
          body += source[i + 1]!;
        }
        i += 2;
        continue;
      }
      if (c === "`") {
        body += "`";
        i += 1;
        tokens.push({ kind: "tmpl", text: body, line: startLine });
        return;
      }
      if (c === "$" && source[i + 1] === "{") {
        tokens.push({ kind: "tmpl", text: body, line: startLine });
        tokens.push({ kind: "punct", text: "${", line });
        i += 2;
        templateBraceDepths.push(braceDepth);
        braceDepth += 1;
        return;
      }
      body += c;
      i += 1;
    }
    tokens.push({ kind: "tmpl", text: body, line: startLine });
  };

  while (i < len) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (ch === "\n") {
      line += 1;
      i += 1;
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\r") {
      i += 1;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < len && source[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < len && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") line += 1;
        i += 1;
      }
      i += 2;
      continue;
    }
    if (ch === "/" && next !== "/" && next !== "*" && canStartRegex()) {
      let j = i + 1;
      let inCharClass = false;
      let closed = false;
      while (j < len) {
        const rc = source[j]!;
        if (rc === "\n" || rc === "\r") break;
        if (rc === "\\") {
          j += 2;
          continue;
        }
        if (rc === "[") inCharClass = true;
        else if (rc === "]") inCharClass = false;
        else if (rc === "/" && !inCharClass) {
          j += 1;
          while (j < len && /[A-Za-z]/u.test(source[j]!)) j += 1;
          closed = true;
          break;
        }
        j += 1;
      }
      if (closed) {
        tokens.push({ kind: "regex", text: source.slice(i, j), line });
        i = j;
        continue;
      }
    }
    if (ch === "\"" || ch === "'") {
      const quote = ch;
      const start = i;
      const startLine = line;
      i += 1;
      while (i < len) {
        const cur = source[i]!;
        if (cur === "\n") line += 1;
        if (cur === "\\") {
          if (i + 1 < len && source[i + 1] === "\n") line += 1;
          i += 2;
          continue;
        }
        if (cur === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      tokens.push({ kind: "str", text: source.slice(start, i), line: startLine });
      continue;
    }
    if (ch === "`") {
      i += 1;
      scanTemplateBody();
      continue;
    }
    if (ch === "{") {
      braceDepth += 1;
      tokens.push({ kind: "punct", text: "{", line });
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
        tokens.push({ kind: "punct", text: "}", line });
        i += 1;
        scanTemplateBody();
        continue;
      }
      tokens.push({ kind: "punct", text: "}", line });
      i += 1;
      continue;
    }
    if (/[0-9]/u.test(ch)) {
      const start = i;
      i += 1;
      while (i < len && /[0-9A-Za-z_.]/.test(source[i]!)) i += 1;
      tokens.push({ kind: "num", text: source.slice(start, i), line });
      continue;
    }
    if (/[A-Za-z_$]/u.test(ch)) {
      const start = i;
      i += 1;
      while (i < len && /[A-Za-z0-9_$]/u.test(source[i]!)) i += 1;
      tokens.push({ kind: "id", text: source.slice(start, i), line });
      continue;
    }
    let matchedMulti: string | undefined;
    for (const op of MULTI_CHAR_PUNCTS) {
      if (source.startsWith(op, i)) {
        matchedMulti = op;
        break;
      }
    }
    if (matchedMulti) {
      tokens.push({ kind: "punct", text: matchedMulti, line });
      i += matchedMulti.length;
      continue;
    }
    tokens.push({ kind: "punct", text: ch, line });
    i += 1;
  }
  return tokens;
}

function unquoteStringToken(token: LexToken): string {
  if (token.kind !== "str" || token.text.length < 2) return token.text;
  return token.text.slice(1, -1);
}

function isPurePropertyValueTokens(slice: readonly LexToken[]): boolean {
  if (slice.length === 0) return false;
  let i = 0;
  while (i < slice.length) {
    const tok = slice[i]!;
    if (tok.kind === "punct" && (tok.text === "+" || tok.text === "-" || tok.text === "!")) {
      i += 1;
      continue;
    }
    break;
  }
  if (i >= slice.length) return false;
  const first = slice[i]!;
  if (first.kind === "num" || first.kind === "str" || first.kind === "regex") {
    return i === slice.length - 1;
  }
  if (first.kind !== "id" || IMPURE_VALUE_KEYWORDS.has(first.text)) {
    return false;
  }
  i += 1;
  while (i < slice.length) {
    const dot = slice[i]!;
    if (dot.kind !== "punct" || (dot.text !== "." && dot.text !== "?.")) return false;
    const next = slice[i + 1];
    if (!next || next.kind !== "id") return false;
    i += 2;
  }
  return true;
}

function parseReturnedObjectLiteral(
  tokens: readonly LexToken[],
  openBraceIndex: number,
): { readonly keys: readonly string[]; readonly pureValues: boolean } | null {
  let depthParen = 0;
  let depthBracket = 0;
  let depthBrace = 0;
  const properties: LexToken[][] = [];
  let current: LexToken[] = [];

  let i = openBraceIndex + 1;
  for (; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok.kind === "punct") {
      if (tok.text === "(") depthParen += 1;
      else if (tok.text === ")") depthParen = Math.max(0, depthParen - 1);
      else if (tok.text === "[") depthBracket += 1;
      else if (tok.text === "]") depthBracket = Math.max(0, depthBracket - 1);
      else if (tok.text === "{" || tok.text === "${") depthBrace += 1;
      else if (tok.text === "}") {
        if (depthParen === 0 && depthBracket === 0 && depthBrace === 0) {
          if (current.length > 0) properties.push(current);
          break;
        }
        depthBrace = Math.max(0, depthBrace - 1);
      } else if (tok.text === "," && depthParen === 0 && depthBracket === 0 && depthBrace === 0) {
        if (current.length > 0) properties.push(current);
        current = [];
        continue;
      }
    }
    current.push(tok);
  }
  if (i >= tokens.length || properties.length < 2) return null;

  const keys: string[] = [];
  const seenKeys = new Set<string>();
  let pureValues = true;

  for (const prop of properties) {
    const first = prop[0];
    if (!first) return null;
    if (first.kind === "punct" && first.text === "...") return null;
    if (first.kind !== "id" && first.kind !== "str") return null;
    const keyName = first.kind === "str" ? unquoteStringToken(first) : first.text;
    if (!keyName || seenKeys.has(keyName)) return null;
    seenKeys.add(keyName);

    if (prop.length === 1) {
      if (first.kind !== "id") return null;
      keys.push(keyName);
      continue;
    }
    const second = prop[1];
    if (!second || second.kind !== "punct" || second.text !== ":") {
      // Skip object methods / getters / setters.
      return null;
    }
    keys.push(keyName);
    if (!isPurePropertyValueTokens(prop.slice(2))) {
      pureValues = false;
    }
  }

  return { keys, pureValues };
}

function isFunctionOpeningBrace(tokens: readonly LexToken[], braceIndex: number): boolean {
  const prev = tokens[braceIndex - 1];
  if (!prev) return false;
  if (prev.kind === "punct" && prev.text === "=>") return true;

  // Walk backwards across optional TypeScript return type annotation (`): Foo<Bar> {`)
  let cursor = braceIndex - 1;
  let angleDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  while (cursor >= 0) {
    const tok = tokens[cursor]!;
    if (tok.kind === "punct") {
      if (tok.text === ")") {
        if (angleDepth === 0 && bracketDepth === 0 && parenDepth === 0) {
          break;
        }
        parenDepth += 1;
      } else if (tok.text === "(") {
        parenDepth = Math.max(0, parenDepth - 1);
      } else if (tok.text === ">") {
        angleDepth += 1;
      } else if (tok.text === "<") {
        angleDepth = Math.max(0, angleDepth - 1);
      } else if (tok.text === "]") {
        bracketDepth += 1;
      } else if (tok.text === "[") {
        bracketDepth = Math.max(0, bracketDepth - 1);
      } else if (tok.text === ";" || tok.text === "{" || tok.text === "}" || tok.text === ",") {
        return false;
      } else if (tok.text === "=" || tok.text === "=>") {
        return false;
      }
    }
    cursor -= 1;
  }
  const closeParen = tokens[cursor];
  if (!closeParen || closeParen.kind !== "punct" || closeParen.text !== ")") return false;

  // Find matching `(`
  let depth = 1;
  let openParenIdx = cursor - 1;
  while (openParenIdx >= 0 && depth > 0) {
    const t = tokens[openParenIdx]!;
    if (t.kind === "punct" && t.text === ")") depth += 1;
    else if (t.kind === "punct" && t.text === "(") depth -= 1;
    openParenIdx -= 1;
  }
  if (depth !== 0) return false;
  const beforeParen = tokens[openParenIdx];
  if (!beforeParen) return false;

  if (beforeParen.kind === "id") {
    if (NON_FUNCTION_PAREN_KEYWORDS.has(beforeParen.text)) return false;
    if (beforeParen.text === "function") return true;
    const prevOfName = tokens[openParenIdx - 1];
    if (prevOfName && prevOfName.kind === "id" && prevOfName.text === "function") return true;
    if (prevOfName && prevOfName.kind === "punct" && prevOfName.text === "*") return true;
    // Class/object method: preceded by `{`, `}`, `;`, `,`, `async`, `static`, `public`, `private`, `protected`, `override`, `get`, `set`, or `)` (decorator)
    if (
      !prevOfName
      || (prevOfName.kind === "punct" && ["{", "}", ";", ",", ")"].includes(prevOfName.text))
      || (prevOfName.kind === "id" && ["async", "static", "public", "private", "protected", "override", "get", "set", "declare"].includes(prevOfName.text))
    ) {
      return true;
    }
    return false;
  }
  if (beforeParen.kind === "punct" && beforeParen.text === ">") {
    // Generic function/method signature `fn<T>(...) {`
    return true;
  }
  if (beforeParen.kind === "punct" && beforeParen.text === "*") {
    return true;
  }
  return false;
}

function isPropertyDeleteExpression(tokens: readonly LexToken[], deleteIndex: number): boolean {
  const prev = tokens[deleteIndex - 1];
  if (prev && prev.kind === "punct" && (prev.text === "." || prev.text === "?.")) return false;
  const next = tokens[deleteIndex + 1];
  if (!next) return false;
  // Object property named `delete: value` or `delete() {}`
  if (next.kind === "punct" && (next.text === ":" || next.text === "(" || next.text === ",")) return false;
  if (next.kind !== "id") return false;

  let i = deleteIndex + 2;
  let sawPropertyAccess = false;
  while (i < tokens.length) {
    const tok = tokens[i]!;
    if (tok.kind === "punct" && (tok.text === "." || tok.text === "?.")) {
      sawPropertyAccess = true;
      const member = tokens[i + 1];
      if (!member || member.kind !== "id") break;
      i += 2;
      continue;
    }
    if (tok.kind === "punct" && tok.text === "[") {
      sawPropertyAccess = true;
      let bracketDepth = 1;
      i += 1;
      while (i < tokens.length && bracketDepth > 0) {
        const inner = tokens[i]!;
        if (inner.kind === "punct" && inner.text === "[") bracketDepth += 1;
        else if (inner.kind === "punct" && inner.text === "]") bracketDepth -= 1;
        i += 1;
      }
      continue;
    }
    break;
  }
  return sawPropertyAccess;
}

interface ScopeFrame {
  readonly kind: "fn" | "block";
  readonly seenShapes?: Map<string, { readonly keys: readonly string[]; readonly line: number }>;
}

export function scanMonomorphicShapeViolations(
  input: ScanMonomorphicShapeInput,
): MonomorphicShapeViolation[] {
  const rustResult = scanMonomorphicShapesWithRustSync(input);
  if (rustResult !== null) return rustResult;
  const checkDeleteOperator = input.checkDeleteOperator !== false;
  const checkReturnFieldOrder = input.checkReturnFieldOrder !== false;
  const tokens = tokenizeJsForShapeScan(input.content);
  const violations: MonomorphicShapeViolation[] = [];
  const scopes: ScopeFrame[] = [
    { kind: "fn", seenShapes: new Map() },
  ];

  const currentFnScope = (): ScopeFrame | undefined => {
    for (let s = scopes.length - 1; s >= 0; s -= 1) {
      if (scopes[s]?.kind === "fn") return scopes[s];
    }
    return undefined;
  };

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (checkDeleteOperator && tok.kind === "id" && tok.text === "delete") {
      if (isPropertyDeleteExpression(tokens, i)) {
        violations.push({
          file: input.file,
          line: tok.line,
          kind: "delete-property",
          message: "Dynamic `delete` operator deoptimizes JSC object Hidden Class / Structure ID into dictionary mode.",
          suggestion: "Construct a fresh fixed-shape object literal (setting optional fields to `undefined` or omitting via a canonical materializer) instead of mutating with `delete`.",
        });
      }
      continue;
    }

    if (checkReturnFieldOrder && tok.kind === "id" && tok.text === "return") {
      const prev = tokens[i - 1];
      const next = tokens[i + 1];
      if (
        (!prev || (prev.kind !== "punct" || (prev.text !== "." && prev.text !== "?.")))
        && next
        && next.kind === "punct"
        && next.text === "{"
        && next.line === tok.line
      ) {
        const parsed = parseReturnedObjectLiteral(tokens, i + 1);
        const fnScope = currentFnScope();
        if (parsed && fnScope?.seenShapes) {
          const signature = [...parsed.keys].sort().join("\0");
          const existing = fnScope.seenShapes.get(signature);
          if (!existing) {
            fnScope.seenShapes.set(signature, { keys: parsed.keys, line: tok.line });
          } else if (existing.keys.join("\0") !== parsed.keys.join("\0")) {
            violations.push({
              file: input.file,
              line: tok.line,
              kind: "divergent-return-shape",
              message: `Returned object literal keys { ${parsed.keys.join(", ")} } diverge from canonical branch order { ${existing.keys.join(", ")} } (line ${existing.line}), causing polymorphic JSC Structure IDs.`,
              suggestion: `Return object properties in the canonical order { ${existing.keys.join(", ")} } or use compileCanonicalObjectMaterializer.`,
              canonicalKeys: [...existing.keys],
              actualKeys: [...parsed.keys],
              firstLine: existing.line,
              pureValues: parsed.pureValues,
            });
          }
        }
      }
    }

    if (tok.kind === "punct" && (tok.text === "{" || tok.text === "${")) {
      if (tok.text === "{" && isFunctionOpeningBrace(tokens, i)) {
        scopes.push({ kind: "fn", seenShapes: new Map() });
      } else {
        scopes.push({ kind: "block" });
      }
    } else if (tok.kind === "punct" && tok.text === "}") {
      if (scopes.length > 1) {
        scopes.pop();
      }
    }
  }

  return violations.sort((a, b) => a.line - b.line || a.kind.localeCompare(b.kind));
}
