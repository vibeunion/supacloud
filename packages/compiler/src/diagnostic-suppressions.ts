import * as ts from "@supacloud/db/typescript";
import type { SourceTextFile } from "./architecture-governance";
import { SLICE_HYGIENE_DIAGNOSTIC_CODES } from "./slice-hygiene";
import type {
  ApplicationGraph,
  Diagnostic,
  DiagnosticSuppressionNode,
} from "./types";
import { joinRoutePaths } from "./util";
import { COMPILER_DIAGNOSTIC_CODES } from "./validate";

/**
 * Explicit allowlist of diagnostic error codes (`SCxxxx`) that may be suppressed via
 * scoped, audit-justified `suppressDiagnostics: [{ code, reason }]` declarations
 * (Metalama `SuppressionDefinition` equivalent).
 *
 * Core DI/module/scope safety (`SC1xxx`–`SC2xxx`), HTTP route/Effect soundness (`SC3xxx`),
 * Command transaction/permission/receipt/audit ledger invariants (`SC4001`–`SC4037`),
 * tenant cache isolation (`SC4044`), transactional external storage writes (`SC4046`),
 * unprotected storage buckets (`SC4047`), aspect immutability (`SC4051`), suppression
 * self-bypass (`SC4052`), aspect mutual exclusion (`SC4053`), read-cache on write (`SC4105`), controller write SQL (`SC4203`),
 * client write bypass (`SC4206`), governance ratchets (`SC4230`–`SC4236`), and compiled
 * schema/feature contracts (`SC6xxx`, `SC8xxx`) are NEVER suppressible.
 */
export const SUPPRESSIBLE_DIAGNOSTIC_ERROR_CODES: ReadonlySet<string> = new Set<string>([
  "SC4038", // explicit-aspect-order-violation
  "SC4039", // experimental-dependency-usage
  "SC4045", // cache-tag-mismatch
  "SC4048", // queue-topology-mismatch
  "SC4049", // outbox-job-schema-mismatch
  "SC4050", // invalid-image-preset
  "SC4054", // unused-static-aspect
  "SC4101", // aot-codec-unsupported
  "SC4102", // aot-schema-fallback / sql-unknown-table
  "SC4103", // sql-unknown-column
  "SC4104", // sql-param-count-mismatch
  "SC4106", // aspect-telemetry-order
  "SC4107", // effect-error-governance
  "SC4108", // aot-incompatible-dependency
  "SC4201", // arch-rule forbid-import
  "SC4202", // arch-rule require-command-governance
  "SC4204", // arch-rule forbid-shared-business-io
  "SC4205", // arch-rule forbid-unowned-src-files
  "SC4207", // arch-rule forbid-cross-feature-table-write
  "SC4208", // arch-rule forbid-cross-feature-deep-import
  "SC4209", // arch-rule forbid-unguarded-mutation-route
  "SC4210", // env-undeclared-variable
  "SC4211", // env-missing-required
  "SC4212", // env-invalid-enum / env-invalid-pattern
  "SC4213", // env-secret-in-client
  "SC4216", // arch-require-naming-convention
  "SC4217", // arch-module-dependency
  "SC4220", // hygiene-file-too-large
  "SC4221", // hygiene-method-too-large
  "SC4222", // hygiene-dead-command
  "SC4240", // arch-can-only-be-used-from
  "SC4241", // arch-require-operation-aspects
  "SC4242", // arch-experimental-api
  "SC4243", // arch-naming-convention
  "SC4244", // arch-forbid-sync-heavy-media
  "SC4245", // arch-require-queue-governance
  "SC4246", // env-scattered-client-access
  "SC4247", // client-cjs-default-import
  "SC4248", // vite-env-dts-drift
  "SC4249", // arch-code-metrics-threshold
  "SC4250", // arch-layer-violation
  "SC4251", // arch-cannot-be-used-from
  "SC4252", // arch-implement-contract
  "SC4253", // arch-forbid-legacy-aot-package
  "SC4254", // aot-polymorphic-object-shape
  "SC4255", // linq-missing-composite-index
  "SC4256", // arch-syntax-pattern-violation
  "SC4257", // internal-dependency-usage
  "SC5001", // unused-root-provider
  "SC9001",
  "SC9002",
  "SC9003",
  "SC9004",
  "SC9005",
  "SC9006",
  "SC9007",
  "SC9008",
  "SC9009",
]);

