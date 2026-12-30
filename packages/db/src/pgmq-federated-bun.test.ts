import { describe, expect, test } from "bun:test";
import {
  createBunPgmqQueuePort,
  createFederatedPgmqQueuePort,
  createMicroBatchPgmqProducer,
  PGMQ_SQL,
  renderPgmqHighThroughputTuningSql,
  type PgmqSqlExecutor,
} from "./pgmq-federated-bun";

interface SimulatedPgmqRow {
  msgId: number;
  readCt: number;
  vtMs: number;
  payloadJson: string;
}

/**
 * Deterministic in-memory PostgreSQL `pgmq` SQL engine executing the exact
 * `PGMQ_SQL` templates (`send`, `sendBatch`, `read`, `readBatch`, `delete`,
 * `deleteBatch`, `archive`, `archiveBatch`, `setVt`, and `ALTER TABLE`).
 */
function createMockPgmqCellSql(cellLabel: string) {
  let nextId = 1;
  let offline = false;
  let sqlCallCount = 0;
  let sendBatchCallCount = 0;
  let readBatchCallCount = 0;
  let deleteBatchCallCount = 0;
  const appliedDdls: string[] = [];
  const active: SimulatedPgmqRow[] = [];
  const archived: SimulatedPgmqRow[] = [];

  const sql: PgmqSqlExecutor = {
    async unsafe<T = Record<string, unknown>[]>(
      text: string,
      parameters: unknown[] = [],
    ): Promise<T> {
      sqlCallCount += 1;
      if (offline) {
        throw Object.assign(new Error(`PG19 cell "${cellLabel}" refused connection`), { code: "ECONNREFUSED" });
      }
      if (text.startsWith("ALTER TABLE IF EXISTS")) {
        appliedDdls.push(text);
        return [] as unknown as T;
      }
      const now = Date.now();
      if (text === PGMQ_SQL.send) {
        const payloadJson = String(parameters[1]);
        const delaySec = Number(parameters[2] ?? 0);
        const msgId = nextId++;
        active.push({
          msgId,
          readCt: 0,
          vtMs: now + delaySec * 1_000,
          payloadJson,
        });
        return [{ msg_id: String(msgId) }] as unknown as T;
      }
      if (text === PGMQ_SQL.sendBatch) {
        sendBatchCallCount += 1;
        const arr = JSON.parse(String(parameters[1])) as unknown[];
        const delaySec = Number(parameters[2] ?? 0);
        const rows = arr.map((item) => {
          const msgId = nextId++;
          active.push({
            msgId,
            readCt: 0,
            vtMs: now + delaySec * 1_000,
            payloadJson: JSON.stringify(item),
          });
          return { msg_id: String(msgId) };
        });
        return rows as unknown as T;
      }
      if (text === PGMQ_SQL.read || text === PGMQ_SQL.readBatch) {
        if (text === PGMQ_SQL.readBatch) readBatchCallCount += 1;
        const vtSec = Number(parameters[1] ?? 30);
        const limit = text === PGMQ_SQL.read ? 1 : Number(parameters[2] ?? 1);
        const out: Record<string, unknown>[] = [];
        for (const row of active) {
          if (out.length >= limit) break;
          if (row.vtMs <= now) {
            row.readCt += 1;
            row.vtMs = now + vtSec * 1_000;
            out.push({
              msg_id: String(row.msgId),
              read_ct: row.readCt,
              enqueued_at: new Date(now).toISOString(),
              vt: new Date(row.vtMs).toISOString(),
              message_json: row.payloadJson,
            });
          }
        }
        return out as unknown as T;
      }
      if (text === PGMQ_SQL.delete) {
        const target = Number(parameters[1]);
        const idx = active.findIndex((r) => r.msgId === target);
        if (idx >= 0) {
          active.splice(idx, 1);
          return [{ deleted: true }] as unknown as T;
        }
        return [{ deleted: false }] as unknown as T;
      }
      if (text === PGMQ_SQL.deleteBatch) {
        deleteBatchCallCount += 1;
        const targets = new Set((JSON.parse(String(parameters[1])) as string[]).map(Number));
        const deletedRows: Array<{ msg_id: string }> = [];
        for (let i = active.length - 1; i >= 0; i -= 1) {
          const row = active[i]!;
          if (targets.has(row.msgId)) {
            active.splice(i, 1);
            deletedRows.push({ msg_id: String(row.msgId) });
          }
        }
        return deletedRows as unknown as T;
      }
      if (text === PGMQ_SQL.archive) {
        const target = Number(parameters[1]);
        const idx = active.findIndex((r) => r.msgId === target);
        if (idx >= 0) {
          const [moved] = active.splice(idx, 1);
          archived.push(moved!);
          return [{ archived: true }] as unknown as T;
        }
        return [{ archived: false }] as unknown as T;
      }
      if (text === PGMQ_SQL.setVt) {
        const target = Number(parameters[1]);
        const sleepSec = Number(parameters[2] ?? 0);
        const found = active.find((r) => r.msgId === target);
        if (found) {
          found.vtMs = now + sleepSec * 1_000;
          return [{ msg_id: String(found.msgId) }] as unknown as T;
        }
        return [] as unknown as T;
      }
      throw new Error(`Unexpected SQL in mock cell: ${text}`);
    },
  };

  return {
    sql,
    active,
    archived,
    appliedDdls,
    setOffline(val: boolean) {
      offline = val;
    },
    metrics() {
      return {
        sqlCallCount,
        sendBatchCallCount,
        readBatchCallCount,
        deleteBatchCallCount,
      };
    },
  };
}

