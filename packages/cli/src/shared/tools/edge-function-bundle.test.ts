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

test("enforces zero-eval by default and records legacyAllowEval opt-out metadata", async () => {
    const f = await fixture('const fn = new Function("return 7");\nexport default { fetch: () => new Response(String(fn())) };\n');
    try {
        await expect(bundleEdgeFunction(f.entrypoint, "eval-fn", f.directory))
            .rejects.toThrow(/dynamic Function\(\.\.\.\)/);
        const legacy = await bundleEdgeFunctionWithMetadata(f.entrypoint, "eval-fn", f.directory, {
            legacyAllowEval: true,
        });
        expect(legacy.zeroEvalVerified).toBe(false);
        expect(legacy.legacyEvalOptOut).toBe(true);
    } finally {
        await rm(f.directory, { recursive: true, force: true });
    }
});
