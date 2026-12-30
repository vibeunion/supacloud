import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundleEdgeFunction, bundleEdgeFunctionWithMetadata } from "./edge-function-bundle";

async function fixture(source: string): Promise<{ directory: string; entrypoint: string }> {
    const directory = await mkdtemp(join(tmpdir(), "supacloud-edge-bundle-"));
    await writeFile(join(directory, "index.ts"), source);
    return { directory, entrypoint: "index.ts" };
}

test("stubs native module loaders that the Edge Runtime rejects", async () => {
    const f = await fixture('import { createRequire } from "node:module";\nexport default { fetch: () => new Response(String(typeof createRequire)) };\n');
    try {
        const code = await bundleEdgeFunction(f.entrypoint, "api", f.directory);
        expect(code).toContain("native module loader is disabled");
        expect(code).not.toContain('from"node:module"');
    } finally {
        await rm(f.directory, { recursive: true, force: true });
    }
});

test("rejects forbidden native loaders before staging", async () => {
    const f = await fixture('import { spawn } from "node:child_process";\nexport default { fetch: () => new Response(String(spawn)) };\n');
    try {
        await expect(bundleEdgeFunction(f.entrypoint, "bad", f.directory))
            .rejects.toThrow("imports 'child_process'");
    } finally {
        await rm(f.directory, { recursive: true, force: true });
    }
});

test("rejects computed dynamic imports before staging", async () => {
    const f = await fixture('export default { async fetch() { const name = "./x"; await import(name); return new Response("x"); } };\n');
    try {
        await expect(bundleEdgeFunction(f.entrypoint, "dynamic", f.directory))
            .rejects.toThrow("dynamic import unsupported");
    } finally {
        await rm(f.directory, { recursive: true, force: true });
    }
});

test("keeps Bun builtins available", async () => {
    const f = await fixture('import { sql } from "bun";\nexport default { fetch: () => new Response(String(typeof sql)) };\n');
    try {
        const code = await bundleEdgeFunction(f.entrypoint, "bun-builtin", f.directory);
        expect(code).toContain("bun");
    } finally {
        await rm(f.directory, { recursive: true, force: true });
    }
});

test("enforces zero-eval unconditionally on edge bundles", async () => {
    const f = await fixture('const fn = new Function("return 7");\nexport default { fetch: () => new Response(String(fn())) };\n');
    try {
        await expect(bundleEdgeFunction(f.entrypoint, "eval-fn", f.directory))
            .rejects.toThrow(/dynamic Function\(\.\.\.\)/);
        await expect(bundleEdgeFunctionWithMetadata(f.entrypoint, "eval-fn", f.directory))
            .rejects.toThrow(/dynamic Function\(\.\.\.\)/);
    } finally {
        await rm(f.directory, { recursive: true, force: true });
    }
});

import { mkdir } from "node:fs/promises";

test("automatically neutralizes Zod v4 JIT probe and function-bind dynamic Function in node_modules without patches", async () => {
    const f = await fixture([
        'import bind from "function-bind";',
        'import { jitProbe } from "zod/v4/core/doc.js";',
        'export default { fetch: () => new Response(`${typeof bind}:${jitProbe()}`) };',
        '',
    ].join("\n"));
    try {
        const fbDir = join(f.directory, "node_modules", "function-bind");
        await mkdir(fbDir, { recursive: true });
        await writeFile(join(fbDir, "package.json"), JSON.stringify({ name: "function-bind", main: "index.js" }));
        await writeFile(
            join(fbDir, "index.js"),
            'var implementation = require("./implementation"); module.exports = Function.prototype.bind || implementation;\n',
        );
        await writeFile(
            join(fbDir, "implementation.js"),
            'module.exports = function bind() { return Function("binder", "return binder")(); };\n',
        );

        const zodDir = join(f.directory, "node_modules", "zod", "v4", "core");
        await mkdir(zodDir, { recursive: true });
        await writeFile(
            join(f.directory, "node_modules", "zod", "package.json"),
            JSON.stringify({ name: "zod", type: "module" }),
        );
        await writeFile(
            join(zodDir, "doc.js"),
            'export function jitProbe() { try { const F = Function; new F(""); return "jit"; } catch { return "jitless"; } }\n',
        );

        const built = await bundleEdgeFunctionWithMetadata(f.entrypoint, "zod-fb-clean", f.directory);
        expect(built.zeroEvalVerified).toBe(true);
        expect(built.code).toContain("Zod JIT disabled under zero-eval policy");
    } finally {
        await rm(f.directory, { recursive: true, force: true });
    }
});
