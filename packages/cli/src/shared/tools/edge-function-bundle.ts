import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import * as acorn from "acorn";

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

/**
 * Bun does not resolve Node builtins through `onResolve`, so a `module` import
 * cannot be stubbed as a plugin resolution. Rewrite the specifier in source
 * instead; the virtual module below then replaces the native loader.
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
            if (/\/node_modules\/(?:.*\/)?function-bind\/(?:index|implementation)\.js$/u.test(normalizedPath)) {
                return {
                    contents: "module.exports = Function.prototype.bind;\n",
                    loader: "js",
                    resolveDir: dirname(args.path),
                };
            }
            const source = await Bun.file(args.path).text();
            let rewritten = source;
            let changed = false;
            if (/\/node_modules\/(?:.*\/)?zod\/(?:dist\/(?:esm|cjs)\/|src\/)?v4\/core\/(?:util|doc|compile)\.(?:[cm]?js|ts)$/u.test(normalizedPath)) {
                const zodProbe = /\b(?:const|let|var)\s+F\s*=\s*(?:globalThis\.)?Function\s*;/gu;
                if (zodProbe.test(rewritten)) {
                    zodProbe.lastIndex = 0;
                    rewritten = rewritten.replace(
                        zodProbe,
                        'const F = function () { throw new Error("Zod JIT disabled under zero-eval policy"); };',
                    );
                    changed = true;
                }
            }
            if (/["'](?:node:)?module["']/u.test(rewritten)) {
                rewritten = rewritten
                    .replace(/(\bfrom\s*)(["'])(?:node:)?module\2/gu, `$1$2${MODULE_STUB}$2`)
                    .replace(/(\bimport\s*)(["'])(?:node:)?module\2/gu, `$1$2${MODULE_STUB}$2`)
                    .replace(/(\brequire\s*\(\s*)(["'])(?:node:)?module\2/gu, `$1$2${MODULE_STUB}$2`);
                changed = true;
            }
            if (!changed) return;
            return {
                contents: rewritten,
                loader: normalizedPath.endsWith(".ts") || normalizedPath.endsWith(".tsx") ? "ts" : "js",
                resolveDir: dirname(args.path),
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
            /** Stub file-type so schema helpers stay Edge-safe without Node stream dependencies. */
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

function assertNoDynamicOrForbiddenImports(code: string, slug: string): void {
    const ast = acorn.parse(code, { ecmaVersion: "latest", sourceType: "module" });
    const checkSpecifier = (value: unknown): void => {
        if (typeof value === "string" && FORBIDDEN_IMPORT.test(value)) {
            throw new Error(
                `Function '${slug}' imports '${value}', which the Edge Runtime rejects before execution`,
            );
        }
    };
    const walk = (node: unknown): void => {
        if (!isAstNodeRecord(node)) return;
        const type = node.type;
        if (type === "ImportExpression") {
            throw new Error(`Function '${slug}' contains a dynamic import unsupported by the Edge Runtime`);
        }
        if (
            type === "ImportDeclaration"
            || type === "ExportNamedDeclaration"
            || type === "ExportAllDeclaration"
        ) {
            const source = node["source"];
            if (isAstNodeRecord(source)) {
                checkSpecifier(source["value"]);
            }
        }
        for (const [key, child] of Object.entries(node)) {
            if (key === "type" || key === "start" || key === "end" || key === "loc" || key === "range") {
                continue;
            }
            if (Array.isArray(child)) {
                for (const item of child) walk(item);
            } else if (isAstNodeRecord(child)) {
                walk(child);
            }
        }
    };
    walk(ast);
}

