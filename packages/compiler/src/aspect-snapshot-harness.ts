/**
 * Declarative `.aspect-test.ts` Single-File / Virtual-Multi-File & Directory Snapshot Test Harness
 * (`Metalama.Testing.AspectTesting` `2026.1` LTS / `2027.0` + Roslyn `AnalyzerTest` `.fixed` parity).
 *
 * Supported inline directives inside `*.aspect-test.ts`:
 * - `// @supacloud-test-config: { ...JSON SupaCloudConfig... }` or `/* @supacloud-test-config { ... } *\/`
 * - `// @supacloud-test-target: <module-or-operation-filter>` (Metalama `// <target>` scope equivalent)
 * - `// @expect-no-diagnostics`
 * - `// @file: <relative/path.ts>` (virtual multi-file fixture splitter)
 * - `// @expect-diagnostic SCxxxx` or `// @expect-diagnostic SCxxxx: "expected message substring"`
 *   (either on the line(s) immediately preceding the offending statement or trailing on the same line)
 */
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { renderAspectHtmlReport } from "./aspect-html-report";
import {
  runAspectTestScenario,
  type AspectTestScenarioResult,
} from "./aspect-testing";
import type { SupaCloudConfig } from "./config";
import { applyDiagnosticFix } from "./fixes";
import { createDiagnosticRepairPlan } from "./repair-plan";
import type { Diagnostic } from "./types";

export interface ExpectedInlineDiagnostic {
  readonly file: string;
  /** 1-based target line in `file` where the diagnostic is expected. */
  readonly line: number;
  /** Expected error code (e.g. `"SC6024"`) or semantic diagnostic code (e.g. `"source-insecure-randomness"`). */
  readonly code: string;
  /** Optional case-sensitive substring expected inside `diagnostic.message`. */
  readonly messageIncludes?: string;
}

export interface ParsedDeclarativeAspectTest {
  readonly files: Readonly<Record<string, string>>;
  readonly primaryFile: string;
  readonly isMultiFile: boolean;
  readonly config?: SupaCloudConfig;
  readonly targetFilter?: string;
  readonly expectNoDiagnostics: boolean;
  readonly expectedDiagnostics: readonly ExpectedInlineDiagnostic[];
}

export interface DeclarativeAspectTestInput {
  /** Path to a `.aspect-test.ts` file on disk (mutually optional with `sourceText`). */
  readonly fixturePath?: string;
  /** Raw `.aspect-test.ts` content when running in-memory without a disk fixture file. */
  readonly sourceText?: string;
  /** Virtual primary file name when `sourceText` has no `// @file:` header (defaults to `"app.module.ts"`). */
  readonly defaultFileName?: string;
  /** Programmatic `SupaCloudConfig` merged atop inline `// @supacloud-test-config`. */
  readonly config?: SupaCloudConfig;
  /** Optional explicit `.aspect-test.snap` golden file path override. */
  readonly snapshotPath?: string;
  /** Optional explicit `.aspect-test.fixed.ts` golden file path override. */
  readonly fixedPath?: string;
  /** Optional static HTML5 woven pipeline & side-by-side diff output path (`Metalama.Extensions.HtmlWriter`). */
  readonly htmlReportPath?: string;
  /** Render an in-memory static HTML5 report onto `result.htmlReport` even when `htmlReportPath` is omitted. */
  readonly renderHtmlReport?: boolean;
  /** Write/update `.aspect-test.snap` and `.aspect-test.fixed.ts` golden files on disk (`false` by default). */
  readonly updateSnapshots?: boolean;
  /** Execute preview-ready `DiagnosticFix` repairs and capture `fixedFiles` (`true` by default). */
  readonly applyFixes?: boolean;
  /** Fail if any error diagnostic is emitted without a matching `// @expect-diagnostic` when expectations exist (`true` by default). */
  readonly strictUnexpectedErrors?: boolean;
}

