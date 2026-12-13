import { describe, expect, test } from "bun:test";
import { executeMigrationLedgerRepair } from "../../src/routes/database";
import { calculateMigrationChecksum } from "../../src/services/migration-promotion";

interface StoredLedgerRow {
  version: string;
  name: string | null;
  statements: string[];
  checksum: string | null;
  applied_at: string;
}

function createMockAdminDb(initial?: {
  canonical?: StoredLedgerRow[];
  legacy?: StoredLedgerRow[];
}) {
  const state = {
    canonical: [...(initial?.canonical ?? [])],
    legacy: [...(initial?.legacy ?? [])],
  };

  const makeTx = () => {
    const tagFn = async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const query = strings.join("$").replace(/\s+/g, " ").trim();
      const targetTable = query.includes("supabase_migrations.schema_migrations")
        ? "canonical"
        : "legacy";
      const rows = state[targetTable];

      if (query.startsWith("SELECT version::text AS version, name, statements, checksum")) {
        const version = String(values[0]);
        return rows.filter((r) => r.version === version).map((r) => ({ ...r }));
      }
      if (query.startsWith("SELECT version::text AS version FROM")) {
        const version = String(values[0]);
        const name = String(values[1]);
        return rows.filter((r) => r.version !== version && r.name === name).map((r) => ({ version: r.version }));
      }
      if (query.startsWith("DELETE FROM")) {
        const version = String(values[0]);
        state[targetTable] = rows.filter((r) => r.version !== version);
        return [];
      }
      if (query.startsWith("UPDATE")) {
        const statements = values[0] as string[];
        const name = String(values[1]);
        const checksum = String(values[2]);
        const version = String(values[3]);
        state[targetTable] = rows.map((r) =>
          r.version === version ? { ...r, statements: [...statements], name, checksum } : r,
        );
        return [];
      }
      if (query.startsWith("INSERT INTO")) {
        const version = String(values[0]);
        const statements = values[1] as string[];
        const name = String(values[2]);
        const checksum = String(values[3]);
        const appliedAt = String(values[4]);
        state[targetTable] = [...rows, { version, name, statements: [...statements], checksum, applied_at: appliedAt }];
        return [];
      }
      throw new Error(`Unexpected mock SQL query: ${query}`);
    };
    return Object.assign(tagFn, {
      array: (items: unknown[]) => items,
    });
  };

  const adminDb = {
    async begin<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
      const snapshot = {
        canonical: state.canonical.map((r) => ({ ...r, statements: [...r.statements] })),
        legacy: state.legacy.map((r) => ({ ...r, statements: [...r.statements] })),
      };
      try {
        return await fn(makeTx());
      } catch (error) {
        state.canonical = snapshot.canonical;
        state.legacy = snapshot.legacy;
        throw error;
      }
    },
  };

  return { adminDb, state };
}

describe("executeMigrationLedgerRepair", () => {
  test("atomically repairs drifted checksum across canonical and legacy ledgers when expected_checksum matches", async () => {
    const oldSql = "CREATE TABLE public.accounts (id uuid primary key);";
    const newSql = "CREATE TABLE public.accounts (id uuid primary key, active boolean default true);";
    const oldChecksum = calculateMigrationChecksum({
      version: "20260401000000",
      name: "20260401000000_accounts",
      statements: [oldSql],
    });
    const newChecksum = calculateMigrationChecksum({
      version: "20260401000000",
      name: "20260401000000_accounts",
      statements: [newSql],
    });

    const { adminDb, state } = createMockAdminDb({
      canonical: [
        {
          version: "20260401000000",
          name: "20260401000000_accounts",
          statements: [oldSql],
          checksum: oldChecksum,
          applied_at: "2026-04-01T00:00:00Z",
        },
      ],
      legacy: [
        {
          version: "20260401000000",
          name: "20260401000000_accounts",
          statements: [oldSql],
          checksum: oldChecksum,
          applied_at: "2026-04-01T00:00:00Z",
        },
      ],
    });

    const receipt = await executeMigrationLedgerRepair(
      adminDb as unknown as Parameters<typeof executeMigrationLedgerRepair>[0],
      {
        version: "20260401000000",
        status: "applied",
        expected_checksum: oldChecksum,
        name: "20260401000000_accounts",
        sql: `${newSql}\r\n`,
        reason: "Audited production schema alignment",
      },
    );

    expect(receipt).toMatchObject({
      repaired: true,
      version: "20260401000000",
      status: "applied",
      name: "20260401000000_accounts",
      previous_checksum: oldChecksum,
      checksum: newChecksum,
      statement_count: 1,
      reason: "Audited production schema alignment",
    });
    expect(state.canonical[0]?.checksum).toBe(newChecksum);
    expect(state.legacy[0]?.checksum).toBe(newChecksum);
  });

  test("rejects stale expected_checksum with 409 without mutating either ledger", async () => {
    const sql = "SELECT 1;";
    const currentChecksum = calculateMigrationChecksum({
      version: "20260405000000",
      name: "20260405000000_check",
      statements: [sql],
    });
    const { adminDb, state } = createMockAdminDb({
      canonical: [
        {
          version: "20260405000000",
          name: "20260405000000_check",
          statements: [sql],
          checksum: currentChecksum,
          applied_at: "2026-04-05T00:00:00Z",
        },
      ],
      legacy: [],
    });

    await expect(
      executeMigrationLedgerRepair(
        adminDb as unknown as Parameters<typeof executeMigrationLedgerRepair>[0],
        {
          version: "20260405000000",
          status: "reverted",
          expected_checksum: "absent",
        },
      ),
    ).rejects.toMatchObject({
      httpStatus: 409,
      code: "migration_repair_checksum_mismatch",
    });
    expect(state.canonical).toHaveLength(1);
  });

  test("inserts missing version when expected_checksum is 'absent' and deletes both ledgers when reverted", async () => {
    const { adminDb, state } = createMockAdminDb();

    const inserted = await executeMigrationLedgerRepair(
      adminDb as unknown as Parameters<typeof executeMigrationLedgerRepair>[0],
      {
        version: "20260410000000",
        status: "applied",
        expected_checksum: "absent",
        name: "20260410000000_manual_hotfix",
        sql: "CREATE INDEX idx_test ON public.accounts (id);",
      },
    );
    expect(inserted.repaired).toBe(true);
    expect(inserted.previous_checksum).toBeNull();
    expect(state.canonical).toHaveLength(1);
    expect(state.legacy).toHaveLength(1);

    const reverted = await executeMigrationLedgerRepair(
      adminDb as unknown as Parameters<typeof executeMigrationLedgerRepair>[0],
      {
        version: "20260410000000",
        status: "reverted",
        expected_checksum: inserted.checksum!,
      },
    );
    expect(reverted).toMatchObject({
      repaired: true,
      version: "20260410000000",
      status: "reverted",
      previous_checksum: inserted.checksum,
      checksum: null,
    });
    expect(state.canonical).toHaveLength(0);
    expect(state.legacy).toHaveLength(0);
  });
});