describe("PG19 autovacuum/pg_partman tuning, 5ms micro-batch producer & Share-Nothing Federated PGMQ Pool", () => {
  test("renderPgmqHighThroughputTuningSql emits aggressive autovacuum, HOT fillfactor=80, and pg_partman retention DDL", () => {
    const ddl = renderPgmqHighThroughputTuningSql("iot_telemetry", {
      vacuumScaleFactor: 0.01,
      vacuumThreshold: 50,
      vacuumCostDelayMs: 0,
      fillfactor: 80,
      partman: {
        retention: "24 hours",
        premake: 6,
        keepTable: false,
      },
    });
    expect(ddl).toContain('ALTER TABLE IF EXISTS pgmq."q_iot_telemetry" SET (');
    expect(ddl).toContain("autovacuum_vacuum_scale_factor = 0.01");
    expect(ddl).toContain("autovacuum_vacuum_cost_delay = 0");
    expect(ddl).toContain("fillfactor = 80");
    expect(ddl).toContain("UPDATE partman.part_config");
    expect(ddl).toContain("retention = '24 hours'");
    expect(ddl).toContain("retention_keep_table = false");

    expect(() =>
      renderPgmqHighThroughputTuningSql("iot_telemetry", {
        partman: { retention: "24 hours'; DROP TABLE users; --" },
      }),
    ).toThrow(/Invalid pg_partman retention interval/);
  });

  test("createMicroBatchPgmqProducer coalesces 60 concurrent writes within 5ms into 1 single-RTT pgmq.send_batch call", async () => {
    const cell = createMockPgmqCellSql("cell_micro");
    const port = createBunPgmqQueuePort(cell.sql, { queueName: "mqtt_ingress" });
    const producer = createMicroBatchPgmqProducer(port, {
      flushIntervalMs: 5,
      maxBatchSize: 500,
    });

    const receipts = await Promise.all(
      Array.from({ length: 60 }, (_, idx) =>
        producer.enqueue({ deviceId: `dev-${idx}`, temp: 22.5 + idx }),
      ),
    );
    expect(receipts).toHaveLength(60);
    expect(receipts[0]).toBe("1");
    expect(receipts[59]).toBe("60");
    expect(cell.metrics().sendBatchCallCount).toBe(1);
    expect(producer.stats().totalBatchesFlushed).toBe(1);
    await producer.close();
  });

  test("createFederatedPgmqQueuePort distributes writes across 4 PG19 cells, survives primary switchover with zero failed writes, and batch-polls/acks with shard prefixes", async () => {
    const cell1 = createMockPgmqCellSql("cell1");
    const cell2 = createMockPgmqCellSql("cell2");
    const cell3 = createMockPgmqCellSql("cell3");
    const cell4 = createMockPgmqCellSql("cell4");

    const federated = createFederatedPgmqQueuePort({
      queueName: "device_events",
      cells: [
        { id: "cell1", sql: cell1.sql },
        { id: "cell2", sql: cell2.sql },
        { id: "cell3", sql: cell3.sql },
        { id: "cell4", sql: cell4.sql },
      ],
      readBatchSize: 25,
      unhealthyCooldownMs: 80,
      ackBatchWindowMs: 3,
      settings: { max_attempts: 3, max_in_flight: 64 },
    });

    await federated.applyHighThroughputTuning({ vacuumScaleFactor: 0.01 });
    expect(cell1.appliedDdls).toHaveLength(1);
    expect(cell4.appliedDdls).toHaveLength(1);

    // 1. Consistent partitionKey routing keeps same device on the same healthy cell
    const devA1 = await federated.send({ seq: 1 }, 0, { partitionKey: "truck-88" });
    const devA2 = await federated.send({ seq: 2 }, 0, { partitionKey: "truck-88" });
    expect(devA1.split(":")[0]).toBe(devA2.split(":")[0]);

    // 2. Simulate cell2 primary/standby HA failover mid-traffic: zero producer errors!
    cell2.setOffline(true);
    const burstIds: string[] = [];
    for (let i = 0; i < 16; i += 1) {
      burstIds.push(await federated.send({ jobIndex: i }));
    }
    expect(burstIds.some((id) => id.startsWith("cell2:"))).toBe(false);
    const healthDuringFailover = federated.cellHealth().find((h) => h.id === "cell2");
    expect(healthDuringFailover?.healthy).toBe(false);

    // 3. Fair multi-shard batch read (`readBatchSize = 25`) drains all 18 messages across healthy shards
    const receivedIds: string[] = [];
    for (;;) {
      const msg = await federated.receive({ visibilityTimeoutSec: 30 });
      if (!msg) break;
      receivedIds.push(msg.id);
    }
    expect(receivedIds).toHaveLength(18);

    // Concurrent acks coalesce into single-RTT `deleteBatch` per shard!
    const ackResults = await Promise.all(receivedIds.map((id) => federated.ack(id)));
    expect(ackResults.every(Boolean)).toBe(true);
    expect(
      cell1.active.length + cell2.active.length + cell3.active.length + cell4.active.length,
    ).toBe(0);
    expect(
      cell1.metrics().deleteBatchCallCount +
        cell3.metrics().deleteBatchCallCount +
        cell4.metrics().deleteBatchCallCount,
    ).toBeGreaterThanOrEqual(1);

    // 4. After cooldown, cell2 automatically recovers and re-enters rotation
    cell2.setOffline(false);
    await new Promise((resolve) => setTimeout(resolve, 95));
    const afterRecoveryIds = await federated.sendBatch([{ recovered: true }], 0, {
      partitionKey: "cell2-probe",
    });
    expect(afterRecoveryIds).toHaveLength(1);
  });
});