export interface DeclarativeAspectTestResult {
  readonly passed: boolean;
  readonly fixturePath?: string;
  readonly parsed: ParsedDeclarativeAspectTest;
  readonly scenario: AspectTestScenarioResult;
  readonly matchedExpectations: readonly ExpectedInlineDiagnostic[];
  readonly unmatchedExpectations: readonly ExpectedInlineDiagnostic[];
  readonly unexpectedDiagnostics: readonly Diagnostic[];
  readonly appliedFixCount: number;
  readonly fixedFiles?: Readonly<Record<string, string>>;
  readonly renderedFixedBundle?: string;
  readonly snapshotPath?: string;
  readonly snapshotMatches: boolean;
  readonly snapshotUpdated: boolean;
  readonly expectedSnapshot?: string;
  readonly fixedPath?: string;
  readonly fixedMatches: boolean;
  readonly fixedUpdated: boolean;
  readonly expectedFixedBundle?: string;
  readonly htmlReportPath?: string;
  readonly htmlReport?: string;
  readonly failureReasons: readonly string[];
}

export interface AspectTestDirectoryInput {
  readonly dir: string;
  readonly config?: SupaCloudConfig;
  readonly updateSnapshots?: boolean;
  readonly applyFixes?: boolean;
  readonly filterPattern?: string;
}

export interface AspectTestDirectoryReport {
  readonly dir: string;
  readonly total: number;
  readonly passed: number;
  readonly failed: number;
  readonly results: readonly DeclarativeAspectTestResult[];
}

const SINGLE_LINE_CONFIG_RE = /^\s*\/\/\s*@supacloud-test-config\s*:\s*(.+)$/;
const BLOCK_CONFIG_RE = /\/\*\s*@supacloud-test-config\s*:?\s*([\s\S]*?)\*\//;
const TARGET_DIRECTIVE_RE = /^\s*\/\/\s*@supacloud-test-target\s*:\s*(.+)$/;
const NO_DIAGS_DIRECTIVE_RE = /^\s*\/\/\s*@expect-no-diagnostics\b/;
const FILE_SPLIT_RE = /^\s*\/\/\s*@file\s*:\s*(\S+)\s*$/;
const STANDALONE_EXPECT_DIAG_RE =
  /^\s*\/\/\s*@expect-diagnostic\s+([A-Za-z0-9_-]+)(?:\s*:\s*(?:"([^"]*)"|'([^']*)'|(.+?)))?\s*$/;
const TRAILING_EXPECT_DIAG_RE =
  /\S.*\/\/\s*@expect-diagnostic\s+([A-Za-z0-9_-]+)(?:\s*:\s*(?:"([^"]*)"|'([^']*)'|(.+?)))?\s*$/;

