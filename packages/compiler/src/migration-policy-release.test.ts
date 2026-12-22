import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkMigrationDependencies,
  detectMigrationRuntime,
  migrationDependencies,
  type MigrationRuntimeTarget,
} from "./migration-policy";

// A fake installation built from migrationDependencies alone cannot detect a
// stale tuple after release version bumps. Compare independent workspace files.
// The real upgrade/HTTP/type acceptance test must still pass for this tuple.
test("the default host migration tuple matches the app, compiler and host release manifests", async () => {
  const dependencies = migrationDependencies();
  expect(dependencies["@supacloud/elysia"]).toBeUndefined();
  expect(dependencies["elysia"]).toBeUndefined();
  for (const packageName of ["app", "compiler", "host"]) {
    const manifest: unknown = JSON.parse(
      await readFile(
        new URL(`../../${packageName}/package.json`, import.meta.url),
        "utf8",
      ),
    );
    if (
      !manifest ||
      typeof manifest !== "object" ||
      !("name" in manifest) ||
      typeof manifest.name !== "string" ||
      !("version" in manifest) ||
      typeof manifest.version !== "string"
    ) {
      throw new Error(`Invalid workspace manifest: ${packageName}`);
    }
    expect(manifest.name).toBe(`@supacloud/${packageName}`);
    expect(dependencies[manifest.name]).toBe(manifest.version);
  }
});

test("the legacy Elysia migration tuple matches the app, compiler and Elysia release manifests", async () => {
  const dependencies = migrationDependencies("elysia");
  for (const packageName of ["app", "compiler", "elysia"]) {
    const manifest: unknown = JSON.parse(
      await readFile(
        new URL(`../../${packageName}/package.json`, import.meta.url),
        "utf8",
      ),
    );
    if (
      !manifest ||
      typeof manifest !== "object" ||
      !("name" in manifest) ||
      typeof manifest.name !== "string" ||
      !("version" in manifest) ||
      typeof manifest.version !== "string"
    ) {
      throw new Error(`Invalid workspace manifest: ${packageName}`);
    }
    expect(manifest.name).toBe(`@supacloud/${packageName}`);
    expect(dependencies[manifest.name]).toBe(manifest.version);
  }
});

async function withInstalledTuple(
  run: (root: string) => Promise<void>,
  runtime: MigrationRuntimeTarget = "host",
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "supacloud-migration-tuple-"));
  try {
    for (const [name, version] of Object.entries(
      migrationDependencies(runtime),
    )) {
      const directory = join(root, "node_modules", name);
      await mkdir(directory, { recursive: true });
      await writeFile(
        join(directory, "package.json"),
        JSON.stringify({ name, version }),
      );
    }
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("accepts the exact zero-Elysia @supacloud/host release migration tuple", async () => {
  await withInstalledTuple(async (root) => {
    expect(await detectMigrationRuntime(root)).toBe("host");
    expect(await checkMigrationDependencies(root)).toEqual([]);
  }, "host");
});

test("accepts the exact legacy @supacloud/elysia release migration tuple when @supacloud/host is absent", async () => {
  await withInstalledTuple(async (root) => {
    expect(await detectMigrationRuntime(root)).toBe("elysia");
    expect(await checkMigrationDependencies(root)).toEqual([]);
  }, "elysia");
});

for (const [runtime, name, staleVersion] of [
  ["host", "@supacloud/app", "0.15.0"],
  ["host", "@supacloud/host", "0.5.0"],
  ["host", "@supacloud/app", "0.22.0"],
  ["elysia", "@supacloud/elysia", "0.17.0"],
  ["elysia", "@supacloud/elysia", "0.24.0"],
  ["elysia", "@supacloud/elysia", "0.23.1"],
] as const) {
  test(`rejects ${name}@${staleVersion} (${runtime}) rather than widening compatibility`, async () => {
    await withInstalledTuple(async (root) => {
      await writeFile(
        join(root, "node_modules", name, "package.json"),
        JSON.stringify({ name, version: staleVersion }),
      );
      expect(await checkMigrationDependencies(root)).toEqual([
        `${name}: requires tested installed version ${migrationDependencies(runtime)[name]}`,
      ]);
    }, runtime);
  });
}

test("rejects unverified versions, version ranges, wrong names and malformed manifests", async () => {
  await withInstalledTuple(async (root) => {
    for (const [name, version] of Object.entries(
      migrationDependencies("host"),
    )) {
      const path = join(root, "node_modules", name, "package.json");
      for (const manifest of [
        { name, version: `${version}-unverified` },
        { name, version: `^${version}` },
        { name: "wrong-package", version },
        null,
      ]) {
        await writeFile(path, JSON.stringify(manifest));
        expect(await checkMigrationDependencies(root)).toEqual([
          `${name}: requires tested installed version ${version}`,
        ]);
      }
      await writeFile(path, JSON.stringify({ name, version }));
    }
  }, "host");
});

test("rejects every missing migration dependency", async () => {
  await withInstalledTuple(async (root) => {
    for (const [name, version] of Object.entries(
      migrationDependencies("host"),
    )) {
      const path = join(root, "node_modules", name, "package.json");
      await rm(path);
      expect(await checkMigrationDependencies(root)).toEqual([
        `${name}: install tested version ${version} in the project node_modules first`,
      ]);
      await writeFile(path, JSON.stringify({ name, version }));
    }
  }, "host");
});

// release-please keeps the tested tuple current through `generic` extra-files.
// A missing annotation (or a file shared by two packages) makes the next
// release silently skip the pin bump and breaks the tuple test above, so the
// wiring itself is asserted here.
test("each independently versioned migration pin is wired for release-please", async () => {
  const config: unknown = JSON.parse(
    await readFile(
      new URL("../../../release-please-config.json", import.meta.url),
      "utf8",
    ),
  );
  const packages =
    (config as { packages?: Record<string, { "extra-files"?: unknown[] }> })
      .packages ?? {};
  const genericPaths = (component: string): string[] => {
    const extraFiles = packages[`packages/${component}`]?.["extra-files"] ?? [];
    return extraFiles
      .filter(
        (entry): entry is { type: string; path: string } =>
          !!entry &&
          typeof entry === "object" &&
          (entry as { type?: unknown }).type === "generic",
      )
      .map((entry) => entry.path);
  };

  const expectations = [
    {
      component: "host",
      file: "migration-host-version.ts",
      constant: "MIGRATION_HOST_VERSION",
    },
    {
      component: "elysia",
      file: "migration-elysia-version.ts",
      constant: "MIGRATION_ELYSIA_VERSION",
    },
    {
      component: "app",
      file: "migration-app-version.ts",
      constant: "MIGRATION_APP_VERSION",
    },
  ] as const;

  for (const { component, file, constant } of expectations) {
    const paths = genericPaths(component);
    expect(paths).toContain(`/packages/compiler/src/${file}`);
    const source = await readFile(
      new URL(`./${file}`, import.meta.url),
      "utf8",
    );
    const annotations = source
      .split(/\r?\n/)
      .filter((line) => line.includes("x-release-please-version"));
    // Exactly one annotation per file: the generic updater rewrites every
    // annotated version to the same value, so two pins in one file corrupt.
    expect(annotations).toHaveLength(1);
    expect(annotations[0]).toContain(constant);
  }
});
