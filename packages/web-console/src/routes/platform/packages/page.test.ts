import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const read = (relativePath: string) => readFileSync(new URL(relativePath, import.meta.url), "utf8");

describe("platform offline packages & add-on visual center", () => {
  const pageSource = read("./+page.svelte");
  const sidebarSource = read("../../../lib/components/PlatformSidebar.svelte");
  const zhJson = JSON.parse(read("../../../lib/i18n/locales/zh.json")) as Record<
    string,
    Record<string, string>
  >;
  const enJson = JSON.parse(read("../../../lib/i18n/locales/en.json")) as Record<
    string,
    Record<string, string>
  >;

  test("registers /platform/packages in PlatformSidebar under operations", () => {
    expect(sidebarSource).toContain('titleKey: "Platform.offline_packages"');
    expect(sidebarSource).toContain('href: "/platform/packages"');
  });

  test("wires chunked resumable upload, preflight, atomic apply, addon toggle, and release rollback endpoints", () => {
    expect(pageSource).toContain('"/v1/system/offline-packages/overview"');
    expect(pageSource).toContain('"/v1/system/offline-packages/uploads"');
    expect(pageSource).toContain("/chunks/");
    expect(pageSource).toContain("/complete");
    expect(pageSource).toContain("/preflight");
    expect(pageSource).toContain("/apply");
    expect(pageSource).toContain('"/v1/system/offline-packages/rollback"');
    expect(pageSource).toContain("/toggle");
    expect(pageSource).toContain('accept=".xz,.zst,.gz,.tar.xz,.tar.zst,.tar.gz"');
  });

  test("maintains strict 1-to-1 zh and en i18n parity for PlatformPackages and Platform.offline_packages", () => {
    expect(zhJson.Platform?.offline_packages).toBeTruthy();
    expect(enJson.Platform?.offline_packages).toBeTruthy();
    const zhKeys = Object.keys(zhJson.PlatformPackages ?? {}).sort();
    const enKeys = Object.keys(enJson.PlatformPackages ?? {}).sort();
    expect(zhKeys.length).toBeGreaterThan(25);
    expect(zhKeys).toEqual(enKeys);
  });
});