function normalizeRelTestFile(rawPath: string): string {
  return rawPath.trim().replaceAll("\\", "/").replace(/^\.\//, "").replace(/^\/+/, "");
}

function defaultVirtualFileNameFromPath(fixturePath?: string, fallback = "app.module.ts"): string {
  if (!fixturePath) return fallback;
  const base = basename(fixturePath);
  if (base.endsWith(".aspect-test.ts")) {
    const stem = base.slice(0, -".aspect-test.ts".length);
    return stem.includes(".") ? `${stem}.ts` : `${stem}.module.ts`;
  }
  return base.endsWith(".ts") ? base : fallback;
}

function extractInlineExpectationsFromVirtualFile(
  file: string,
  content: string,
): ExpectedInlineDiagnostic[] {
  const lines = content.split(/\r?\n/);
  const expectations: ExpectedInlineDiagnostic[] = [];
  let pending: Array<{ readonly code: string; readonly messageIncludes?: string }> = [];

  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineText = lines[idx]!;
    const lineNo = idx + 1;

    const standalone = STANDALONE_EXPECT_DIAG_RE.exec(lineText);
    if (standalone) {
      const code = standalone[1]!.trim();
      const rawMsg = (standalone[2] ?? standalone[3] ?? standalone[4])?.trim();
      pending.push({
        code,
        ...(rawMsg ? { messageIncludes: rawMsg } : {}),
      });
      continue;
    }

    if (pending.length > 0 && lineText.trim().length > 0) {
      for (const item of pending) {
        expectations.push({
          file,
          line: lineNo,
          code: item.code,
          ...(item.messageIncludes !== undefined ? { messageIncludes: item.messageIncludes } : {}),
        });
      }
      pending = [];
    }

    const trailing = TRAILING_EXPECT_DIAG_RE.exec(lineText);
    if (trailing) {
      const code = trailing[1]!.trim();
      const rawMsg = (trailing[2] ?? trailing[3] ?? trailing[4])?.trim();
      expectations.push({
        file,
        line: lineNo,
        code,
        ...(rawMsg ? { messageIncludes: rawMsg } : {}),
      });
    }
  }

  // Flush any trailing expectation at EOF onto the final line
  if (pending.length > 0) {
    const eofLine = Math.max(1, lines.length);
    for (const item of pending) {
      expectations.push({
        file,
        line: eofLine,
        code: item.code,
        ...(item.messageIncludes !== undefined ? { messageIncludes: item.messageIncludes } : {}),
      });
    }
  }

  return expectations;
}

/**
 * Parses a declarative `.aspect-test.ts` source string into virtual workspace files,
 * inline `SupaCloudConfig`, target filter, and line-anchored `// @expect-diagnostic` assertions.
 */
export function parseDeclarativeAspectTestFile(
  sourceText: string,
  defaultFileName = "app.module.ts",
): ParsedDeclarativeAspectTest {
  let parsedConfig: SupaCloudConfig | undefined;
  let targetFilter: string | undefined;
  let expectNoDiagnostics = false;

  const blockMatch = BLOCK_CONFIG_RE.exec(sourceText);
  if (blockMatch?.[1]) {
    parsedConfig = JSON.parse(blockMatch[1].trim()) as SupaCloudConfig;
  }

  const rawLines = sourceText.split(/\r?\n/);
  const hasFileSplits = rawLines.some((line) => FILE_SPLIT_RE.test(line));
  const filesMap = new Map<string, string[]>();
  const primaryDefault = normalizeRelTestFile(defaultFileName) || "app.module.ts";
  let currentFile: string | undefined = hasFileSplits ? undefined : primaryDefault;

  for (const line of rawLines) {
    const singleCfg = SINGLE_LINE_CONFIG_RE.exec(line);
    if (singleCfg?.[1]) {
      parsedConfig = JSON.parse(singleCfg[1].trim()) as SupaCloudConfig;
      if (currentFile) {
        const bucket = filesMap.get(currentFile) ?? [];
        bucket.push(line);
        filesMap.set(currentFile, bucket);
      }
      continue;
    }

    const targetMatch = TARGET_DIRECTIVE_RE.exec(line);
    if (targetMatch?.[1]) {
      targetFilter = targetMatch[1].trim();
      if (currentFile) {
        const bucket = filesMap.get(currentFile) ?? [];
        bucket.push(line);
        filesMap.set(currentFile, bucket);
      }
      continue;
    }

    if (NO_DIAGS_DIRECTIVE_RE.test(line)) {
      expectNoDiagnostics = true;
    }

    const splitMatch = FILE_SPLIT_RE.exec(line);
    if (splitMatch?.[1]) {
      currentFile = normalizeRelTestFile(splitMatch[1]);
      if (!filesMap.has(currentFile)) {
        filesMap.set(currentFile, []);
      }
      continue;
    }

    if (currentFile) {
      const bucket = filesMap.get(currentFile) ?? [];
      bucket.push(line);
      filesMap.set(currentFile, bucket);
    }
  }

  if (filesMap.size === 0) {
    filesMap.set(primaryDefault, rawLines);
  }

  const filesObj: Record<string, string> = {};
  const expectedDiagnostics: ExpectedInlineDiagnostic[] = [];
  for (const [relFile, fileLines] of filesMap.entries()) {
    const content = fileLines.join("\n");
    filesObj[relFile] = content;
    expectedDiagnostics.push(...extractInlineExpectationsFromVirtualFile(relFile, content));
  }

  const fileKeys = Object.keys(filesObj);
  return {
    files: filesObj,
    primaryFile: fileKeys[0] ?? primaryDefault,
    isMultiFile: hasFileSplits && fileKeys.length > 1,
    ...(parsedConfig ? { config: parsedConfig } : {}),
    ...(targetFilter ? { targetFilter } : {}),
    expectNoDiagnostics,
    expectedDiagnostics,
  };
}

