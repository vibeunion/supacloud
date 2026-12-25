import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const srcDir = fileURLToPath(new URL(".", import.meta.url));

function collectSvelteFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      results.push(...collectSvelteFiles(full));
    } else if (entry.endsWith(".svelte")) {
      results.push(full);
    }
  }
  return results.sort();
}

const svelteFiles = collectSvelteFiles(srcDir);
const routePageFiles = svelteFiles.filter((file) => relative(srcDir, file).startsWith("routes/") && file.endsWith("+page.svelte"));

describe("SVAdmin default styling & architecture convergence contracts", () => {
  test("eliminates all <style> blocks across every .svelte file", () => {
    const offenders = svelteFiles
      .filter((file) => /<style\b/i.test(readFileSync(file, "utf8")))
      .map((file) => relative(srcDir, file));
    expect(offenders).toEqual([]);
  });

  test("eliminates all hardcoded #hex color literals across every .svelte file", () => {
    const hexColorPattern = /#[0-9a-fA-F]{3,8}\b/;
    const offenders = svelteFiles
      .filter((file) => hexColorPattern.test(readFileSync(file, "utf8")))
      .map((file) => relative(srcDir, file));
    expect(offenders).toEqual([]);
  });

  test("eliminates all raw native <select> tags in favor of SVAdmin NativeCustomizableSelect", () => {
    const offenders = svelteFiles
      .filter((file) => /<select\b/.test(readFileSync(file, "utf8")))
      .map((file) => relative(srcDir, file));
    expect(offenders).toEqual([]);
  });

  test("eliminates custom *-brand Tailwind overrides in favor of SVAdmin semantic --primary/--ring tokens", () => {
    const brandUtilityPattern = /\b(?:bg|text|border|ring|accent|shadow)-brand\b/;
    const offenders = svelteFiles
      .filter((file) => brandUtilityPattern.test(readFileSync(file, "utf8")))
      .map((file) => relative(srcDir, file));
    expect(offenders).toEqual([]);
  });

  test("eliminates hand-rolled fixed inset-0 modal/drawer overlays outside routes/+layout.svelte mobile nav", () => {
    const offenders = svelteFiles
      .filter((file) => relative(srcDir, file) !== "routes/+layout.svelte")
      .filter((file) => readFileSync(file, "utf8").includes("fixed inset-0"))
      .map((file) => relative(srcDir, file));
    expect(offenders).toEqual([]);
  });

  test("keeps 100% of .svelte files at or under 800 lines", () => {
    const offenders = svelteFiles
      .map((file) => ({
        file: relative(srcDir, file),
        lines: readFileSync(file, "utf8").split("\n").length,
      }))
      .filter((item) => item.lines > 800);
    expect(offenders).toEqual([]);
  });

  test("mounts SVAdmin ConfigProvider and ConfirmDialogHost in the root layout without root barrel imports", () => {
    const layoutSource = readFileSync(join(srcDir, "routes/+layout.svelte"), "utf8");
    expect(layoutSource).toContain("ConfigProvider");
    expect(layoutSource).toContain("ConfirmDialogHost");

    const barrelOffenders = svelteFiles
      .filter((file) => /from\s+["']@svadmin\/ui["']/.test(readFileSync(file, "utf8")))
      .map((file) => relative(srcDir, file));
    expect(barrelOffenders).toEqual([]);
  });

  test("enforces high-frequency CRUD and form route adoption floors for PagePattern, AutoTable, and ProForm", () => {
    const pagePatternRoutes = routePageFiles.filter((file) => readFileSync(file, "utf8").includes("PagePattern"));
    const autoTableRoutes = routePageFiles.filter((file) => readFileSync(file, "utf8").includes("AutoTable"));
    const proFormRoutes = routePageFiles.filter((file) => readFileSync(file, "utf8").includes("ProForm"));

    expect(pagePatternRoutes.length).toBeGreaterThanOrEqual(35);
    expect(autoTableRoutes.length).toBeGreaterThanOrEqual(16);
    expect(proFormRoutes.length).toBeGreaterThanOrEqual(20);
  });

  test("enforces overview and monitoring adoption floors for MetricBlock, DataPanel, and FilterToolbar", () => {
    const metricBlockFiles = svelteFiles.filter((file) => readFileSync(file, "utf8").includes("MetricBlock"));
    const dataPanelFiles = svelteFiles.filter((file) => readFileSync(file, "utf8").includes("DataPanel"));
    const filterToolbarFiles = svelteFiles.filter((file) => readFileSync(file, "utf8").includes("FilterToolbar"));

    expect(metricBlockFiles.length).toBeGreaterThanOrEqual(18);
    expect(dataPanelFiles.length).toBeGreaterThanOrEqual(50);
    expect(filterToolbarFiles.length).toBeGreaterThanOrEqual(28);
  });
});
