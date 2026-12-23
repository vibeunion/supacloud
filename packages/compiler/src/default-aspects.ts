import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, relative, resolve, sep } from "node:path";
import * as ts from "@supacloud/db/typescript";
import type {
  ApplicationGraph,
  AspectRefNode,
  AspectSkipNode,
  DefaultAspectsConfig,
  Diagnostic,
  StaticAspectRefSpec,
} from "./types";

function isLocalAspectSpecifier(specifier: string): boolean {
  return specifier.startsWith("./")
    || specifier.startsWith("../")
    || specifier.startsWith("/")
    || specifier.startsWith("src/")
    || /\.(?:ts|mts|js|mjs|cts)$/.test(specifier);
}

function isInsideDir(parentDir: string, candidatePath: string): boolean {
  const rel = relative(parentDir, candidatePath).split(sep).join("/");
  return rel !== ".." && !rel.startsWith("../") && rel !== "";
}

function resolveExistingLocalFile(projectRoot: string, rootDir: string, specifier: string): string | undefined {
  const bases = specifier.startsWith("src/")
    ? [projectRoot, rootDir]
    : [projectRoot, rootDir];
  const suffixes = ["", ".ts", ".mts", ".js", ".mjs"];
  for (const base of bases) {
    for (const suffix of suffixes) {
      const candidate = resolve(base, `${specifier}${suffix}`);
      if (!isInsideDir(projectRoot, candidate) && candidate !== projectRoot) {
        continue;
      }
      if (existsSync(candidate)) {
        return candidate;
      }
    }
  }
  return undefined;
}

async function fileExportsSymbol(absFile: string, symbolName: string): Promise<boolean> {
  const content = await readFile(absFile, "utf8");
  const ast = await ts.createSourceFile(absFile, content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  let found = false;
  for (const stmt of ast.statements) {
    if (
      ts.isFunctionDeclaration(stmt)
      && stmt.name?.text === symbolName
      && (stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false)
    ) {
      found = true;
      break;
    }
    if (
      ts.isVariableStatement(stmt)
      && (stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false)
    ) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.name.text === symbolName) {
          found = true;
          break;
        }
      }
      if (found) break;
    }
    if (ts.isExportDeclaration(stmt) && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
      for (const spec of stmt.exportClause.elements) {
        if (spec.name.text === symbolName) {
          found = true;
          break;
        }
      }
      if (found) break;
    }
  }
  return found;
}

async function resolveSpecToAspectRef(
  spec: StaticAspectRefSpec,
  boundary: "route" | "command" | "job",
  rootDir: string,
  diagnostics: Diagnostic[],
): Promise<AspectRefNode | undefined> {
  const name = spec.name.trim();
  const from = spec.from.trim();
  if (!name || !from) {
    diagnostics.push({
      severity: "error",
      code: "invalid-aspect-reference",
      errorCode: "SC4011",
      docsUrl: "https://supacloud.dev/errors/SC4011",
      file: "supacloud.config.ts",
      message: `defaultAspects.${boundary} entry requires non-empty static name and from specifier.`,
      suggestion: "Specify { name: \"otelAspect\", from: \"./src/aspects/otel.ts\" }.",
    });
    return undefined;
  }

  if (!isLocalAspectSpecifier(from)) {
    return {
      name,
      expression: name,
      importModule: from,
      binding: "default",
      declaredBy: "defaultAspects",
    };
  }

  const projectRoot = dirname(rootDir);
  const resolved = resolveExistingLocalFile(projectRoot, rootDir, from);
  if (!resolved) {
    diagnostics.push({
      severity: "error",
      code: "invalid-aspect-reference",
      errorCode: "SC4011",
      docsUrl: "https://supacloud.dev/errors/SC4011",
      file: "supacloud.config.ts",
      message: `defaultAspects.${boundary} aspect "${name}" module "${from}" does not exist inside project root.`,
      suggestion: "Check the file path in supacloud.config.ts defaultAspects.",
    });
    return undefined;
  }

  const exported = await fileExportsSymbol(resolved, name);
  if (!exported) {
    diagnostics.push({
      severity: "error",
      code: "invalid-aspect-reference",
      errorCode: "SC4011",
      docsUrl: "https://supacloud.dev/errors/SC4011",
      file: relative(rootDir, resolved).split(sep).join("/"),
      message: `defaultAspects.${boundary} module "${from}" does not export static aspect "${name}".`,
      suggestion: `Export \`${name}\` from "${from}" or update defaultAspects.${boundary}.`,
    });
    return undefined;
  }

  const relToRoot = relative(rootDir, resolved).split(sep).join("/");
  return {
    name,
    expression: name,
    file: relToRoot,
    importPath: relToRoot.replace(/\.(ts|tsx|js|mts|cts)$/, ""),
    binding: "default",
    declaredBy: "defaultAspects",
  };
}

