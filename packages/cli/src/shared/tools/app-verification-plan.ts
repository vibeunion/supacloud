import { existsSync } from "node:fs";
import { readdir, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import type { ApplicationGraph } from "@supacloud/compiler";

function inside(root: string, file: string): boolean {
  const path = relative(root, file).replaceAll("\\", "/");
  return path !== ".." && !path.startsWith("../") && !isAbsolute(path);
}

function resolveLocalSchemaImport(sourceRoot: string, specifier: string): string | null {
  for (const candidate of [specifier, `${specifier}.ts`, `${specifier}.tsx`, `${specifier}.mts`, `${specifier}.cts`]) {
    const abs = resolve(sourceRoot, candidate);
    if (!inside(sourceRoot, abs)) continue;
    if (existsSync(abs)) return relative(sourceRoot, abs).replaceAll("\\", "/");
  }
  return null;
}

/** Read only the selected owner's immediate source directories, never the whole repository. */
export async function createVerificationPlan(root: string, graph: ApplicationGraph, target: string, sourceRoot = root) {
  const exact = graph.modules.filter(module => module.name === target);
  const owners = exact.length > 0 ? exact : graph.modules.filter(module => module.className === target
    || [...module.providers, ...module.controllers, ...module.commands, ...(module.jobs ?? []), ...(module.queries ?? [])]
      .some(item => ("className" in item && item.className === target)
        || ("name" in item && item.name === target)
        || ("token" in item && item.token === target)
        || ("useClass" in item && item.useClass === target)
        || ("serviceKey" in item && item.serviceKey === target)));
  if (owners.length !== 1) throw new Error("Select one unambiguous module or owned symbol for verification");
  const owner = owners[0]!;
  const project = await realpath(root);
  const requestedRoot = resolve(root);
  const schemaImportSources = [
    ...owner.controllers.flatMap(item => Object.values(item.schemaImports ?? {})),
    ...(owner.jobs ?? []).flatMap(item => Object.values(item.schemaImports ?? {})),
  ]
    .map(specifier => resolveLocalSchemaImport(sourceRoot, specifier))
    .filter((file): file is string => file !== null);
  const sources = [
    owner.file, owner.featureSpec?.file, ...owner.providers.map(item => item.file), ...owner.controllers.map(item => item.file),
    ...schemaImportSources,
    ...(graph.moduleHandlerFiles?.[owner.name] ?? []),
    ...(owner.aspects ?? []).flatMap(item => item.file ? [item.file] : []),
    ...owner.commands.flatMap(item => (item.aspects ?? []).flatMap(aspect => aspect.file ? [aspect.file] : [])),
    ...(owner.jobs ?? []).flatMap(item => (item.aspects ?? []).flatMap(aspect => aspect.file ? [aspect.file] : [])),
    ...owner.controllers.flatMap(item => item.routes.flatMap(route =>
      (route.aspects ?? []).flatMap(aspect => aspect.file ? [aspect.file] : []))),
  ].filter((file): file is string => typeof file === "string");
  const manual: string[] = [];
  const validatedSources: string[] = [];
  for (const source of new Set(sources)) {
    const requested = resolve(sourceRoot, source);
    if (!inside(requestedRoot, requested)) {
      manual.push("A source file is outside the project; select its owning project explicitly");
      continue;
    }
    const actual = await realpath(requested).catch((error: unknown) => {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
      throw error;
    });
    if (actual === null) {
      manual.push(`Source file is missing: ${relative(requestedRoot, requested).replaceAll("\\", "/")}`);
      continue;
    }
    if (!inside(project, actual)) {
      manual.push("A source file is outside the project; select its owning project explicitly");
      continue;
    }
    if (!(await stat(actual)).isFile()) {
      manual.push(`Source is not a regular file: ${relative(requestedRoot, requested).replaceAll("\\", "/")}`);
      continue;
    }
    validatedSources.push(actual);
  }
  const directories = [...new Set(validatedSources.map(file => dirname(file)))].sort();
  const tests = new Set<string>();
  const coverage: Array<{ directory: string; tests: string[]; basis: "colocated-not-proven" }> = [];
  for (const directory of directories) {
    if (!inside(project, await realpath(directory))) {
      manual.push("A source directory is outside the project; select its owning project explicitly");
      continue;
    }
    const local: string[] = [];
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.isFile() && /\.(test|spec)\.[cm]?[jt]sx?$/.test(entry.name)) {
        const file = relative(project, resolve(directory, entry.name)).replaceAll("\\", "/");
        tests.add(file);
        local.push(file);
      }
    }
    const path = relative(project, directory).replaceAll("\\", "/") || ".";
    coverage.push({ directory: path, tests: local.sort(), basis: "colocated-not-proven" });
    if (!local.length) manual.push(`No colocated tests for source directory: ${path}`);
  }
  const webFeatureDir = resolve(project, "web/src/features", owner.name);
  if (existsSync(webFeatureDir) && !directories.includes(webFeatureDir)) {
    const resolvedWebDir = await realpath(webFeatureDir);
    if (inside(project, resolvedWebDir) && (await stat(resolvedWebDir)).isDirectory()) {
      const webLocal: string[] = [];
      for (const entry of await readdir(resolvedWebDir, { withFileTypes: true })) {
        if (entry.isFile() && /\.(test|spec)\.[cm]?[jt]sx?$/.test(entry.name)) {
          const file = relative(project, resolve(resolvedWebDir, entry.name)).replaceAll("\\", "/");
          tests.add(file);
          webLocal.push(file);
        }
      }
      if (webLocal.length > 0) {
        const webRel = relative(project, resolvedWebDir).replaceAll("\\", "/") || ".";
        coverage.push({ directory: webRel, tests: webLocal.sort(), basis: "colocated-not-proven" });
      }
    }
  }
  const selected = [...tests].sort();
  if (!selected.length) manual.push("No colocated tests found; declare a focused test before changing this module");
  if (selected.length > 32) manual.push("More than 32 local tests; narrow module ownership before execution");
  const dbModuleFile = existsSync(resolve(project, "supabase/db/modules.ts"))
    ? "supabase/db/modules.ts"
    : "db/modules.ts";
  const completion = {
    rls: "required" as const,
    skipped_is_done: false as const,
    executed: false,
    commands: [
      ["supacloud", "db", "module_check", "--module_file", dbModuleFile],
      ["supacloud-lite", "complete", "--project-dir", ".", "--module-file", dbModuleFile],
    ],
  };
  return {
    version: 1,
    source: "declaration",
    target: owner.name,
    ready: manual.length === 0,
    files: [...new Set(validatedSources.map(file => relative(project, file).replaceAll("\\", "/")))].sort(),
    tests: selected.slice(0, 32),
    commands: selected.length <= 32 ? [
      ...selected.map(file => ["bun", "test", `./${file}`]),
      ["git", "diff", "--check"],
    ] : [],
    completion,
    manual,
    coverage,
    limitations: [
      "Colocation selects candidates; it does not prove behavioral coverage",
      "Dependent modules and database behavior require explicit integration acceptance",
      "No recursive scan, test execution or generated-file repair is performed",
      "RLS completion commands are required and were not executed by this plan",
    ],
    releaseOnly: ["generated artifact drift", "consumer types", "authenticated integration", "delivery read-back"],
    executed: false,
  };
}
