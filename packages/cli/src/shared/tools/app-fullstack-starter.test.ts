import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { initializeAppProject } from "./app-starter";
import { resolveStarterTemplate } from "./app-starter-templates";
import { runHostedCompatPreflight } from "./hosted-compat-preflight";

const roots: string[] = [];

afterEach(async () => {
    for (const root of roots.splice(0)) {
        await rm(root, { recursive: true, force: true });
    }
});

test("resolveStarterTemplate accepts fullstack while keeping minimal as default", () => {
    expect(resolveStarterTemplate(undefined)).toBe("minimal");
    expect(resolveStarterTemplate("fullstack")).toBe("fullstack");
});

test("fullstack template scaffolds React + AuthShell + RLS + AppHost + testing and passes preflight", async () => {
    const root = await mkdtemp(join(tmpdir(), "fullstack-starter-"));
    roots.push(root);

    const result = await initializeAppProject({
        root,
        name: "vibecoding-tasks",
        template: "fullstack",
    });

    expect(result.template).toBe("fullstack");
    expect(result.files).toContain("supacloud.apphost.json");
    expect(result.files).toContain("supacloud.json");
    expect(result.files).toContain("src/lib/database.types.ts");
    expect(result.files).toContain("src/lib/preview-telemetry.ts");
    expect(result.files).toContain("src/lib/supabase.ts");
    expect(result.files).toContain("src/components/AuthShell.tsx");
    expect(result.files).toContain("src/App.tsx");
    expect(result.files).toContain("supabase/migrations/20260101000000_init_tasks.sql");
    expect(result.files).toContain("supabase/functions/task-summary/index.ts");
    expect(result.files).toContain("tests/rls.test.ts");
    expect(result.files).toContain("AGENTS.md");

    const apphost = JSON.parse(await readFile(join(root, "supacloud.apphost.json"), "utf8")) as {
        services: Array<{ name: string; command: string; args: string[] }>;
    };
    expect(apphost.services[0]?.name).toBe("web");

    const migration = await readFile(join(root, "supabase/migrations/20260101000000_init_tasks.sql"), "utf8");
    expect(migration).toContain("ENABLE ROW LEVEL SECURITY");
    expect(migration).toContain("auth.uid() = user_id");

    const rlsTest = await readFile(join(root, "tests/rls.test.ts"), "utf8");
    expect(rlsTest).toContain("@supacloud/testing");
    expect(rlsTest).toContain("assertRlsMatrix");

    const agentsMd = await readFile(join(root, "AGENTS.md"), "utf8");
    expect(agentsMd).toContain("supacloud mcp serve");
    expect(agentsMd).toContain("supacloud preview");
    expect(agentsMd).toContain("supacloud ship");

    const preflight = await runHostedCompatPreflight({ projectDir: root });
    expect(preflight.ok).toBe(true);
    expect(preflight.blockers).toEqual([]);
    expect(preflight.discovered.hasFrontend).toBe(true);
    expect(preflight.discovered.functions).toEqual(["task-summary"]);
    expect(preflight.discovered.migrations).toEqual(["20260101000000_init_tasks.sql"]);

    // Verify generated tests/rls.test.ts actually runs with bun test via a local package shim
    const testingEntry = resolve(import.meta.dir, "../../../../testing/src/index.ts");
    const shimDir = join(root, "node_modules", "@supacloud", "testing");
    await mkdir(shimDir, { recursive: true });
    await writeFile(join(shimDir, "index.ts"), `export * from ${JSON.stringify(testingEntry)};\n`, "utf8");
    await writeFile(
        join(shimDir, "package.json"),
        JSON.stringify({
            name: "@supacloud/testing",
            type: "module",
            main: "./index.ts",
            exports: { ".": "./index.ts" },
        }),
        "utf8",
    );
    const testRun = spawnSync("bun", ["test", "tests/rls.test.ts"], {
        cwd: root,
        encoding: "utf8",
    });
    if (testRun.status !== 0) {
        throw new Error(`bun test tests/rls.test.ts failed:\n${testRun.stdout}\n${testRun.stderr}`);
    }
    expect(testRun.status).toBe(0);
    expect(testRun.stdout + testRun.stderr).toContain("1 pass");
});
