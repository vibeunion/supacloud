import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

const MODULE_STUB = "supacloud-edge:module-stub";
const MODULE_STUB_NAMESPACE = "supacloud-edge-module-stub";
const FILE_TYPE_STUB = "supacloud-edge-file-type-stub";
const PG_STUB_NAMESPACE = "supacloud-edge-pg-stub";
const WEBCRYPTO_NAMESPACE = "supacloud-edge-webcrypto-stub";
const SOURCE_FILE = /\.(?:cjs|js|jsx|mjs|ts|tsx)$/u;
const FORBIDDEN_IMPORT = /^(?:node:)?(?:child_process|cluster|worker_threads|fs|fs\/promises|inspector|module|v8|vm)$/u;

function tryResolveFrom(specifier: string, baseDir: string): string | null {
    try {
        return Bun.resolveSync(specifier, baseDir);
    } catch {
        return null;
    }
}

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
 * Bun does not resolve Node builtins through `onResolve`, so a `module` import
 * cannot be stubbed as a plugin resolution. Rewrite the specifier in source
 * instead; the virtual module below then replaces the native loader, while
 * Elysia's `syncRequire` fallback is statically linked.
 */
const moduleLoaderStub: Bun.BunPlugin = {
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
        build.onLoad({ filter: SOURCE_FILE }, async (args) => {
            if (args.namespace !== "file") return;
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
            if (!/["'](?:node:)?module["']/u.test(source)) return;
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

function createEdgeDependencyPlugin(baseDir: string): Bun.BunPlugin {
    const fflateBrowserPath = tryResolveFrom("fflate/browser", baseDir);
    const cuidEntryPath = tryResolveFrom("cuid", baseDir);
    const cuidBrowserCandidate = cuidEntryPath
        ? tryResolveFrom("./dist/cuid.js", dirname(cuidEntryPath))
        : null;
    return {
        name: "supacloud-edge-dependency-sanitizer",
        setup(build) {
            /** Elysia's t.File validator lazily imports file-type, which is not Edge-safe. */
            build.onResolve({ filter: /^file-type$/u }, () => ({
                path: "file-type",
                namespace: FILE_TYPE_STUB,
            }));
            build.onLoad({ filter: /.*/u, namespace: FILE_TYPE_STUB }, () => ({
                contents:
                    "export const fileTypeFromBlob = () => Promise.resolve(undefined);\nexport const fileTypeFromBuffer = () => Promise.resolve(undefined);",
                loader: "js",
            }));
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
            build.onResolve({ filter: /^pg$/u }, () => ({
                path: "pg",
                namespace: PG_STUB_NAMESPACE,
            }));
            build.onLoad({ filter: /.*/u, namespace: PG_STUB_NAMESPACE }, () => ({
                contents:
                    "export const types = { builtins: { TIMESTAMP: 1114, DATE: 1082 }, setTypeParser() {} };\nexport default { types };\n",
                loader: "js",
            }));
        },
    };
}

async function bundledCode(outputs: readonly Bun.BuildArtifact[]): Promise<string> {
    const entry = outputs.find((output) => output.kind === "entry-point") ?? outputs[0];
    if (!entry) throw new Error("Edge Function bundle produced no output");
    return await entry.text();
}

function sanitizeAndAssertEdgeCompatible(rawCode: string, slug: string): string {
    const code = rawCode.replace(
        /\b(?:var|let|const)\s+__require\s*=\s*import\.meta\.require\s*;/gu,
        "var __require = undefined;",
    );
    if (/\bimport\s*\(/u.test(code)) {
        throw new Error(`Function '${slug}' contains a dynamic import unsupported by the Edge Runtime`);
    }
    if (/\b__require\s*\(/u.test(code)) {
        throw new Error(`Function '${slug}' retains a native module loader call unsupported by the Edge Runtime`);
    }
    for (const imported of new Bun.Transpiler({ loader: "js" }).scanImports(code)) {
        if (FORBIDDEN_IMPORT.test(imported.path)) {
            throw new Error(
                `Function '${slug}' imports '${imported.path}', which the Edge Runtime rejects before execution`,
            );
        }
    }
    return code;
}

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

function tryConsumeRegexLiteralEnd(source: string, slashIndex: number): number | null {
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
            return end;
        }
        j += 1;
    }
    return null;
}

function stripJsCommentsAndStringsForEvalScan(source: string): string {
    const out: string[] = [];
    const len = source.length;
    let i = 0;
    const templateBraceDepthStack: number[] = [];
    let braceDepth = 0;
    let prevToken = "";
    let prevWord = "";

    const canStartRegex = (): boolean => {
        if (prevToken === "") return true;
        if (prevWord !== "") return REGEX_PRECEDING_KEYWORDS.has(prevWord);
        if (prevToken === "++" || prevToken === "--") return false;
        return "([{:;,=?!&|^~<>+-*%".includes(prevToken);
    };

    const resumeTemplateTail = (): void => {
        out.push("`\"\"`");
        while (i < len) {
            const tc = source[i]!;
            if (tc === "\\") {
                i += 2;
                continue;
            }
            if (tc === "`") {
                prevToken = "`";
                prevWord = "";
                i += 1;
                return;
            }
            if (tc === "$" && source[i + 1] === "{") {
                templateBraceDepthStack.push(braceDepth);
                out.push("+(");
                prevToken = "(";
                prevWord = "";
                i += 2;
                return;
            }
            i += 1;
        }
    };

    while (i < len) {
        const ch = source[i]!;
        const next = i + 1 < len ? source[i + 1]! : "";
        if (ch === "/" && next === "/") {
            i += 2;
            while (i < len && source[i] !== "\n" && source[i] !== "\r") i += 1;
            out.push(" ");
            continue;
        }
        if (ch === "/" && next === "*") {
            i += 2;
            while (i < len && !(source[i] === "*" && source[i + 1] === "/")) {
                if (source[i] === "\n") out.push("\n");
                i += 1;
            }
            i += 2;
            out.push(" ");
            continue;
        }
        if (ch === "/" && next !== "/" && next !== "*" && canStartRegex()) {
            const regexEnd = tryConsumeRegexLiteralEnd(source, i);
            if (regexEnd !== null) {
                out.push("/ /");
                prevToken = "/";
                prevWord = "";
                i = regexEnd;
                continue;
            }
        }
        if (ch === "'" || ch === "\"") {
            const quote = ch;
            out.push(`${quote}${quote}`);
            i += 1;
            while (i < len) {
                const sc = source[i]!;
                if (sc === "\\") {
                    i += 2;
                    continue;
                }
                i += 1;
                if (sc === quote) break;
            }
            prevToken = quote;
            prevWord = "";
            continue;
        }
        if (ch === "`") {
            i += 1;
            resumeTemplateTail();
            continue;
        }
        if (ch === "{") {
            braceDepth += 1;
            out.push("{");
            prevToken = "{";
            prevWord = "";
            i += 1;
            continue;
        }
        if (ch === "}") {
            if (
                templateBraceDepthStack.length > 0
                && templateBraceDepthStack[templateBraceDepthStack.length - 1] === braceDepth
            ) {
                templateBraceDepthStack.pop();
                out.push(")+");
                i += 1;
                resumeTemplateTail();
                continue;
            }
            if (braceDepth > 0) braceDepth -= 1;
            out.push("}");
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

function assertZeroEvalEdgeBundle(code: string, slug: string): void {
    const executable = stripJsCommentsAndStringsForEvalScan(code);
    if (
        /\bnew\s+Function\s*\(/u.test(executable)
        || /(?<![.\w$])Function\s*\(/u.test(executable)
        || /\bglobalThis\s*\.\s*Function\s*\(/u.test(executable)
    ) {
        throw new Error(`Function '${slug}' contains dynamic Function(...) code generation forbidden under zero-eval policy`);
    }
    if (
        /(?<![.\w$])eval\s*\(/u.test(executable)
        || /\(\s*0\s*,\s*eval\s*\)\s*\(/u.test(executable)
        || /\bglobalThis\s*\.\s*eval\s*\(/u.test(executable)
    ) {
        throw new Error(`Function '${slug}' contains direct or indirect eval(...) forbidden under zero-eval policy`);
    }
    if (
        /\bfrom\s*["']bun:ffi["']/u.test(executable)
        || /\bprocess\s*\.\s*dlopen\s*\(/u.test(executable)
        || /\.node["']/u.test(executable)
    ) {
        throw new Error(`Function '${slug}' contains native addon loading (bun:ffi / process.dlopen / .node) forbidden under zero-eval policy`);
    }
    if (/\bElysiaAdapter\b/u.test(executable)) {
        throw new Error(`Function '${slug}' bundles runtime ElysiaAdapter code forbidden under zero-eval policy; use @supacloud/host`);
    }
}

export interface BundleEdgeFunctionOptions {
    /** Explicit legacy opt-out bypassing zero-eval checks (`false` by default). */
    readonly legacyAllowEval?: boolean;
}

export interface BundledEdgeFunctionResult {
    readonly code: string;
    readonly zeroEvalVerified: boolean;
    readonly legacyEvalOptOut?: true;
}

export async function bundleEdgeFunctionWithMetadata(
    entrypoint: string,
    slug: string,
    projectCwd: string,
    options?: BundleEdgeFunctionOptions,
): Promise<BundledEdgeFunctionResult> {
    const sourcePath = resolve(projectCwd, entrypoint);
    const source = readFileSync(sourcePath, "utf8");
    if (/\bimport\s*\(/u.test(source)) {
        throw new Error(`Function '${slug}' contains a dynamic import unsupported by the Edge Runtime`);
    }
    const result = await Bun.build({
        entrypoints: [sourcePath],
        target: "bun",
        format: "esm",
        minify: true,
        env: "disable",
        conditions: ["browser"],
        plugins: [moduleLoaderStub, createEdgeDependencyPlugin(projectCwd)],
    });
    if (!result.success) {
        throw new Error(`Failed to bundle '${slug}': ${result.logs.map((log) => log.message).join("\n")}`);
    }
    const rawCode = await bundledCode(result.outputs);
    const code = sanitizeAndAssertEdgeCompatible(rawCode, slug);
    const verifyZeroEval = options?.legacyAllowEval !== true;
    if (verifyZeroEval) {
        assertZeroEvalEdgeBundle(code, slug);
    }
    return {
        code,
        zeroEvalVerified: verifyZeroEval,
        ...(verifyZeroEval ? {} : { legacyEvalOptOut: true as const }),
    };
}

export async function bundleEdgeFunction(
    entrypoint: string,
    slug: string,
    projectCwd: string,
    options?: BundleEdgeFunctionOptions,
): Promise<string> {
    const result = await bundleEdgeFunctionWithMetadata(entrypoint, slug, projectCwd, options);
    return result.code;
}
