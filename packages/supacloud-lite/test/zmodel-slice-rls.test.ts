import { describe, expect, test } from "bun:test";
import { emitCatalogGrants } from "@supacloud/compiler";
import { createBackend } from "../src/runtime/index.js";

const MULTI_MODEL_ZMODEL = `datasource db {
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

model Item {
  id String @id
  tenantId String @map("tenant_id")
  title String
  @@map("items")
  @@allow("read", auth() != null && tenantId == auth().tenantId)
  @@allow("create", auth() != null && tenantId == auth().tenantId)
}

model LedgerEntry {
  tenantId String @map("tenant_id")
  id String
  amount Float
  state String @default("draft")
  version Int @default(1)
  @@id([tenantId, id])
  @@map("ledger_entries")
  @@allow("read", auth() != null && tenantId == auth().tenantId)
  @@allow("create", auth() != null && tenantId == auth().tenantId)
  @@allow("update", auth() != null && tenantId == auth().tenantId)
}
`;

describe("ZModel composite-PK and per-table RLS SQL on real PostgreSQL (PGlite)", () => {
  test("enforces tenant RLS isolation and allows cross-tenant ID reuse under composite PK", async () => {
    const backend = await createBackend({ memory: true, host: "127.0.0.1", log: () => {} });
    try {
      const grants = await emitCatalogGrants(MULTI_MODEL_ZMODEL, { role: "authenticated", forceRls: true });
      const ledgerStatements = grants.statements.filter((stmt) => stmt.includes('"public"."ledger_entries"'));
      expect(ledgerStatements.length).toBeGreaterThan(0);
      expect(ledgerStatements.some((stmt) => stmt.includes('"public"."items"'))).toBe(false);

      const createTableSql = `
create table if not exists "public"."ledger_entries" (
  "tenant_id" text not null,
  "id" text not null,
  "amount" double precision not null,
  "state" text not null default 'draft',
  "version" integer not null default 1,
  primary key ("tenant_id", "id")
);
`;
      await backend.db.exec(`${createTableSql}\n${ledgerStatements.join("\n")}\n`);

      // Tenant 1 inserts row with id = "shared-id"
      await backend.db.withContext(
        { role: "authenticated", claims: { role: "authenticated", sub: "u1", tenantId: "tenant-1" } },
        async (q) => {
          await q(
            `insert into "public"."ledger_entries" ("tenant_id", "id", "amount") values ($1, $2, $3)`,
            ["tenant-1", "shared-id", 100.5],
          );
        },
      );

      // Tenant 2 inserts row with the SAME id = "shared-id" -> succeeds under composite PK (tenant_id, id)
      await backend.db.withContext(
        { role: "authenticated", claims: { role: "authenticated", sub: "u2", tenantId: "tenant-2" } },
        async (q) => {
          await q(
            `insert into "public"."ledger_entries" ("tenant_id", "id", "amount") values ($1, $2, $3)`,
            ["tenant-2", "shared-id", 200.25],
          );
        },
      );

      // Tenant 1 only sees Tenant 1's row
      const t1Rows = await backend.db.withContext(
        { role: "authenticated", claims: { role: "authenticated", sub: "u1", tenantId: "tenant-1" } },
        async (q) => q<{ tenant_id: string; id: string; amount: number }>(
          `select tenant_id, id, amount from "public"."ledger_entries" order by tenant_id`,
        ),
      );
      expect(t1Rows.rows).toEqual([{ tenant_id: "tenant-1", id: "shared-id", amount: 100.5 }]);

      // Tenant 2 only sees Tenant 2's row
      const t2Rows = await backend.db.withContext(
        { role: "authenticated", claims: { role: "authenticated", sub: "u2", tenantId: "tenant-2" } },
        async (q) => q<{ tenant_id: string; id: string; amount: number }>(
          `select tenant_id, id, amount from "public"."ledger_entries" order by tenant_id`,
        ),
      );
      expect(t2Rows.rows).toEqual([{ tenant_id: "tenant-2", id: "shared-id", amount: 200.25 }]);

      // Cross-tenant INSERT must fail RLS WITH CHECK policy
      await expect(
        backend.db.withContext(
          { role: "authenticated", claims: { role: "authenticated", sub: "u1", tenantId: "tenant-1" } },
          async (q) => q(
            `insert into "public"."ledger_entries" ("tenant_id", "id", "amount") values ($1, $2, $3)`,
            ["tenant-2", "forged-id", 999],
          ),
        ),
      ).rejects.toThrow(/row-level security policy/i);

      // Duplicate (tenant_id, id) inside same tenant must hit composite primary key violation
      await expect(
        backend.db.withContext(
          { role: "authenticated", claims: { role: "authenticated", sub: "u1", tenantId: "tenant-1" } },
          async (q) => q(
            `insert into "public"."ledger_entries" ("tenant_id", "id", "amount") values ($1, $2, $3)`,
            ["tenant-1", "shared-id", 50],
          ),
        ),
      ).rejects.toThrow(/duplicate key|unique constraint/i);
    } finally {
      await backend.close();
    }
  });
});
