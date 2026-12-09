import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { initializeAppProject } from "./app-starter";
import { runAppTool } from "./app-tools";
import { loadLiteDatabase } from "./test-lite-helper.test-fixtures";

const REPO_ROOT = resolve(import.meta.dir, "../../../../..");
const dirs: string[] = [];

afterEach(async () => {
    for (const d of dirs.splice(0)) {
        await rm(d, { recursive: true, force: true });
    }
});

async function makeTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
}

async function linkAppDeps(root: string): Promise<void> {
    const nm = join(root, "node_modules");
    await mkdir(join(nm, "@supacloud"), { recursive: true });
    for (const pkg of ["app", "commands", "compiler", "contracts", "db", "elysia", "query"]) {
        await symlink(join(REPO_ROOT, "packages", pkg), join(nm, "@supacloud", pkg));
    }
    await symlink(join(REPO_ROOT, "packages/cli/node_modules/@supabase"), join(nm, "@supabase"));
    await symlink(join(REPO_ROOT, "packages/sdk"), join(nm, "@supacloud/js"));
    for (const pkg of ["typebox", "effect", "elysia", "@types"]) {
        await symlink(join(REPO_ROOT, "packages/cli/node_modules", pkg), join(nm, pkg));
    }
    await mkdir(join(nm, "@tanstack"), { recursive: true });
    await symlink(
        join(REPO_ROOT, "packages/query/node_modules/@tanstack/query-core"),
        join(nm, "@tanstack/query-core"),
    );
    await symlink(join(REPO_ROOT, "packages/web-console/node_modules/react"), join(nm, "react"));
    await symlink(join(REPO_ROOT, "packages/web-console/node_modules/svelte"), join(nm, "svelte"));
}

describe("app generate --kind job-slice", () => {
    test("scaffolds @Job worker, durable commands, controller, SQL, and React/Vue/Svelte panels that strictly compile and pass tests", async () => {
        for (const fw of ["react", "vue", "svelte"] as const) {
            const root = await makeTempDir(`supacloud-job-slice-${fw}-`);
            await initializeAppProject({ root, name: `job-demo-${fw}`, template: "minimal", frontend: fw });
            await linkAppDeps(root);

            const genRes = await runAppTool({
                action: "generate",
                kind: "job-slice",
                name: "reports",
                permission: "reports:run",
                frontend: fw,
                root,
                format: "json",
            });
            expect(genRes.isError).toBeFalsy();

            expect(existsSync(join(root, "src/features/reports/reports.job.ts"))).toBe(true);
            expect(existsSync(join(root, "src/features/reports/reports.commands.ts"))).toBe(true);
            expect(existsSync(join(root, "src/features/reports/reports.module.ts"))).toBe(true);
            expect(existsSync(join(root, "db/migration-candidates/background_job_runs.sql"))).toBe(true);

            const ext = fw === "react" ? "tsx" : fw;
            const panelPath = join(root, `web/src/features/reports/ReportsPanel.${ext}`);
            expect(existsSync(panelPath)).toBe(true);
            const panelText = await readFile(panelPath, "utf8");
            expect(panelText).toContain("api.reports.list.queryOptions");
            expect(panelText).toContain("api.reports.enqueue.mutationOptions");
            expect(panelText).toContain("api.reports.runNow.mutationOptions");
            expect(panelText).toContain("api.reports.cancel.mutationOptions");
            expect(panelText).toContain("api.reports.replay.mutationOptions");
            expect(panelText).toContain("api.reports.processDue.mutationOptions");

            const compileRes = await runAppTool({ action: "compile", root, strict: true, format: "json" });
            expect(compileRes.isError).toBeFalsy();

            const slicesCode = await readFile(join(root, "generated/slices.ts"), "utf8");
            expect(slicesCode).toContain("createJobSlicePort");
            expect(slicesCode).toContain('"reportsPort": createJobSlicePort');
            expect(slicesCode).toContain("replay: ReplayReportsJob");

            const unitProc = Bun.spawnSync(
                [process.execPath, "test", "src/features/reports/reports.test.ts", "web/src/features/reports/ReportsPanel.test.ts"],
                { cwd: root, stdout: "pipe", stderr: "pipe" },
            );
            expect(unitProc.exitCode, unitProc.stderr.toString()).toBe(0);

            if (fw === "react") {
                const Database = await loadLiteDatabase();
                const db = await Database.create("memory://");
                try {
                    const sql = await readFile(join(root, "db/migration-candidates/background_job_runs.sql"), "utf8");
                    await db.exec(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF; END $$;`);
                    await db.exec(`CREATE SCHEMA IF NOT EXISTS auth; CREATE OR REPLACE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS $$ SELECT coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb, '{}'::jsonb); $$;`);
                    await db.exec(sql);
                    const cols = await db.query<{ column_name: string }>(
                        `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'background_job_runs' ORDER BY column_name`,
                    );
                    expect(cols.rows.map((r) => r.column_name)).toContain("progress");
                    expect(cols.rows.map((r) => r.column_name)).toContain("job_name");
                    expect(cols.rows.map((r) => r.column_name)).toContain("max_attempts");
                    expect(cols.rows.map((r) => r.column_name)).toContain("next_run_at");
                    expect(cols.rows.map((r) => r.column_name)).toContain("pgmq_msg_id");
                    expect(cols.rows.map((r) => r.column_name)).toContain("logs");
                } finally {
                    await db.close();
                }
            }
        }
    }, 60_000);
});