function diagnosticMatchesFile(diagFile: string | undefined, expectedFile: string): boolean {
  if (!diagFile) return false;
  const normDiag = normalizeRelTestFile(diagFile);
  const normExp = normalizeRelTestFile(expectedFile);
  if (normDiag === normExp) return true;
  const stripSrc = (p: string): string => (p.startsWith("src/") ? p.slice(4) : p);
  return stripSrc(normDiag) === stripSrc(normExp) || normDiag.endsWith(`/${normExp}`);
}

function diagnosticMatchesCode(diag: Diagnostic, expectedCode: string): boolean {
  const normExpected = expectedCode.trim().toUpperCase();
  if (diag.errorCode && diag.errorCode.toUpperCase() === normExpected) return true;
  return diag.code.toLowerCase() === expectedCode.trim().toLowerCase();
}

function stripExpectDiagnosticAnnotations(code: string): string {
  return code
    .replace(/\r\n/g, "\n")
    .split("\n")
    .filter((line) => !STANDALONE_EXPECT_DIAG_RE.test(line))
    .map((line) => line.replace(/\s*\/\/\s*@expect-diagnostic\s+[A-Za-z0-9_-]+(?:\s*:.*)?$/, ""))
    .join("\n")
    .trimEnd();
}

function renderFixedFilesBundle(
  files: Readonly<Record<string, string>>,
  isMultiFile: boolean,
  primaryFile: string,
): string {
  if (!isMultiFile) {
    return `${stripExpectDiagnosticAnnotations(files[primaryFile] ?? "")}\n`;
  }
  const chunks: string[] = [];
  for (const [relPath, content] of Object.entries(files)) {
    chunks.push(`// @file: ${relPath}\n${stripExpectDiagnosticAnnotations(content)}`);
  }
  return `${chunks.join("\n\n")}\n`;
}

