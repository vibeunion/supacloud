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
  @@map("fa_cases")
  @@meta("supacloud:rls", "sql")
}
`;
        await writeFile(join(root, "zenstack/schema.zmodel"), v1Zmodel, "utf8");
        await writeFile(
            join(root, "db/policies/fa_cases.sql"),
            `CREATE POLICY "fa_cases_custom_read" ON "public"."fa_cases" FOR SELECT TO "authenticated" USING ("tenant_id" = (SELECT (auth.jwt() ->> 'tenantId')));
GRANT SELECT, INSERT ON "public"."fa_cases" TO "authenticated";
CREATE POLICY "fa_cases_custom_insert" ON "public"."fa_cases" FOR INSERT TO "authenticated" WITH CHECK ("tenant_id" = (SELECT (auth.jwt() ->> 'tenantId')));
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
        expect(m1Diff.sql).toContain('CREATE POLICY "fa_cases_custom_read"');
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
                INSERT INTO public.fa_cases (id, tenant_id) VALUES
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

            // 3) Composite `db/policies/fa_cases.sql` isolates tenant t1 vs t2
            const u1Cases = await db.withContext(
                { role: "authenticated", claims: { role: "authenticated", sub: "u1", id: "u1", tenantId: "t1" } },
                async (q) => q<{ id: string }>(`SELECT id FROM public.fa_cases ORDER BY id`),
            );
            expect(u1Cases.rows.map((r) => r.id)).toEqual(["case-t1"]);
        } finally {
            await db.close();
        }
    }, 25_000);
});
