import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { SQL } from "bun";
import { resolvePlatformdBinary } from "../../src/services/rust-platformd";

const databaseUrl: string | undefined = process.env["CONTROL_PLANE_SNAPSHOT_TEST_DATABASE_URL"];

test.skipIf(!databaseUrl)(
  "keeps an exported snapshot importable without retaining inspection locks during DDL via Rust platformd",
  async () => {
    if (!databaseUrl) return;
    const bin = resolvePlatformdBinary();
    const exporter = new SQL({ url: databaseUrl, max: 1 });
    const writer = new SQL({ url: databaseUrl, max: 1 });
    const column = `snapshot_lock_probe_${randomUUID().replaceAll("-", "")}`;

    try {
      await exporter.begin(async (exporterTx) => {
        await exporterTx.unsafe("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
        const exportedRows: Array<{ snapshot_id: string }> =
          await exporterTx`SELECT pg_export_snapshot()::text AS snapshot_id`;
        const snapshotId = exportedRows[0]?.snapshot_id ?? "";
        expect(snapshotId.length).toBeGreaterThan(0);

        const cmd = bin.endsWith("supacloud-platformd")
          ? [bin, "control-plane-safety", "inspect-snapshot", snapshotId]
          : [bin, "control-plane-safety", "inspect-snapshot", snapshotId];
        const proc = Bun.spawnSync({
          cmd,
          env: { ...process.env, DATABASE_URL: databaseUrl },
          stdout: "pipe",
          stderr: "pipe",
        });
        const stderrText = new TextDecoder().decode(proc.stderr);
        expect(proc.exitCode, stderrText).toBe(0);
        const parsed: unknown = JSON.parse(new TextDecoder().decode(proc.stdout));
        expect(typeof parsed === "object" && parsed !== null).toBe(true);

        await writer.begin(async (transaction) => {
          await transaction.unsafe("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
          await transaction.unsafe(`SET TRANSACTION SNAPSHOT '${snapshotId}'`);
          await transaction.unsafe("SET LOCAL lock_timeout = '1s'");
          await transaction.unsafe(`ALTER TABLE public.project_secrets ADD COLUMN ${column} integer`);
          const addedRows: Array<{ present: boolean }> = await transaction`
            SELECT EXISTS (
              SELECT 1
              FROM information_schema.columns
              WHERE table_schema = 'public'
                AND table_name = 'project_secrets'
                AND column_name = ${column}
            ) AS present
          `;
          expect(addedRows[0]?.present).toBe(true);
          await transaction.unsafe(`ALTER TABLE public.project_secrets DROP COLUMN ${column}`);
        });
      });
    } finally {
      await exporter.close({ timeout: 1 });
      await writer.close({ timeout: 1 });
    }
  },
  300_000,
);
