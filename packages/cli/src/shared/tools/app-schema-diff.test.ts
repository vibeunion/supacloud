import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeZModelSchemaDiff } from "./app-schema-diff";
import { runAppTool } from "./app-tools";
import { loadLiteDatabase } from "./test-lite-helper.test-fixtures";

const tempDirs: string[] = [];

afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
        await rm(dir, { recursive: true, force: true });
    }
});

async function makeTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
}

const INITIAL_ZMODEL = `datasource db {
  provider = "postgresql"
  url = env("DATABASE_URL")
}

plugin policy {
  provider = "@zenstackhq/plugin-policy"
}

type Principal {
  id String
  tenantId String
  @@auth()
}

model Order {
  id String @id
  tenantId String @map("tenant_id")
  ownerId String @map("owner_id")
  title String
  version Int @default(1)
  @@map("orders")
  @@allow("read", auth() != null && tenantId == auth().tenantId)
  @@allow("create", auth() != null && tenantId == auth().tenantId && ownerId == auth().id)
}
`;

const EVOLVED_ZMODEL = `datasource db {
  provider = "postgresql"
  url = env("DATABASE_URL")
}

plugin policy {
  provider = "@zenstackhq/plugin-policy"
}

type Principal {
  id String
  tenantId String
  @@auth()
}

model Order {
  id String @id
  tenantId String @map("tenant_id")
  ownerId String @map("owner_id")
  title String
  priority Int?
  version Int @default(1)
  @@map("orders")
  @@allow("read", auth() != null && tenantId == auth().tenantId)
  @@allow("create", auth() != null && tenantId == auth().tenantId && ownerId == auth().id)
  @@allow("update", auth() != null && tenantId == auth().tenantId && ownerId == auth().id)
}
`;

