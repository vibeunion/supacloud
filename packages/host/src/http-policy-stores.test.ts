import { describe, expect, test } from "bun:test";
import { createMemoryHttpCacheStore, createMemoryHttpRateLimitStore } from "./http-policy-stores";

describe("createMemoryHttpCacheStore", () => {
  test("accounts for multi-byte UTF-8 via Buffer.byteLength without string concatenation errors", async () => {
    let clock = 1_000;
    // "你好" is 6 UTF-8 bytes (2 UTF-16 code units), "🚀" is 4 UTF-8 bytes (2 UTF-16 code units),
    // "text/plain" is 10 UTF-8 bytes => total 20 bytes per entry.
    const store = createMemoryHttpCacheStore({
      maxEntries: 10,
      maxBytes: 25,
      now: () => clock,
    });
    const gen = String(await store.generation());

    await store.set("你好", { body: "🚀", contentType: "text/plain", expiresAt: 5_000 }, gen);
    expect(await store.get("你好", gen)).toEqual({
      body: "🚀",
      contentType: "text/plain",
      expiresAt: 5_000,
    });

    // Adding another 20-byte multi-byte entry exceeds maxBytes=25 and evicts the first entry.
    await store.set("世界", { body: "🎉", contentType: "text/plain", expiresAt: 5_000 }, gen);
    expect(await store.get("你好", gen)).toBeUndefined();
    expect(await store.get("世界", gen)).toBeDefined();

    // Single entry > maxBytes is ignored without evicting existing live entries.
    await store.set("oversized", { body: "🚀".repeat(10), contentType: "text/plain", expiresAt: 5_000 }, gen);
    expect(await store.get("世界", gen)).toBeDefined();
  });

  test("proactively reaps expired entries before evicting live entries and tracks bytes accurately", async () => {
    let clock = 1_000;
    const entrySize =
      Buffer.byteLength("k1", "utf8")
      + Buffer.byteLength("payload", "utf8")
      + Buffer.byteLength("application/json", "utf8");
    // Allow at most 2 entries by both count and byte budget.
    const store = createMemoryHttpCacheStore({
      maxEntries: 2,
      maxBytes: entrySize * 2,
      now: () => clock,
    });
    const gen = String(await store.generation());

    // Insert oldest entry ("k1") that expires at t=2000, and newer live entry ("k2") that expires at t=9000.
    await store.set("k1", { body: "payload", contentType: "application/json", expiresAt: 2_000 }, gen);
    await store.set("k2", { body: "payload", contentType: "application/json", expiresAt: 9_000 }, gen);

    // Promote "k1" to MRU at t=1500 so "k2" becomes LRU!
    clock = 1_500;
    expect(await store.get("k1", gen)).toBeDefined();

    // Advance past "k1" expiration (t=2500). Without proactive expired reaping, LRU eviction
    // would wrongly evict live "k2" because "k2" is at the head of Map iteration order!
    clock = 2_500;
    await store.set("k3", { body: "payload", contentType: "application/json", expiresAt: 9_000 }, gen);

    expect(await store.get("k1", gen)).toBeUndefined();
    expect(await store.get("k2", gen)).toEqual({
      body: "payload",
      contentType: "application/json",
      expiresAt: 9_000,
    });
    expect(await store.get("k3", gen)).toEqual({
      body: "payload",
      contentType: "application/json",
      expiresAt: 9_000,
    });
  });

  test("enforces generation fencing across clear() and clones returned entries", async () => {
    const clock = 1_000;
    const store = createMemoryHttpCacheStore({ now: () => clock });
    const gen1 = String(await store.generation());

    const source = { body: '{"ok":true}', contentType: "application/json", expiresAt: 5_000 };
    await store.set("item:1", source, gen1);
    source.body = "mutated";

    const read1 = await store.get("item:1", gen1);
    expect(read1?.body).toBe('{"ok":true}');
    if (read1) read1.body = "caller-mutated";
    expect((await store.get("item:1", gen1))?.body).toBe('{"ok":true}');

    await store.clear();
    const gen2 = String(await store.generation());
    expect(gen2).not.toBe(gen1);
    expect(await store.get("item:1", gen1)).toBeUndefined();
    expect(await store.get("item:1", gen2)).toBeUndefined();

    // Stale fill from gen1 must be refused after clear().
    await store.set("item:1", { body: "stale", contentType: "text/plain", expiresAt: 5_000 }, gen1);
    expect(await store.get("item:1", gen2)).toBeUndefined();

    expect(() => createMemoryHttpCacheStore({ maxEntries: 0 })).toThrow(
      new TypeError("Store capacity must be a positive integer"),
    );
  });
});

describe("createMemoryHttpRateLimitStore", () => {
  test("reaps expired windows and fails closed when active capacity is exhausted", async () => {
    let clock = 1_000;
    const limiter = createMemoryHttpRateLimitStore({
      maxEntries: 2,
      now: () => clock,
    });

    expect(await limiter.consume("ip:1", 2, 1_000)).toEqual({
      allowed: true,
      remaining: 1,
      resetAt: 2_000,
    });
    expect(await limiter.consume("ip:1", 2, 1_000)).toEqual({
      allowed: true,
      remaining: 0,
      resetAt: 2_000,
    });
    expect(await limiter.consume("ip:1", 2, 1_000)).toEqual({
      allowed: false,
      remaining: 0,
      resetAt: 2_000,
    });

    expect((await limiter.consume("ip:2", 2, 5_000)).allowed).toBe(true);
    expect(() => limiter.consume("ip:3", 2, 1_000)).toThrow("Rate limit store capacity exhausted");

    // Once ip:1's window expires, ip:3 can claim the freed slot.
    clock = 2_500;
    expect(await limiter.consume("ip:3", 2, 1_000)).toEqual({
      allowed: true,
      remaining: 1,
      resetAt: 3_500,
    });
  });
});