function sanitizeAndAssertEdgeCompatible(rawCode: string, slug: string): string {
    const code = rawCode.replace(
        /\b(?:var|let|const)\s+__require\s*=\s*import\.meta\.require\s*;/gu,
        "var __require = undefined;",
    );
    if (/\b__require\s*\(/u.test(code)) {
        throw new Error(`Function '${slug}' retains a native module loader call unsupported by the Edge Runtime`);
    }
    assertNoDynamicOrForbiddenImports(code, slug);
    for (const imported of new Bun.Transpiler({ loader: "js" }).scanImports(code)) {
        if (FORBIDDEN_IMPORT.test(imported.path)) {
            throw new Error(
                `Function '${slug}' imports '${imported.path}', which the Edge Runtime rejects before execution`,
            );
        }
    }
    return code;
}

const GLOBAL_OBJECT_NAMES = new Set(["globalThis", "global", "window", "self"]);
const DYNAMIC_FUNCTION_NAMES = new Set([
    "Function",
    "AsyncFunction",
    "GeneratorFunction",
    "AsyncGeneratorFunction",
]);

function isAstNodeRecord(value: unknown): value is Record<string, unknown> & { type: string } {
    return (
        value !== null
        && typeof value === "object"
        && !Array.isArray(value)
        && typeof (value as { type?: unknown }).type === "string"
    );
}

function unwrapAstExpression(value: unknown): (Record<string, unknown> & { type: string }) | null {
    let cur: unknown = value;
    while (isAstNodeRecord(cur)) {
        if (cur.type === "ChainExpression" || cur.type === "ParenthesizedExpression") {
            cur = cur["expression"];
            continue;
        }
        if (cur.type === "SequenceExpression" && Array.isArray(cur["expressions"]) && cur["expressions"].length > 0) {
            cur = cur["expressions"][cur["expressions"].length - 1];
            continue;
        }
        return cur;
    }
    return null;
}

function extractStaticStringValue(value: unknown): string | null {
    const node = unwrapAstExpression(value);
    if (!node) return null;
    if (node.type === "Literal" && typeof node["value"] === "string") {
        return node["value"];
    }
    if (node.type === "TemplateLiteral") {
        const expressions = Array.isArray(node["expressions"]) ? node["expressions"] : [];
        const quasis = Array.isArray(node["quasis"]) ? node["quasis"] : [];
        if (expressions.length === 0 && quasis.length === 1 && isAstNodeRecord(quasis[0])) {
            const valRec = quasis[0]["value"];
            if (valRec && typeof valRec === "object") {
                const cooked = (valRec as { cooked?: unknown }).cooked;
                const raw = (valRec as { raw?: unknown }).raw;
                if (typeof cooked === "string") return cooked;
                if (typeof raw === "string") return raw;
            }
        }
    }
    return null;
}

function staticMemberPropertyName(memberNode: Record<string, unknown>): string | null {
    const prop = memberNode["property"];
    if (memberNode["computed"] === true) {
        return extractStaticStringValue(prop);
    }
    if (isAstNodeRecord(prop) && prop.type === "Identifier" && typeof prop["name"] === "string") {
        return prop["name"];
    }
    return null;
}

function resolveGlobalTarget(value: unknown): string | null {
    const node = unwrapAstExpression(value);
    if (!node) return null;
    if (node.type === "Identifier" && typeof node["name"] === "string") {
        return node["name"];
    }
    if (node.type === "MemberExpression") {
        const objTarget = resolveGlobalTarget(node["object"]);
        const propName = staticMemberPropertyName(node);
        if (objTarget !== null && GLOBAL_OBJECT_NAMES.has(objTarget) && propName !== null) {
            return propName;
        }
    }
    return null;
}

function isStringLikeExpression(value: unknown): boolean {
    const node = unwrapAstExpression(value);
    if (!node) return false;
    if (node.type === "Literal" && typeof node["value"] === "string") return true;
    if (node.type === "TemplateLiteral") return true;
    return false;
}

function isNativeAddonSpecifier(spec: string): boolean {
    return spec === "bun:ffi" || /\.node(?:[?#].*)?$/iu.test(spec);
}

function isProcessDlopenMember(memberNode: Record<string, unknown>): boolean {
    if (staticMemberPropertyName(memberNode) !== "dlopen") return false;
    const objTarget = resolveGlobalTarget(memberNode["object"]);
    return objTarget === "process";
}

function isReflectConstructCall(callee: unknown): boolean {
    const node = unwrapAstExpression(callee);
    if (!node || node.type !== "MemberExpression") return false;
    if (staticMemberPropertyName(node) !== "construct") return false;
    return resolveGlobalTarget(node["object"]) === "Reflect";
}

function assertZeroEvalEdgeBundle(code: string, slug: string): void {
    const ast = acorn.parse(code, {
        ecmaVersion: "latest",
        sourceType: "module",
    });

    const walk = (rawNode: unknown): void => {
        if (!isAstNodeRecord(rawNode)) return;
        const type = rawNode.type;

        if (type === "ImportDeclaration" || type === "ExportNamedDeclaration" || type === "ExportAllDeclaration") {
            const sourceStr = extractStaticStringValue(rawNode["source"]);
            if (sourceStr !== null && isNativeAddonSpecifier(sourceStr)) {
                throw new Error(
                    `Function '${slug}' contains native addon loading (bun:ffi / process.dlopen / .node) forbidden under zero-eval policy`,
                );
            }
        } else if (type === "ImportExpression") {
            const sourceStr = extractStaticStringValue(rawNode["source"]);
            if (sourceStr !== null && isNativeAddonSpecifier(sourceStr)) {
                throw new Error(
                    `Function '${slug}' contains native addon loading (bun:ffi / process.dlopen / .node) forbidden under zero-eval policy`,
                );
            }
            throw new Error(`Function '${slug}' contains a dynamic import unsupported by the Edge Runtime`);
        } else if (type === "Identifier") {
            if (rawNode["name"] === "ElysiaAdapter") {
                throw new Error(
                    `Function '${slug}' bundles runtime ElysiaAdapter code forbidden under zero-eval policy; use @supacloud/host`,
                );
            }
        } else if (type === "MemberExpression") {
            if (isProcessDlopenMember(rawNode)) {
                throw new Error(
                    `Function '${slug}' contains native addon loading (bun:ffi / process.dlopen / .node) forbidden under zero-eval policy`,
                );
            }
            const objTarget = resolveGlobalTarget(rawNode["object"]);
            const propName = staticMemberPropertyName(rawNode);
            if (objTarget !== null && GLOBAL_OBJECT_NAMES.has(objTarget) && propName !== null) {
                if (propName === "eval") {
                    throw new Error(
                        `Function '${slug}' contains direct or indirect eval(...) forbidden under zero-eval policy`,
                    );
                }
                if (rawNode["computed"] === true && DYNAMIC_FUNCTION_NAMES.has(propName)) {
                    throw new Error(
                        `Function '${slug}' contains dynamic Function(...) code generation forbidden under zero-eval policy`,
                    );
                }
            }
        } else if (type === "CallExpression" || type === "NewExpression") {
            const calleeTarget = resolveGlobalTarget(rawNode["callee"]);
            const args = Array.isArray(rawNode["arguments"]) ? rawNode["arguments"] : [];

            if (calleeTarget === "eval") {
                throw new Error(
                    `Function '${slug}' contains direct or indirect eval(...) forbidden under zero-eval policy`,
                );
            }
            if (calleeTarget !== null && DYNAMIC_FUNCTION_NAMES.has(calleeTarget)) {
                throw new Error(
                    `Function '${slug}' contains dynamic Function(...) code generation forbidden under zero-eval policy`,
                );
            }
            if (type === "CallExpression" && isReflectConstructCall(rawNode["callee"])) {
                const constructedTarget = resolveGlobalTarget(args[0]);
                if (constructedTarget !== null && DYNAMIC_FUNCTION_NAMES.has(constructedTarget)) {
                    throw new Error(
                        `Function '${slug}' contains dynamic Function(...) code generation forbidden under zero-eval policy`,
                    );
                }
            }
            if (
                type === "CallExpression"
                && (calleeTarget === "setTimeout" || calleeTarget === "setInterval")
                && isStringLikeExpression(args[0])
            ) {
                throw new Error(
                    `Function '${slug}' contains string-evaluated ${calleeTarget}(...) forbidden under zero-eval policy`,
                );
            }
            if (
                type === "CallExpression"
                && (calleeTarget === "require" || calleeTarget === "__require")
            ) {
                const reqSpec = extractStaticStringValue(args[0]);
                if (reqSpec !== null && isNativeAddonSpecifier(reqSpec)) {
                    throw new Error(
                        `Function '${slug}' contains native addon loading (bun:ffi / process.dlopen / .node) forbidden under zero-eval policy`,
                    );
                }
            }
        }

        for (const [key, child] of Object.entries(rawNode)) {
            if (key === "type" || key === "start" || key === "end" || key === "loc" || key === "range") {
                continue;
            }
            if (Array.isArray(child)) {
                for (const item of child) {
                    walk(item);
                }
            } else if (isAstNodeRecord(child)) {
                walk(child);
            }
        }
    };

    walk(ast);
}

export interface BundleEdgeFunctionOptions {
    readonly outputMode?: "default" | "memory-only";
}

export interface BundledEdgeFunctionResult {
    readonly code: string;
    readonly zeroEvalVerified: true;
    readonly outputMode: "default" | "memory-only";
}

export async function bundleEdgeFunctionWithMetadata(
    entrypoint: string,
    slug: string,
    projectCwd: string,
    options: BundleEdgeFunctionOptions = {},
): Promise<BundledEdgeFunctionResult> {
    const sourcePath = resolve(projectCwd, entrypoint);
    const source = readFileSync(sourcePath, "utf8");
    const loader = sourcePath.endsWith(".tsx")
        ? "tsx"
        : sourcePath.endsWith(".jsx")
            ? "jsx"
            : sourcePath.endsWith(".ts")
                ? "ts"
                : "js";
    const transpiledSource = new Bun.Transpiler({ loader }).transformSync(source);
    assertNoDynamicOrForbiddenImports(transpiledSource, slug);
    const outputMode = options.outputMode ?? "default";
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
    assertZeroEvalEdgeBundle(code, slug);
    return {
        code,
        zeroEvalVerified: true,
        outputMode,
    };
}

export async function bundleEdgeFunction(
    entrypoint: string,
    slug: string,
    projectCwd: string,
    options: BundleEdgeFunctionOptions = {},
): Promise<string> {
    const result = await bundleEdgeFunctionWithMetadata(entrypoint, slug, projectCwd, options);
    return result.code;
}
