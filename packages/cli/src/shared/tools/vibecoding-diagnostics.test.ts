import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { analyzeVibecodingProject, applyVibecodingFix } from "./vibecoding-diagnostics";
import { __internal, runAppTool } from "./app-tools";

const tempDirs: string[] = [];

afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("Vibecoding 4-class diagnostics & fresh-repo verify", () => {
    test("detects RLS gaps, migration drift, Edge Function CORS/env issues, and database.types.ts drift", async () => {
        const root = await mkdtemp(join(tmpdir(), "vibecoding-diag-"));
        tempDirs.push(root);
        await mkdir(join(root, "supabase", "migrations"), { recursive: true });
        await mkdir(join(root, "supabase", "functions", "orders"), { recursive: true });
        await mkdir(join(root, "supabase", "db"), { recursive: true });
        await mkdir(join(root, "src"), { recursive: true });

        await writeFile(
            join(root, "supabase", "migrations", "20261201000000_orders.sql"),
            "create table public.orders (id uuid primary key, title text not null);\n",
        );
        await writeFile(
            join(root, "supabase", "migrations", "20261201000000_duplicate.sql"),
            "create table public.items (id uuid primary key);\nalter table public.items enable row level security;\ncreate policy p on public.items for select using (true);\n",
        );
        await writeFile(
            join(root, "supabase", "db", "modules.ts"),
            "export default [{ name: 'items', tables: ['public.items'] }];\n",
        );
        await writeFile(
            join(root, "supabase", "functions", "orders", "index.ts"),
            `export default async function (req: Request) {
  const key = Deno.env.get("STRIPE_SECRET_KEY");
  return new Response(JSON.stringify({ ok: Boolean(key) }));
}\n`,
        );
        const typesPath = join(root, "src", "database.types.ts");
        await writeFile(typesPath, "export interface Database {}\n");
        const past = new Date(Date.now() - 60_000);
        await utimes(typesPath, past, past);

        const result = await analyzeVibecodingProject(root);
        const codes = result.diagnostics.map((d) => d.code);
        expect(codes).toContain("VIBECODING_RLS_MISSING_OR_EMPTY");
        expect(codes).toContain("VIBECODING_MIGRATION_DUPLICATE_VERSION");
        expect(codes).toContain("VIBECODING_MODULE_MANIFEST_DRIFT");
        expect(codes).toContain("VIBECODING_EDGE_FUNCTION_CORS");
        expect(codes).toContain("VIBECODING_EDGE_FUNCTION_ENV_MISSING");
        expect(codes).toContain("VIBECODING_CONTRACT_DRIFT");

        // Preview and apply RLS migration fix
        const rlsFix = result.repairs.find((r) => r.type === "create_rls_migration");
        expect(rlsFix).toBeDefined();
        const preview = await applyVibecodingFix(rlsFix!.fix, { rootDir: root, dryRun: true });
        expect(preview.changed).toBe(true);
        expect(preview.content).toContain("enable row level security");
        expect(existsSync(preview.file)).toBe(false);

        const written = await applyVibecodingFix(rlsFix!.fix, { rootDir: root, dryRun: false });
        expect(written.changed).toBe(true);
        expect(existsSync(written.file)).toBe(true);

        // Preview and apply CORS handler fix
        const corsFix = result.repairs.find((r) => r.type === "add_function_cors_handler");
        expect(corsFix).toBeDefined();
        const corsApplied = await applyVibecodingFix(corsFix!.fix, { rootDir: root, dryRun: false });
        expect(corsApplied.changed).toBe(true);
        expect(await readFile(corsApplied.file, "utf8")).toContain("Access-Control-Allow-Origin");

        // Preview and apply missing env placeholder fix
        const envFix = result.repairs.find((r) => r.type === "add_function_env_placeholder");
        expect(envFix).toBeDefined();
        const envApplied = await applyVibecodingFix(envFix!.fix, { rootDir: root, dryRun: false });
        expect(envApplied.changed).toBe(true);
        expect(await readFile(envApplied.file, "utf8")).toContain("STRIPE_SECRET_KEY=replace-me");
    });

    test("app verify --changed works on a freshly initialized git repo with unborn HEAD", async () => {
        const root = await mkdtemp(join(tmpdir(), "supacloud-verify-unborn-"));
        tempDirs.push(root);
        const initRes = Bun.spawnSync(["git", "init", "--quiet"], { cwd: root });
        expect(initRes.exitCode).toBe(0);

        await runAppTool({ action: "init", root, name: "fresh-app" });
        const changed = await __internal.readChangedProjectFiles(root);
        expect(changed).toContain("src/features/health/health.ts");
    });

    test("end-to-end app doctor -> app fix --from-doctor -> write heals missing RLS and clears diagnostic", async () => {
        const root = await mkdtemp(join(tmpdir(), "supacloud-doctor-fix-e2e-"));
        tempDirs.push(root);
        await runAppTool({ action: "init", root, name: "self-heal-app" });
        const repo = resolve(import.meta.dir, "../../../../..");
        await symlink(join(repo, "packages/cli/node_modules"), join(root, "node_modules"), "dir");
        await writeFile(
            join(root, "supabase", "migrations", "20261201000000_create_tasks.sql"),
            "create table public.tasks (id uuid primary key, title text not null);\n",
        );

        const doctorBefore = await runAppTool({ action: "doctor", root, format: "json" });
        expect(doctorBefore.isError).toBe(true);
        const doctorPayload = JSON.parse(doctorBefore.content[0]!.text) as {
            ok: boolean;
            fixPlan: Array<{ code: string; type: string; readiness: string }>;
            vibecodingDiagnostics?: Array<{ code: string }>;
        };
        expect(doctorPayload.ok).toBe(false);
        expect(doctorPayload.vibecodingDiagnostics?.map((d) => d.code)).toContain("VIBECODING_RLS_MISSING_OR_EMPTY");

        const fixIndex = doctorPayload.fixPlan.findIndex((item) => item.code === "VIBECODING_RLS_MISSING_OR_EMPTY");
        expect(fixIndex).toBeGreaterThanOrEqual(0);
        await writeFile(join(root, "doctor.json"), JSON.stringify(doctorPayload, null, 2));

        const preview = await runAppTool({
            action: "fix",
            root,
            from_doctor: "doctor.json",
            fix_index: fixIndex,
        });
        expect(preview.isError).toBe(false);
        const previewJson = JSON.parse(preview.content[0]!.text) as { written: boolean; changed: boolean; preview: string };
        expect(previewJson.written).toBe(false);
        expect(previewJson.changed).toBe(true);
        expect(previewJson.preview).toContain("enable row level security");

        const written = await runAppTool({
            action: "fix",
            root,
            from_doctor: "doctor.json",
            fix_index: fixIndex,
            write: true,
        });
        expect(written.isError).toBe(false);

        const doctorAfter = await runAppTool({ action: "doctor", root, format: "json" });
        const afterPayload = JSON.parse(doctorAfter.content[0]!.text) as {
            vibecodingDiagnostics?: Array<{ code: string }>;
        };
        expect(afterPayload.vibecodingDiagnostics?.map((d) => d.code) ?? []).not.toContain("VIBECODING_RLS_MISSING_OR_EMPTY");
    });

    test("detects ZModel artifact drift and unpromoted migration candidates without false positives on fresh init", async () => {
        const root = await mkdtemp(join(tmpdir(), "vibecoding-zmodel-diag-"));
        tempDirs.push(root);
        await runAppTool({ action: "init", root, name: "zmodel-diag-app" });

        // Fresh init has zenstack/schema.zmodel but no generated/models.schema.ts yet -> zero ZModel drift.
        const fresh = await analyzeVibecodingProject(root);
        expect(fresh.diagnostics.map((d) => d.code)).not.toContain("VIBECODING_ZMODEL_DRIFT");
        expect(fresh.diagnostics.map((d) => d.code)).not.toContain("VIBECODING_MIGRATION_CANDIDATE_PENDING");

        await mkdir(join(root, "generated"), { recursive: true });
        const schemaFile = join(root, "generated", "models.schema.ts");
        await writeFile(schemaFile, "export const ItemSchema = {};\n", "utf8");
        const past = new Date(Date.now() - 60_000);
        await utimes(schemaFile, past, past);

        await mkdir(join(root, "db", "migration-candidates"), { recursive: true });
        await writeFile(join(root, "db", "migration-candidates", "items.sql"), "create table public.items (id text primary key);\n", "utf8");

        const stale = await analyzeVibecodingProject(root);
        const codes = stale.diagnostics.map((d) => d.code);
        expect(codes).toContain("VIBECODING_ZMODEL_DRIFT");
        expect(codes).toContain("VIBECODING_MIGRATION_CANDIDATE_PENDING");

        // Once promoted to supabase/migrations/<ts>_items.sql, candidate warning clears.
        await writeFile(join(root, "supabase", "migrations", "20261208000000_items.sql"), "-- reviewed\n", "utf8");
        const promoted = await analyzeVibecodingProject(root);
        expect(promoted.diagnostics.map((d) => d.code)).not.toContain("VIBECODING_MIGRATION_CANDIDATE_PENDING");
    });
});
