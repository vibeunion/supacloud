import * as ts from "@supacloud/db/typescript";
import type { SourceTextFile } from "./architecture-governance";
import { getCachedRustClassMetrics, primeRustAstBatchAsync } from "./rust-ast-engine";
import type {
  ApplicationGraph,
  CodeMetricsThresholdsConfig,
  Diagnostic,
} from "./types";
import { joinRoutePaths } from "./util";
import { COMPILER_DIAGNOSTIC_CODES } from "./validate";

export interface OperationCodeMetrics {
  readonly kind: "route" | "command" | "job";
  readonly module: string;
  readonly ownerClass: string;
  readonly name: string;
  readonly handlerMethod: string;
  readonly file: string;
  readonly line: number;
  readonly linesOfCode: number;
  readonly statements: number;
  readonly cyclomaticComplexity: number;
  readonly parameters: number;
}

export interface ClassCodeMetrics {
  readonly kind: "controller" | "command" | "job";
  readonly module: string;
  readonly className: string;
  readonly file: string;
  readonly line: number;
  readonly linesOfCode: number;
  readonly constructorDeps: number;
  readonly maxCyclomaticComplexity: number;
}

export interface ModuleCodeMetrics {
  readonly module: string;
  readonly file: string;
  readonly line: number;
  readonly linesOfCode: number;
  readonly controllerCount: number;
  readonly routeCount: number;
  readonly commandCount: number;
  readonly jobCount: number;
  readonly maxCyclomaticComplexity: number;
}

export interface ApplicationCodeMetricsReport {
  readonly modules: readonly ModuleCodeMetrics[];
  readonly classes: readonly ClassCodeMetrics[];
  readonly operations: readonly OperationCodeMetrics[];
  readonly totals: {
    readonly linesOfCode: number;
    readonly statements: number;
    readonly maxCyclomaticComplexity: number;
    readonly operationCount: number;
  };
}

export interface CodeMetricsRuleInput {
  readonly id: string;
  readonly modules?: readonly string[];
  readonly matchTags?: readonly string[];
  readonly controllers?: readonly string[];
  readonly thresholds: CodeMetricsThresholdsConfig;
  readonly severity?: "error" | "warn";
  readonly message?: string;
}

function normalizeSourceKey(pathText: string): string {
  return pathText.replaceAll("\\", "/").replace(/^\.\//, "").replace(/^src\//, "");
}

/** Counts non-empty, non-pure-comment lines in a TypeScript text slice. */
export function countEffectiveLinesOfCode(text: string): number {
  let inBlockComment = false;
  let count = 0;
  for (const rawLine of text.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line) continue;
    if (inBlockComment) {
      const endIdx = line.indexOf("*/");
      if (endIdx === -1) continue;
      inBlockComment = false;
      line = line.slice(endIdx + 2).trim();
      if (!line) continue;
    }
    while (line.startsWith("/*")) {
      const endIdx = line.indexOf("*/", 2);
      if (endIdx === -1) {
        inBlockComment = true;
        line = "";
        break;
      }
      line = line.slice(endIdx + 2).trim();
    }
    if (!line || line.startsWith("//")) continue;
    count += 1;
  }
  return count;
}

function isClassNode(node: ts.Node): boolean {
  return ts.isClassDeclaration(node) || ts.isClassExpression(node);
}

function countExecutableStatements(body: ts.Block | ts.ConciseBody | undefined): number {
  if (!body) return 0;
  if (!ts.isBlock(body)) return 1;
  let count = 0;
  const visit = (node: ts.Node): void => {
    if (node !== body && isClassNode(node)) {
      return;
    }
    if (
      ts.isStatement(node)
      && !ts.isBlock(node)
      && !ts.isEmptyStatement(node)
    ) {
      count += 1;
    }
    ts.forEachChild(node, visit);
  };
  visit(body);
  return count;
}

