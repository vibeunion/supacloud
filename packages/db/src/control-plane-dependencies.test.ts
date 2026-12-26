import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
  devDependencies?: Record<string, string>;
};

const adapterPackages = [
  "@zenstackhq/orm",
  "@zenstackhq/schema",
  "@zenstackhq/plugin-policy",
  "@zenstackhq/language",
  "@zenstackhq/sdk",
  "kysely",
  "@supacloud/db-zenstack",
];

function localImports(source: string): string[] {
  return [...source.matchAll(/from\s+["'](\.[^"']+)["']/g)].map((match) => {
    const specifier = match[1]!;
    return specifier.endsWith(".js") ? `${specifier.slice(0, -3)}.ts` : specifier.endsWith(".ts") ? specifier : `${specifier}.ts`;
  });
}

function moduleSpecifiers(source: string): string[] {
  const specifiers = new Set<string>();
  for (const match of source.matchAll(/(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g)) {
    specifiers.add(match[1]!);
  }
  for (const match of source.matchAll(/import\s*\(\s*["']([^"']+)["']\s*\)/g)) {
    specifiers.add(match[1]!);
  }
  for (const match of source.matchAll(/require\s*\(\s*["']([^"']+)["']\s*\)/g)) {
    specifiers.add(match[1]!);
  }
  return [...specifiers];
}

test("the control-plane entry keeps ZenStack behind the optional adapter peer", () => {
  for (const name of adapterPackages) {
    expect(manifest.dependencies?.[name]).toBeUndefined();
    expect(manifest.devDependencies?.[name]).toBeUndefined();
    if (name === "@supacloud/db-zenstack") {
      expect(manifest.peerDependencies?.[name]).toBeDefined();
      expect(manifest.peerDependenciesMeta?.[name]?.optional).toBe(true);
    } else {
      expect(manifest.peerDependencies?.[name]).toBeUndefined();
    }
  }
});

test("the main export graph does not import the ZenStack adapter", () => {
  const seen = new Set<string>();
  const pending = [join(root, "src/index.ts")];
  while (pending.length > 0) {
    const file = pending.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    const source = readFileSync(file, "utf8");
    // Generated ZModel text legitimately references the policy plugin; only real
    // module specifiers may not pull the adapter into the main export graph.
    const specifiers = moduleSpecifiers(source);
    for (const name of adapterPackages) {
      expect(specifiers.some((s) => s === name || s.startsWith(`${name}/`))).toBe(false);
    }
    for (const specifier of localImports(source)) pending.push(resolve(file, "..", specifier));
  }
  expect(seen.size).toBeGreaterThan(3);
});

test("runtime and Bun SQL entries remain free of JSONL file sinks and legacy tenant/org GUCs", async () => {
  const runtimeEntryFiles = [
    "src/runtime.ts",
    "src/command-bun.ts",
    "src/query.ts",
    "src/access.ts",
    "src/command-adapter.ts",
    "src/workflow-store.ts",
  ];
  const forbiddenFsModules = new Set(["fs", "node:fs", "fs/promises", "node:fs/promises"]);
  for (const rel of runtimeEntryFiles) {
    const source = readFileSync(join(root, rel), "utf8");
    const specifiers = moduleSpecifiers(source);
    for (const spec of specifiers) {
      expect(forbiddenFsModules.has(spec)).toBe(false);
    }
    expect(source).not.toContain("SlowQueryLogOptions");
    expect(source).not.toContain("app.current_tenant_id");
    expect(source).not.toContain("app.current_org_id");
  }

  const { BUN_SESSION_SQL } = await import("./command-bun");
  for (const template of Object.values(BUN_SESSION_SQL)) {
    expect(template).not.toContain("app.current_tenant_id");
    expect(template).not.toContain("app.current_org_id");
    if (template.includes("set_config(")) {
      expect(template).toContain(", true)");
    }
  }
});
