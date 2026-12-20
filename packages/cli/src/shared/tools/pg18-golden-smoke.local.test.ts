/**
 * Real PostgreSQL 18 + `pgmq` + `pgvector` Golden Blueprint E2E Smoke Suite:
 * - Always verifies offline `--template enterprise-vibecoding` + Hybrid Search (`pgvector`) + Outbox (`pgmq.send`) DDL projection.
 * - Executes live against real PostgreSQL 18 (`server_version_num >= 180000`) with `pgvector` HNSW, `pgmq` transactional Outbox queue delivery, Soft-Delete `RESTRICTIVE` RLS, and `@supacloud/worker/outbox-relay` `FOR UPDATE SKIP LOCKED` when `SUPACLOUD_PG18_SMOKE_URL` is provided.
 * - Fails fast in nightly CI when `SUPACLOUD_REQUIRE_PG18_SMOKE=1` if `SUPACLOUD_PG18_SMOKE_URL` is absent.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { compileOptionsFromConfig, compileProject, loadSupacloudConfig } from "@supacloud/compiler";
import { computeZModelSchemaDiff } from "./app-schema-diff";
import { runAppTool } from "./app-tools";

interface WorkerOutboxRelayModule {
    readonly OUTBOX_RELAY_STATE_DDL: string;
    createPostgresOutboxRelayStore(executor: {
        query<TRow = Record<string, unknown>>(
            sql: string,
            params?: readonly unknown[],
        ): Promise<{ readonly rows: readonly TRow[] }>;
    }): unknown;
    createOutboxRelayEngine(options: {
        readonly store: unknown;
        readonly queueName?: string;
        readonly handlers: Readonly<
            Record<string, (event: { readonly id: string | number }) => Promise<void>>
        >;
    }): {
        pumpOnce(): Promise<{
            readonly claimed: number;
            readonly delivered: number;
            readonly retried: number;
            readonly deadLettered: number;
        }>;
    };
}

async function loadWorkerOutboxRelay(): Promise<WorkerOutboxRelayModule> {
    const modPath = resolve(import.meta.dir, "../../../../worker/src/outbox-relay.ts");
    return (await import(pathToFileURL(modPath).href)) as WorkerOutboxRelayModule;
}

const tempDirs: string[] = [];

afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
        await rm(dir, { recursive: true, force: true });
    }
});

async function scaffoldGoldenWithHybridSearch(): Promise<{
    readonly root: string;
    readonly migrationSql: string;
}> {
    const root = await mkdtemp(join(tmpdir(), "supacloud-pg18-golden-"));
    tempDirs.push(root);

    const initRes = await runAppTool({
        action: "init",
        root,
        name: "pg18-enterprise-smoke",
        template: "enterprise-vibecoding",
        format: "json",
    });
    expect(initRes.isError).toBeFalsy();

    // Enable Hybrid Search (`pgvector` dim=3 + FTS RRF) on ExpenseClaim in addition to Outbox, Soft-Delete, FSM, Audit & RLS
    const zmodelPath = join(root, "zenstack/schema.zmodel");
    const baseZmodel = await readFile(zmodelPath, "utf8");
    const enrichedZmodel = baseZmodel.replace(
        '  @@meta("supacloud:outbox", "queue=expense_events;events=insert,update")',
        '  @@meta("supacloud:outbox", "queue=expense_events;events=insert,update")\n  @@meta("supacloud:hybridSearch", "fields=title;dim=3")',
    );
    await writeFile(zmodelPath, enrichedZmodel, "utf8");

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
    const compiled = await compileProject({
        ...compileOpts,
        generateHybridSearch: true,
    });
    expect(compiled.diagnostics.filter((d) => d.severity === "error")).toEqual([]);

    const diff = await computeZModelSchemaDiff({
        root,
        write: true,
        emitRealtime: false,
        emitStorageRls: false,
        emitHybridSearch: true,
        outFile: "supabase/migrations/20261215130000_pg18_golden_full.sql",
    });
    expect(diff.hasChanges).toBe(true);
    const migrationSql = await readFile(join(root, diff.writtenFile!), "utf8");
    return { root, migrationSql };
}

describe("PostgreSQL 18 + pgmq + pgvector enterprise-vibecoding golden smoke", () => {
    test("offline contract: projects pgvector HNSW, match_expense_claims_hybrid RRF RPC, pgmq Outbox trigger, and Soft-Delete DDL", async () => {
        const { migrationSql } = await scaffoldGoldenWithHybridSearch();
        const { OUTBOX_RELAY_STATE_DDL } = await loadWorkerOutboxRelay();
        expect(migrationSql).toContain('CREATE EXTENSION IF NOT EXISTS "vector";');
        expect(migrationSql).toContain("USING hnsw");
        expect(migrationSql).toContain('CREATE OR REPLACE FUNCTION "public"."match_expense_claims_hybrid"');
        expect(migrationSql).toContain("pgmq.send");
        expect(migrationSql).toContain("AS RESTRICTIVE FOR SELECT");
        expect(OUTBOX_RELAY_STATE_DDL).toContain("supacloud_outbox_deliveries");
    }, 30_000);

    const pg18Url = process.env["SUPACLOUD_PG18_SMOKE_URL"]?.trim() || "";
    const requirePg18 = process.env["SUPACLOUD_REQUIRE_PG18_SMOKE"] === "1";

    test("CI gate guard: SUPACLOUD_PG18_SMOKE_URL is present when SUPACLOUD_REQUIRE_PG18_SMOKE=1", () => {
        if (requirePg18) {
            expect(pg18Url.length).toBeGreaterThan(0);
        }
    });

    test.if(pg18Url.length > 0)(
        "live PG18 execution: verifies pgvector HNSW RRF search, pgmq transactional Outbox enqueue, Soft-Delete RESTRICTIVE RLS, and Worker SKIP LOCKED relay",
        async () => {
            const { migrationSql } = await scaffoldGoldenWithHybridSearch();
            const {
                OUTBOX_RELAY_STATE_DDL,
                createOutboxRelayEngine,
                createPostgresOutboxRelayStore,
            } = await loadWorkerOutboxRelay();
            const sql = new SQL(pg18Url);
            try {
                const verRows = (await sql.unsafe(`SHOW server_version_num`)) as Array<{
                    server_version_num: string;
                }>;
                expect(Number(verRows[0]?.server_version_num ?? 0)).toBeGreaterThanOrEqual(180_000);

                await sql.unsafe(`
                    CREATE EXTENSION IF NOT EXISTS "pgcrypto";
                    CREATE EXTENSION IF NOT EXISTS "pg_trgm";
                    CREATE EXTENSION IF NOT EXISTS "vector";
                    CREATE EXTENSION IF NOT EXISTS "pgmq";
                    DO $$ BEGIN
                      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
                      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
                    END $$;
                    CREATE SCHEMA IF NOT EXISTS auth;
                    GRANT USAGE ON SCHEMA auth, public TO anon, authenticated;
                    CREATE OR REPLACE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS $$
                      SELECT COALESCE(NULLIF(current_setting('request.jwt.claims', true), ''), '{}')::jsonb;
                    $$;
                    CREATE OR REPLACE FUNCTION auth.uid() RETURNS text LANGUAGE sql STABLE AS $$
                      SELECT COALESCE(auth.jwt() ->> 'sub', auth.jwt() ->> 'id');
                    $$;
                    DROP TABLE IF EXISTS public.supacloud_outbox_deliveries CASCADE;
                    DROP TABLE IF EXISTS public.supacloud_outbox_events CASCADE;
                    DROP TABLE IF EXISTS public.supacloud_audit_logs CASCADE;
                    DROP TABLE IF EXISTS public.expense_claims CASCADE;
                    DROP TYPE IF EXISTS public."ClaimStatus" CASCADE;
                    SELECT CASE WHEN EXISTS (SELECT 1 FROM pgmq.list_queues() WHERE queue_name = 'expense_events')
                      THEN pgmq.drop_queue('expense_events') ELSE false END;
                    SELECT pgmq.create('expense_events');
                `);

                await sql.unsafe(migrationSql);
                await sql.unsafe(OUTBOX_RELAY_STATE_DDL);

                await sql.begin(async (tx) => {
                    await tx.unsafe(`SET LOCAL ROLE authenticated`);
                    await tx.unsafe(`SELECT set_config('request.jwt.claims', $1, true)`, [
                        JSON.stringify({
                            role: "authenticated",
                            sub: "user_1",
                            id: "user_1",
                            tenantId: "tenant_1",
                        }),
                    ]);
                    await tx.unsafe(`
                        INSERT INTO public.expense_claims (id, tenant_id, owner_id, title, amount, payee_email, status, embedding)
                        VALUES ('exp_pg18_1', 'tenant_1', 'user_1', 'Executive Client Dinner Tokyo', 480.0, 'secret.vip@corp.io', 'draft', '[0.1,0.2,0.9]'::vector(3));
                    `);
                    await tx.unsafe(`
                        UPDATE public.expense_claims SET status = 'manager_review' WHERE id = 'exp_pg18_1';
                    `);
                });

                const hybridHits = await sql.begin(async (tx) => {
                    await tx.unsafe(`SET LOCAL ROLE authenticated`);
                    await tx.unsafe(`SELECT set_config('request.jwt.claims', $1, true)`, [
                        JSON.stringify({
                            role: "authenticated",
                            sub: "user_1",
                            id: "user_1",
                            tenantId: "tenant_1",
                        }),
                    ]);
                    return (await tx.unsafe(
                        `SELECT id, rrf_score::float8 AS rrf_score FROM public.match_expense_claims_hybrid('Tokyo Dinner', '[0.1,0.2,0.9]'::vector(3), 5, 60)`,
                    )) as Array<{ id: string; rrf_score: number }>;
                });
                expect(hybridHits.length).toBe(1);
                expect(hybridHits[0]?.id).toBe("exp_pg18_1");
                expect(hybridHits[0]?.rrf_score).toBeGreaterThan(0);

                const pgmqMsgs = (await sql.unsafe(
                    `SELECT message FROM pgmq.read('expense_events', 30, 10)`,
                )) as Array<{ message: { specversion: string; data: Record<string, unknown> } }>;
                expect(pgmqMsgs.length).toBe(2);
                expect(pgmqMsgs[0]?.message.specversion).toBe("1.0");
                expect(pgmqMsgs[0]?.message.data["payee_email"]).toBe("[REDACTED]");

                const deliveredIds: string[] = [];
                const pgStore = createPostgresOutboxRelayStore({
                    async query<TRow = Record<string, unknown>>(
                        text: string,
                        params?: readonly unknown[],
                    ) {
                        const rows = (await sql.unsafe(
                            text,
                            params ? [...params] : [],
                        )) as TRow[];
                        return { rows };
                    },
                });
                const relay = createOutboxRelayEngine({
                    store: pgStore,
                    queueName: "expense_events",
                    handlers: {
                        "*": async (ev) => {
                            deliveredIds.push(String(ev.id));
                        },
                    },
                });
                const pumpRes = await relay.pumpOnce();
                expect(pumpRes.delivered).toBe(2);
                expect(deliveredIds.length).toBe(2);
            } finally {
                await sql.close();
            }
        },
        45_000,
    );
});
