/**
 * Universal Stage-1 / Stage-2 self-contained & zero-eval JavaScript bundle verifier
 * shared across `delivery-bundle.ts`, `edge-bundle.ts`, and `standalone-binary.ts`.
 *
 * Enforces:
 * - Zero dynamic code generation (`new Function(...)`, direct `eval(...)`, `node:vm`)
 * - Zero dynamic `import(...)` expressions
 * - Zero native addon loaders (`process.dlopen`, `bun:ffi`, `.node` binaries)
 * - Self-contained bundle imports (only Node builtins and non-FFI `bun`/`bun:*` allowed)
 * - Optional strict zero-Elysia enforcement (`ElysiaAdapter` rejected on `bun-native` / Edge AOT)
 */
import { realpathSync } from "node:fs";
import { isBuiltin } from "node:module";
import { checkPortabilityWithRustSync, verifyZeroEvalWithRustSync } from "./rust-ast-engine";

export type ZeroEvalBundleViolationCode =
  | "DYNAMIC_FUNCTION_CONSTRUCTOR"
  | "DIRECT_EVAL_CALL"
  | "VM_CODEGEN_IMPORT"
  | "DYNAMIC_IMPORT"
  | "NATIVE_ADDON_LOAD"
  | "EXTERNAL_PACKAGE_IMPORT"
  | "ELYSIA_RUNTIME_ADAPTER";

export class ZeroEvalBundleVerificationError extends Error {
  readonly code: ZeroEvalBundleViolationCode;
  readonly label: string;

  constructor(code: ZeroEvalBundleViolationCode, label: string, message: string) {
    super(message);
    this.name = "ZeroEvalBundleVerificationError";
    this.code = code;
    this.label = label;
  }
}

export interface VerifySelfContainedZeroEvalOptions {
  /** Human-readable bundle or target label for diagnostics. */
  readonly label: string;
  /** Reject `new Function(...)`, direct `eval(...)`, and `node:vm` imports (default: `true`). */
  readonly disallowEval?: boolean;
  /** Reject dynamic `import(...)` calls (default: `true`). */
  readonly disallowDynamicImport?: boolean;
  /** Reject `.node` native addons, `process.dlopen`, and `bun:ffi` (default: `true`). */
  readonly disallowNativeAddons?: boolean;
  /** Reject any external non-builtin `import` / `export` / `require` specifiers (default: `true`). */
  readonly requireSelfContained?: boolean;
  /** Reject bundled `ElysiaAdapter` runtime classes (default: `true`). */
  readonly disallowElysiaAdapter?: boolean;
}

export interface VerifiedZeroEvalBundleSummary {
  readonly runtimeImports: readonly string[];
}

