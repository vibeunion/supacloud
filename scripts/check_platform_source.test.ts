import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkProductionLineCap,
  LEGACY_TS_LINE_CAP_RATCHET,
  MAX_PRODUCTION_SVELTE_LINES,
  MAX_PRODUCTION_TS_LINES,
  scanPlatformSource,
} from "./check_platform_source";

describe("platform source line-cap & ratchet gate", () => {
  test("zero packages/cli files appear in the legacy ratchet map", () => {
    for (const key of Object.keys(LEGACY_TS_LINE_CAP_RATCHET)) {
      expect(key.startsWith("packages/cli/")).toBe(false);
    }
  });

  test("enforces 2,000-line ceiling on unallowlisted TS files, 800-line ceiling on Svelte files, and non-increasing legacy ratchet", () => {
    expect(checkProductionLineCap("packages/cli/src/index.ts", MAX_PRODUCTION_TS_LINES)).toBeUndefined();
    const tsOverflow = checkProductionLineCap("packages/cli/src/index.ts", MAX_PRODUCTION_TS_LINES + 1);
    expect(tsOverflow?.kind).toBe("line-cap");
    expect(tsOverflow?.text).toContain("2000-line ceiling");

    expect(checkProductionLineCap("packages/web-console/src/routes/+page.svelte", MAX_PRODUCTION_SVELTE_LINES)).toBeUndefined();
    const svelteOverflow = checkProductionLineCap(
      "packages/web-console/src/routes/+page.svelte",
      MAX_PRODUCTION_SVELTE_LINES + 1,
    );
    expect(svelteOverflow?.kind).toBe("line-cap");
    expect(svelteOverflow?.text).toContain("800-line ceiling");

    const customRatchet = { "packages/compiler/src/legacy.ts": 2150 };
    expect(checkProductionLineCap("packages/compiler/src/legacy.ts", 2150, customRatchet)).toBeUndefined();
    const ratchetOverflow = checkProductionLineCap("packages/compiler/src/legacy.ts", 2151, customRatchet);
    expect(ratchetOverflow?.kind).toBe("line-cap");
    expect(ratchetOverflow?.text).toContain("ratchet ceiling: 2150");
  });

  test("scanPlatformSource flags oversized production TS files while ignoring test files", async () => {
    const dir = mkdtempSync(join(tmpdir(), "supacloud-source-gate-"));
    try {
      const srcDir = join(dir, "packages", "cli", "src");
      mkdirSync(srcDir, { recursive: true });
      const oversizedBody = Array.from({ length: 2005 }, (_, idx) => `export const v${idx} = ${idx};`).join("\n");
      writeFileSync(join(srcDir, "too-big.ts"), oversizedBody, "utf8");
      writeFileSync(join(srcDir, "too-big.test.ts"), oversizedBody, "utf8");

      const findings = await scanPlatformSource(dir, {});
      expect(findings).toHaveLength(1);
      expect(findings[0]?.file).toBe("packages/cli/src/too-big.ts");
      expect(findings[0]?.kind).toBe("line-cap");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