function normalizeDeclaredDiagnosticCode(raw: string): string {
  const trimmed = raw.trim();
  if (/^SC\d{4}$/i.test(trimmed)) {
    return trimmed.toUpperCase();
  }
  const fromCompiler = COMPILER_DIAGNOSTIC_CODES[trimmed]?.code;
  if (fromCompiler) return fromCompiler;
  const fromHygiene = (SLICE_HYGIENE_DIAGNOSTIC_CODES as Readonly<Record<string, { code: string }>>)[trimmed]?.code;
  if (fromHygiene) return fromHygiene;
  return trimmed;
}

export function isDiagnosticCodeSuppressible(rawCode: string): boolean {
  const canonical = normalizeDeclaredDiagnosticCode(rawCode);
  return SUPPRESSIBLE_DIAGNOSTIC_ERROR_CODES.has(canonical);
}

function normalizeFilePath(pathText: string | undefined): string {
  if (!pathText) return "";
  return pathText.replaceAll("\\", "/").replace(/^\.\//, "").replace(/^src\//, "");
}

function filesReferToSameSource(a: string | undefined, b: string | undefined): boolean {
  const na = normalizeFilePath(a);
  const nb = normalizeFilePath(b);
  if (!na || !nb) return false;
  return na === nb || na.endsWith(`/${nb}`) || nb.endsWith(`/${na}`);
}

interface LineSpan {
  readonly startLine: number;
  readonly endLine: number;
}

interface FileAstSpans {
  readonly classes: Map<string, { readonly span: LineSpan; readonly methods: Map<string, LineSpan> }>;
}

async function buildAstSpanIndex(sourceFiles: readonly SourceTextFile[]): Promise<Map<string, FileAstSpans>> {
  const index = new Map<string, FileAstSpans>();
  for (const src of sourceFiles) {
    const norm = normalizeFilePath(src.file);
    const sf = await ts.createSourceFile(src.file, src.content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const classes = new Map<string, { readonly span: LineSpan; readonly methods: Map<string, LineSpan> }>();
    const spanOf = (node: ts.Node): LineSpan => ({
      startLine: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
      endLine: sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1,
    });
    const visit = (node: ts.Node): void => {
      if (ts.isClassDeclaration(node) && node.name) {
        const methods = new Map<string, LineSpan>();
        for (const member of node.members) {
          if ((ts.isMethodDeclaration(member) || ts.isPropertyDeclaration(member)) && member.name) {
            const mName = ts.isIdentifier(member.name) || ts.isStringLiteral(member.name)
              ? member.name.text
              : member.name.getText(sf);
            methods.set(mName, spanOf(member));
          }
        }
        classes.set(node.name.text, { span: spanOf(node), methods });
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    index.set(norm, { classes });
  }
  return index;
}

interface ScopedSuppressionEntry {
  readonly decl: DiagnosticSuppressionNode;
  readonly canonicalCode: string;
  readonly ownerKind: "module" | "controller" | "route" | "command" | "job";
  readonly ownerLabel: string;
  readonly targetFile: string;
  readonly ownerClass?: string;
  readonly ownerName?: string;
  readonly routeHandler?: string;
  readonly matchesDiagnostic: (diag: Diagnostic) => boolean;
}

function diagnosticCanonicalCodes(diag: Diagnostic): Set<string> {
  const out = new Set<string>();
  if (diag.errorCode) out.add(diag.errorCode.toUpperCase());
  if (diag.code) {
    out.add(diag.code);
    out.add(normalizeDeclaredDiagnosticCode(diag.code));
  }
  return out;
}

/**
 * Applies scoped, audit-justified `suppressDiagnostics` declarations across
 * `@Module`, `@Controller`, `RouteNode`, `@Command`, and `@Job` boundaries:
 * - Filters out diagnostics matching valid, in-scope suppressible declarations.
 * - Emits error `SC4052` on blank `reason` or non-suppressible/unknown diagnostic codes.
 * - Emits warn `SC4052` (promoted to error when `strict: true`) on stale/unused suppressions
 *   along with a semantic `remove_diagnostic_suppression` QuickFix.
 */
export function graphHasDiagnosticSuppressions(graph: ApplicationGraph): boolean {
  return graph.modules.some(
    (mod) =>
      (mod.suppressDiagnostics?.length ?? 0) > 0
      || mod.controllers.some(
        (ctrl) =>
          (ctrl.suppressDiagnostics?.length ?? 0) > 0
          || ctrl.routes.some((r) => (r.suppressDiagnostics?.length ?? 0) > 0),
      )
      || mod.commands.some((cmd) => (cmd.suppressDiagnostics?.length ?? 0) > 0)
      || (mod.jobs ?? []).some((job) => (job.suppressDiagnostics?.length ?? 0) > 0),
  );
}

export async function applyDiagnosticSuppressions(input: {
  readonly graph: ApplicationGraph;
  readonly diagnostics: readonly Diagnostic[];
  readonly sourceFiles?: readonly SourceTextFile[];
  readonly strict?: boolean;
  readonly emitStaleWarnings?: boolean;
}): Promise<Diagnostic[]> {
  if (!graphHasDiagnosticSuppressions(input.graph)) {
    return [...input.diagnostics];
  }

  const astSpans = input.sourceFiles ? await buildAstSpanIndex(input.sourceFiles) : new Map<string, FileAstSpans>();
  const lookupFileSpans = (filePath: string | undefined): FileAstSpans | undefined => {
    const norm = normalizeFilePath(filePath);
    if (!norm) return undefined;
    const direct = astSpans.get(norm);
    if (direct) return direct;
    for (const [k, v] of astSpans.entries()) {
      if (k.endsWith(`/${norm}`) || norm.endsWith(`/${k}`)) return v;
    }
    return undefined;
  };

  const validEntries: ScopedSuppressionEntry[] = [];
  const meta = COMPILER_DIAGNOSTIC_CODES["invalid-or-stale-diagnostic-suppression"];
  const emittedIssues: Diagnostic[] = [];

  const registerSuppressions = (
    list: readonly DiagnosticSuppressionNode[] | undefined,
    ctx: Omit<ScopedSuppressionEntry, "decl" | "canonicalCode">,
  ): void => {
    for (const decl of list ?? []) {
      const rawCode = decl.code.trim();
      const canonicalCode = normalizeDeclaredDiagnosticCode(rawCode);
      const fix = {
        type: "remove_diagnostic_suppression" as const,
        targetFile: decl.file ?? ctx.targetFile,
        ownerKind: ctx.ownerKind,
        ...(ctx.ownerClass ? { ownerClass: ctx.ownerClass } : {}),
        ...(ctx.ownerName ? { ownerName: ctx.ownerName } : {}),
        ...(ctx.routeHandler ? { routeHandler: ctx.routeHandler } : {}),
        code: decl.code,
        ...(decl.target !== undefined ? { target: decl.target } : {}),
      };

      if (!rawCode || !isDiagnosticCodeSuppressible(rawCode)) {
        emittedIssues.push({
          severity: "error",
          code: "invalid-or-stale-diagnostic-suppression",
          ...(meta ? { errorCode: meta.code, docsUrl: meta.docsUrl } : {}),
          file: decl.file ?? ctx.targetFile,
          ...(decl.line !== undefined ? { line: decl.line } : {}),
          message: `${ctx.ownerLabel} attempts to suppress "${decl.code}", which is either unknown or a non-suppressible safety/ledger invariant.`,
          suggestion: `Resolve the underlying diagnostic instead of suppressing "${decl.code}", or remove the forbidden entry from suppressDiagnostics.`,
          fix,
        });
        continue;
      }

      if (decl.reason.trim().length === 0) {
        emittedIssues.push({
          severity: "error",
          code: "invalid-or-stale-diagnostic-suppression",
          ...(meta ? { errorCode: meta.code, docsUrl: meta.docsUrl } : {}),
          file: decl.file ?? ctx.targetFile,
          ...(decl.line !== undefined ? { line: decl.line } : {}),
          message: `${ctx.ownerLabel} declares suppressDiagnostics for "${decl.code}" without a non-empty audit justification in reason.`,
          suggestion: `Provide an explicit non-empty reason (e.g. reason: "Legacy batch endpoint scheduled for Q2 decomposition") or remove the suppression.`,
          fix,
        });
        continue;
      }

      if (decl.target !== undefined && decl.target.trim().length === 0) {
        emittedIssues.push({
          severity: "error",
          code: "invalid-or-stale-diagnostic-suppression",
          ...(meta ? { errorCode: meta.code, docsUrl: meta.docsUrl } : {}),
          file: decl.file ?? ctx.targetFile,
          ...(decl.line !== undefined ? { line: decl.line } : {}),
          message: `${ctx.ownerLabel} declares suppressDiagnostics for "${decl.code}" with a blank target filter.`,
          suggestion: `Specify a non-empty target substring (e.g. target: "legacy-sdk") or remove the target property.`,
          fix,
        });
        continue;
      }

      validEntries.push({
        ...ctx,
        decl,
        canonicalCode,
      });
    }
  };

  for (const mod of input.graph.modules) {
    const modOwnedFiles = new Set<string>([
      normalizeFilePath(mod.file),
      ...mod.controllers.map((c) => normalizeFilePath(c.file)),
      ...mod.providers.map((p) => normalizeFilePath(p.file)),
      ...mod.commands.map((c) => normalizeFilePath(c.file ?? mod.file)),
      ...(mod.jobs ?? []).map((j) => normalizeFilePath(j.file ?? mod.file)),
    ]);
    const normModFile = normalizeFilePath(mod.file);
    const slashIdx = normModFile.lastIndexOf("/");
    const modDir = slashIdx > 0 ? normModFile.slice(0, slashIdx + 1) : "";

    // 1. Route-level suppressions (most specific)
    for (const ctrl of mod.controllers) {
      const ctrlSpans = lookupFileSpans(ctrl.file)?.classes.get(ctrl.className);

      for (const route of ctrl.routes) {
        const fullPath = joinRoutePaths(ctrl.path, route.path);
        const routeKey = `${route.method} ${fullPath}`;
        const rawRouteKey = `${route.method} ${route.path}`;
        const methodSpan = ctrlSpans?.methods.get(route.handler);

        registerSuppressions(route.suppressDiagnostics, {
          ownerKind: "route",
          ownerLabel: `Route ${routeKey} (${ctrl.className}.${route.handler})`,
          targetFile: ctrl.file,
          ownerClass: ctrl.className,
          routeHandler: route.handler,
          matchesDiagnostic: (diag) => {
            if (!filesReferToSameSource(diag.file, ctrl.file)) return false;
            const msg = diag.message;
            if (
              msg.includes(`${ctrl.className}.${route.handler}`)
              || msg.includes(`handler "${route.handler}"`)
              || msg.includes(`handler '${route.handler}'`)
              || msg.includes(routeKey)
              || (route.path !== "/" && msg.includes(rawRouteKey))
            ) {
              return true;
            }
            if (methodSpan && diag.line !== undefined) {
              return diag.line >= methodSpan.startLine && diag.line <= methodSpan.endLine;
            }
            return false;
          },
        });
      }

      // 2. Controller-level suppressions
      const soleControllerInFile = mod.controllers.filter((c) => filesReferToSameSource(c.file, ctrl.file)).length === 1;
      registerSuppressions(ctrl.suppressDiagnostics, {
        ownerKind: "controller",
        ownerLabel: `Controller "${ctrl.className}"`,
        targetFile: ctrl.file,
        ownerClass: ctrl.className,
        matchesDiagnostic: (diag) => {
          if (!filesReferToSameSource(diag.file, ctrl.file)) return false;
          if (diag.message.includes(ctrl.className)) return true;
          for (const route of ctrl.routes) {
            const fullPath = joinRoutePaths(ctrl.path, route.path);
            if (diag.message.includes(`${route.method} ${fullPath}`)) return true;
          }
          if (ctrlSpans && diag.line !== undefined) {
            return diag.line >= ctrlSpans.span.startLine && diag.line <= ctrlSpans.span.endLine;
          }
          return soleControllerInFile;
        },
      });
    }

    // 3. Command-level suppressions
    for (const cmd of mod.commands) {
      const cmdProvider = mod.providers.find((p) => p.useClass === cmd.className || p.token === cmd.className);
      const cmdFile = cmd.file ?? cmdProvider?.file ?? mod.file;
      const cmdSpans = lookupFileSpans(cmdFile)?.classes.get(cmd.className);

      registerSuppressions(cmd.suppressDiagnostics, {
        ownerKind: "command",
        ownerLabel: `Command "${cmd.name}" (${cmd.className})`,
        targetFile: cmdFile,
        ownerClass: cmd.className,
        ownerName: cmd.name,
        matchesDiagnostic: (diag) => {
          const sameFile = filesReferToSameSource(diag.file, cmdFile) || filesReferToSameSource(diag.file, mod.file);
          if (!sameFile) return false;
          if (diag.message.includes(cmd.name) || diag.message.includes(cmd.className)) {
            return true;
          }
          if (cmdSpans && filesReferToSameSource(diag.file, cmdFile) && diag.line !== undefined) {
            return diag.line >= cmdSpans.span.startLine && diag.line <= cmdSpans.span.endLine;
          }
          return false;
        },
      });
    }

    // 4. Job-level suppressions
    for (const job of mod.jobs ?? []) {
      const jobProvider = mod.providers.find((p) => p.useClass === job.className || p.token === job.className);
      const jobFile = job.file ?? jobProvider?.file ?? mod.file;
      const jobSpans = lookupFileSpans(jobFile)?.classes.get(job.className);

      registerSuppressions(job.suppressDiagnostics, {
        ownerKind: "job",
        ownerLabel: `Job "${job.name}" (${job.className})`,
        targetFile: jobFile,
        ownerClass: job.className,
        ownerName: job.name,
        matchesDiagnostic: (diag) => {
          const sameFile = filesReferToSameSource(diag.file, jobFile) || filesReferToSameSource(diag.file, mod.file);
          if (!sameFile) return false;
          if (diag.message.includes(job.name) || diag.message.includes(job.className)) {
            return true;
          }
          if (jobSpans && filesReferToSameSource(diag.file, jobFile) && diag.line !== undefined) {
            return diag.line >= jobSpans.span.startLine && diag.line <= jobSpans.span.endLine;
          }
          return false;
        },
      });
    }

    // 5. Module-level suppressions
    registerSuppressions(mod.suppressDiagnostics, {
      ownerKind: "module",
      ownerLabel: `Module "${mod.name}"`,
      targetFile: mod.file,
      ownerClass: mod.className,
      ownerName: mod.name,
      matchesDiagnostic: (diag) => {
        if (
          diag.message.includes(`module "${mod.name}"`)
          || diag.message.includes(`Module "${mod.name}"`)
          || diag.message.includes(`Module '${mod.name}'`)
          || diag.message.includes(`(${mod.name})`)
        ) {
          return true;
        }
        const normDiagFile = normalizeFilePath(diag.file);
        if (!normDiagFile) return false;
        if ([...modOwnedFiles].some((owned) => owned && filesReferToSameSource(normDiagFile, owned))) {
          return true;
        }
        if (modDir && normDiagFile.startsWith(modDir)) {
          return true;
        }
        return false;
      },
    });
  }

  const matchedEntryIndices = new Set<number>();
  const remainingDiagnostics: Diagnostic[] = [];

  for (const diag of input.diagnostics) {
    const diagCodes = diagnosticCanonicalCodes(diag);
    let suppressed = false;
    for (let i = 0; i < validEntries.length; i += 1) {
      const entry = validEntries[i]!;
      if (!diagCodes.has(entry.canonicalCode)) continue;
      if (!entry.matchesDiagnostic(diag)) continue;
      if (entry.decl.target !== undefined) {
        const tf = entry.decl.target;
        const matchesTarget =
          diag.message.includes(tf)
          || diag.code.includes(tf)
          || normalizeFilePath(diag.file).includes(tf);
        if (!matchesTarget) continue;
      }
      matchedEntryIndices.add(i);
      suppressed = true;
    }
    if (!suppressed) {
      remainingDiagnostics.push(diag);
    }
  }

  if (input.emitStaleWarnings !== false) {
    for (let i = 0; i < validEntries.length; i += 1) {
      if (matchedEntryIndices.has(i)) continue;
      const entry = validEntries[i]!;
      const targetDesc = entry.decl.target !== undefined ? ` (target: "${entry.decl.target}")` : "";
      emittedIssues.push({
        severity: input.strict ? "error" : "warn",
        code: "invalid-or-stale-diagnostic-suppression",
        ...(meta ? { errorCode: meta.code, docsUrl: meta.docsUrl } : {}),
        file: entry.decl.file ?? entry.targetFile,
        ...(entry.decl.line !== undefined ? { line: entry.decl.line } : {}),
        message: `${entry.ownerLabel} declares suppressDiagnostics for "${entry.decl.code}"${targetDesc}, but no matching diagnostic was emitted in its scope.`,
        suggestion: `Remove the stale "${entry.decl.code}"${targetDesc} entry from suppressDiagnostics now that the underlying issue is resolved.`,
        fix: {
          type: "remove_diagnostic_suppression",
          targetFile: entry.decl.file ?? entry.targetFile,
          ownerKind: entry.ownerKind,
          ...(entry.ownerClass ? { ownerClass: entry.ownerClass } : {}),
          ...(entry.ownerName ? { ownerName: entry.ownerName } : {}),
          ...(entry.routeHandler ? { routeHandler: entry.routeHandler } : {}),
          code: entry.decl.code,
          ...(entry.decl.target !== undefined ? { target: entry.decl.target } : {}),
        },
      });
    }
  }

  return [...remainingDiagnostics, ...emittedIssues];
}

interface SuppressionRatchetScopeState {
  hasUnfiltered: boolean;
  readonly targets: Set<string>;
}

interface CollectedRatchetSuppression {
  readonly scopeCodeKey: string;
  readonly code: string;
  readonly target?: string;
  readonly owner: string;
  readonly file: string;
  readonly line?: number;
}

function collectGraphSuppressionsForRatchet(graph: ApplicationGraph): CollectedRatchetSuppression[] {
  const out: CollectedRatchetSuppression[] = [];
  const norm = (c: string): string => normalizeDeclaredDiagnosticCode(c);
  const pushList = (
    scopePrefix: string,
    owner: string,
    fallbackFile: string,
    list: readonly DiagnosticSuppressionNode[] | undefined,
  ): void => {
    for (const s of list ?? []) {
      const code = norm(s.code);
      out.push({
        scopeCodeKey: `${scopePrefix}::${code}`,
        code,
        ...(s.target !== undefined ? { target: s.target } : {}),
        owner,
        file: s.file ?? fallbackFile,
        ...(s.line !== undefined ? { line: s.line } : {}),
      });
    }
  };
  for (const m of graph.modules) {
    pushList(`module:${m.name}`, `module ${m.name}`, m.file, m.suppressDiagnostics);
    for (const c of m.controllers) {
      pushList(`controller:${m.name}.${c.className}`, `controller ${c.className}`, c.file, c.suppressDiagnostics);
      for (const r of c.routes) {
        const op = `${r.method} ${joinRoutePaths(c.path, r.path)}`;
        pushList(`route:${m.name}.${c.className}.${r.handler}`, `route ${op}`, c.file, r.suppressDiagnostics);
      }
    }
    for (const cmd of m.commands) {
      pushList(`command:${m.name}.${cmd.name}`, `command ${cmd.name}`, cmd.file ?? m.file, cmd.suppressDiagnostics);
    }
    for (const job of m.jobs ?? []) {
      pushList(`job:${m.name}.${job.name}`, `job ${job.name}`, job.file ?? m.file, job.suppressDiagnostics);
    }
  }
  return out;
}

/**
 * Enforces `SC4233` (`ratchet-escape-hatch-added`) on `suppressDiagnostics`:
 * - Rejects newly added `(scope, code)` suppressions absent from baseline.
 * - Rejects widening a targeted suppression (`{ code, target: "axios" }` -> `{ code }` without `target`).
 * - Rejects adding a new `target` filter not present in baseline (while allowing narrowing unfiltered -> targeted).
 */
export function checkDiagnosticSuppressionRatchet(
  baseGraph: ApplicationGraph,
  currentGraph: ApplicationGraph,
): Diagnostic[] {
  const baseByScopeCode = new Map<string, SuppressionRatchetScopeState>();
  for (const item of collectGraphSuppressionsForRatchet(baseGraph)) {
    let state = baseByScopeCode.get(item.scopeCodeKey);
    if (!state) {
      state = { hasUnfiltered: false, targets: new Set<string>() };
      baseByScopeCode.set(item.scopeCodeKey, state);
    }
    if (item.target === undefined) state.hasUnfiltered = true;
    else state.targets.add(item.target);
  }

  const diagnostics: Diagnostic[] = [];
  const reported = new Set<string>();
  for (const entry of collectGraphSuppressionsForRatchet(currentGraph)) {
    const dedupKey = `${entry.scopeCodeKey}::${entry.target ?? "*"}`;
    if (reported.has(dedupKey)) continue;
    const baseState = baseByScopeCode.get(entry.scopeCodeKey);
    if (!baseState) {
      reported.add(dedupKey);
      diagnostics.push({
        severity: "error",
        code: "ratchet-escape-hatch-added",
        errorCode: "SC4233",
        file: entry.file,
        ...(entry.line !== undefined ? { line: entry.line } : {}),
        message: `Governance ratchet rejected newly added suppressDiagnostics (${entry.code}${entry.target ? `, target: "${entry.target}"` : ""}) on ${entry.owner}.`,
        suggestion: "Resolve the underlying diagnostic instead of adding new suppressDiagnostics escape hatches against baseline.",
      });
      continue;
    }
    if (baseState.hasUnfiltered) continue;
    if (entry.target === undefined) {
      reported.add(dedupKey);
      diagnostics.push({
        severity: "error",
        code: "ratchet-escape-hatch-added",
        errorCode: "SC4233",
        file: entry.file,
        ...(entry.line !== undefined ? { line: entry.line } : {}),
        message: `Governance ratchet rejected widening targeted suppressDiagnostics (${entry.code}) on ${entry.owner} into an unfiltered suppression.`,
        suggestion: `Keep the baseline target filter (${[...baseState.targets].map((t) => JSON.stringify(t)).join(", ")}) or resolve the underlying diagnostic.`,
      });
    } else if (!baseState.targets.has(entry.target)) {
      reported.add(dedupKey);
      diagnostics.push({
        severity: "error",
        code: "ratchet-escape-hatch-added",
        errorCode: "SC4233",
        file: entry.file,
        ...(entry.line !== undefined ? { line: entry.line } : {}),
        message: `Governance ratchet rejected newly added suppressDiagnostics target "${entry.target}" for ${entry.code} on ${entry.owner}.`,
        suggestion: "Resolve the underlying diagnostic instead of expanding suppressDiagnostics targets against baseline.",
      });
    }
  }
  return diagnostics;
}
