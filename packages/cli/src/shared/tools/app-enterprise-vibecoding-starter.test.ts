import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { compileOptionsFromConfig, compileProject, loadSupacloudConfig } from "@supacloud/compiler";
import { computeZModelSchemaDiff } from "./app-schema-diff";
import { runAppTool } from "./app-tools";
import { analyzeVibecodingProject } from "./vibecoding-diagnostics";
import { loadLiteDatabase } from "./test-lite-helper.test-fixtures";

const tempDirs: string[] = [];

afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
        await rm(dir, { recursive: true, force: true });
    }
});

describe("enterprise-vibecoding golden blueprint (Round 1-4 E2E closed loop)", () => {
    test("scaffolds, compiles all 16 codegen targets under enterprise governance, passes 0-drift deploy manifest check, and executes DDL on live PGlite", async () => {
        const root = await mkdtemp(join(tmpdir(), "supacloud-golden-vibe-"));
        tempDirs.push(root);

        const initRes = await runAppTool({
            action: "init",
            root,
            name: "enterprise-demo",
            template: "enterprise-vibecoding",
            format: "json",
        });
        expect(initRes.isError).toBeFalsy();

        // Bind workspace @supacloud/compiler, @supacloud/app, and CLI packages (effect, elysia, @types) offline
        const repoRoot = resolve(import.meta.dir, "../../../../..");
        await mkdir(join(root, "node_modules/@supacloud"), { recursive: true });
        await symlink(join(repoRoot, "packages/compiler"), join(root, "node_modules/@supacloud/compiler"), "dir");
        await symlink(join(repoRoot, "packages/app"), join(root, "node_modules/@supacloud/app"), "dir");
        await symlink(join(repoRoot, "packages/host"), join(root, "node_modules/@supacloud/host"), "dir");
        for (const dep of ["typebox", "effect", "@types"]) {
            await symlink(join(repoRoot, "packages/cli/node_modules", dep), join(root, "node_modules", dep), "dir");
        }
        const tsconfig = JSON.parse(await readFile(join(root, "tsconfig.json"), "utf8")) as {
            compilerOptions: Record<string, unknown>;
        };
        tsconfig.compilerOptions["paths"] = {
            "@supacloud/app/core": [join(repoRoot, "packages/app/src/core.ts")],
        };
        await writeFile(join(root, "tsconfig.json"), JSON.stringify(tsconfig, null, 2), "utf8");

        const loadedCfg = await loadSupacloudConfig(root);
        const compileOpts = compileOptionsFromConfig(loadedCfg, root);
        const compiled = await compileProject(compileOpts);
        const errors = compiled.diagnostics.filter((d) => d.severity === "error");
        expect(errors).toEqual([]);

        // Verify all Round 1-3 generated artifacts exist on disk
        for (const rel of [
            "generated/cache-tags.ts",
            "generated/queries.ts",
            "generated/events.schema.ts",
            "generated/approvals.ts",
            "generated/api-smoke.ts",
            "generated/i18n.ts",
            "generated/office-contracts.ts",
            "generated/fsm.ts",
            "generated/dev-personas.ts",
            "generated/ui-catalog.ts",
            "generated/rls-matrix.ts",
            "generated/factories.ts",
            "generated/commands.ts",
            ".supacloud/ai-digest.md",
            ".supacloud/contract-snapshot.json",
        ]) {
            expect(existsSync(join(root, rel))).toBe(true);
        }

        // Verify 0-drift deploy manifest convergence out of the box
        const vibeCheck = await analyzeVibecodingProject(root);
        expect(vibeCheck.diagnostics.find((d) => d.code === "VIBECODING_DEPLOY_MANIFEST_DRIFT")).toBeUndefined();

        // Generate forward SQL migration and execute on live embedded PGlite
        const diff = await computeZModelSchemaDiff({
            root,
            write: true,
            emitRealtime: false,
            emitHybridSearch: false,
            outFile: "supabase/migrations/20261215120000_enterprise_init.sql",
        });
        expect(diff.hasChanges).toBe(true);
        expect(diff.reviewWarnings).toEqual([]);

        const Database = await loadLiteDatabase();
        const db = await Database.create("memory://");
        try {
            const sql = await readFile(join(root, diff.writtenFile!), "utf8");
            await db.exec(sql);

            const tenant1 = {
                role: "authenticated" as const,
                claims: { role: "authenticated", sub: "user_1", id: "user_1", tenantId: "tenant_1" },
            };
            await db.withContext(tenant1, async (q) => {
                await q(
                    `INSERT INTO public.expense_claims (id, tenant_id, owner_id, title, amount, payee_email, status) VALUES ('c_1', 'tenant_1', 'user_1', 'Client Dinner', 320.5, 'cfo@corp.io', 'draft')`,
                );
                await q(
                    `UPDATE public.expense_claims SET status = 'manager_review' WHERE id = 'c_1'`,
                );
            });

            const outbox = await db.query<{ event_type: string; payload: { data: Record<string, unknown> } }>(
                `SELECT event_type, payload FROM public.supacloud_outbox_events ORDER BY id`,
            );
            expect(outbox.rows.length).toBe(2);
            expect(outbox.rows[0]?.payload.data["payee_email"]).toBe("[REDACTED]");
        } finally {
            await db.close();
        }
    }, 30_000);
});