const LOGICAL_BRANCH_OPERATORS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.AmpersandAmpersandToken,
  ts.SyntaxKind.BarBarToken,
  ts.SyntaxKind.QuestionQuestionToken,
  ts.SyntaxKind.AmpersandAmpersandEqualsToken,
  ts.SyntaxKind.BarBarEqualsToken,
  ts.SyntaxKind.QuestionQuestionEqualsToken,
]);

function computeCyclomaticComplexity(body: ts.Block | ts.ConciseBody | undefined): number {
  if (!body) return 1;
  let complexity = 1;
  const visit = (node: ts.Node): void => {
    if (isClassNode(node)) return;
    if (
      ts.isIfStatement(node)
      || ts.isForStatement(node)
      || ts.isForInStatement(node)
      || ts.isForOfStatement(node)
      || ts.isWhileStatement(node)
      || ts.isDoStatement(node)
      || ts.isConditionalExpression(node)
      || ts.isCatchClause(node)
      || ts.isCaseClause(node)
    ) {
      complexity += 1;
    } else if (ts.isBinaryExpression(node) && LOGICAL_BRANCH_OPERATORS.has(node.operatorToken.kind)) {
      complexity += 1;
    }
    ts.forEachChild(node, visit);
  };
  visit(body);
  return complexity;
}

interface ParsedClassEntry {
  readonly file: string;
  readonly sf?: ts.SourceFile;
  readonly decl?: ts.ClassDeclaration;
  readonly line: number;
  readonly linesOfCode: number;
  readonly constructorParamCount: number;
  readonly methods: ReadonlyMap<
    string,
    {
      readonly line: number;
      readonly linesOfCode: number;
      readonly statements: number;
      readonly cyclomaticComplexity: number;
      readonly parameters: number;
    }
  >;
}

/**
 * Deterministic compile-time AST code metrics engine (`Metalama.Extensions.Metrics` equivalent).
 * Computes lines of code, executable statement counts, cyclomatic complexity, parameter counts,
 * and constructor dependency fan-in across modules, controllers, route handlers, commands, and jobs.
 */
