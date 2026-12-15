import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const en = JSON.parse(readFileSync(new URL("../lib/i18n/locales/en.json", import.meta.url), "utf8")) as Record<string, Record<string, string>>;
const zh = JSON.parse(readFileSync(new URL("../lib/i18n/locales/zh.json", import.meta.url), "utf8")) as Record<string, Record<string, string>>;
const source = readFileSync(new URL("project/[ref]/data-governance/+page.svelte", import.meta.url), "utf8");
const sidebar = readFileSync(new URL("../lib/components/Sidebar.svelte", import.meta.url), "utf8");
const cjk = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/u;

describe("data-plane governance console route & i18n", () => {
  test("keeps the page free of hardcoded CJK copy and registers project navigation entry", () => {
    expect(source.replace(/<!--[\s\S]*?-->/g, "")).not.toMatch(cjk);
    expect(sidebar).toContain('titleKey: "Navigation.data_governance"');
    expect(sidebar).toContain('/project/${projectRef}/data-governance');
  });

  test("resolves every static translation key in both English and Chinese locales", () => {
    const matchedKeys = [...source.matchAll(/\$t\("([A-Za-z_]+\.[A-Za-z_]+)"/g)];
    expect(matchedKeys.length).toBeGreaterThan(20);
    for (const [, key] of matchedKeys) {
      const [section, name] = key!.split(".") as [string, string];
      expect(typeof en[section]?.[name]).toBe("string");
      expect(typeof zh[section]?.[name]).toBe("string");
    }
  });
});