const DYNAMIC_FUNCTION_CONSTRUCTOR_PATTERN =
  /(?:(?:^|[^.\w$])(?:new\s+)?Function|\b(?:globalThis|global|window|self)\s*\.\s*Function|\(\s*0\s*,\s*(?:(?:globalThis|global|window|self)\s*\.\s*)?Function\s*\))\s*\(/u;
const DIRECT_EVAL_CALL_PATTERN =
  /(?:(?:^|[^.\w$])eval|\b(?:globalThis|global|window|self)\s*\.\s*eval|\(\s*0\s*,\s*(?:(?:globalThis|global|window|self)\s*\.\s*)?eval\s*\))\s*\(/u;
const COMPUTED_GLOBAL_EVAL_PATTERN =
  /\b(?:globalThis|global|window|self)\s*\[\s*(["'])eval\1\s*\]/u;
const COMPUTED_GLOBAL_FUNCTION_PATTERN =
  /\b(?:globalThis|global|window|self)\s*\[\s*(["'])Function\1\s*\]/u;
const REFLECT_CONSTRUCT_FUNCTION_PATTERN =
  /\bReflect\s*(?:\.\s*construct|\[\s*(["'])construct\1\s*\])\s*\(\s*(?:(?:globalThis|global|window|self)\s*\.\s*)?Function\b/u;
const REFLECT_APPLY_EVAL_PATTERN =
  /\bReflect\s*(?:\.\s*apply|\[\s*(["'])apply\1\s*\])\s*\(\s*(?:(?:globalThis|global|window|self)\s*\.\s*)?eval\s*,/u;
const DYNAMIC_ASYNC_FUNCTION_PATTERN =
  /(?:(?:^|[^.\w$])(?:new\s+)?(?:AsyncFunction|GeneratorFunction|AsyncGeneratorFunction)\s*\(|\b(?:globalThis|global|window|self)\s*\.\s*(?:AsyncFunction|GeneratorFunction|AsyncGeneratorFunction)\s*\()/u;
const PROTOTYPE_CONSTRUCTOR_PATTERN =
  /(?:=>\s*\{[^}]*\}|function\s*\*?\s*(?:[A-Za-z_$][\w$]*)?\s*\([^)]*\)\s*\{[^}]*\})\s*\)?\s*\.\s*constructor\s*\(/u;
const STRING_TIMER_CALL_PATTERN =
  /\b(?:setTimeout|setInterval)\s*\(\s*(?:"|'|`)/u;
const DYNAMIC_IMPORT_CALL_PATTERN = /(?:^|[^.\w$])import\s*\(/u;
const DYNAMIC_REQUIRE_CALL_PATTERN = /(?:^|[^.\w$])(?:__require|require)\s*\(\s*[^"'\s)]/u;
const IMPORT_META_REQUIRE_DYNAMIC_PATTERN = /\bimport\.meta\.require\s*\(\s*[^"'\s)]/u;
const IMPORT_META_REQUIRE_LITERAL_PATTERN = /\bimport\.meta\.require\s*\(\s*(["'])([^"']*)\1\s*\)/gu;
const CUSTOM_REQUIRE_LITERAL_PATTERN = /\b__require\s*\(\s*(["'])([^"']*)\1\s*\)/gu;
const DLOPEN_CALL_PATTERN = /\bdlopen\s*\(/u;
const ELYSIA_RUNTIME_MARKER_PATTERN = /\bElysiaAdapter\b/u;
const VM_BUILTIN_SPECIFIER_PATTERN = /^(?:node:)?vm(?:\/promises)?$/u;
const FFI_BUILTIN_SPECIFIER_PATTERN = /^bun:ffi$/u;
const NATIVE_NODE_ADDON_PATTERN = /\.node(?:[?#].*)?$/iu;

const REGEX_PRECEDING_KEYWORDS = new Set([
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

const CONTROL_PAREN_KEYWORDS: Record<string, true> = {
  if: true,
  while: true,
  for: true,
  with: true,
  switch: true,
  catch: true,
};

function tryMaskRegexLiteral(source: string, slashIndex: number): { nextIndex: number; masked: string } | null {
  const len = source.length;
  let j = slashIndex + 1;
  let inCharClass = false;
  while (j < len) {
    const rc = source[j]!;
    if (rc === "\n" || rc === "\r") return null;
    if (rc === "\\") {
      if (j + 1 >= len || source[j + 1] === "\n" || source[j + 1] === "\r") return null;
      j += 2;
      continue;
    }
    if (rc === "[") {
      inCharClass = true;
      j += 1;
      continue;
    }
    if (rc === "]") {
      inCharClass = false;
      j += 1;
      continue;
    }
    if (rc === "/" && !inCharClass) {
      let end = j + 1;
      while (end < len && /[A-Za-z]/u.test(source[end]!)) end += 1;
      const bodyLen = Math.max(1, j - slashIndex - 1);
      return {
        nextIndex: end,
        masked: `/${" ".repeat(bodyLen)}/${source.slice(j + 1, end)}`,
      };
    }
    j += 1;
  }
  return null;
}

function scanJsLexically(source: string, maskLiterals: boolean): string {
  const out: string[] = [];
  const templateBraceDepths: number[] = [];
  const parenControlStack: boolean[] = [];
  let braceDepth = 0;
  let prevToken = "";
  let prevWord = "";
  let i = 0;
  const len = source.length;

  const canStartRegex = (): boolean => {
    if (prevToken === "") return true;
    if (prevWord !== "") return REGEX_PRECEDING_KEYWORDS.has(prevWord);
    if (prevToken === "control-)") return true;
    if (prevToken === "++" || prevToken === "--") return false;
    return "([{:;,=?!&|^~<>+-*%".includes(prevToken);
  };

  const consumeTemplateBody = (): void => {
    while (i < len) {
      const c = source[i]!;
      if (c === "\\") {
        if (maskLiterals) {
          out.push("  ");
        } else {
          out.push(c);
          if (i + 1 < len) out.push(source[i + 1]!);
        }
        i += 2;
        continue;
      }
      if (c === "`") {
        out.push("`");
        prevToken = "`";
        prevWord = "";
        i += 1;
        return;
      }
      if (c === "$" && source[i + 1] === "{") {
        out.push("${");
        prevToken = "{";
        prevWord = "";
        i += 2;
        templateBraceDepths.push(braceDepth);
        braceDepth += 1;
        return;
      }
      out.push(maskLiterals ? (c === "\n" ? "\n" : " ") : c);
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
    if (ch === "/" && next !== "/" && next !== "*" && canStartRegex()) {
      const maskedRegex = tryMaskRegexLiteral(source, i);
      if (maskedRegex) {
        out.push(maskLiterals ? maskedRegex.masked : source.slice(i, maskedRegex.nextIndex));
        prevToken = "/";
        prevWord = "";
        i = maskedRegex.nextIndex;
        continue;
      }
    }
    if (ch === "\"" || ch === "'") {
      const quote = ch;
      out.push(quote);
      i += 1;
      while (i < len) {
        const cur = source[i]!;
        if (cur === "\\") {
          if (maskLiterals) {
            out.push("  ");
          } else {
            out.push(cur);
            if (i + 1 < len) out.push(source[i + 1]!);
          }
          i += 2;
          continue;
        }
        if (cur === quote) {
          out.push(quote);
          i += 1;
          break;
        }
        out.push(maskLiterals ? (cur === "\n" ? "\n" : " ") : cur);
        i += 1;
      }
      prevToken = quote;
      prevWord = "";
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
      prevToken = "{";
      prevWord = "";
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
      prevToken = "}";
      prevWord = "";
      i += 1;
      continue;
    }
    if (/\s/u.test(ch)) {
      out.push(ch);
      i += 1;
      continue;
    }
    if (/[A-Za-z_$]/u.test(ch)) {
      const start = i;
      i += 1;
      while (i < len && /[A-Za-z0-9_$]/u.test(source[i]!)) i += 1;
      const word = source.slice(start, i);
      out.push(word);
      prevToken = "id";
      prevWord = word;
      continue;
    }
    if (ch === "(") {
      parenControlStack.push(CONTROL_PAREN_KEYWORDS[prevWord] === true);
      out.push(ch);
      prevToken = "(";
      prevWord = "";
      i += 1;
      continue;
    }
    if (ch === ")") {
      const wasControl = parenControlStack.pop() ?? false;
      out.push(ch);
      prevToken = wasControl ? "control-)" : ")";
      prevWord = "";
      i += 1;
      continue;
    }
    if ((ch === "+" && next === "+") || (ch === "-" && next === "-")) {
      const op = `${ch}${next}`;
      out.push(op);
      prevToken = op;
      prevWord = "";
      i += 2;
      continue;
    }
    out.push(ch);
    prevToken = ch;
    prevWord = "";
    i += 1;
  }
  return out.join("");
}

/**
 * Masks comments, regex literal bodies, and non-interpolated string characters with spaces
 * while keeping `${...}` template expression payloads intact so zero-eval pattern scans never
 * false-positive on error messages or get desynchronized by quotes inside regex literals.
 */
export function stripJsCommentsAndStringPayloads(source: string): string {
  return scanJsLexically(source, true);
}

/**
 * Masks JS comments while preserving string, template, and regex literal payloads so
 * bundle portability checks can inspect emitted literals without tripping on bundler
 * debug comments or regex literals containing quotes/slashes.
 */
export function stripJsComments(source: string): string {
  return scanJsLexically(source, false);
}

function isAllowedRuntimeBuiltin(specifier: string): boolean {
  return isBuiltin(specifier) || specifier === "bun" || specifier.startsWith("bun:");
}

type BunImportScannerLoader = "js" | "jsx" | "ts" | "tsx";
const importScanners = new Map<
  BunImportScannerLoader,
  { scanImports(code: string): Iterable<{ kind: string; path: string }> }
>();

function detectImportScannerLoader(label?: string): BunImportScannerLoader {
  if (!label) return "js";
  const clean = label.split(/[?#]/u, 1)[0]?.toLowerCase() ?? "";
  if (clean.endsWith(".tsx")) return "tsx";
  if (clean.endsWith(".ts") || clean.endsWith(".mts") || clean.endsWith(".cts")) return "ts";
  if (clean.endsWith(".jsx")) return "jsx";
  return "js";
}

function scanJsImports(code: string, label?: string): Iterable<{ kind: string; path: string }> {
  if (typeof Bun === "undefined" || typeof Bun.Transpiler !== "function") return [];
  const loader = detectImportScannerLoader(label);
  let scanner = importScanners.get(loader);
  if (!scanner) {
    scanner = new Bun.Transpiler({ loader });
    importScanners.set(loader, scanner);
  }
  return scanner.scanImports(code);
}

function decodeJsLiteralEscapes(raw: string): string {
  return raw
    .replace(/\\u\{([0-9a-fA-F]+)\}/gu, (_m, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/\\u([0-9a-fA-F]{4})/gu, (_m, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
    .replace(/\\x([0-9a-fA-F]{2})/gu, (_m, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
}

const COMPUTED_GLOBAL_KEY_PATTERN =
  /\b(?:globalThis|global|window|self)\s*\[\s*(["'`])((?:\\.|[^\\"'`])+)\1\s*\]/gu;
const DESTRUCTURED_GLOBAL_EVAL_PATTERN =
  /\b(?:const|let|var)\s*\{[^}]*\beval\b[^}]*\}\s*=\s*(?:globalThis|global|window|self)\b/u;
const DESTRUCTURED_GLOBAL_FUNCTION_PATTERN =
  /\b(?:const|let|var)\s*\{[^}]*\bFunction\b[^}]*\}\s*=\s*(?:globalThis|global|window|self)\b/u;

function hasComputedGlobalCodegen(commentFreeCode: string, keyName: "eval" | "Function"): boolean {
  COMPUTED_GLOBAL_KEY_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = COMPUTED_GLOBAL_KEY_PATTERN.exec(commentFreeCode)) !== null) {
    const rawKey = match[2];
    if (rawKey !== undefined && decodeJsLiteralEscapes(rawKey) === keyName) return true;
  }
  return false;
}

/**
 * Synchronously verifies that a JavaScript bundle is self-contained, free of
 * dynamic code evaluation (`eval` / `new Function` / `node:vm`), free of dynamic
 * `import(...)`, and free of native `.node` / `dlopen` / `bun:ffi` addons.
 */
function formatZeroEvalViolationMessage(code: ZeroEvalBundleViolationCode, label: string): string {
  switch (code) {
    case "DYNAMIC_FUNCTION_CONSTRUCTOR":
      return `Bundle '${label}' retains dynamic 'new Function(...)' code generation forbidden under verifyZeroEval`;
    case "DIRECT_EVAL_CALL":
      return `Bundle '${label}' retains direct 'eval(...)' execution forbidden under verifyZeroEval`;
    case "VM_CODEGEN_IMPORT":
      return `Bundle '${label}' imports 'node:vm', which permits dynamic code evaluation forbidden under verifyZeroEval`;
    case "DYNAMIC_IMPORT":
      return `Bundle '${label}' contains a dynamic 'import(...)' expression forbidden in verified self-contained bundles`;
    case "NATIVE_ADDON_LOAD":
      return `Bundle '${label}' references native addon or FFI module ('dlopen(...)' / 'bun:ffi' / '.node') forbidden in verified bundles`;
    case "EXTERNAL_PACKAGE_IMPORT":
      return `Independent bundles ('${label}') cannot retain external package imports or non-static require(...) expressions.`;
    case "ELYSIA_RUNTIME_ADAPTER":
      return `Bundle '${label}' bundles runtime ElysiaAdapter code forbidden under verifyZeroEval; use @supacloud/host`;
  }
}

export function verifySelfContainedZeroEvalBundle(
  code: string,
  options: VerifySelfContainedZeroEvalOptions,
): VerifiedZeroEvalBundleSummary {
  const {
    label,
    disallowEval = true,
    disallowDynamicImport = true,
    disallowNativeAddons = true,
    requireSelfContained = true,
    disallowElysiaAdapter = true,
  } = options;

  const rustOutcome = verifyZeroEvalWithRustSync(code, {
    label,
    disallowEval,
    disallowDynamicImport,
    disallowNativeAddons,
    requireSelfContained,
    disallowElysiaAdapter,
  });
  if (rustOutcome !== null) {
    if (rustOutcome.ok) {
      return { runtimeImports: [...rustOutcome.runtimeImports].sort() };
    }
    const violation = rustOutcome.violation ?? "DIRECT_EVAL_CALL";
    throw new ZeroEvalBundleVerificationError(
      violation,
      label,
      formatZeroEvalViolationMessage(violation, label),
    );
  }

  const executableCode = stripJsCommentsAndStringPayloads(code);

  if (disallowEval) {
    const commentFreeCode = stripJsComments(code);
    if (
      DYNAMIC_FUNCTION_CONSTRUCTOR_PATTERN.test(executableCode)
      || DYNAMIC_ASYNC_FUNCTION_PATTERN.test(executableCode)
      || PROTOTYPE_CONSTRUCTOR_PATTERN.test(executableCode)
      || REFLECT_CONSTRUCT_FUNCTION_PATTERN.test(commentFreeCode)
      || COMPUTED_GLOBAL_FUNCTION_PATTERN.test(commentFreeCode)
      || hasComputedGlobalCodegen(commentFreeCode, "Function")
      || DESTRUCTURED_GLOBAL_FUNCTION_PATTERN.test(commentFreeCode)
    ) {
      throw new ZeroEvalBundleVerificationError(
        "DYNAMIC_FUNCTION_CONSTRUCTOR",
        label,
        `Bundle '${label}' retains dynamic 'new Function(...)' code generation forbidden under verifyZeroEval`,
      );
    }
    if (
      DIRECT_EVAL_CALL_PATTERN.test(executableCode)
      || STRING_TIMER_CALL_PATTERN.test(commentFreeCode)
      || REFLECT_APPLY_EVAL_PATTERN.test(commentFreeCode)
      || COMPUTED_GLOBAL_EVAL_PATTERN.test(commentFreeCode)
      || hasComputedGlobalCodegen(commentFreeCode, "eval")
      || DESTRUCTURED_GLOBAL_EVAL_PATTERN.test(commentFreeCode)
    ) {
      throw new ZeroEvalBundleVerificationError(
        "DIRECT_EVAL_CALL",
        label,
        `Bundle '${label}' retains direct 'eval(...)' execution forbidden under verifyZeroEval`,
      );
    }
  }

  if (disallowDynamicImport && DYNAMIC_IMPORT_CALL_PATTERN.test(executableCode)) {
    throw new ZeroEvalBundleVerificationError(
      "DYNAMIC_IMPORT",
      label,
      `Bundle '${label}' contains a dynamic 'import(...)' expression forbidden in verified self-contained bundles`,
    );
  }

  if (disallowNativeAddons && DLOPEN_CALL_PATTERN.test(executableCode)) {
    throw new ZeroEvalBundleVerificationError(
      "NATIVE_ADDON_LOAD",
      label,
      `Bundle '${label}' invokes native addon loader 'dlopen(...)' forbidden in verified self-contained bundles`,
    );
  }

  if (disallowElysiaAdapter && ELYSIA_RUNTIME_MARKER_PATTERN.test(executableCode)) {
    throw new ZeroEvalBundleVerificationError(
      "ELYSIA_RUNTIME_ADAPTER",
      label,
      `Bundle '${label}' bundles runtime ElysiaAdapter code forbidden under verifyZeroEval; use @supacloud/host`,
    );
  }

  if (
    requireSelfContained
    && (DYNAMIC_REQUIRE_CALL_PATTERN.test(executableCode) || IMPORT_META_REQUIRE_DYNAMIC_PATTERN.test(executableCode))
  ) {
    throw new ZeroEvalBundleVerificationError(
      "EXTERNAL_PACKAGE_IMPORT",
      label,
      `Independent bundle '${label}' contains a non-static require(...) expression.`,
    );
  }

  const runtimeImports = new Set<string>();

  const inspectSpecifier = (specifierText: string): void => {
    if (disallowNativeAddons && (NATIVE_NODE_ADDON_PATTERN.test(specifierText) || FFI_BUILTIN_SPECIFIER_PATTERN.test(specifierText))) {
      throw new ZeroEvalBundleVerificationError(
        "NATIVE_ADDON_LOAD",
        label,
        `Bundle '${label}' references native addon or FFI module '${specifierText}' forbidden in verified bundles`,
      );
    }
    if (disallowEval && VM_BUILTIN_SPECIFIER_PATTERN.test(specifierText)) {
      throw new ZeroEvalBundleVerificationError(
        "VM_CODEGEN_IMPORT",
        label,
        `Bundle '${label}' imports '${specifierText}', which permits dynamic code evaluation forbidden under verifyZeroEval`,
      );
    }
    if (isAllowedRuntimeBuiltin(specifierText)) {
      runtimeImports.add(specifierText);
      return;
    }
    if (requireSelfContained) {
      throw new ZeroEvalBundleVerificationError(
        "EXTERNAL_PACKAGE_IMPORT",
        label,
        `Independent bundles cannot retain external package imports ('${specifierText}').`,
      );
    }
  };

  for (const imported of scanJsImports(code, label)) {
    if (disallowDynamicImport && imported.kind === "dynamic-import") {
      throw new ZeroEvalBundleVerificationError(
        "DYNAMIC_IMPORT",
        label,
        `Bundle '${label}' contains a dynamic 'import(...)' expression forbidden in verified self-contained bundles`,
      );
    }
    inspectSpecifier(imported.path);
  }

  for (const match of code.matchAll(IMPORT_META_REQUIRE_LITERAL_PATTERN)) {
    if (match[2] !== undefined) inspectSpecifier(match[2]);
  }
  for (const match of code.matchAll(CUSTOM_REQUIRE_LITERAL_PATTERN)) {
    if (match[2] !== undefined) inspectSpecifier(match[2]);
  }

  return {
    runtimeImports: [...runtimeImports].sort(),
  };
}

export interface AssertPortableBundleOptions {
  /** Human-readable bundle or target label for diagnostics. */
  readonly label: string;
  /** Optional resolved input paths captured during bundling to detect host-specific `node_modules` leaks. */
  readonly inputPaths?: Iterable<string>;
}

const NON_PORTABLE_PARSER_PATTERN = /(?:libpg-query[\\/]wasm(?:[\\/]|["'`])|libpg-query\.wasm)/u;
const NON_PORTABLE_CI_RUNNER_PATH_PATTERN = /(["'`])\/home\/runner\/work\//u;
const NON_PORTABLE_HOST_NODE_MODULES_PATTERN =
  /(["'`])(?:\/(?:Users|home|private\/tmp|tmp|var\/folders|opt|srv|root)\/|[A-Za-z]:\\\\)[^"'`\n]*[\\/]node_modules[\\/]/u;

function collectHostNodeModulesPrefixes(inputPaths: Iterable<string>): string[] {
  const prefixes = new Set<string>();
  const record = (rawPath: string): void => {
    const normalized = rawPath.replaceAll("\\", "/");
    let searchFrom = 0;
    while (true) {
      const idx = normalized.indexOf("/node_modules/", searchFrom);
      if (idx === -1) break;
      const posixPrefix = normalized.slice(0, idx + "/node_modules/".length);
      prefixes.add(posixPrefix);
      if (rawPath.includes("\\")) {
        prefixes.add(posixPrefix.replaceAll("/", "\\"));
        prefixes.add(posixPrefix.replaceAll("/", "\\\\"));
      }
      searchFrom = idx + "/node_modules/".length;
    }
  };
  for (const inputPath of inputPaths) {
    record(inputPath);
    try {
      const real = realpathSync(inputPath);
      if (real !== inputPath) record(real);
    } catch {
      // Virtual or already-removed inputs do not have a distinct realpath.
    }
  }
  return [...prefixes];
}

/**
 * Verifies that an emitted JS bundle contains no non-portable SQL parser WASM loader
 * references or hardcoded build-host absolute `node_modules` / CI workspace paths.
 */
export function assertPortableBundle(code: string, options: AssertPortableBundleOptions): void {
  const hostPrefixes = options.inputPaths ? collectHostNodeModulesPrefixes(options.inputPaths) : [];
  const rustPortability = checkPortabilityWithRustSync(code, options.label, hostPrefixes);
  if (rustPortability !== null) {
    if (!rustPortability.ok) {
      throw new Error(rustPortability.error ?? `Bundle '${options.label}' embeds non-portable build-host path.`);
    }
    return;
  }
  const withoutComments = stripJsComments(code);
  const parserMatch = NON_PORTABLE_PARSER_PATTERN.exec(withoutComments);
  if (parserMatch) {
    throw new Error(
      `Bundle '${options.label}' embeds non-portable SQL parser asset reference '${parserMatch[0]}'.`,
    );
  }
  if (options.inputPaths) {
    for (const prefix of collectHostNodeModulesPrefixes(options.inputPaths)) {
      if (withoutComments.includes(prefix)) {
        throw new Error(
          `Bundle '${options.label}' embeds non-portable build-host node_modules path '${prefix}'.`,
        );
      }
    }
  }
  const ciMatch = NON_PORTABLE_CI_RUNNER_PATH_PATTERN.exec(withoutComments);
  if (ciMatch) {
    throw new Error(
      `Bundle '${options.label}' embeds non-portable CI build path '/home/runner/work/'.`,
    );
  }
  const hostNmMatch = NON_PORTABLE_HOST_NODE_MODULES_PATTERN.exec(withoutComments);
  if (hostNmMatch) {
    throw new Error(
      `Bundle '${options.label}' embeds non-portable build-host node_modules path.`,
    );
  }
}
