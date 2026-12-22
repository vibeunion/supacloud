import { access, readFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { MIGRATION_APP_VERSION } from "./migration-app-version";
import { MIGRATION_ELYSIA_VERSION } from "./migration-elysia-version";
import { MIGRATION_HOST_VERSION } from "./migration-host-version";

export type MigrationRuntimeTarget = "host" | "elysia";

// Resolved lazily: this module is bundled into consumers (for example the CLI),
// and the manifest sits next to the installed package, not next to the bundle.
// Reading it at module load would break every consumer whose bundle runs from a
// different directory (the CLI --version contract executes the built file from
// a sandbox where ../package.json does not exist).
let cachedCompilerVersion: string | undefined;

function compilerVersion(): string {
  if (cachedCompilerVersion !== undefined) return cachedCompilerVersion;
  const manifest: unknown = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  );
  if (
    !manifest ||
    typeof manifest !== "object" ||
    !("version" in manifest) ||
    typeof manifest.version !== "string"
  ) {
    throw new Error("Cannot determine executing compiler version");
  }
  cachedCompilerVersion = manifest.version;
  return cachedCompilerVersion;
}

async function hasInstalledPackage(
  rootDir: string,
  name: string,
): Promise<boolean> {
  try {
    await access(resolve(rootDir, "node_modules", name, "package.json"));
    return true;
  } catch {
    return false;
  }
}

// Independently versioned packages: do not infer compatibility from equal minors.
// Expand this tested tuple only with upgrade/HTTP/type acceptance evidence.
// A function, not a module-load constant: compilerVersion() reads the manifest
// next to the installed package, and bundling consumers (the CLI) execute this
// module from locations where that file does not exist at load time.
export function migrationDependencies(
  runtime: MigrationRuntimeTarget = "host",
): Readonly<Record<string, string>> {
  if (runtime === "elysia") {
    return {
      "@supacloud/app": MIGRATION_APP_VERSION,
      "@supacloud/compiler": compilerVersion(),
      "@supacloud/elysia": MIGRATION_ELYSIA_VERSION,
      elysia: "2.0.0-rc.9",
      typescript: "7.1.2",
    };
  }
  return {
    "@supacloud/app": MIGRATION_APP_VERSION,
    "@supacloud/compiler": compilerVersion(),
    "@supacloud/host": MIGRATION_HOST_VERSION,
    typescript: "7.1.2",
  };
}

export async function detectMigrationRuntime(
  rootDir: string,
): Promise<MigrationRuntimeTarget> {
  if (await hasInstalledPackage(rootDir, "@supacloud/host")) return "host";
  if (await hasInstalledPackage(rootDir, "@supacloud/elysia")) return "elysia";
  return "host";
}

export async function resolveMigrationDependencies(
  rootDir: string,
): Promise<Readonly<Record<string, string>>> {
  return migrationDependencies(await detectMigrationRuntime(rootDir));
}

export async function checkMigrationDependencies(
  rootDir: string,
): Promise<string[]> {
  const problems: string[] = [];
  const expectedDependencies = await resolveMigrationDependencies(rootDir);
  for (const [name, expected] of Object.entries(expectedDependencies)) {
    try {
      const manifest: unknown = JSON.parse(
        await readFile(
          resolve(rootDir, "node_modules", name, "package.json"),
          "utf8",
        ),
      );
      if (
        !manifest ||
        typeof manifest !== "object" ||
        !("name" in manifest) ||
        manifest.name !== name ||
        !("version" in manifest) ||
        manifest.version !== expected
      ) {
        problems.push(`${name}: requires tested installed version ${expected}`);
      }
    } catch {
      problems.push(
        `${name}: install tested version ${expected} in the project node_modules first`,
      );
    }
  }
  return problems;
}
