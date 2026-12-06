import { describe, expect, test } from "bun:test";
import { replayArchivedMessagesWithDb, type PgmqUnsafeDbLike } from "../../src/services/pgmq.service";

describe("PGMQ archived / DLQ replay", () => {
  test("replays archived messages with inline payload overrides and optional archive deletion", async () => {
    const executed: Array<{ sql: string; params: unknown[] | undefined }> = [];
    let sendSeq = 100;
    const mockDb: PgmqUnsafeDbLike = {
      async unsafe(sql, params) {
        executed.push({ sql, params });
        if (sql.includes("FROM pgmq.")) {
          const id = String(params?.[0]);
          if (id === "999") return [];
          return [{ message: { orderId: "o1", retry: 1 } }];
        }
        if (sql.includes("pgmq.send")) {
          sendSeq += 1;
          return [{ msg_id: String(sendSeq) }];
        }
        return [];
      },
    };

    const res = await replayArchivedMessagesWithDb(mockDb, "jobs_default", [
      { msg_id: "10", delete_from_archive: true },
      { msg_id: "11", payload: { orderId: "o2", patched: true }, delete_from_archive: false },
      { msg_id: "999" },
    ]);

    expect(res.queue_name).toBe("jobs_default");
    expect(res.replayed).toEqual([
      { source_msg_id: "10", new_msg_id: "101", deleted_from_archive: true },
      { source_msg_id: "11", new_msg_id: "102", deleted_from_archive: false },
    ]);
    expect(res.missing).toEqual(["999"]);
    expect(executed.filter((q) => q.sql.startsWith("DELETE FROM pgmq."))).toHaveLength(1);
  });

  test("rejects reserved/invalid queue names and invalid message IDs", async () => {
    const mockDb: PgmqUnsafeDbLike = { async unsafe() { return []; } };
    await expect(
      replayArchivedMessagesWithDb(mockDb, "supacloud_internal_tasks", [{ msg_id: "1" }]),
    ).rejects.toThrow();
    await expect(
      replayArchivedMessagesWithDb(mockDb, "jobs_default", [{ msg_id: "not-a-number" }]),
    ).rejects.toThrow();
  });
});
