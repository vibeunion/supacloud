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
    }, 20_000);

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

        // Promote via app doctor -> app fix preview -> write flow
        const doctorReport = await runAppTool({ action: "doctor", root, format: "json" });
        await writeFile(join(root, "doctor.json"), doctorReport.content[0]!.text, "utf8");
        const doctorPayload = JSON.parse(doctorReport.content[0]!.text) as {
            fixPlan: Array<{ code: string; readiness: string; type: string; targetFile: string }>;
        };
        const fixIndex = doctorPayload.fixPlan.findIndex((item) => item.code === "VIBECODING_MIGRATION_CANDIDATE_PENDING");
        expect(fixIndex).toBeGreaterThanOrEqual(0);
        expect(doctorPayload.fixPlan[fixIndex]!.type).toBe("promote_migration_candidate");

        const preview = await runAppTool({ action: "fix", root, from_doctor: "doctor.json", fix_index: fixIndex });
        expect(preview.isError).toBe(false);

        const written = await runAppTool({
            action: "fix",
            root,
            from_doctor: "doctor.json",
            fix_index: fixIndex,
            write: true,
        });
        expect(written.isError).toBe(false);

        const promoted = await analyzeVibecodingProject(root);
        expect(promoted.diagnostics.map((d) => d.code)).not.toContain("VIBECODING_MIGRATION_CANDIDATE_PENDING");
    }, 20_000);

    test("promoting double-quoted public.<table> slice SQL clears migration candidate without false RLS error", async () => {
        const root = await mkdtemp(join(tmpdir(), "vibecoding-quoted-rls-"));
        tempDirs.push(root);
        await runAppTool({ action: "init", root, name: "quoted-rls-app" });
        const repo = resolve(import.meta.dir, "../../../../..");
        const nm = join(root, "node_modules");
        await mkdir(join(nm, "@supacloud"), { recursive: true });
        for (const pkg of ["app", "commands", "compiler", "contracts", "db", "elysia"]) {
            await symlink(join(repo, "packages", pkg), join(nm, "@supacloud", pkg));
        }
        await symlink(join(repo, "packages/sdk"), join(nm, "@supacloud/js"));
        await symlink(join(repo, "node_modules/@supabase"), join(nm, "@supabase"));
        for (const pkg of ["typebox", "effect", "elysia", "@types"]) {
            await symlink(join(repo, "packages/cli/node_modules", pkg), join(nm, pkg));
        }
        await runAppTool({ action: "compile", root, format: "json" });

        await mkdir(join(root, "db", "migration-candidates"), { recursive: true });
        await writeFile(join(root, "db", "migration-candidates", "items.sql"), [
            'create table if not exists "public"."items" (',
            '  "id" text not null primary key,',
            '  "tenant_id" text not null',
            ");",
            'ALTER TABLE "public"."items" ENABLE ROW LEVEL SECURITY;',
            'ALTER TABLE "public"."items" FORCE ROW LEVEL SECURITY;',
            'CREATE POLICY "items_select" ON "public"."items" FOR SELECT TO "authenticated" USING (("tenant_id" = (auth.jwt() ->> \'tenantId\')));',
            "",
        ].join("\n"), "utf8");

        const doctorBefore = await runAppTool({ action: "doctor", root, format: "json" });
        await writeFile(join(root, "doctor.json"), doctorBefore.content[0]!.text, "utf8");
        const beforePayload = JSON.parse(doctorBefore.content[0]!.text) as {
            fixPlan: Array<{ code: string }>;
        };
        const fixIndex = beforePayload.fixPlan.findIndex((item) => item.code === "VIBECODING_MIGRATION_CANDIDATE_PENDING");
        expect(fixIndex).toBeGreaterThanOrEqual(0);

        const fixRes = await runAppTool({
            action: "fix",
            root,
            from_doctor: "doctor.json",
            fix_index: fixIndex,
            write: true,
        });
        expect(fixRes.isError).toBe(false);

        const doctorAfter = await runAppTool({ action: "doctor", root, format: "json" });
        expect(doctorAfter.isError).toBe(false);
        const afterPayload = JSON.parse(doctorAfter.content[0]!.text) as {
            ok: boolean;
            errors: number;
            vibecodingDiagnostics?: Array<{ code: string }>;
        };
        expect(afterPayload.ok).toBe(true);
        expect(afterPayload.errors).toBe(0);
        const remainingCodes = afterPayload.vibecodingDiagnostics?.map((d) => d.code) ?? [];
        expect(remainingCodes).not.toContain("VIBECODING_MIGRATION_CANDIDATE_PENDING");
        expect(remainingCodes).not.toContain("VIBECODING_RLS_MISSING_OR_EMPTY");
    }, 20_000);

    test("detects process.env dot-access, contract field drift, missing invalidateTags, stale generated files, and auto-fixes env access", async () => {
        const root = await mkdtemp(join(tmpdir(), "vibecoding-strict-"));
        tempDirs.push(root);
        await mkdir(join(root, "src", "features", "orders"), { recursive: true });
        await mkdir(join(root, "generated"), { recursive: true });

        await writeFile(join(root, "generated", "models.schema.ts"), `import { Type } from "typebox";
export const OrderSchema = Type.Object({
  id: Type.String(),
  title: Type.String(),
});
`);
        const appGenPath = join(root, "generated", "application.ts");
        await writeFile(appGenPath, "export function createCompiledModules() { return []; }\n");
        const staleDate = new Date(Date.now() - 60_000);
        await utimes(appGenPath, staleDate, staleDate);

        await writeFile(join(root, "src", "features", "orders", "orders.contracts.ts"), `import { Type } from "typebox";
import { OrderSchema } from "../../../generated/models.schema";
export const BadPick = Type.Pick(OrderSchema, ["id", "removedCol"]);
`);
        await writeFile(join(root, "src", "features", "orders", "orders.module.ts"), `import { Controller, Get, Post } from "@supacloud/app/core";
@Controller("/orders")
export class OrdersController {
  @Get("/", { cacheTags: ["orders"] })
  list() { return []; }
  @Post("/", { command: "orders.create" })
  create() { return {}; }
}
`);
        await writeFile(join(root, "src", "config.ts"), `export const endpoint = process.env.MY_ENDPOINT ?? "http://localhost";
// process.env.COMMENTED_ONLY is ignored
`);

        const result = await analyzeVibecodingProject(root);
        const codes = result.diagnostics.map((d) => d.code);
        expect(codes).toContain("VIBECODING_ENV_INDEX_ACCESS");
        expect(codes).toContain("VIBECODING_CONTRACT_FIELD_DRIFT");
        expect(codes).toContain("VIBECODING_MUTATION_MISSING_INVALIDATE_TAGS");
        expect(codes).toContain("VIBECODING_GENERATED_STALE");

        const envRepair = result.repairs.find((r) => r.type === "fix_env_index_access");
        expect(envRepair).toBeDefined();

        const preview = await applyVibecodingFix(envRepair!.fix, { rootDir: root, dryRun: true });
        expect(preview.changed).toBe(true);
        expect(preview.content).toContain('process.env["MY_ENDPOINT"]');
        expect(preview.content).toContain("// process.env.COMMENTED_ONLY is ignored");

        const written = await applyVibecodingFix(envRepair!.fix, { rootDir: root, dryRun: false });
        expect(written.changed).toBe(true);

        const after = await analyzeVibecodingProject(root);
        expect(after.diagnostics.some((d) => d.code === "VIBECODING_ENV_INDEX_ACCESS")).toBe(false);
    }, 20_000);

    test("auto-fixes SC4101 missing RLS indexes, ZModel RLS AST drift, and supabase/db/modules.ts table ownership", async () => {
        const root = await mkdtemp(join(tmpdir(), "vibecoding-4new-fixes-"));
        tempDirs.push(root);
        await mkdir(join(root, "zenstack"), { recursive: true });
        await mkdir(join(root, "supabase", "migrations"), { recursive: true });
        await mkdir(join(root, "supabase", "db"), { recursive: true });

        await writeFile(
            join(root, "zenstack", "schema.zmodel"),
            `datasource db {
  provider = "postgresql"
  url = env("DATABASE_URL")
}
plugin policy {
  provider = "@zenstackhq/plugin-policy"
}
type Auth {
  id String
  tenantId String
  @@auth()
}
model Ticket {
  id String @id
  tenantId String @map("tenant_id")
  assigneeId String @map("assignee_id")
  @@map("tickets")
  @@allow("read", auth() != null && tenantId == auth().tenantId && assigneeId == auth().id)
}
`,
            "utf8",
        );

        // Initial migration creates `tickets` with an outdated policy (only tenant_id, missing assignee_id predicate AND missing indexes)
        await writeFile(
            join(root, "supabase", "migrations", "20261214000000_init_tickets.sql"),
            [
                `CREATE TABLE "public"."tickets" ("id" text PRIMARY KEY, "tenant_id" text NOT NULL, "assignee_id" text NOT NULL);`,
                `ALTER TABLE "public"."tickets" ENABLE ROW LEVEL SECURITY;`,
                `ALTER TABLE "public"."tickets" FORCE ROW LEVEL SECURITY;`,
                `CREATE POLICY "tickets_select" ON "public"."tickets" AS PERMISSIVE FOR SELECT TO "authenticated" USING ((((SELECT auth.jwt()) IS NOT NULL) AND ("tenant_id" = (SELECT (auth.jwt() ->> 'tenantId')))));`,
                "",
            ].join("\n"),
            "utf8",
        );
        await writeFile(
            join(root, "supabase", "db", "modules.ts"),
            `import { defineDatabaseModule } from "@supacloud/db";\nexport default [defineDatabaseModule({ name: "core", owns: { tables: [] } })];\n`,
            "utf8",
        );

        const before = await analyzeVibecodingProject(root);
        const repairTypes = before.repairs.map((r) => r.type);
        expect(repairTypes).toContain("register_table_ownership");
        expect(repairTypes).toContain("create_rls_index_migration");
        expect(repairTypes).toContain("sync_policy_rls_migration");

        for (const rep of before.repairs) {
            const res = await applyVibecodingFix(rep.fix, { rootDir: root, dryRun: false });
            expect(res.changed).toBe(true);
        }

        const modulesAfter = await readFile(join(root, "supabase", "db", "modules.ts"), "utf8");
        expect(modulesAfter).toContain(`"public.tickets"`);

        const after = await analyzeVibecodingProject(root);
        expect(after.repairs).toEqual([]);
    }, 20_000);

    test("detects breaking ZModel schema changes against .supacloud/contract-snapshot.json and missing @Job pgmq queue migrations with self-heal fixes", async () => {
        const { compileDataCatalog } = await import("@supacloud/compiler");
        const root = await mkdtemp(join(tmpdir(), "vibe-round2-fixes-"));
        tempDirs.push(root);
        await mkdir(join(root, "zenstack"), { recursive: true });
        await mkdir(join(root, ".supacloud"), { recursive: true });
        await mkdir(join(root, "supabase", "migrations"), { recursive: true });
        await mkdir(join(root, "src", "features", "billing"), { recursive: true });

        const baselineZModel = `
model Invoice {
  id String @id
  tenantId String @map("tenant_id")
  amount Int
  legacyCode String @map("legacy_code")
  @@map("invoices")
  @@allow("read", auth() != null && tenantId == auth().tenantId)
}
`;
        const baselineCatalog = await compileDataCatalog({
            source: baselineZModel,
            schemaPath: "zenstack/schema.zmodel",
            restExecution: "postrust",
        });
        await writeFile(
            join(root, ".supacloud", "contract-snapshot.json"),
            `${JSON.stringify(baselineCatalog, null, 2)}\n`,
            "utf8",
        );

        // Remove `legacyCode` column -> breaking schema change!
        const nextZModel = `
model Invoice {
  id String @id
  tenantId String @map("tenant_id")
  amount Int
  @@map("invoices")
  @@allow("read", auth() != null && tenantId == auth().tenantId)
}
`;
        await writeFile(join(root, "zenstack", "schema.zmodel"), nextZModel, "utf8");
        await writeFile(
            join(root, "supabase", "migrations", "20261214010000_invoices.sql"),
            [
                `CREATE TABLE "public"."invoices" ("id" text PRIMARY KEY, "tenant_id" text NOT NULL, "amount" integer NOT NULL);`,
                `CREATE INDEX "idx_invoices_tenant_id_rls" ON "public"."invoices" ("tenant_id");`,
                `ALTER TABLE "public"."invoices" ENABLE ROW LEVEL SECURITY;`,
                `ALTER TABLE "public"."invoices" FORCE ROW LEVEL SECURITY;`,
                `CREATE POLICY "invoices_authenticated_select" ON "public"."invoices" AS PERMISSIVE FOR SELECT TO "authenticated" USING ((((SELECT auth.jwt()) IS NOT NULL) AND ("tenant_id" = (SELECT (auth.jwt() ->> 'tenantId')))));`,
                "",
            ].join("\n"),
            "utf8",
        );

        // Declare a @Job in src/ without pgmq.create('billing_reconcile') in migrations
        await writeFile(
            join(root, "src", "features", "billing", "billing.module.ts"),
            [
                `import { Job, Module } from "@supacloud/app/core";`,
                ``,
                `@Job({ name: "billing.reconcile", mode: "task", maxAttempts: 4, timeoutSec: 90, idempotency: "required" })`,
                `export class ReconcileBillingJob {`,
                `  async handle(): Promise<void> {}`,
                `}`,
                ``,
                `@Module({ jobs: [ReconcileBillingJob] })`,
                `export class BillingModule {}`,
                "",
            ].join("\n"),
            "utf8",
        );

        const before = await analyzeVibecodingProject(root);
        const codes = before.diagnostics.map((d) => d.code);
        expect(codes).toContain("VIBECODING_BREAKING_SCHEMA_CHANGE");
        expect(codes).toContain("VIBECODING_JOB_QUEUE_UNDECLARED");

        const repairTypes = before.repairs.map((r) => r.type);
        expect(repairTypes).toContain("sync_contract_snapshot");
        expect(repairTypes).toContain("create_job_queue_migration");

        for (const rep of before.repairs) {
            const applied = await applyVibecodingFix(rep.fix, { rootDir: root, dryRun: false });
            expect(applied.changed).toBe(true);
        }

        const after = await analyzeVibecodingProject(root);
        expect(after.diagnostics.map((d) => d.code)).not.toContain("VIBECODING_BREAKING_SCHEMA_CHANGE");
        expect(after.diagnostics.map((d) => d.code)).not.toContain("VIBECODING_JOB_QUEUE_UNDECLARED");
    }, 20_000);
});
