import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { computeZModelSchemaDiff } from "./app-schema-diff";
import { runAppTool } from "./app-tools";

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
        const liteDbPath = resolve(import.meta.dir, "../../../../supacloud-lite/src/runtime/db/database.ts");
        const { Database } = (await import(pathToFileURL(liteDbPath).href)) as {
            Database: {
                create(dataDir: string): Promise<{
                    exec(sql: string): Promise<void>;
                    query<T>(sql: string): Promise<{ rows: T[] }>;
                    close(): Promise<void>;
                }>;
            };
        };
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

        const liteDbPath = resolve(import.meta.dir, "../../../../supacloud-lite/src/runtime/db/database.ts");
        const { Database } = (await import(pathToFileURL(liteDbPath).href)) as {
            Database: {
                create(dataDir: string): Promise<{
                    exec(sql: string): Promise<void>;
                    query<T>(sql: string): Promise<{ rows: T[] }>;
                    close(): Promise<void>;
                }>;
            };
        };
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
});