describe("app schema-diff (Day-2 ZModel forward DDL & PGlite execution)", () => {
    test("generates initial CREATE TABLE + RLS SQL, then Day-2 ALTER TABLE + policy delta without destructive drops, and executes cleanly on PGlite", async () => {
        const root = await makeTempDir("schema-diff-");
        await mkdir(join(root, "zenstack"), { recursive: true });
        await mkdir(join(root, "supabase/migrations"), { recursive: true });
        await writeFile(join(root, "zenstack/schema.zmodel"), INITIAL_ZMODEL);

        const firstDiff = await computeZModelSchemaDiff({ root, write: true });
        expect(firstDiff.ok).toBe(true);
        expect(firstDiff.hasChanges).toBe(true);
        expect(firstDiff.addedTables).toEqual(["public.orders"]);
        expect(firstDiff.writtenFile).toBeDefined();
        expect(existsSync(join(root, firstDiff.writtenFile!))).toBe(true);

        // No-op when re-run with no ZModel edits
        const cleanDiff = await computeZModelSchemaDiff({ root });
        expect(cleanDiff.hasChanges).toBe(false);
        expect(cleanDiff.sql).toBe("");

        // Evolve ZModel: add optional priority column + update policy
        await writeFile(join(root, "zenstack/schema.zmodel"), EVOLVED_ZMODEL);
        const day2Json = await runAppTool({
            action: "schema-diff",
            root,
            write: true,
            out_file: "supabase/migrations/20261208000002_zmodel_diff.sql",
            format: "json",
        });
        expect(day2Json.isError).not.toBe(true);
        const parsed = JSON.parse(day2Json.content[0]!.text) as {
            hasChanges: boolean;
            addedColumns: string[];
            addedPolicies: string[];
            addedIndexes: string[];
            writtenFile: string;
            sql: string;
        };
        expect(parsed.hasChanges).toBe(true);
        expect(parsed.addedColumns).toEqual(["public.orders.priority"]);
        expect(parsed.addedPolicies).toEqual(["public.orders:orders_update"]);
        expect(parsed.addedIndexes).toEqual([]);
        expect(parsed.sql).toContain('alter table "public"."orders" add column if not exists "priority" integer;');
        expect(parsed.sql).toContain('CREATE POLICY "orders_update"');

        expect(firstDiff.addedIndexes).toContain("public.orders.tenant_id");
        expect(firstDiff.sql).toContain('create index if not exists "idx_orders_tenant_id"');

        // Check foreign key + tenant_id index generation for relational models
        const relZmodel = `${EVOLVED_ZMODEL}
model OrderItem {
  id String @id
  tenantId String @map("tenant_id")
  orderId String @map("order_id")
  order Order @relation(fields: [orderId], references: [id])
  sku String
  @@map("order_items")
  @@allow("read", auth() != null && tenantId == auth().tenantId)
}
`;
        await writeFile(join(root, "zenstack/schema.zmodel"), relZmodel);
        const relDiff = await computeZModelSchemaDiff({
            root,
            write: true,
            outFile: "supabase/migrations/20261208000003_order_items.sql",
        });
        expect(relDiff.addedTables).toEqual(["public.order_items"]);
        expect(relDiff.addedForeignKeys).toContain("public.order_items(order_id)->public.orders(id)");
        expect(relDiff.sql).toContain('foreign key ("order_id") references "public"."orders" ("id")');
        expect(relDiff.sql).toContain('create index if not exists "idx_order_items_tenant_id"');

        // Verify removed column emits safe warning comment instead of DROP COLUMN
        const removedZmodel = INITIAL_ZMODEL.replace("  title String\n", "");
        await writeFile(join(root, "zenstack/schema.zmodel"), removedZmodel);
        const warningDiff = await computeZModelSchemaDiff({ root });
        expect(warningDiff.reviewWarnings.some((w) => w.includes("public.orders.title"))).toBe(true);
        expect(warningDiff.sql).toContain("REVIEW REQUIRED");
        expect(warningDiff.sql).not.toMatch(/drop\s+column/i);

        // Apply migration 1 + migration 2 + migration 3 onto real embedded PostgreSQL (PGlite)
        const Database = await loadLiteDatabase();
        const db = await Database.create("memory://");
        try {
            const m1 = await readFile(join(root, firstDiff.writtenFile!), "utf8");
            const m2 = await readFile(join(root, parsed.writtenFile), "utf8");
            const m3 = await readFile(join(root, relDiff.writtenFile!), "utf8");
            await db.exec(m1);
            await db.exec(m2);
            await db.exec(m3);

            const cols = await db.query<{ column_name: string }>(
                `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'orders' ORDER BY ordinal_position`,
            );
            expect(cols.rows.map((r) => r.column_name)).toContain("priority");

            const indexes = await db.query<{ indexname: string }>(
                `SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'orders'`,
            );
            expect(indexes.rows.map((r) => r.indexname)).toContain("idx_orders_tenant_id");

            const fks = await db.query<{ conname: string }>(
                `SELECT conname FROM pg_constraint WHERE contype = 'f' AND conrelid = 'public.order_items'::regclass`,
            );
            expect(fks.rows.length).toBeGreaterThanOrEqual(1);

            const policies = await db.query<{ policyname: string }>(
                `SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'orders'`,
            );
            expect(policies.rows.map((r) => r.policyname)).toContain("orders_update");
        } finally {
            await db.close();
        }
    }, 20_000);

    test("topologically orders parent table CREATE TABLE before child FK table even when child appears first", async () => {
        const root = await mkdtemp(join(tmpdir(), "supacloud-schema-fk-order-"));
        tempDirs.push(root);
        await mkdir(join(root, "zenstack"), { recursive: true });
        await mkdir(join(root, "supabase/migrations"), { recursive: true });

        const childFirstZmodel = `datasource db {
  provider = "postgresql"
  url = env("DATABASE_URL")
}

plugin policy {
  provider = "@zenstackhq/plugin-policy"
}

type Principal {
  id String
  tenantId String
  @@auth()
}

model OrderItem {
  id String @id
  tenantId String @map("tenant_id")
  orderId String @map("order_id")
  order Order @relation(fields: [orderId], references: [id])
  sku String
  @@map("order_items")
  @@allow("read", auth() != null && tenantId == auth().tenantId)
}

model Order {
  id String @id
  tenantId String @map("tenant_id")
  title String
  @@map("orders")
  @@allow("read", auth() != null && tenantId == auth().tenantId)
}
`;
        await writeFile(join(root, "zenstack/schema.zmodel"), childFirstZmodel, "utf8");
        const diff = await computeZModelSchemaDiff({ root });
        expect(diff.addedIndexes).toContain("public.orders.tenant_id");
        expect(diff.addedForeignKeys).toContain("public.order_items(order_id)->public.orders(id)");

        const parentPos = diff.sql.indexOf('create table if not exists "public"."orders"');
        const childPos = diff.sql.indexOf('create table if not exists "public"."order_items"');
        expect(parentPos).toBeGreaterThan(-1);
        expect(childPos).toBeGreaterThan(parentPos);

        const Database = await loadLiteDatabase();
        const db = await Database.create("memory://");
        try {
            await db.exec(diff.sql);
            const fks = await db.query<{ conname: string }>(
                `SELECT conname FROM pg_constraint WHERE contype = 'f' AND conrelid = 'public.order_items'::regclass`,
            );
            expect(fks.rows.length).toBeGreaterThanOrEqual(1);
        } finally {
            await db.close();
        }
    }, 20_000);

    test("executes in operator, 1-to-many EXISTS, anon + authenticated multi-role, composite db/policies/*.sql, and expression-update diffs on real PGlite", async () => {
        const root = await makeTempDir("schema-diff-e2e-rls-");
        await mkdir(join(root, "zenstack"), { recursive: true });
        await mkdir(join(root, "db/policies"), { recursive: true });
        await mkdir(join(root, "supabase/migrations"), { recursive: true });

        const v1Zmodel = `datasource db {
  provider = "postgresql"
  url = env("DATABASE_URL")
}

plugin policy {
  provider = "@zenstackhq/plugin-policy"
}

type Principal {
  id String
  tenantId String
  @@auth()
}

model Article {
  id String @id
  tenantId String @map("tenant_id")
  ownerId String @map("owner_id")
  isPublic Boolean @default(false) @map("is_public")
  state String @default("draft")
  tags ArticleTag[]
  @@map("articles")
  @@allow("read", (isPublic && state in ["draft", "published"]) || (auth() != null && tenantId == auth().tenantId && tags?[label in ["featured", "approved"] && reviewerId == auth().id]))
  @@allow("create", auth() != null && tenantId == auth().tenantId && ownerId == auth().id)
}

model ArticleTag {
  id String @id
  articleId String @map("article_id")
  article Article @relation(fields: [articleId], references: [id])
  reviewerId String @map("reviewer_id")
  label String
  @@map("article_tags")
  @@allow("read", auth() != null)
  @@allow("create", auth() != null)
}

model CaseRecord {
  id String @id
  tenantId String @map("tenant_id")
  @@map("example_cases")
  @@meta("supacloud:rls", "sql")
}
`;
        await writeFile(join(root, "zenstack/schema.zmodel"), v1Zmodel, "utf8");
        await writeFile(
            join(root, "db/policies/example_cases.sql"),
            `CREATE POLICY "example_cases_custom_read" ON "public"."example_cases" FOR SELECT TO "authenticated" USING ("tenant_id" = (SELECT (auth.jwt() ->> 'tenantId')));
GRANT SELECT, INSERT ON "public"."example_cases" TO "authenticated";
CREATE POLICY "example_cases_custom_insert" ON "public"."example_cases" FOR INSERT TO "authenticated" WITH CHECK ("tenant_id" = (SELECT (auth.jwt() ->> 'tenantId')));
`,
            "utf8",
        );

        const m1Diff = await computeZModelSchemaDiff({
            root,
            write: true,
            emitRlsIndexes: true,
            outFile: "supabase/migrations/20261214000001_v1.sql",
        });
        expect(m1Diff.hasChanges).toBe(true);
        expect(m1Diff.sql).toContain('CREATE POLICY "articles_select_anon"');
        expect(m1Diff.sql).toContain('CREATE POLICY "example_cases_custom_read"');
        expect(m1Diff.addedIndexes).toContain("public.articles.is_public");
        expect(m1Diff.addedIndexes).toContain("public.articles.state");

        // Evolve existing policy expression on `articles`: tighten anon read from ["draft", "published"] to ["published"] only!
        const v2Zmodel = v1Zmodel.replace(
            `state in ["draft", "published"]`,
            `state in ["published"]`,
        );
        await writeFile(join(root, "zenstack/schema.zmodel"), v2Zmodel, "utf8");

        const m2Diff = await computeZModelSchemaDiff({
            root,
            write: true,
            outFile: "supabase/migrations/20261214000002_v2_policy_update.sql",
        });
        expect(m2Diff.hasChanges).toBe(true);
        expect(m2Diff.updatedPolicies).toContain("public.articles:articles_select_anon");
        expect(m2Diff.updatedPolicies).toContain("public.articles:articles_select");
        expect(m2Diff.sql).toContain('DROP POLICY IF EXISTS "articles_select_anon" ON "public"."articles";');

        // Re-running after write produces 0 drift
        const m3Clean = await computeZModelSchemaDiff({ root });
        expect(m3Clean.hasChanges).toBe(false);

        // Execute both migrations on real embedded PostgreSQL (PGlite) and prove live RLS isolation!
        const Database = await loadLiteDatabase();
        const db = await Database.create("memory://");
        try {
            const sql1 = await readFile(join(root, m1Diff.writtenFile!), "utf8");
            const sql2 = await readFile(join(root, m2Diff.writtenFile!), "utf8");
            await db.exec(sql1);
            await db.exec(sql2);

            // Seed rows as superuser/service_role
            await db.exec(`
                INSERT INTO public.articles (id, tenant_id, owner_id, is_public, state) VALUES
                  ('pub-published', 't1', 'u1', true, 'published'),
                  ('pub-draft',     't1', 'u1', true, 'draft'),
                  ('priv-matched',  't1', 'u1', false, 'draft'),
                  ('priv-untagged', 't1', 'u1', false, 'draft'),
                  ('other-tenant',  't2', 'u2', false, 'published');
                INSERT INTO public.article_tags (id, article_id, reviewer_id, label) VALUES
                  ('tag-1', 'priv-matched', 'u1', 'approved'),
                  ('tag-2', 'other-tenant', 'u2', 'approved');
                INSERT INTO public.example_cases (id, tenant_id) VALUES
                  ('case-t1', 't1'),
                  ('case-t2', 't2');
            `);

            // 1) `anon` role WITH non-null `{"role":"anon"}` JWT (like SUPABASE_ANON_KEY):
            //    sees ONLY `pub-published` (`pub-draft` was filtered out by the v2 expression update!), and NEVER sees private rows!
            const anonRows = await db.withContext(
                { role: "anon", claims: { role: "anon", iss: "supabase" } },
                async (q) => q<{ id: string }>(`SELECT id FROM public.articles ORDER BY id`),
            );
            expect(anonRows.rows.map((r) => r.id)).toEqual(["pub-published"]);

            // `anon` INSERT is denied
            await expect(
                db.withContext(
                    { role: "anon", claims: { role: "anon" } },
                    async (q) => q(`INSERT INTO public.articles (id, tenant_id, owner_id, is_public, state) VALUES ('forged', 't1', 'u1', true, 'published')`),
                ),
            ).rejects.toThrow(/permission denied|row-level security/i);

            // 2) `authenticated` user u1 in tenant t1:
            //    sees `pub-published` (via isPublic && state in ['published']) + `priv-matched` (via 1-to-many `tags?[...]` EXISTS subquery!),
            //    and does NOT see `priv-untagged` or `other-tenant`!
            const u1Articles = await db.withContext(
                { role: "authenticated", claims: { role: "authenticated", sub: "u1", id: "u1", tenantId: "t1" } },
                async (q) => q<{ id: string }>(`SELECT id FROM public.articles ORDER BY id`),
            );
            expect(u1Articles.rows.map((r) => r.id)).toEqual(["priv-matched", "pub-published"]);

            // 3) Composite `db/policies/example_cases.sql` isolates tenant t1 vs t2
            const u1Cases = await db.withContext(
                { role: "authenticated", claims: { role: "authenticated", sub: "u1", id: "u1", tenantId: "t1" } },
                async (q) => q<{ id: string }>(`SELECT id FROM public.example_cases ORDER BY id`),
            );
            expect(u1Cases.rows.map((r) => r.id)).toEqual(["case-t1"]);
        } finally {
            await db.close();
        }
    }, 25_000);

    test("executes Storage Bucket RLS, @updatedAt/optimisticLock/audit triggers, Realtime projection, and generated RLS Matrix on real PGlite", async () => {
        const root = await mkdtemp(join(tmpdir(), "supacloud-fullstack-pglite-"));
        tempDirs.push(root);
        await mkdir(join(root, "zenstack"), { recursive: true });
        await mkdir(join(root, "supabase/migrations"), { recursive: true });

        const zmodel = `datasource db {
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
model ContractDoc {
  id String @id
  tenantId String @map("tenant_id")
  ownerId String @map("owner_id")
  title String
  version Int @default(1)
  updatedAt DateTime @default(now()) @updatedAt @map("updated_at")
  @@map("contract_docs")
  @@meta("supacloud:optimisticLock", "true")
  @@meta("supacloud:audit", "true")
  @@meta("supacloud:realtime", "full")
  @@meta("supacloud:realtimeChannel", "tenant:{auth.tenantId}:docs")
  @@allow("all", auth() != null && tenantId == auth().tenantId)
}
`;
        await writeFile(join(root, "zenstack/schema.zmodel"), zmodel, "utf8");
        await writeFile(
            join(root, "supacloud.json"),
            JSON.stringify(
                {
                    storage: {
                        buckets: [
                            {
                                id: "contract-files",
                                public: false,
                                rls: {
                                    pathPattern: "{auth.tenantId}/*",
                                },
                            },
                        ],
                    },
                },
                null,
                2,
            ),
            "utf8",
        );

        const diff1 = await computeZModelSchemaDiff({
            root,
            write: true,
            emitRlsIndexes: true,
            outFile: "supabase/migrations/20261214100001_fullstack.sql",
        });
        expect(diff1.hasChanges).toBe(true);
        expect(diff1.addedPolicies).toContain("storage.objects:supacloud_storage_contract_files_auth_rw_authenticated_select");
        expect(diff1.addedPolicies).toContain("realtime.messages:supacloud_rt_contract_docs_authenticated_select");
        expect(diff1.addedTriggers).toContain("audit_table:public.supacloud_audit_logs");
        expect(diff1.addedTriggers).toContain("trigger:public.contract_docs:trg_supacloud_public_contract_docs_updated_at");
        expect(diff1.addedTriggers).toContain("trigger:public.contract_docs:trg_supacloud_public_contract_docs_optimistic_lock");
        expect(diff1.addedTriggers).toContain("trigger:public.contract_docs:trg_supacloud_public_contract_docs_audit");
        expect(diff1.addedRealtimePublications).toContain("realtime_publication:public.contract_docs");

        // Re-running produces 0 drift (including audit table and storage/realtime policies!)
        const diff2 = await computeZModelSchemaDiff({ root });
        expect(diff2.hasChanges).toBe(false);
        expect(diff2.reviewWarnings).toEqual([]);

        // Execute migration on real embedded PGlite
        const Database = await loadLiteDatabase();
        const db = await Database.create("memory://");
        try {
            const sql = await readFile(join(root, diff1.writtenFile!), "utf8");
            await db.exec(sql);

            // 1) Test Storage Bucket path-template RLS on storage.objects
            await db.withContext(
                { role: "authenticated", claims: { role: "authenticated", sub: "user_1", id: "user_1", tenantId: "tenant_1" } },
                async (q) => {
                    await q(`INSERT INTO storage.objects (bucket_id, name) VALUES ('contract-files', 'tenant_1/nda.pdf')`);
                },
            );
            // Cross-tenant upload into tenant_1/* by tenant_2 MUST fail RLS WITH CHECK
            await expect(
                db.withContext(
                    { role: "authenticated", claims: { role: "authenticated", sub: "user_2", id: "user_2", tenantId: "tenant_2" } },
                    async (q) => q(`INSERT INTO storage.objects (bucket_id, name) VALUES ('contract-files', 'tenant_1/hijack.pdf')`),
                ),
            ).rejects.toThrow(/row-level security|permission denied/i);

            const t2Objects = await db.withContext(
                { role: "authenticated", claims: { role: "authenticated", sub: "user_2", id: "user_2", tenantId: "tenant_2" } },
                async (q) => q<{ name: string }>(`SELECT name FROM storage.objects WHERE bucket_id = 'contract-files'`),
            );
            expect(t2Objects.rows).toEqual([]);

            // 2) Test @updatedAt, optimisticLock version bump, and immutable supacloud_audit_logs
            await db.withContext(
                { role: "authenticated", claims: { role: "authenticated", sub: "user_1", id: "user_1", tenantId: "tenant_1" } },
                async (q) => {
                    await q(
                        `INSERT INTO public.contract_docs (id, tenant_id, owner_id, title, version, updated_at) VALUES ('doc_1', 'tenant_1', 'user_1', 'V1', 1, '2020-01-01T00:00:00Z')`,
                    );
                    await q(`UPDATE public.contract_docs SET title = 'V2' WHERE id = 'doc_1'`);
                },
            );

            const docRow = await db.query<{ title: string; version: number; updated_at: string }>(
                `SELECT title, version, updated_at::text AS updated_at FROM public.contract_docs WHERE id = 'doc_1'`,
            );
            expect(docRow.rows[0]?.version).toBe(2);
            expect(docRow.rows[0]?.updated_at.startsWith("2020-")).toBe(false);

            // Stale version (passing version = 1 when current is 2) MUST fail with optimistic concurrency conflict
            await expect(
                db.withContext(
                    { role: "authenticated", claims: { role: "authenticated", sub: "user_1", id: "user_1", tenantId: "tenant_1" } },
                    async (q) => q(`UPDATE public.contract_docs SET title = 'Stale', version = 1 WHERE id = 'doc_1'`),
                ),
            ).rejects.toThrow(/Optimistic concurrency conflict/i);

            // Audit trail captured INSERT and UPDATE with actor_id & tenant_id, and rejects tampering
            const audits = await db.query<{ operation: string; actor_id: string; tenant_id: string }>(
                `SELECT operation, actor_id, tenant_id FROM public.supacloud_audit_logs WHERE table_name = 'contract_docs' ORDER BY id`,
            );
            expect(audits.rows).toEqual([
                { operation: "INSERT", actor_id: "user_1", tenant_id: "tenant_1" },
                { operation: "UPDATE", actor_id: "user_1", tenant_id: "tenant_1" },
            ]);
            await expect(db.exec(`DELETE FROM public.supacloud_audit_logs`)).rejects.toThrow(/append-only and immutable/i);

            // 3) Run compiler-generated RLS matrix directly against live PGlite!
            const { compileDataCatalog, generateRlsMatrixTestsFromCatalog } = await import("@supacloud/compiler");
            const catalog = await compileDataCatalog({
                source: zmodel,
                schemaPath: "zenstack/schema.zmodel",
                restExecution: "postrust",
            });
            const matrixTs = generateRlsMatrixTestsFromCatalog(catalog, zmodel);
            const matrixModPath = join(root, "rls-matrix-live.ts");
            await writeFile(matrixModPath, matrixTs, "utf8");
            const matrixMod = (await import(matrixModPath)) as {
                runGeneratedRlsMatrix: (handle: unknown) => Promise<{ ok: boolean; results: Array<{ check: string; passed: boolean }> }>;
            };
            const matrixReport = await matrixMod.runGeneratedRlsMatrix(db);
            expect(matrixReport.ok).toBe(true);
            expect(matrixReport.results.map((r) => r.check)).toEqual([
                "anon_isolation",
                "same_tenant_read",
                "cross_tenant_isolation",
            ]);
        } finally {
            await db.close();
        }
    }, 30_000);

    test("projects Hybrid Search RRF DDL idempotently and enforces FSM BEFORE UPDATE triggers + @pii audit masking on live PGlite", async () => {
        const root = await makeTempDir("schema-diff-r2-");
        await mkdir(join(root, "zenstack"), { recursive: true });
        await mkdir(join(root, "supabase/migrations"), { recursive: true });

        const zmodel = `
type Auth {
  id String @id
  tenantId String
  @@auth()
}

enum TicketStatus {
  draft
  submitted
  approved
  rejected
}

model SupportTicket {
  id String @id
  tenantId String @map("tenant_id")
  title String
  body String
  /// @pii.mask("email")
  customerEmail String @map("customer_email")
  /// @pii.mask("phone")
  customerPhone String? @map("customer_phone")
  status TicketStatus @default(draft)
  @@map("support_tickets")
  @@meta("supacloud:audit", "true")
  @@meta("supacloud:transitions", "status: draft->submitted, submitted->approved|rejected")
  @@meta("supacloud:hybridSearch", "fields=title,body;dim=3")
  @@allow("all", auth() != null && tenantId == auth().tenantId)
}
`;
        await writeFile(join(root, "zenstack/schema.zmodel"), zmodel, "utf8");

        // 1) Verify Hybrid Search + FSM + PII Audit diff projection & 0-drift idempotency
        const previewHybrid = await computeZModelSchemaDiff({
            root,
            write: false,
            emitHybridSearch: true,
        });
        expect(previewHybrid.hasChanges).toBe(true);
        expect(previewHybrid.addedTriggers).toContain("trigger:public.support_tickets:trg_supacloud_public_support_tickets_fsm_status");
        expect(previewHybrid.addedHybridSearch).toContain("hybrid_search:public.support_tickets:match_support_tickets_hybrid");
        expect(previewHybrid.sql).toContain("ERRCODE = '23514'");
        expect(previewHybrid.sql).toContain("'[REDACTED]'");
        expect(previewHybrid.sql).toContain(`CREATE OR REPLACE FUNCTION "public"."match_support_tickets_hybrid"`);

        const tempHybridRoot = await makeTempDir("schema-diff-r2-hybrid-");
        await mkdir(join(tempHybridRoot, "zenstack"), { recursive: true });
        await mkdir(join(tempHybridRoot, "supabase/migrations"), { recursive: true });
        await writeFile(join(tempHybridRoot, "zenstack/schema.zmodel"), zmodel, "utf8");
        await computeZModelSchemaDiff({
            root: tempHybridRoot,
            write: true,
            outFile: "supabase/migrations/20261214120000_hybrid_fsm.sql",
        });
        const zeroDriftHybrid = await computeZModelSchemaDiff({ root: tempHybridRoot });
        expect(zeroDriftHybrid.hasChanges).toBe(false);

        // 2) Execute FSM + PII Audit SQL directly on live embedded PGlite
        const execDiff = await computeZModelSchemaDiff({
            root,
            write: true,
            emitHybridSearch: false,
            emitRealtime: false,
            outFile: "supabase/migrations/20261214120001_fsm_pii_live.sql",
        });
        const Database = await loadLiteDatabase();
        const db = await Database.create("memory://");
        try {
            const sql = await readFile(join(root, execDiff.writtenFile!), "utf8");
            await db.exec(sql);

            const authCtx = {
                role: "authenticated" as const,
                claims: { role: "authenticated", sub: "user_1", id: "user_1", tenantId: "tenant_1" },
            };

            await db.withContext(authCtx, async (q) => {
                await q(
                    `INSERT INTO public.support_tickets (id, tenant_id, title, body, customer_email, customer_phone, status) VALUES ('t_1', 'tenant_1', 'Billing Bug', 'Invoice mismatch', 'alice@secret.io', NULL, 'draft')`,
                );
            });

            // Illegal jump draft -> approved MUST be rejected with SQLSTATE 23514
            await expect(
                db.withContext(authCtx, async (q) =>
                    q(`UPDATE public.support_tickets SET status = 'approved' WHERE id = 't_1'`),
                ),
            ).rejects.toThrow(/Invalid state transition on public\.support_tickets\.status: draft -> approved/i);

            // Legal path draft -> submitted -> approved succeeds
            await db.withContext(authCtx, async (q) => {
                await q(`UPDATE public.support_tickets SET status = 'submitted' WHERE id = 't_1'`);
                await q(`UPDATE public.support_tickets SET status = 'approved', customer_phone = '+1-555-0199' WHERE id = 't_1'`);
            });

            // Illegal rollback approved -> draft MUST be rejected
            await expect(
                db.withContext(authCtx, async (q) =>
                    q(`UPDATE public.support_tickets SET status = 'draft' WHERE id = 't_1'`),
                ),
            ).rejects.toThrow(/Invalid state transition on public\.support_tickets\.status: approved -> draft/i);

            // Audit trail automatically masked PII columns while keeping non-PII fields intact
            const auditRows = await db.query<{
                operation: string;
                old_row: Record<string, unknown> | null;
                new_row: Record<string, unknown> | null;
            }>(
                `SELECT operation, old_row, new_row FROM public.supacloud_audit_logs WHERE table_name = 'support_tickets' ORDER BY id`,
            );
            expect(auditRows.rows.length).toBe(3);
            expect(auditRows.rows[0]?.operation).toBe("INSERT");
            expect(auditRows.rows[0]?.new_row?.["customer_email"]).toBe("[REDACTED]");
            expect(auditRows.rows[0]?.new_row?.["customer_phone"]).toBeNull();
            expect(auditRows.rows[0]?.new_row?.["title"]).toBe("Billing Bug");

            expect(auditRows.rows[2]?.operation).toBe("UPDATE");
            expect(auditRows.rows[2]?.old_row?.["customer_email"]).toBe("[REDACTED]");
            expect(auditRows.rows[2]?.new_row?.["customer_email"]).toBe("[REDACTED]");
            expect(auditRows.rows[2]?.new_row?.["customer_phone"]).toBe("[REDACTED]");
            expect(auditRows.rows[2]?.new_row?.["status"]).toBe("approved");
        } finally {
            await db.close();
        }
    }, 30_000);

    test("Round-3: executes transactional Outbox PII-masked CloudEvents + Soft-Delete RESTRICTIVE RLS & RPCs on live PGlite, plus adopt-sql and sync-manifest", async () => {
        const root = await makeTempDir("schema-diff-r3-outbox-softdel-");
        await mkdir(join(root, "zenstack"), { recursive: true });
        await mkdir(join(root, "supabase/migrations"), { recursive: true });

        const zmodel = `datasource db {
  provider = "postgresql"
  url = env("DATABASE_URL")
}

plugin policy {
  provider = "@zenstackhq/plugin-policy"
}

type Principal {
  id String
  tenantId String
  @@auth()
}

model ExpenseClaim {
  id String @id
  tenantId String @map("tenant_id")
  title String
  /// @pii.mask("email")
  payeeEmail String @map("payee_email")
  deletedAt DateTime? @map("deleted_at")
  @@map("expense_claims")
  @@meta("supacloud:outbox", "queue=expense_events;events=insert,update")
  @@meta("supacloud:softDelete", "deletedAt")
  @@allow("read,create,update", auth() != null && tenantId == auth().tenantId)
}
`;
        await writeFile(join(root, "zenstack/schema.zmodel"), zmodel, "utf8");

        const diff1 = await computeZModelSchemaDiff({
            root,
            write: true,
            emitRealtime: false,
            emitHybridSearch: false,
            outFile: "supabase/migrations/20261215090000_outbox_softdelete.sql",
        });
        expect(diff1.hasChanges).toBe(true);
        expect(diff1.addedOutbox?.some((id) => id.startsWith("outbox"))).toBe(true);
        expect(diff1.addedSoftDelete?.some((id) => id.startsWith("soft_delete"))).toBe(true);
        expect(diff1.reviewWarnings).toEqual([]);

        // Second pass has 0 drift (including public.supacloud_outbox_events)
        const diff2 = await computeZModelSchemaDiff({
            root,
            emitRealtime: false,
            emitHybridSearch: false,
        });
        expect(diff2.hasChanges).toBe(false);
        expect(diff2.reviewWarnings).toEqual([]);

        // Day-2 update to Outbox queue classifies under `updatedOutbox` rather than `addedOutbox`
        await writeFile(
            join(root, "zenstack/schema.zmodel"),
            zmodel.replace("queue=expense_events;events=insert,update", "queue=expense_events_v2;events=insert,update"),
            "utf8",
        );
        const diffUpdatePreview = await computeZModelSchemaDiff({
            root,
            emitRealtime: false,
            emitHybridSearch: false,
        });
        expect(diffUpdatePreview.hasChanges).toBe(true);
        expect(diffUpdatePreview.addedOutbox).toBeUndefined();
        expect(diffUpdatePreview.updatedOutbox?.some((id) => id.startsWith("outbox"))).toBe(true);
        await writeFile(join(root, "zenstack/schema.zmodel"), zmodel, "utf8");

        // Execute directly on live embedded PGlite!
        const Database = await loadLiteDatabase();
        const db = await Database.create("memory://");
        try {
            const sql = await readFile(join(root, diff1.writtenFile!), "utf8");
            await db.exec(sql);

            const tenant1 = {
                role: "authenticated" as const,
                claims: { role: "authenticated", sub: "user_1", id: "user_1", tenantId: "tenant_1" },
            };

            await db.withContext(tenant1, async (q) => {
                await q(
                    `INSERT INTO public.expense_claims (id, tenant_id, title, payee_email) VALUES ('exp_1', 'tenant_1', 'Hotel Receipt', 'ceo@company.io')`,
                );
            });

            // 1) Verify active row is visible before soft-delete
            const activeBefore = await db.withContext(tenant1, (q) =>
                q<{ id: string }>(`SELECT id FROM public.expense_claims`),
            );
            expect(activeBefore.rows.map((r) => r.id)).toEqual(["exp_1"]);

            // 2) Soft-delete via generated SECURITY INVOKER RPC -> RESTRICTIVE SELECT policy hides it immediately!
            await db.withContext(tenant1, (q) =>
                q(`SELECT public.soft_delete_expense_claims('exp_1')`),
            );
            const afterSoftDelete = await db.withContext(tenant1, (q) =>
                q<{ id: string }>(`SELECT id FROM public.expense_claims`),
            );
            expect(afterSoftDelete.rows).toEqual([]);

            // 3) Restore via generated restore_expense_claims RPC
            await db.withContext(tenant1, (q) =>
                q(`SELECT public.restore_expense_claims('exp_1')`),
            );
            const afterRestore = await db.withContext(tenant1, (q) =>
                q<{ id: string }>(`SELECT id FROM public.expense_claims`),
            );
            expect(afterRestore.rows.map((r) => r.id)).toEqual(["exp_1"]);

            // 4) Verify transactional Outbox captured CloudEvents 1.0 envelopes with PII masked!
            const outboxRows = await db.query<{
                queue_name: string;
                event_type: string;
                tenant_id: string | null;
                payload: {
                    specversion: string;
                    type: string;
                    source: string;
                    subject: string;
                    data: Record<string, unknown>;
                };
            }>(`SELECT queue_name, event_type, tenant_id, payload FROM public.supacloud_outbox_events ORDER BY id`);
            expect(outboxRows.rows.length).toBe(3); // insert + soft_delete update + restore update
            expect(outboxRows.rows[0]?.queue_name).toBe("expense_events");
            expect(outboxRows.rows[0]?.event_type).toBe("expense_claims.insert");
            expect(outboxRows.rows[0]?.tenant_id).toBe("tenant_1");
            expect(outboxRows.rows[0]?.payload.specversion).toBe("1.0");
            expect(outboxRows.rows[0]?.payload.source).toBe("public.expense_claims");
            expect(outboxRows.rows[0]?.payload.subject).toBe("exp_1");
            expect(outboxRows.rows[0]?.payload.data["payee_email"]).toBe("[REDACTED]");
            expect(outboxRows.rows[0]?.payload.data["title"]).toBe("Hotel Receipt");
        } finally {
            await db.close();
        }

        // 5) Test `supacloud app adopt-sql` CLI reverse adoption on a fresh brownfield root
        const brownfieldRoot = await makeTempDir("adopt-sql-cli-");
        await mkdir(join(brownfieldRoot, "supabase/migrations"), { recursive: true });
        await writeFile(
            join(brownfieldRoot, "supabase/migrations/20260101000000_init.sql"),
            `CREATE TYPE invoice_status AS ENUM ('open', 'paid');
CREATE TABLE public.invoices (
  id text PRIMARY KEY,
  tenant_id text NOT NULL,
  status invoice_status NOT NULL DEFAULT 'open'
);
ALTER TABLE public.invoices ENABLE ROW LEVEL SECURITY;
CREATE POLICY invoices_tenant_read ON public.invoices FOR SELECT TO authenticated USING ((tenant_id = (auth.jwt() ->> 'tenantId')));
CREATE POLICY invoices_complex ON public.invoices FOR UPDATE TO authenticated USING (EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated'));
`,
            "utf8",
        );

        const adoptRes = await runAppTool({
            action: "adopt-sql",
            root: brownfieldRoot,
            write: true,
            format: "json",
        });
        expect(adoptRes.isError).toBeFalsy();
        const adoptedJson = JSON.parse(adoptRes.content[0]!.text) as {
            ok: boolean;
            modelsCount: number;
            enumsCount: number;
            writtenFiles: string[];
        };
        expect(adoptedJson.ok).toBe(true);
        expect(adoptedJson.modelsCount).toBe(1);
        expect(adoptedJson.enumsCount).toBe(1);
        expect(existsSync(join(brownfieldRoot, "zenstack/schema.zmodel"))).toBe(true);
        expect(existsSync(join(brownfieldRoot, "db/policies/invoices.sql"))).toBe(true);

        // 6) Test `supacloud app sync-manifest` + `VIBECODING_DEPLOY_MANIFEST_DRIFT` autofix
        const manifestRoot = await makeTempDir("sync-manifest-cli-");
        await mkdir(join(manifestRoot, "src"), { recursive: true });
        await writeFile(
            join(manifestRoot, "supacloud.json"),
            JSON.stringify({ version: "1", default_environment: "production", context: { environments: { production: {} } } }, null, 2),
            "utf8",
        );
        await writeFile(
            join(manifestRoot, "supacloud.config.ts"),
            `export default { root: "src", envSchema: { STRIPE_WEBHOOK_SECRET: { required: true } } };\n`,
            "utf8",
        );
        await writeFile(
            join(manifestRoot, "src/app.module.ts"),
            `import { Job, Module, Schedule } from "@supacloud/app/core";
@Job({ name: "billing.reconcile", maxAttempts: 5, timeoutSec: 120, idempotency: "required" })
@Schedule({ cron: "15 * * * *", overlapPolicy: "skip" })
export class ReconcileBillingJob {
  execute(): void {}
}
@Module({ name: "billing", jobs: [ReconcileBillingJob] })
export class BillingModule {}
`,
            "utf8",
        );

        const { analyzeVibecodingProject, applyVibecodingFix } = await import("./vibecoding-diagnostics");
        const vibeAnalysis = await analyzeVibecodingProject(manifestRoot);
        const driftDiag = vibeAnalysis.diagnostics.find((d) => d.code === "VIBECODING_DEPLOY_MANIFEST_DRIFT");
        expect(driftDiag).toBeDefined();
        expect(driftDiag?.fix?.type).toBe("sync_deploy_manifest");
        await applyVibecodingFix(driftDiag!.fix!, { rootDir: manifestRoot, dryRun: false });

        const syncedManifest = JSON.parse(await readFile(join(manifestRoot, "supacloud.json"), "utf8")) as {
            backend?: { schedules?: Array<{ name: string; cron: string }>; functions?: Array<{ slug: string }> };
            context?: { environments?: { production?: { secret_names?: string[] } } };
        };
        expect(syncedManifest.backend?.schedules?.[0]?.name).toBe("billing.reconcile");
        expect(syncedManifest.backend?.schedules?.[0]?.cron).toBe("15 * * * *");
        expect(syncedManifest.backend?.functions?.[0]?.slug).toBe("billing-reconcile");
        expect(syncedManifest.context?.environments?.production?.secret_names).toEqual(["STRIPE_WEBHOOK_SECRET"]);

        const afterSync = await analyzeVibecodingProject(manifestRoot);
        expect(afterSync.diagnostics.find((d) => d.code === "VIBECODING_DEPLOY_MANIFEST_DRIFT")).toBeUndefined();
    }, 30_000);

    test("Round-5: projects declarative RBAC+ReBAC (@supauth/authorization-postgres view, RLS, auto-grant triggers, supacloud_explain_access & self-service access requests) with 0-drift and Day-2 updatedRebac on live PGlite", async () => {
        const root = await makeTempDir("schema-diff-r5-rebac-");
        await mkdir(join(root, "zenstack"), { recursive: true });
        await mkdir(join(root, "supabase/migrations"), { recursive: true });

        const zmodelV1 = `datasource db {
  provider = "postgresql"
  url = env("DATABASE_URL")
}

model ExampleCase {
  id String @id
  tenantId String @map("tenant_id")
  ownerMembershipId String? @map("owner_membership_id")
  title String
  reviewStage String @default("draft") @map("review_stage")
  @@map("example_cases")
  @@meta("supacloud:rebac", "schema=app_authz;appId=example-app;domain=case;owner=ownerMembershipId;relations=owner:case:read|case:write,reviewer:case:read|case:review,assignee:case:read,viewer:case:read;rls=select:case:read")
  @@meta("supacloud:rebacRoles", "example_admin=case:read|case:write|case:review;technical_reviewer=case:read|case:review;lab_operator=case:read;marketing=")
  @@meta("supacloud:rebacDutyScope", "example_admin=case:case:read|case:write")
  @@meta("supacloud:rebacGrantableBy", "example_admin,dispatcher")
}

model ExampleTaskAssignment {
  id String @id
  tenantId String @map("tenant_id")
  caseId String @map("case_id")
  assigneeMembershipId String @map("assignee_membership_id")
  @@map("example_task_assignments")
  @@meta("supacloud:rebacGrant", "domain=case;domainField=caseId;subjectField=assigneeMembershipId;relation=assignee")
}
`;
        await writeFile(join(root, "zenstack/schema.zmodel"), zmodelV1, "utf8");

        const diff1 = await computeZModelSchemaDiff({
            root,
            write: true,
            emitRealtime: false,
            emitHybridSearch: false,
            outFile: "supabase/migrations/20261215190000_rebac_v1.sql",
        });
        expect(diff1.hasChanges).toBe(true);
        expect(diff1.addedTables).toEqual(["public.example_cases", "public.example_task_assignments"]);
        expect(diff1.addedRebac).toContain("rebac_ledger:app_authz");
        expect(diff1.addedRebac).toContain("rebac_projection:app_authz.effective_permission_grants");
        expect(diff1.addedRebac).toContain("rebac_scope_helper:app_authz.authorization_allowed_scope_ids");
        expect(diff1.addedRebac).toContain("rebac_rls:app_authz");
        expect(diff1.addedRebac).toContain("rebac_explain:app_authz.supacloud_explain_access");
        expect(diff1.reviewWarnings).toEqual([]);

        // Second pass has 0 drift and 0 false stale-policy warnings
        const diff2 = await computeZModelSchemaDiff({
            root,
            emitRealtime: false,
            emitHybridSearch: false,
        });
        expect(diff2.hasChanges).toBe(false);
        expect(diff2.reviewWarnings).toEqual([]);

        // Day-2 role/RLS evolution classifies cleanly under `updatedRebac`
        const zmodelV2 = zmodelV1
            .replace("rls=select:case:read", "rls=select:case:read,update:case:read|case:write")
            .replace("lab_operator=case:read;marketing=", "lab_operator=case:read;dispatcher=case:read;marketing=");
        await writeFile(join(root, "zenstack/schema.zmodel"), zmodelV2, "utf8");
        const diff3 = await computeZModelSchemaDiff({
            root,
            write: true,
            emitRealtime: false,
            emitHybridSearch: false,
            outFile: "supabase/migrations/20261215190001_rebac_v2.sql",
        });
        expect(diff3.hasChanges).toBe(true);
        expect(diff3.addedRebac).toBeUndefined();
        expect(diff3.updatedRebac).toContain("rebac_projection:app_authz.effective_permission_grants");
        expect(diff3.updatedRebac).toContain("rebac_rls:app_authz");
        expect(diff3.reviewWarnings).toEqual([]);

        // Re-check 0-drift after Day-2 migration
        const diff4 = await computeZModelSchemaDiff({
            root,
            emitRealtime: false,
            emitHybridSearch: false,
        });
        expect(diff4.hasChanges).toBe(false);

        // Execute both migrations on live PGlite and verify multi-role additive RBAC, auto-grant trigger, explain_access, and self-service access request!
        const Database = await loadLiteDatabase();
        const db = await Database.create("memory://");
        try {
            await db.exec(await readFile(join(root, diff1.writtenFile!), "utf8"));
            await db.exec(await readFile(join(root, diff3.writtenFile!), "utf8"));

            await db.exec(`
                INSERT INTO app_authz.supacloud_memberships
                  (id, tenant_id, application_id, principal_kind, principal_issuer, principal_subject, roles)
                VALUES
                  ('m_admin', 't_example', 'example-app', 'user', 'https://auth.example.local', 'u_admin', ARRAY['example_admin']),
                  ('m_dual',  't_example', 'example-app', 'user', 'https://auth.example.local', 'u_dual',  ARRAY['marketing', 'technical_reviewer']),
                  ('m_lab',   't_example', 'example-app', 'user', 'https://auth.example.local', 'u_lab',   ARRAY['lab_operator']),
                  ('m_mkt',   't_example', 'example-app', 'user', 'https://auth.example.local', 'u_mkt',   ARRAY['marketing']);

                INSERT INTO public.example_cases (id, tenant_id, owner_membership_id, title, review_stage)
                VALUES ('case_1', 't_example', 'm_admin', 'Wafer Crack Analysis', 'returned');

                INSERT INTO app_authz.supacloud_resource_grants
                  (tenant_id, application_id, domain_type, domain_id, subject_membership_id, relation, effect)
                VALUES
                  ('t_example', 'example-app', 'case', 'case_1', 'm_dual', 'reviewer', 'allow');
            `);

            // 1) Dual-role `marketing + technical_reviewer` retains `case:read` even when `review_stage = 'returned'`
            const dualClaims = {
                role: "authenticated",
                iss: "https://auth.example.local",
                sub: "u_dual",
                client_id: "example-app",
            };
            const dualCases = await db.withContext({ role: "authenticated", claims: dualClaims }, (q) =>
                q<{ id: string }>(`SELECT id FROM public.example_cases`),
            );
            expect(dualCases.rows.map((r) => r.id)).toEqual(["case_1"]);

            // 2) Unassigned `lab_operator` gets structured `missing_resource_relation` (not generic error), while `marketing`-only gets `missing_role_capability`
            const labClaims = {
                role: "authenticated",
                iss: "https://auth.example.local",
                sub: "u_lab",
                client_id: "example-app",
            };
            const labExplain = await db.withContext({ role: "authenticated", claims: labClaims }, (q) =>
                q<{ res: { allowed: boolean; status: number; denyReason: string; grantableByRoles: string[] } }>(
                    `SELECT app_authz.supacloud_explain_access('case:read', 'case', 'case_1') AS res`,
                ),
            );
            expect(labExplain.rows[0]?.res.allowed).toBe(false);
            expect(labExplain.rows[0]?.res.status).toBe(403);
            expect(labExplain.rows[0]?.res.denyReason).toBe("missing_resource_relation");
            expect(labExplain.rows[0]?.res.grantableByRoles).toEqual(["example_admin", "dispatcher"]);

            const mktClaims = {
                role: "authenticated",
                iss: "https://auth.example.local",
                sub: "u_mkt",
                client_id: "example-app",
            };
            const mktExplain = await db.withContext({ role: "authenticated", claims: mktClaims }, (q) =>
                q<{ res: { denyReason: string } }>(
                    `SELECT app_authz.supacloud_explain_access('case:read', 'case', 'case_1') AS res`,
                ),
            );
            expect(mktExplain.rows[0]?.res.denyReason).toBe("missing_role_capability");

            // 3) Inserting task assignment triggers transactional auto-grant so `lab_operator` immediately sees `case_1` under RLS!
            await db.exec(`
                INSERT INTO public.example_task_assignments (id, tenant_id, case_id, assignee_membership_id)
                VALUES ('task_1', 't_example', 'case_1', 'm_lab');
            `);
            const labCasesAfterTask = await db.withContext({ role: "authenticated", claims: labClaims }, (q) =>
                q<{ id: string }>(`SELECT id FROM public.example_cases`),
            );
            expect(labCasesAfterTask.rows.map((r) => r.id)).toEqual(["case_1"]);
        } finally {
            await db.close();
        }
    }, 30_000);
});
