import { expect, test } from "bun:test";
import { createMemoryOutboxStorage, createOfflineCommandOutbox } from "../src/offline-outbox.js";

test("offline Command outbox deduplicates idempotency keys, replays on flush, retries 5xx, and fails fast on 4xx", async () => {
  const storage = createMemoryOutboxStorage();
  const executed: Array<{ command: string; key: string; attempt: number }> = [];
  let failOnceWith503 = true;

  const outbox = createOfflineCommandOutbox({
    storage,
    defaultMaxAttempts: 3,
    async execute(entry) {
      executed.push({ command: entry.command, key: entry.idempotencyKey, attempt: entry.attempts });
      if (entry.command === "orders.flaky" && failOnceWith503) {
        failOnceWith503 = false;
        throw Object.assign(new Error("Service Unavailable"), { status: 503 });
      }
      if (entry.command === "orders.forbidden") {
        throw Object.assign(new Error("Forbidden"), { status: 403 });
      }
      return { accepted: true, key: entry.idempotencyKey };
    },
  });

  const e1 = await outbox.enqueue({
    command: "orders.create",
    payload: { amount: 4200 },
    idempotencyKey: "op-stable-1",
  });
  const e1Dup = await outbox.enqueue({
    command: "orders.create",
    payload: { amount: 4200 },
    idempotencyKey: "op-stable-1",
  });
  expect(e1Dup.id).toBe(e1.id);

  await outbox.enqueue({
    command: "orders.flaky",
    payload: { id: "ord-2" },
    idempotencyKey: "op-flaky-2",
  });
  await outbox.enqueue({
    command: "orders.forbidden",
    payload: { id: "ord-3" },
    idempotencyKey: "op-bad-3",
  });

  const firstFlush = await outbox.flush();
  expect(firstFlush.flushed).toBe(1);
  expect(firstFlush.failed).toBe(1);
  expect(firstFlush.remaining).toBe(2);

  const afterFirst = await outbox.list();
  expect(afterFirst.find((e) => e.idempotencyKey === "op-flaky-2")?.status).toBe("pending");
  expect(afterFirst.find((e) => e.idempotencyKey === "op-bad-3")?.status).toBe("failed");

  const secondFlush = await outbox.flush();
  expect(secondFlush.flushed).toBe(1);
  expect(secondFlush.failed).toBe(0);
  expect(secondFlush.remaining).toBe(1); // Only permanently failed entry remains for operator review.
  expect(executed.filter((x) => x.key === "op-flaky-2")).toHaveLength(2);
});
