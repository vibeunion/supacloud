import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("./+page.svelte", import.meta.url), "utf8");

describe("project cache console", () => {
  test("uses the authenticated management API for exact-key operations", () => {
    expect(source).toContain('postCacheRequest("operations"');
    expect(source).toContain("/cache/${pathSuffix}");
    expect(source).toContain("apiClient(");
    expect(source).toContain('type CacheOperation = "get" | "set" | "delete" | "ttl" | "getset" | "getdel"');
    expect(source).not.toContain(":9010");
  });

  test("requires both typed and browser confirmation before flushing", () => {
    expect(source).toContain("confirmation !== projectRef");
    expect(source).toContain("window.confirm");
    expect(source).toContain('postCacheRequest("flush", { confirmation: projectRef })');
  });

  test("keeps operation identifiers while localizing their display labels", () => {
    expect(source).toContain('{ value: "get", label: $t("Cache.operation_get") }');
    expect(source).toContain('{ value: "set", label: $t("Cache.operation_set") }');
    expect(source).toContain('{ value: "getset", label: $t("Cache.operation_getset") }');
  });

  test("automatically reconciles a stale cache configuration and keeps a manual retry", () => {
    expect(source).toContain("!status.configurationCurrent");
    expect(source).toContain("void refreshConfiguration()");
    expect(source).toContain('postCacheRequest("refresh", {})');
    expect(source).toContain('Cache.config_syncing');
  });
});
