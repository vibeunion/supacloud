import { describe, expect, spyOn, test } from "bun:test";
import type { BunPlugin } from "bun";
import { JSDOM } from "jsdom";
import { compile, compileModule, preprocess } from "svelte/compiler";
import { vitePreprocess } from "@sveltejs/vite-plugin-svelte";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseProjectPoolingState, loadProjectPoolingState } from "../../../../../lib/project-pooling";
import { poolingFixture } from "../../../../../lib/project-pooling.test-fixtures";
import { buildProjectPoolingState } from "../../../../../lib/project-pooling-state";

describe("project pooling configuration boundary", () => {
  test("uses declared endpoints and project identities, retaining absent settings and numeric zero", () => {
    const unknown = parseProjectPoolingState(poolingFixture(), "a");
    expect(unknown.poolMode).toBeNull();
    expect(unknown.poolSize).toBeNull();
    expect(unknown.connectionString).toBe("postgresql://user_a:[YOUR-PASSWORD]@pool.example.test:6644/db_a?pgbouncer=true");
    expect(unknown.directString).toBe("postgresql://user_a:[YOUR-PASSWORD]@db.example.test:5544/db_a");
    const configured = parseProjectPoolingState(poolingFixture("a", {
      pgbouncer: { pool_mode: "statement", default_pool_size: "0" },
    }), "a");
    expect(configured.poolMode).toBe("statement");
    expect(configured.poolSize).toBe(0);
  });

  test("encodes database identifiers and preserves IPv6 authorities without injecting URI parameters", () => {
    const state = buildProjectPoolingState({
      ref: "a", config: {}, database: { host: "::1", name: "database/?sslmode=disable", user: "user@:/" },
    }, { pgPort: 5544, poolerHost: "[::1]", poolerPort: 6644 });
    const decoded = parseProjectPoolingState(state, "a");
    expect(decoded.connectionString).toBe(
      "postgresql://user%40%3A%2F:[YOUR-PASSWORD]@[::1]:6644/database%2F%3Fsslmode%3Ddisable?pgbouncer=true",
    );
    expect(decoded.directString).toContain("@[::1]:5544/");
  });

  test("rejects conflicting aliases, malformed saved settings and invalid declared endpoints", () => {
    const database = { host: "db.example.test", name: "db_a", user: "user_a" };
    const runtime = { pgPort: 5544, poolerHost: "pool.example.test", poolerPort: 6644 };
    for (const config of [
      null, [], { pgbouncer: null }, { pooler: "invalid" },
      { pgbouncer_pool_mode: "invalid" }, { pgbouncer_default_pool_size: -1 },
      { pgbouncer_default_pool_size: "1.2" }, { pgbouncer_default_pool_size: "9007199254740992" },
      { pgbouncer: { default_pool_size: true } },
      { pgbouncer_pool_mode: "session", pooler: { pool_mode: "transaction" } },
      { pgbouncer_default_pool_size: 1, pgbouncer: { default_pool_size: 2 } },
    ]) expect(() => buildProjectPoolingState({ ref: "a", config, database }, runtime)).toThrow();
    for (const host of ["", "user@evil.test", "evil.test/path", "evil.test:6644", "evil.test?x", "db\nhost", "\\evil.test", "https://db.test"]) {
      expect(() => buildProjectPoolingState({ ref: "a", config: {}, database }, { ...runtime, poolerHost: host })).toThrow();
    }
    for (const port of [0, -1, 65536, NaN, 1.5, "6644"]) {
      expect(() => buildProjectPoolingState({ ref: "a", config: {}, database }, { ...runtime, poolerPort: port })).toThrow();
    }
  });

  test("does not accept missing, cross-project, ambiguous or credential-bearing response data", () => {
    const valid = poolingFixture();
    for (const input of [
      null, [], {}, { ...valid, project_ref: "other" }, { ...valid, source: "live" },
      { ...valid, database: {} }, { ...valid, database: { ...valid.database, name: "\0" } },
      { ...valid, pooler: { host: "user:password@evil.test", port: 6644 } },
      { ...valid, pooler: { host: "pool.example.test:6644", port: 6644 } },
      { ...valid, pooler: { ...valid.pooler, port: "6644" } },
      { ...valid, direct: null }, { ...valid, settings: {} },
      { ...valid, settings: { pool_mode: false, default_pool_size: 1 } },
      { ...valid, settings: { pool_mode: "session", default_pool_size: true } },
    ]) expect(() => parseProjectPoolingState(input, "a")).toThrow();
    expect(() => parseProjectPoolingState(valid, "../other")).toThrow();
  });

  test("bounds reads and rejects invalid project paths before transport", async () => {
    let reads = 0;
    const request = async (url: string, options: RequestInit) => {
      reads++;
      expect(url).toBe("/v1/projects/a/pooling-state");
      expect(options.cache).toBe("no-store");
      expect(options.redirect).toBe("error");
      return Response.json(poolingFixture());
    };
    expect(() => loadProjectPoolingState("../a", request, new AbortController().signal)).toThrow();
    expect(reads).toBe(0);
    const state = await loadProjectPoolingState("a", request, new AbortController().signal);
    expect(state.projectRef).toBe("a");
    await expect(loadProjectPoolingState("a", async () => new Response("x".repeat(65 * 1024)),
      new AbortController().signal)).rejects.toThrow();
    await expect(loadProjectPoolingState("a", async () => Response.json(poolingFixture(), { status: 503 }),
      new AbortController().signal)).rejects.toThrow();
    const cancelled = new AbortController();
    cancelled.abort();
    await expect(loadProjectPoolingState("a", request, cancelled.signal)).rejects.toThrow();
    expect(reads).toBe(1);
  });
});