async function applyPreviewableFixesInIsolatedWorkspace(
  files: Readonly<Record<string, string>>,
  diagnostics: readonly Diagnostic[],
): Promise<{ readonly appliedCount: number; readonly fixedFiles: Readonly<Record<string, string>> }> {
  const repairs = createDiagnosticRepairPlan(diagnostics).filter((item) => item.readiness === "preview");
  if (repairs.length === 0) {
    return { appliedCount: 0, fixedFiles: files };
  }

  const fileEntries = Object.entries(files);
  const hasSrcPrefix = fileEntries.some(([rel]) => normalizeRelTestFile(rel).startsWith("src/"));
  const rootSubdir = hasSrcPrefix ? "src" : ".";

  const tempDir = await mkdtemp(join(tmpdir(), "supacloud-aspect-fix-"));
  try {
    for (const [relPath, content] of fileEntries) {
      const abs = join(tempDir, normalizeRelTestFile(relPath));
      await mkdir(dirname(abs), { recursive: true });
      await writeFile(abs, content, "utf8");
    }

    const fixRootDir = rootSubdir === "src" ? join(tempDir, "src") : tempDir;
    // Apply fixes bottom-up by line number per targetFile so multi-fix files don't shift earlier line offsets
    const sortedRepairs = [...repairs].sort(
      (a, b) =>
        a.targetFile.localeCompare(b.targetFile)
        || (b.line ?? 0) - (a.line ?? 0),
    );

    let appliedCount = 0;
    const seenFixSignatures = new Set<string>();
    for (const repair of sortedRepairs) {
      const sig = JSON.stringify(repair.fix);
      if (seenFixSignatures.has(sig)) continue;
      seenFixSignatures.add(sig);
      try {
        const res = await applyDiagnosticFix(repair.fix, {
          rootDir: fixRootDir,
          dryRun: false,
        });
        if (res.changed) appliedCount += 1;
      } catch {
        // Skip overlapping repairs when an earlier fix on the same line superseded it.
      }
    }

    const fixedFiles: Record<string, string> = {};
    for (const [relPath] of fileEntries) {
      const cleanRel = normalizeRelTestFile(relPath);
      const abs = join(tempDir, cleanRel);
      fixedFiles[relPath] = await readFile(abs, "utf8");
    }
    return { appliedCount, fixedFiles };
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

function defaultGoldenPathsForFixture(fixturePath: string): {
  readonly snapshotPath: string;
  readonly fixedPath: string;
} {
  if (fixturePath.endsWith(".aspect-test.ts")) {
    const base = fixturePath.slice(0, -".aspect-test.ts".length);
    return {
      snapshotPath: `${base}.aspect-test.snap`,
      fixedPath: `${base}.aspect-test.fixed.ts`,
    };
  }
  return {
    snapshotPath: `${fixturePath}.snap`,
    fixedPath: `${fixturePath}.fixed.ts`,
  };
}

/**
 * Runs a single declarative `.aspect-test.ts` fixture end-to-end:
 * compiles static aspects/fabrics/governance, verifies inline `// @expect-diagnostic` assertions,
 * executes previewable QuickFixes, and checks/updates `.aspect-test.snap` and `.aspect-test.fixed.ts`.
 */
export async function runDeclarativeAspectTest(
  input: DeclarativeAspectTestInput,
): Promise<DeclarativeAspectTestResult> {
  if (!input.fixturePath && input.sourceText === undefined) {
    throw new Error("runDeclarativeAspectTest requires either fixturePath or sourceText");
  }
  const absFixturePath = input.fixturePath ? resolve(input.fixturePath) : undefined;
  const rawSource = input.sourceText ?? (await readFile(absFixturePath!, "utf8"));
  const fallbackName = input.defaultFileName ?? defaultVirtualFileNameFromPath(absFixturePath);
  const parsed = parseDeclarativeAspectTestFile(rawSource, fallbackName);

  const mergedConfig: SupaCloudConfig = {
    ...(parsed.config ?? {}),
    ...(input.config ?? {}),
  };

  const scenario = await runAspectTestScenario({
    files: parsed.files,
    config: mergedConfig,
    ...(parsed.targetFilter !== undefined ? { targetFilter: parsed.targetFilter } : {}),
  });

  const failureReasons: string[] = [];
  const matchedExpectations: ExpectedInlineDiagnostic[] = [];
  const unmatchedExpectations: ExpectedInlineDiagnostic[] = [];
  const matchedDiagnosticIndices = new Set<number>();

  for (const exp of parsed.expectedDiagnostics) {
    const hitIdx = scenario.diagnostics.findIndex((diag, idx) => {
      if (matchedDiagnosticIndices.has(idx)) return false;
      if (!diagnosticMatchesCode(diag, exp.code)) return false;
      if (!diagnosticMatchesFile(diag.file, exp.file)) return false;
      if (diag.line !== undefined && diag.line !== exp.line) return false;
      if (exp.messageIncludes && !diag.message.includes(exp.messageIncludes)) return false;
      return true;
    });
    if (hitIdx !== -1) {
      matchedDiagnosticIndices.add(hitIdx);
      matchedExpectations.push(exp);
    } else {
      unmatchedExpectations.push(exp);
      failureReasons.push(
        `Missing expected diagnostic ${exp.code} at ${exp.file}:${String(exp.line)}${exp.messageIncludes ? ` containing "${exp.messageIncludes}"` : ""}.`,
      );
    }
  }

  const unexpectedDiagnostics: Diagnostic[] = [];
  if (parsed.expectNoDiagnostics) {
    for (const diag of scenario.diagnostics) {
      unexpectedDiagnostics.push(diag);
      failureReasons.push(
        `Unexpected diagnostic [${diag.errorCode ?? diag.code}] at ${diag.file ?? "<project>"}:${String(diag.line ?? 0)}: ${diag.message}`,
      );
    }
  } else if (input.strictUnexpectedErrors !== false && parsed.expectedDiagnostics.length > 0) {
    scenario.diagnostics.forEach((diag, idx) => {
      if (diag.severity === "error" && !matchedDiagnosticIndices.has(idx)) {
        unexpectedDiagnostics.push(diag);
        failureReasons.push(
          `Unasserted error diagnostic [${diag.errorCode ?? diag.code}] at ${diag.file ?? "<project>"}:${String(diag.line ?? 0)}: ${diag.message}`,
        );
      }
    });
  }

  let appliedFixCount = 0;
  let fixedFiles: Readonly<Record<string, string>> | undefined;
  let renderedFixedBundle: string | undefined;
  if (input.applyFixes !== false) {
    const fixRun = await applyPreviewableFixesInIsolatedWorkspace(parsed.files, scenario.diagnostics);
    appliedFixCount = fixRun.appliedCount;
    if (fixRun.appliedCount > 0) {
      fixedFiles = fixRun.fixedFiles;
      renderedFixedBundle = renderFixedFilesBundle(fixRun.fixedFiles, parsed.isMultiFile, parsed.primaryFile);
    }
  }

  const defaults = absFixturePath ? defaultGoldenPathsForFixture(absFixturePath) : undefined;
  const snapshotPath = input.snapshotPath
    ? resolve(input.snapshotPath)
    : defaults?.snapshotPath;
  const fixedPath = input.fixedPath
    ? resolve(input.fixedPath)
    : defaults?.fixedPath;

  const actualSnapshotText = `${scenario.snapshot.replace(/\r\n/g, "\n").trimEnd()}\n`;
  let snapshotMatches = true;
  let snapshotUpdated = false;
  let expectedSnapshot: string | undefined;

  if (snapshotPath) {
    if (input.updateSnapshots === true) {
      await mkdir(dirname(snapshotPath), { recursive: true });
      await writeFile(snapshotPath, actualSnapshotText, "utf8");
      snapshotUpdated = true;
      expectedSnapshot = actualSnapshotText;
    } else if (existsSync(snapshotPath)) {
      expectedSnapshot = `${(await readFile(snapshotPath, "utf8")).replace(/\r\n/g, "\n").trimEnd()}\n`;
      if (expectedSnapshot !== actualSnapshotText) {
        snapshotMatches = false;
        failureReasons.push(`Golden snapshot mismatch against ${snapshotPath}.`);
      }
    }
  }

  let fixedMatches = true;
  let fixedUpdated = false;
  let expectedFixedBundle: string | undefined;
  if (fixedPath && renderedFixedBundle !== undefined) {
    if (input.updateSnapshots === true) {
      await mkdir(dirname(fixedPath), { recursive: true });
      await writeFile(fixedPath, renderedFixedBundle, "utf8");
      fixedUpdated = true;
      expectedFixedBundle = renderedFixedBundle;
    } else if (existsSync(fixedPath)) {
      expectedFixedBundle = `${(await readFile(fixedPath, "utf8")).replace(/\r\n/g, "\n").trimEnd()}\n`;
      if (expectedFixedBundle !== renderedFixedBundle) {
        fixedMatches = false;
        failureReasons.push(`Golden QuickFix output mismatch against ${fixedPath}.`);
      }
    }
  }

  let htmlReport: string | undefined;
  const resolvedHtmlPath = input.htmlReportPath ? resolve(input.htmlReportPath) : undefined;
  if (resolvedHtmlPath || input.renderHtmlReport === true) {
    htmlReport = renderAspectHtmlReport(scenario.graph, {
      ...(parsed.targetFilter !== undefined ? { target: parsed.targetFilter } : {}),
      ...(mergedConfig.contracts ? { contracts: mergedConfig.contracts } : {}),
    });
    if (resolvedHtmlPath) {
      await mkdir(dirname(resolvedHtmlPath), { recursive: true });
      await writeFile(resolvedHtmlPath, htmlReport, "utf8");
    }
  }

  return {
    passed: failureReasons.length === 0,
    ...(absFixturePath ? { fixturePath: absFixturePath } : {}),
    parsed,
    scenario,
    matchedExpectations,
    unmatchedExpectations,
    unexpectedDiagnostics,
    appliedFixCount,
    ...(fixedFiles ? { fixedFiles } : {}),
    ...(renderedFixedBundle !== undefined ? { renderedFixedBundle } : {}),
    ...(snapshotPath ? { snapshotPath } : {}),
    snapshotMatches,
    snapshotUpdated,
    ...(expectedSnapshot !== undefined ? { expectedSnapshot } : {}),
    ...(fixedPath ? { fixedPath } : {}),
    fixedMatches,
    fixedUpdated,
    ...(expectedFixedBundle !== undefined ? { expectedFixedBundle } : {}),
    ...(resolvedHtmlPath ? { htmlReportPath: resolvedHtmlPath } : {}),
    ...(htmlReport !== undefined ? { htmlReport } : {}),
    failureReasons,
  };
}

/**
 * Recursively discovers and executes all `*.aspect-test.ts` fixtures in a directory
 * (`Metalama.Testing.AspectTesting` test-suite runner equivalent).
 */
export async function runAspectTestDirectory(
  input: AspectTestDirectoryInput,
): Promise<AspectTestDirectoryReport> {
  const root = resolve(input.dir);
  const discovered: string[] = [];
  const skipDirs = new Set(["node_modules", ".git", "dist", "generated"]);
  const filterRe = input.filterPattern ? new RegExp(input.filterPattern) : undefined;

  const walk = async (cur: string): Promise<void> => {
    const entries = await readdir(cur, { withFileTypes: true });
    for (const entry of entries) {
      const full = join(cur, entry.name);
      if (entry.isDirectory()) {
        if (!skipDirs.has(entry.name)) await walk(full);
        continue;
      }
      if (!entry.isFile()) continue;
      if (!entry.name.endsWith(".aspect-test.ts") || entry.name.endsWith(".aspect-test.fixed.ts")) {
        continue;
      }
      const rel = relative(root, full).replaceAll("\\", "/");
      if (filterRe && !filterRe.test(rel)) continue;
      discovered.push(full);
    }
  };

  if (existsSync(root)) {
    await walk(root);
  }
  discovered.sort((a, b) => a.localeCompare(b));

  const results: DeclarativeAspectTestResult[] = [];
  for (const fixturePath of discovered) {
    results.push(
      await runDeclarativeAspectTest({
        fixturePath,
        ...(input.config ? { config: input.config } : {}),
        ...(input.updateSnapshots !== undefined ? { updateSnapshots: input.updateSnapshots } : {}),
        ...(input.applyFixes !== undefined ? { applyFixes: input.applyFixes } : {}),
      }),
    );
  }

  const passed = results.filter((r) => r.passed).length;
  return {
    dir: root,
    total: results.length,
    passed,
    failed: results.length - passed,
    results,
  };
}
