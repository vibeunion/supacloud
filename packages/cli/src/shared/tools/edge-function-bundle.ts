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

export async function bundleEdgeFunction(
    entrypoint: string,
    slug: string,
    projectCwd: string,
): Promise<string> {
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
    return sanitizeAndAssertEdgeCompatible(rawCode, slug);
}
