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

test("the control-plane entry keeps ZenStack behind the required adapter peer", () => {
  for (const name of adapterPackages) {
    expect(manifest.dependencies?.[name]).toBeUndefined();
    expect(manifest.devDependencies?.[name]).toBeUndefined();
    if (name === "@supacloud/db-zenstack") {
      // Compatibility entry points require the selected model adapter at runtime.
      expect(manifest.peerDependencies?.[name]).toBeDefined();
      // Optional: the main entry never imports the adapter, so requiring it would
      // make every consumer install a second copy just to import @supacloud/db.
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
