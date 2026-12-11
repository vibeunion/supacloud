import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const MODULE_STUB = "supacloud-edge:module-stub";
const MODULE_STUB_NAMESPACE = "supacloud-edge-module-stub";
const FILE_TYPE_STUB = "supacloud-edge-file-type-stub";
const SOURCE_FILE = /\.(?:cjs|js|jsx|mjs|ts|tsx)$/u;
const FORBIDDEN_IMPORT = /^(?:node:)?(?:child_process|cluster|worker_threads|fs|fs\/promises|inspector|module|v8|vm)$/u;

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

/** Elysia's t.File validator lazily imports file-type, which is not Edge-safe. */
const fileTypeStub: Bun.BunPlugin = {
    name: "supacloud-edge-file-type-stub",
    setup(build) {
        build.onResolve({ filter: /^file-type$/u }, () => ({
            path: "file-type",
            namespace: FILE_TYPE_STUB,
        }));
        build.onLoad({ filter: /.*/u, namespace: FILE_TYPE_STUB }, () => ({
            contents: "export const fileTypeFromBlob = () => Promise.resolve(undefined);",
            loader: "js",
        }));
    },
};

async function bundledCode(outputs: readonly Bun.BuildArtifact[]): Promise<string> {
    const entry = outputs.find((output) => output.kind === "entry-point") ?? outputs[0];
    if (!entry) throw new Error("Edge Function bundle produced no output");
    return await entry.text();
}

function assertEdgeCompatible(code: string, slug: string): void {
    if (/\bimport\s*\(/u.test(code)) {
        throw new Error(`Function '${slug}' contains a dynamic import unsupported by the Edge Runtime`);
    }
    for (const imported of new Bun.Transpiler({ loader: "js" }).scanImports(code)) {
        if (FORBIDDEN_IMPORT.test(imported.path)) {
            throw new Error(
                `Function '${slug}' imports '${imported.path}', which the Edge Runtime rejects before execution`,
            );
        }
    }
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
        plugins: [moduleLoaderStub, fileTypeStub],
    });
    if (!result.success) {
        throw new Error(`Failed to bundle '${slug}': ${result.logs.map((log) => log.message).join("\n")}`);
    }
    const code = await bundledCode(result.outputs);
    assertEdgeCompatible(code, slug);
    return code;
}