function weaveAspects(
  defaults: readonly AspectRefNode[],
  explicit: readonly AspectRefNode[] | undefined,
  skips: readonly AspectSkipNode[] | undefined,
  configuredNames: ReadonlySet<string>,
  diagnostics: Diagnostic[],
  ownerLabel: string,
  fallbackFile: string,
): AspectRefNode[] | undefined {
  const skipSet = new Set<string>();
  for (const skip of skips ?? []) {
    skipSet.add(skip.name);
    if (!configuredNames.has(skip.name)) {
      diagnostics.push({
        severity: "warn",
        code: "unknown-skip-aspect",
        errorCode: "SC4032",
        file: skip.file ?? fallbackFile,
        ...(skip.line === undefined ? {} : { line: skip.line }),
        message: `${ownerLabel} declares skipAspects for "${skip.name}", which is not configured in defaultAspects.`,
        suggestion: "Remove obsolete skipAspects entries or verify the aspect name in supacloud.config.ts.",
        fix: {
          type: "remove_obsolete_skip_aspect",
          targetFile: skip.file ?? fallbackFile,
          aspect: skip.name,
        },
      });
    }
  }

  const explicitNames = new Set((explicit ?? []).map((item) => item.name));
  const prepended = defaults.filter((ref) => !skipSet.has(ref.name) && !explicitNames.has(ref.name));
  const combined = [...prepended, ...(explicit ?? [])];
  return combined.length > 0 ? combined : undefined;
}

/**
 * Statically weaves configured `defaultAspects` into route, command, and job
 * boundaries (outermost) while honoring explicit `skipAspects: [{ name, reason }]`.
 * Zero runtime reflection or pointcut scanning; results emit directly into
 * `generated/application.ts` and `executionPlan`.
 */
export async function resolveDefaultAspects(
  graph: ApplicationGraph,
  defaultAspects: DefaultAspectsConfig | undefined,
  rootDir: string,
): Promise<{ graph: ApplicationGraph; diagnostics: Diagnostic[] }> {
  const diagnostics: Diagnostic[] = [];
  const routeSpecs = defaultAspects?.route ?? [];
  const commandSpecs = defaultAspects?.command ?? [];
  const jobSpecs = defaultAspects?.job ?? [];

  const hasAnySkip = graph.modules.some((mod) =>
    mod.controllers.some((c) => c.routes.some((r) => (r.skipAspects?.length ?? 0) > 0))
    || mod.commands.some((cmd) => (cmd.skipAspects?.length ?? 0) > 0)
    || (mod.jobs ?? []).some((job) => (job.skipAspects?.length ?? 0) > 0),
  );

  if (routeSpecs.length === 0 && commandSpecs.length === 0 && jobSpecs.length === 0 && !hasAnySkip) {
    return { graph, diagnostics };
  }

  const resolvedRouteDefaults: AspectRefNode[] = [];
  for (const spec of routeSpecs) {
    const ref = await resolveSpecToAspectRef(spec, "route", rootDir, diagnostics);
    if (ref) resolvedRouteDefaults.push(ref);
  }
  const resolvedCommandDefaults: AspectRefNode[] = [];
  for (const spec of commandSpecs) {
    const ref = await resolveSpecToAspectRef(spec, "command", rootDir, diagnostics);
    if (ref) resolvedCommandDefaults.push(ref);
  }
  const resolvedJobDefaults: AspectRefNode[] = [];
  for (const spec of jobSpecs) {
    const ref = await resolveSpecToAspectRef(spec, "job", rootDir, diagnostics);
    if (ref) resolvedJobDefaults.push(ref);
  }

  const routeDefaultNames = new Set(routeSpecs.map((s) => s.name.trim()).filter(Boolean));
  const commandDefaultNames = new Set(commandSpecs.map((s) => s.name.trim()).filter(Boolean));
  const jobDefaultNames = new Set(jobSpecs.map((s) => s.name.trim()).filter(Boolean));

  const modules = graph.modules.map((mod) => ({
    ...mod,
    controllers: mod.controllers.map((ctrl) => ({
      ...ctrl,
      routes: ctrl.routes.map((route) => {
        const woven = weaveAspects(
          resolvedRouteDefaults,
          route.aspects,
          route.skipAspects,
          routeDefaultNames,
          diagnostics,
          `route ${route.method} ${ctrl.path}${route.path}`,
          ctrl.file,
        );
        return {
          ...route,
          ...(woven === undefined ? {} : { aspects: woven }),
        };
      }),
    })),
    commands: mod.commands.map((cmd) => {
      const woven = weaveAspects(
        resolvedCommandDefaults,
        cmd.aspects,
        cmd.skipAspects,
        commandDefaultNames,
        diagnostics,
        `command ${cmd.name}`,
        cmd.file ?? mod.file,
      );
      return {
        ...cmd,
        ...(woven === undefined ? {} : { aspects: woven }),
      };
    }),
    ...(mod.jobs === undefined
      ? {}
      : {
          jobs: mod.jobs.map((job) => {
            const woven = weaveAspects(
              resolvedJobDefaults,
              job.aspects,
              job.skipAspects,
              jobDefaultNames,
              diagnostics,
              `job ${job.name}`,
              mod.file,
            );
            return {
              ...job,
              ...(woven === undefined ? {} : { aspects: woven }),
            };
          }),
        }),
  }));

  return {
    graph: {
      ...graph,
      modules,
    },
    diagnostics,
  };
}