export async function computeApplicationCodeMetrics(input: {
  readonly graph: ApplicationGraph;
  readonly sourceFiles?: readonly SourceTextFile[];
}): Promise<ApplicationCodeMetricsReport> {
  await primeRustAstBatchAsync(input.sourceFiles ?? [], { classMetrics: true });
  const sourceMap = new Map<string, SourceTextFile>();
  for (const sf of input.sourceFiles ?? []) {
    sourceMap.set(sf.file.replaceAll("\\", "/"), sf);
    sourceMap.set(normalizeSourceKey(sf.file), sf);
  }

  const resolveSource = (rawPath: string | undefined): SourceTextFile | undefined => {
    if (!rawPath) return undefined;
    const direct = sourceMap.get(rawPath.replaceAll("\\", "/")) ?? sourceMap.get(normalizeSourceKey(rawPath));
    if (direct) return direct;
    const norm = normalizeSourceKey(rawPath);
    for (const sf of input.sourceFiles ?? []) {
      const candidate = normalizeSourceKey(sf.file);
      if (candidate === norm || candidate.endsWith(`/${norm}`) || norm.endsWith(`/${candidate}`)) {
        return sf;
      }
    }
    return undefined;
  };

  const astCache = new Map<string, { readonly sf?: ts.SourceFile; readonly content: string; readonly classes: Map<string, ParsedClassEntry> }>();

  const getParsedFile = async (rawPath: string | undefined) => {
    const src = resolveSource(rawPath);
    if (!src) return undefined;
    const cacheKey = src.file.replaceAll("\\", "/");
    const hit = astCache.get(cacheKey);
    if (hit) return hit;

    const rustMetrics = getCachedRustClassMetrics(src.file, src.content);
    if (rustMetrics !== null) {
      const classes = new Map<string, ParsedClassEntry>();
      for (const cls of rustMetrics.classes) {
        const methods = new Map(Object.entries(cls.methods));
        classes.set(cls.className, {
          file: src.file,
          line: cls.line,
          linesOfCode: cls.linesOfCode,
          constructorParamCount: cls.constructorParamCount,
          methods,
        });
      }
      const entry = { content: src.content, classes };
      astCache.set(cacheKey, entry);
      return entry;
    }

    const sf = await ts.createSourceFile(src.file, src.content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const classes = new Map<string, ParsedClassEntry>();

    const visit = (node: ts.Node): void => {
      if (ts.isClassDeclaration(node) && node.name) {
        const className = node.name.text;
        const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
        let ctorParams = 0;
        const methods = new Map<
          string,
          {
            readonly line: number;
            readonly linesOfCode: number;
            readonly statements: number;
            readonly cyclomaticComplexity: number;
            readonly parameters: number;
          }
        >();

        for (const member of node.members) {
          if (ts.isConstructorDeclaration(member)) {
            ctorParams = member.parameters.length;
          } else if (ts.isMethodDeclaration(member) && member.name) {
            const mName = ts.isIdentifier(member.name) || ts.isStringLiteral(member.name)
              ? member.name.text
              : member.name.getText(sf);
            const mPos = sf.getLineAndCharacterOfPosition(member.getStart(sf));
            methods.set(mName, {
              line: mPos.line + 1,
              linesOfCode: member.body ? countEffectiveLinesOfCode(member.body.getText(sf)) : 1,
              statements: countExecutableStatements(member.body),
              cyclomaticComplexity: computeCyclomaticComplexity(member.body),
              parameters: member.parameters.length,
            });
          } else if (
            ts.isPropertyDeclaration(member)
            && member.name
            && member.initializer
            && (ts.isArrowFunction(member.initializer) || ts.isFunctionExpression(member.initializer))
          ) {
            const mName = ts.isIdentifier(member.name) || ts.isStringLiteral(member.name)
              ? member.name.text
              : member.name.getText(sf);
            const mPos = sf.getLineAndCharacterOfPosition(member.getStart(sf));
            methods.set(mName, {
              line: mPos.line + 1,
              linesOfCode: countEffectiveLinesOfCode(member.initializer.body.getText(sf)),
              statements: countExecutableStatements(member.initializer.body),
              cyclomaticComplexity: computeCyclomaticComplexity(member.initializer.body),
              parameters: member.initializer.parameters.length,
            });
          }
        }

        classes.set(className, {
          file: src.file,
          sf,
          decl: node,
          line: pos.line + 1,
          linesOfCode: countEffectiveLinesOfCode(node.getText(sf)),
          constructorParamCount: ctorParams,
          methods,
        });
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);

    const entry = { sf, content: src.content, classes };
    astCache.set(cacheKey, entry);
    return entry;
  };

  const modulesOut: ModuleCodeMetrics[] = [];
  const classesOut: ClassCodeMetrics[] = [];
  const operationsOut: OperationCodeMetrics[] = [];

  for (const mod of input.graph.modules) {
    if (mod.className === "SupaCloudRootProviders") continue;

    const ownedNormalizedFiles = new Set<string>();
    const addOwned = (p: string | undefined) => {
      const resolved = resolveSource(p);
      if (resolved) ownedNormalizedFiles.add(resolved.file.replaceAll("\\", "/"));
    };
    addOwned(mod.file);
    for (const c of mod.controllers) addOwned(c.file);
    for (const p of mod.providers) addOwned(p.file);
    for (const cmd of mod.commands) addOwned(cmd.file);
    for (const job of mod.jobs ?? []) addOwned(job.file);

    let modLoc = 0;
    for (const normFile of ownedNormalizedFiles) {
      const src = sourceMap.get(normFile);
      if (src) modLoc += getCachedRustClassMetrics(src.file, src.content)?.effectiveLinesOfCode ?? countEffectiveLinesOfCode(src.content);
    }

    let modMaxComplexity = 1;

    for (const ctrl of mod.controllers) {
      const parsedCtrlFile = await getParsedFile(ctrl.file);
      const parsedCtrl = parsedCtrlFile?.classes.get(ctrl.className);
      let ctrlMaxComplexity = 1;

      for (const route of ctrl.routes) {
        const parsedMethod = parsedCtrl?.methods.get(route.handler);
        const fullPath = joinRoutePaths(ctrl.path, route.path);
        const opMetrics: OperationCodeMetrics = {
          kind: "route",
          module: mod.name,
          ownerClass: ctrl.className,
          name: `${route.method} ${fullPath}`,
          handlerMethod: route.handler,
          file: ctrl.file,
          line: parsedMethod?.line ?? parsedCtrl?.line ?? 1,
          linesOfCode: parsedMethod?.linesOfCode ?? 0,
          statements: parsedMethod?.statements ?? 0,
          cyclomaticComplexity: parsedMethod?.cyclomaticComplexity ?? 1,
          parameters: parsedMethod?.parameters ?? (route.handlerParams?.length ?? 0),
        };
        operationsOut.push(opMetrics);
        if (opMetrics.cyclomaticComplexity > ctrlMaxComplexity) {
          ctrlMaxComplexity = opMetrics.cyclomaticComplexity;
        }
        if (opMetrics.cyclomaticComplexity > modMaxComplexity) {
          modMaxComplexity = opMetrics.cyclomaticComplexity;
        }
      }

      if (parsedCtrl) {
        for (const m of parsedCtrl.methods.values()) {
          if (m.cyclomaticComplexity > ctrlMaxComplexity) {
            ctrlMaxComplexity = m.cyclomaticComplexity;
          }
          if (m.cyclomaticComplexity > modMaxComplexity) {
            modMaxComplexity = m.cyclomaticComplexity;
          }
        }
      }

      classesOut.push({
        kind: "controller",
        module: mod.name,
        className: ctrl.className,
        file: ctrl.file,
        line: parsedCtrl?.line ?? 1,
        linesOfCode: parsedCtrl?.linesOfCode ?? 0,
        constructorDeps: Math.max(ctrl.deps.length, parsedCtrl?.constructorParamCount ?? 0),
        maxCyclomaticComplexity: ctrlMaxComplexity,
      });
    }

    for (const cmd of mod.commands) {
      const cmdProvider = mod.providers.find((p) => p.useClass === cmd.className || p.token === cmd.className);
      const targetFile = cmd.file ?? cmdProvider?.file ?? mod.file;
      const parsedCmdFile = await getParsedFile(targetFile);
      const parsedCmd = parsedCmdFile?.classes.get(cmd.className);
      const handlerName = parsedCmd?.methods.has("execute")
        ? "execute"
        : parsedCmd?.methods.has("run")
          ? "run"
          : "execute";
      const parsedMethod = parsedCmd?.methods.get(handlerName);
      const complexity = parsedMethod?.cyclomaticComplexity ?? 1;
      if (complexity > modMaxComplexity) modMaxComplexity = complexity;

      operationsOut.push({
        kind: "command",
        module: mod.name,
        ownerClass: cmd.className,
        name: cmd.name,
        handlerMethod: handlerName,
        file: targetFile,
        line: parsedMethod?.line ?? parsedCmd?.line ?? cmd.line ?? mod.line,
        linesOfCode: parsedMethod?.linesOfCode ?? 0,
        statements: parsedMethod?.statements ?? 0,
        cyclomaticComplexity: complexity,
        parameters: parsedMethod?.parameters ?? 0,
      });

      classesOut.push({
        kind: "command",
        module: mod.name,
        className: cmd.className,
        file: targetFile,
        line: parsedCmd?.line ?? cmd.line ?? mod.line,
        linesOfCode: parsedCmd?.linesOfCode ?? 0,
        constructorDeps: Math.max(cmdProvider?.deps.length ?? 0, parsedCmd?.constructorParamCount ?? 0),
        maxCyclomaticComplexity: complexity,
      });
    }

    for (const job of mod.jobs ?? []) {
      const jobProvider = mod.providers.find((p) => p.useClass === job.className || p.token === job.className);
      const targetFile = job.file ?? jobProvider?.file ?? mod.file;
      const parsedJobFile = await getParsedFile(targetFile);
      const parsedJob = parsedJobFile?.classes.get(job.className);
      const handlerName = parsedJob?.methods.has("run")
        ? "run"
        : parsedJob?.methods.has("execute")
          ? "execute"
          : "run";
      const parsedMethod = parsedJob?.methods.get(handlerName);
      const complexity = parsedMethod?.cyclomaticComplexity ?? 1;
      if (complexity > modMaxComplexity) modMaxComplexity = complexity;

      operationsOut.push({
        kind: "job",
        module: mod.name,
        ownerClass: job.className,
        name: job.name,
        handlerMethod: handlerName,
        file: targetFile,
        line: parsedMethod?.line ?? parsedJob?.line ?? job.line ?? mod.line,
        linesOfCode: parsedMethod?.linesOfCode ?? 0,
        statements: parsedMethod?.statements ?? 0,
        cyclomaticComplexity: complexity,
        parameters: parsedMethod?.parameters ?? 0,
      });

      classesOut.push({
        kind: "job",
        module: mod.name,
        className: job.className,
        file: targetFile,
        line: parsedJob?.line ?? job.line ?? mod.line,
        linesOfCode: parsedJob?.linesOfCode ?? 0,
        constructorDeps: Math.max(jobProvider?.deps.length ?? 0, parsedJob?.constructorParamCount ?? 0),
        maxCyclomaticComplexity: complexity,
      });
    }

    modulesOut.push({
      module: mod.name,
      file: mod.file,
      line: mod.line,
      linesOfCode: modLoc,
      controllerCount: mod.controllers.length,
      routeCount: mod.controllers.reduce((sum, c) => sum + c.routes.length, 0),
      commandCount: mod.commands.length,
      jobCount: mod.jobs?.length ?? 0,
      maxCyclomaticComplexity: modMaxComplexity,
    });
  }

  let totalLoc = 0;
  for (const m of modulesOut) totalLoc += m.linesOfCode;
  let totalStmts = 0;
  let globalMaxComplexity = 1;
  for (const op of operationsOut) {
    totalStmts += op.statements;
    if (op.cyclomaticComplexity > globalMaxComplexity) {
      globalMaxComplexity = op.cyclomaticComplexity;
    }
  }

  return {
    modules: modulesOut,
    classes: classesOut,
    operations: operationsOut,
    totals: {
      linesOfCode: totalLoc,
      statements: totalStmts,
      maxCyclomaticComplexity: operationsOut.length > 0 ? globalMaxComplexity : 0,
      operationCount: operationsOut.length,
    },
  };
}

/**
 * Evaluates declarative AST code metrics thresholds (`ArchitectureRule` `kind: "code-metrics"`,
 * `FabricVerifyConfig.codeMetrics`, `ModuleFabricVerifyNode.codeMetrics`, and
 * `ControllerFabricVerifyNode.codeMetrics`) and emits `SC4249` diagnostics on violations.
 */
export function lintCodeMetricsThresholds(input: {
  readonly graph: ApplicationGraph;
  readonly report: ApplicationCodeMetricsReport;
  readonly rules: readonly CodeMetricsRuleInput[];
}): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const meta = COMPILER_DIAGNOSTIC_CODES["arch-code-metrics-threshold"];
  const modTagsByName = new Map<string, readonly string[]>(
    input.graph.modules.map((m) => [m.name, m.tags ?? []]),
  );

  for (const rule of input.rules) {
    const severity = rule.severity ?? "error";
    const t = rule.thresholds;
    const ctrlSet = rule.controllers && rule.controllers.length > 0 ? new Set(rule.controllers) : undefined;

    const moduleMatches = (modName: string): boolean => {
      if (rule.modules && rule.modules.length > 0 && !rule.modules.includes(modName)) return false;
      if (rule.matchTags && rule.matchTags.length > 0) {
        const tags = modTagsByName.get(modName) ?? [];
        if (!rule.matchTags.some((tag) => tags.includes(tag))) return false;
      }
      return true;
    };

    const pushDiag = (
      file: string,
      line: number,
      detail: string,
      suggestion: string,
    ): void => {
      diagnostics.push({
        severity,
        code: "arch-code-metrics-threshold",
        ...(meta ? { errorCode: meta.code, docsUrl: meta.docsUrl } : {}),
        file,
        line,
        message: rule.message ? `${rule.message} (${detail})` : `Architecture rule "${rule.id}": ${detail}`,
        suggestion,
      });
    };

    if (!ctrlSet && t.maxModuleLinesOfCode !== undefined) {
      for (const m of input.report.modules) {
        if (!moduleMatches(m.module)) continue;
        if (m.linesOfCode > t.maxModuleLinesOfCode) {
          pushDiag(
            m.file,
            m.line,
            `module "${m.module}" has ${m.linesOfCode} effective lines of code (threshold maxModuleLinesOfCode=${t.maxModuleLinesOfCode}).`,
            `Split "${m.module}" into cohesive feature sub-modules or extract pure domain services.`,
          );
        }
      }
    }

    for (const cls of input.report.classes) {
      if (!moduleMatches(cls.module)) continue;
      if (ctrlSet && (cls.kind !== "controller" || !ctrlSet.has(cls.className))) continue;

      if (cls.kind === "controller" && t.maxControllerLinesOfCode !== undefined && cls.linesOfCode > t.maxControllerLinesOfCode) {
        pushDiag(
          cls.file,
          cls.line,
          `controller "${cls.className}" in module "${cls.module}" has ${cls.linesOfCode} effective lines of code (threshold maxControllerLinesOfCode=${t.maxControllerLinesOfCode}).`,
          `Extract business orchestration into @Command / @Query services so "${cls.className}" remains a thin transport boundary.`,
        );
      }

      if (t.maxConstructorDeps !== undefined && cls.constructorDeps > t.maxConstructorDeps) {
        pushDiag(
          cls.file,
          cls.line,
          `${cls.kind} "${cls.className}" in module "${cls.module}" injects ${cls.constructorDeps} constructor dependencies (threshold maxConstructorDeps=${t.maxConstructorDeps}).`,
          `Consolidate cohesive dependencies into a domain facade/port or split "${cls.className}" responsibilities.`,
        );
      }
    }

    if (!ctrlSet && t.maxConstructorDeps !== undefined) {
      const checkedClasses = new Set(input.report.classes.map((c) => `${c.module}::${c.className}`));
      for (const mod of input.graph.modules) {
        if (mod.className === "SupaCloudRootProviders" || !moduleMatches(mod.name)) continue;
        for (const prov of mod.providers) {
          const provClass = prov.useClass ?? prov.token;
          if (checkedClasses.has(`${mod.name}::${provClass}`)) continue;
          if (prov.deps.length > t.maxConstructorDeps) {
            pushDiag(
              prov.file,
              prov.line,
              `provider "${prov.token}" in module "${mod.name}" injects ${prov.deps.length} constructor dependencies (threshold maxConstructorDeps=${t.maxConstructorDeps}).`,
              `Factor cohesive collaborators into dedicated ports or reduce constructor fan-in on "${prov.token}".`,
            );
          }
        }
      }
    }

    for (const op of input.report.operations) {
      if (!moduleMatches(op.module)) continue;
      if (ctrlSet && (op.kind !== "route" || !ctrlSet.has(op.ownerClass))) continue;

      if (op.kind === "route") {
        if (t.maxHandlerLinesOfCode !== undefined && op.linesOfCode > t.maxHandlerLinesOfCode) {
          pushDiag(
            op.file,
            op.line,
            `route handler "${op.ownerClass}.${op.handlerMethod}" (${op.name}) has ${op.linesOfCode} effective lines of code (threshold maxHandlerLinesOfCode=${t.maxHandlerLinesOfCode}).`,
            `Delegate complex logic from "${op.ownerClass}.${op.handlerMethod}" to a dedicated @Command or @Query service.`,
          );
        }
        if (t.maxHandlerStatements !== undefined && op.statements > t.maxHandlerStatements) {
          pushDiag(
            op.file,
            op.line,
            `route handler "${op.ownerClass}.${op.handlerMethod}" (${op.name}) contains ${op.statements} statements (threshold maxHandlerStatements=${t.maxHandlerStatements}).`,
            `Extract branching and domain steps from "${op.ownerClass}.${op.handlerMethod}" into a pure helper or domain service.`,
          );
        }
        if (t.maxHandlerParameters !== undefined && op.parameters > t.maxHandlerParameters) {
          pushDiag(
            op.file,
            op.line,
            `route handler "${op.ownerClass}.${op.handlerMethod}" (${op.name}) declares ${op.parameters} parameters (threshold maxHandlerParameters=${t.maxHandlerParameters}).`,
            `Group query/body inputs into a single TypeBox schema DTO bound via @Query() or @Body().`,
          );
        }
      } else if (op.kind === "command") {
        if (t.maxCommandLinesOfCode !== undefined && op.linesOfCode > t.maxCommandLinesOfCode) {
          pushDiag(
            op.file,
            op.line,
            `command "${op.name}" (${op.ownerClass}.${op.handlerMethod}) has ${op.linesOfCode} effective lines of code (threshold maxCommandLinesOfCode=${t.maxCommandLinesOfCode}).`,
            `Extract pure domain validation/transformation steps from "${op.ownerClass}" into focused domain helpers.`,
          );
        }
        if (t.maxCommandStatements !== undefined && op.statements > t.maxCommandStatements) {
          pushDiag(
            op.file,
            op.line,
            `command "${op.name}" (${op.ownerClass}.${op.handlerMethod}) contains ${op.statements} statements (threshold maxCommandStatements=${t.maxCommandStatements}).`,
            `Decompose "${op.ownerClass}.${op.handlerMethod}" into smaller pure domain functions.`,
          );
        }
      } else if (op.kind === "job") {
        if (t.maxJobLinesOfCode !== undefined && op.linesOfCode > t.maxJobLinesOfCode) {
          pushDiag(
            op.file,
            op.line,
            `job "${op.name}" (${op.ownerClass}.${op.handlerMethod}) has ${op.linesOfCode} effective lines of code (threshold maxJobLinesOfCode=${t.maxJobLinesOfCode}).`,
            `Factor worker step helpers out of "${op.ownerClass}.${op.handlerMethod}".`,
          );
        }
        if (t.maxJobStatements !== undefined && op.statements > t.maxJobStatements) {
          pushDiag(
            op.file,
            op.line,
            `job "${op.name}" (${op.ownerClass}.${op.handlerMethod}) contains ${op.statements} statements (threshold maxJobStatements=${t.maxJobStatements}).`,
            `Decompose "${op.ownerClass}.${op.handlerMethod}" into focused step helpers.`,
          );
        }
      }

      if (t.maxCyclomaticComplexity !== undefined && op.cyclomaticComplexity > t.maxCyclomaticComplexity) {
        pushDiag(
          op.file,
          op.line,
          `${op.kind} "${op.name}" (${op.ownerClass}.${op.handlerMethod}) has cyclomatic complexity ${op.cyclomaticComplexity} (threshold maxCyclomaticComplexity=${t.maxCyclomaticComplexity}).`,
          `Simplify nested conditionals/switches in "${op.ownerClass}.${op.handlerMethod}" or extract pure decision tables.`,
        );
      }
    }
  }

  return diagnostics;
}
