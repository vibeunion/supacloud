import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import {
    applyDiagnosticFix,
    compileOptionsFromConfig,
    compileProject,
    createDiagnosticRepairPlan,
    loadSupacloudConfig,
    resolveSupacloudConfig,
    runGitGovernanceRatchet,
} from "@supacloud/compiler";
import { computeZModelSchemaDiff } from "./app-schema-diff";
import {
    analyzeVibecodingProject,
    applyVibecodingFix,
    type VibecodingDiagnostic,
} from "./vibecoding-diagnostics";

export interface AppHealOptions {
    readonly root: string;
    readonly write?: boolean;
    readonly maxRounds?: number;
    readonly applyCompile?: boolean;
    readonly applySchemaDiff?: boolean;
    readonly target?: string;
    readonly liteUrl?: string;
    readonly verifyTests?: boolean;
    readonly fetchFn?: typeof fetch;
    readonly runTestCommand?: (input: {
        readonly cwd: string;
        readonly files: readonly string[];
    }) => Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }>;
}

export interface AppHealAppliedFix {
    readonly code: string;
    readonly source: "vibecoding" | "compiler" | "schema-diff" | "runtime-rls";
    readonly type: string;
    readonly file: string;
    readonly changed: boolean;
}

export interface AppHealRuntimeSignals {
    readonly reachable: boolean;
    readonly previewErrorCount: number;
    readonly failedTraceCount: number;
    readonly rlsDiagnosticCount: number;
    readonly missingRlsTables: readonly string[];
    readonly hints: readonly string[];
}

export interface AppHealTestVerification {
    readonly executed: boolean;
    readonly ok: boolean;
    readonly exitCode: number;
    readonly files: readonly string[];
    readonly outputExcerpt: string;
}

export interface AppHealRound {
    readonly round: number;
    readonly errorCountBefore: number;
    readonly warningCountBefore: number;
    readonly plannedRepairs: number;
    readonly appliedFixes: readonly AppHealAppliedFix[];
    readonly compileExecuted: boolean;
    readonly schemaDiffApplied: boolean;
    readonly schemaDiffFile?: string;
    readonly manualInterventionRequired: readonly string[];
}

export interface AppHealReport {
    readonly version: 1;
    readonly ok: boolean;
    readonly converged: boolean;
    readonly write: boolean;
    readonly roundsExecuted: number;
    readonly maxRounds: number;
    readonly remainingErrorCount: number;
    readonly remainingWarningCount: number;
    readonly remainingDiagnostics: readonly {
        readonly source: "vibecoding" | "compiler";
        readonly severity: "error" | "warning" | "info";
        readonly code: string;
        readonly message: string;
        readonly file?: string;
    }[];
    readonly manualInterventionRequired: readonly string[];
    readonly rounds: readonly AppHealRound[];
    readonly runtimeSignals?: AppHealRuntimeSignals;
    readonly testVerification?: AppHealTestVerification;
}

interface CollectStateResult {
    readonly errorCount: number;
    readonly warningCount: number;
    readonly diagnostics: readonly AppHealReport["remainingDiagnostics"][number][];
    readonly vibecodingRepairs: readonly {
        readonly code: string;
        readonly targetFile: string;
        readonly fix: Parameters<typeof applyVibecodingFix>[0];
    }[];
    readonly compilerRepairs: readonly {
        readonly code: string;
        readonly targetFile: string;
        readonly fix: Parameters<typeof applyDiagnosticFix>[0];
    }[];
    readonly manualMessages: readonly string[];
}

function normalizeMaxRounds(raw: number | undefined): number {
    if (raw === undefined) return 3;
    const truncated = Math.trunc(raw);
    if (!Number.isFinite(truncated)) return 3;
    return Math.min(5, Math.max(1, truncated));
}

async function compileIfConfigured(
    root: string,
): Promise<{ readonly result: Awaited<ReturnType<typeof compileProject>>; readonly sourceDir: string } | null> {
    if (!existsSync(resolve(root, "supacloud.config.ts"))) {
        return null;
    }
    const loadedConfig = await loadSupacloudConfig(root);
    const defaults = resolveSupacloudConfig(loadedConfig, root);
    const compileOptions = compileOptionsFromConfig({
        ...loadedConfig,
        outDir: defaults.outDir,
    }, root);
    const result = await compileProject({ ...compileOptions, writeOnError: false });
    return { result, sourceDir: compileOptions.rootDir };
}

function normalizeFixTargetFile(root: string, sourceDir: string | undefined, targetFile: string): string {
    if (existsSync(resolve(root, targetFile))) {
        return targetFile;
    }
    if (sourceDir) {
        const fromSource = resolve(sourceDir, targetFile);
        if (existsSync(fromSource)) {
            return relative(root, fromSource).replaceAll("\\", "/");
        }
    }
    return targetFile;
}

function normalizeFixPayload(
    root: string,
    sourceDir: string | undefined,
    fix: Parameters<typeof applyDiagnosticFix>[0],
): Parameters<typeof applyDiagnosticFix>[0] {
    const normalizedTarget = normalizeFixTargetFile(root, sourceDir, fix.targetFile);
    return normalizedTarget === fix.targetFile
        ? fix
        : { ...fix, targetFile: normalizedTarget };
}

function diagnosticMatchesTarget(filePath: string | undefined, target: string | undefined): boolean {
    if (!target?.trim()) return true;
    if (!filePath) return true;
    const normalizedTarget = target.trim().toLowerCase();
    return filePath.toLowerCase().includes(normalizedTarget);
}

async function collectProjectState(
    root: string,
    target: string | undefined,
): Promise<CollectStateResult> {
    const vibecoding = await analyzeVibecodingProject(root);
    const filteredVibeDiagnostics = vibecoding.diagnostics.filter((d) =>
        diagnosticMatchesTarget(d.file, target),
    );
    const filteredVibeRepairs = vibecoding.repairs.filter((r) =>
        diagnosticMatchesTarget(r.targetFile, target),
    );

    const compileState = await compileIfConfigured(root);
    const ratchet = await runGitGovernanceRatchet(root);
    const rawCompilerDiagnostics = [
        ...(compileState?.result.diagnostics ?? []),
        ...ratchet.diagnostics,
    ];
    const compilerDiagnostics = rawCompilerDiagnostics
        .filter((d) => diagnosticMatchesTarget(d.file, target))
        .map((d) => ({
            ...d,
            ...(d.fix ? { fix: normalizeFixPayload(root, compileState?.sourceDir, d.fix) } : {}),
        }));
    const compilerPlan = createDiagnosticRepairPlan(compilerDiagnostics);
    const compilerRepairs = compilerPlan
        .filter((item): item is typeof item & { fix: NonNullable<typeof item.fix> } =>
            item.readiness === "preview" && item.fix !== undefined,
        )
        .map((item) => ({
            code: item.code,
            targetFile: item.targetFile,
            fix: item.fix,
        }));

    const manualMessages = compilerPlan
        .filter((item) => item.readiness !== "preview")
        .map((item) => `${item.code} (${item.readiness}): ${item.reason}`);

    const diagnostics: AppHealReport["remainingDiagnostics"][number][] = [
        ...filteredVibeDiagnostics.map((d: VibecodingDiagnostic) => ({
            source: "vibecoding" as const,
            severity: d.severity,
            code: d.code,
            message: d.message,
            ...(d.file ? { file: d.file } : {}),
        })),
        ...compilerDiagnostics.map((d) => ({
            source: "compiler" as const,
            severity: d.severity === "warn" ? ("warning" as const) : d.severity,
            code: d.code,
            message: d.message,
            ...(d.file ? { file: d.file } : {}),
        })),
    ];

    const errorCount = diagnostics.filter((d) => d.severity === "error").length;
    const warningCount = diagnostics.filter((d) => d.severity === "warning").length;

    return {
        errorCount,
        warningCount,
        diagnostics,
        vibecodingRepairs: filteredVibeRepairs.map((r) => ({
            code: r.code,
            targetFile: r.targetFile,
            fix: r.fix,
        })),
        compilerRepairs,
        manualMessages,
    };
}

/**
 * Bounded self-heal orchestrator over preview-ready Vibecoding, compiler, optional
 * additive ZModel schema-diff repairs, runtime Lite telemetry/schema checks, and
 * post-heal test execution. Never auto-drops columns/tables or weakens RLS.
 */
async function probeLiteRuntimeSignals(
    liteUrl: string,
    fetchFn: typeof fetch,
): Promise<AppHealRuntimeSignals> {
    const base = liteUrl.trim().replace(/\/+$/, "");
    const hints: string[] = [];
    let reachable = false;
    let previewErrorCount = 0;
    let failedTraceCount = 0;
    let rlsDiagnosticCount = 0;
    let missingRlsTables: string[] = [];

    const fetchJson = async (path: string): Promise<Record<string, unknown> | null> => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 5_000);
        try {
            const resp = await fetchFn(`${base}${path}`, { method: "GET", signal: controller.signal });
            if (!resp.ok) return null;
            const parsed = (await resp.json()) as unknown;
            return parsed && typeof parsed === "object" && !Array.isArray(parsed)
                ? parsed as Record<string, unknown>
                : null;
        } catch {
            return null;
        } finally {
            clearTimeout(timer);
        }
    };

    const [errorsData, schemaData] = await Promise.all([
        fetchJson("/_supacloud/debug/errors?limit=20"),
        fetchJson("/_supacloud/debug/schema"),
    ]);

    if (errorsData) {
        reachable = true;
        const previewErrs = Array.isArray(errorsData["previewErrors"]) ? errorsData["previewErrors"] : [];
        const serverErrs = Array.isArray(errorsData["serverLogs"]) ? errorsData["serverLogs"] : [];
        const failedTraces = Array.isArray(errorsData["failedTraces"]) ? errorsData["failedTraces"] : [];
        const rlsDiags = Array.isArray(errorsData["rlsDiagnostics"]) ? errorsData["rlsDiagnostics"] : [];
        previewErrorCount = previewErrs.length + serverErrs.length;
        failedTraceCount = failedTraces.length;
        rlsDiagnosticCount = rlsDiags.length;
        if (previewErrs.length > 0) {
            hints.push(`Live runtime reported ${previewErrs.length} browser preview error(s); inspect previewErrors or preview_snapshot.`);
        }
        if (failedTraceCount > 0) {
            hints.push(`Live runtime reported ${failedTraceCount} failed HTTP trace(s); check route contracts or auth tokens.`);
        }
        if (rlsDiagnosticCount > 0) {
            hints.push(`Live runtime reported ${rlsDiagnosticCount} RLS denial/empty-read diagnostic(s); check @@allow policies or JWT claims.`);
        }
    }

    if (schemaData) {
        reachable = true;
        const missing = schemaData["missingRlsTables"];
        if (Array.isArray(missing)) {
            missingRlsTables = missing.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
        }
    }

    return {
        reachable,
        previewErrorCount,
        failedTraceCount,
        rlsDiagnosticCount,
        missingRlsTables,
        hints,
    };
}

function parseTableParts(rawTable: string): { readonly schema: string; readonly table: string } | null {
    const cleaned = rawTable.trim().replaceAll('"', "");
    if (!cleaned) return null;
    const dot = cleaned.indexOf(".");
    const schema = dot >= 0 ? cleaned.slice(0, dot) : "public";
    const table = dot >= 0 ? cleaned.slice(dot + 1) : cleaned;
    if (!/^[a-z_][a-z0-9_]*$/i.test(schema) || !/^[a-z_][a-z0-9_]*$/i.test(table)) {
        return null;
    }
    return { schema, table };
}

async function migrationAlreadyEnablesRls(migrationsDir: string, table: string): Promise<boolean> {
    if (!existsSync(migrationsDir)) return false;
    const entries = await readdir(migrationsDir).catch(() => [] as string[]);
    const pattern = new RegExp(`alter\\s+table\\s+[^;]*\\b${table.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b[^;]*enable\\s+row\\s+level\\s+security`, "i");
    for (const file of entries) {
        if (!file.endsWith(".sql")) continue;
        const content = await readFile(join(migrationsDir, file), "utf8").catch(() => "");
        if (pattern.test(content)) return true;
    }
    return false;
}

async function discoverFeatureTestFiles(root: string): Promise<string[]> {
    const out: string[] = [];
    for (const relBase of ["src/features", "web/src/features"]) {
        const baseDir = resolve(root, relBase);
        if (!existsSync(baseDir)) continue;
        const entries = await readdir(baseDir, { withFileTypes: true }).catch(() => []);
        for (const entry of entries) {
            if (!entry.isDirectory()) continue;
            const featureDir = join(baseDir, entry.name);
            const files = await readdir(featureDir).catch(() => [] as string[]);
            for (const file of files) {
                if (file.endsWith(".test.ts") || file.endsWith(".spec.ts")) {
                    out.push(relative(root, join(featureDir, file)).replaceAll("\\", "/"));
                }
            }
        }
    }
    return out.sort();
}

export async function runAppHeal(options: AppHealOptions): Promise<AppHealReport> {
    const root = resolve(options.root);
    const write = options.write === true;
    const maxRounds = normalizeMaxRounds(options.maxRounds);
    const applyCompile = options.applyCompile !== false;
    const applySchemaDiff = options.applySchemaDiff === true;
    const target = options.target?.trim() || undefined;
    const liteUrl = options.liteUrl?.trim() || undefined;
    const verifyTests = options.verifyTests === true;
    const fetchFn = options.fetchFn ?? fetch;

    const rounds: AppHealRound[] = [];
    const manualInterventionSet = new Set<string>();
    const runtimeSignals = liteUrl ? await probeLiteRuntimeSignals(liteUrl, fetchFn) : undefined;
    if (runtimeSignals) {
        for (const hint of runtimeSignals.hints) {
            manualInterventionSet.add(hint);
        }
    }

    for (let round = 1; round <= maxRounds; round += 1) {
        const state = await collectProjectState(root, target);
        for (const msg of state.manualMessages) {
            manualInterventionSet.add(msg);
        }

        const plannedRuntimeRls: Array<{ readonly file: string; readonly sql: string; readonly qualified: string }> = [];
        if (round === 1 && runtimeSignals && runtimeSignals.missingRlsTables.length > 0) {
            const migrationsDir = resolve(root, "supabase/migrations");
            for (const rawTable of runtimeSignals.missingRlsTables) {
                const parsed = parseTableParts(rawTable);
                if (!parsed) continue;
                if (await migrationAlreadyEnablesRls(migrationsDir, parsed.table)) continue;
                const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
                const relFile = `supabase/migrations/${stamp}_runtime_rls_${parsed.table}.sql`;
                const sql = [
                    `-- Runtime-detected missing RLS on "${parsed.schema}"."${parsed.table}" (fail-closed enable + force RLS)`,
                    `alter table "${parsed.schema}"."${parsed.table}" enable row level security;`,
                    `alter table "${parsed.schema}"."${parsed.table}" force row level security;`,
                    ``,
                ].join("\n");
                plannedRuntimeRls.push({
                    file: relFile,
                    sql,
                    qualified: `${parsed.schema}.${parsed.table}`,
                });
            }
        }

        const plannedRepairs = state.vibecodingRepairs.length + state.compilerRepairs.length + plannedRuntimeRls.length;
        const roundManual: string[] = [...state.manualMessages];
        const appliedFixes: AppHealAppliedFix[] = [];
        let schemaDiffApplied = false;
        let schemaDiffFile: string | undefined;
        let compileExecuted = false;

        if (!write) {
            for (const item of plannedRuntimeRls) {
                appliedFixes.push({
                    code: `RUNTIME_MISSING_RLS:${item.qualified}`,
                    source: "runtime-rls",
                    type: "enable_rls_migration",
                    file: item.file,
                    changed: true,
                });
            }
            for (const repair of state.vibecodingRepairs) {
                appliedFixes.push({
                    code: repair.code,
                    source: "vibecoding",
                    type: repair.fix.type,
                    file: repair.targetFile,
                    changed: true,
                });
            }
            for (const repair of state.compilerRepairs) {
                appliedFixes.push({
                    code: repair.code,
                    source: "compiler",
                    type: repair.fix.type,
                    file: repair.targetFile,
                    changed: true,
                });
            }
            rounds.push({
                round,
                errorCountBefore: state.errorCount + plannedRuntimeRls.length,
                warningCountBefore: state.warningCount,
                plannedRepairs,
                appliedFixes,
                compileExecuted: false,
                schemaDiffApplied: false,
                manualInterventionRequired: roundManual,
            });
            break;
        }

        let anyChanged = false;

        for (const item of plannedRuntimeRls) {
            const absTarget = resolve(root, item.file);
            await mkdir(resolve(root, "supabase/migrations"), { recursive: true });
            await writeFile(absTarget, item.sql, "utf8");
            anyChanged = true;
            appliedFixes.push({
                code: `RUNTIME_MISSING_RLS:${item.qualified}`,
                source: "runtime-rls",
                type: "enable_rls_migration",
                file: item.file,
                changed: true,
            });
        }

        if (applySchemaDiff && existsSync(resolve(root, "zenstack/schema.zmodel"))) {
            try {
                const diff = await computeZModelSchemaDiff({ root, write: true });
                if (diff.hasChanges && diff.writtenFile) {
                    schemaDiffApplied = true;
                    schemaDiffFile = diff.writtenFile;
                    anyChanged = true;
                    appliedFixes.push({
                        code: "SCHEMA_DIFF_FORWARD_MIGRATION",
                        source: "schema-diff",
                        type: "write_zmodel_schema_diff",
                        file: diff.writtenFile,
                        changed: true,
                    });
                }
            } catch (err) {
                const msg = `schema-diff failed: ${err instanceof Error ? err.message : String(err)}`;
                roundManual.push(msg);
                manualInterventionSet.add(msg);
            }
        }

        for (const repair of state.vibecodingRepairs) {
            try {
                const applied = await applyVibecodingFix(repair.fix, { rootDir: root, dryRun: false });
                if (applied.changed) anyChanged = true;
                appliedFixes.push({
                    code: repair.code,
                    source: "vibecoding",
                    type: repair.fix.type,
                    file: repair.targetFile,
                    changed: applied.changed,
                });
            } catch (err) {
                const msg = `${repair.code} (${repair.targetFile}): ${err instanceof Error ? err.message : String(err)}`;
                roundManual.push(msg);
                manualInterventionSet.add(msg);
            }
        }

        for (const repair of state.compilerRepairs) {
            try {
                const applied = await applyDiagnosticFix(repair.fix, { rootDir: root, dryRun: false });
                if (applied.changed) anyChanged = true;
                appliedFixes.push({
                    code: repair.code,
                    source: "compiler",
                    type: repair.fix.type,
                    file: repair.targetFile,
                    changed: applied.changed,
                });
            } catch (err) {
                const msg = `${repair.code} (${repair.targetFile}): ${err instanceof Error ? err.message : String(err)}`;
                roundManual.push(msg);
                manualInterventionSet.add(msg);
            }
        }

        if (applyCompile && existsSync(resolve(root, "supacloud.config.ts"))) {
            await compileIfConfigured(root);
            compileExecuted = true;
        }

        rounds.push({
            round,
            errorCountBefore: state.errorCount,
            warningCountBefore: state.warningCount,
            plannedRepairs,
            appliedFixes,
            compileExecuted,
            schemaDiffApplied,
            ...(schemaDiffFile ? { schemaDiffFile } : {}),
            manualInterventionRequired: roundManual,
        });

        if (!anyChanged) {
            break;
        }
        const postRound = await collectProjectState(root, target);
        if (
            postRound.errorCount === 0
            && postRound.compilerRepairs.length === 0
            && postRound.vibecodingRepairs.length === 0
        ) {
            break;
        }
    }

    const finalState = await collectProjectState(root, target);
    for (const msg of finalState.manualMessages) {
        manualInterventionSet.add(msg);
    }

    let testVerification: AppHealTestVerification | undefined;
    if (verifyTests) {
        const testFiles = await discoverFeatureTestFiles(root);
        if (!write || testFiles.length === 0) {
            testVerification = {
                executed: false,
                ok: true,
                exitCode: 0,
                files: testFiles,
                outputExcerpt: testFiles.length === 0
                    ? "No feature test files discovered under src/features or web/src/features."
                    : "Skipped test execution in preview mode (pass write=true to execute).",
            };
        } else {
            const runner = options.runTestCommand ?? (async ({ cwd, files }) => {
                const proc = Bun.spawnSync([process.execPath, "test", ...files], {
                    cwd,
                    stdout: "pipe",
                    stderr: "pipe",
                });
                return {
                    exitCode: proc.exitCode ?? 1,
                    stdout: proc.stdout.toString(),
                    stderr: proc.stderr.toString(),
                };
            });
            const testOut = await runner({ cwd: root, files: testFiles });
            const excerpt = `${testOut.stdout}\n${testOut.stderr}`.trim().slice(0, 1200);
            testVerification = {
                executed: true,
                ok: testOut.exitCode === 0,
                exitCode: testOut.exitCode,
                files: testFiles,
                outputExcerpt: excerpt,
            };
            if (testOut.exitCode !== 0) {
                manualInterventionSet.add(`Feature test suite failed (exit ${testOut.exitCode}); inspect testVerification.outputExcerpt.`);
            }
        }
    }

    let remainingRuntimeRlsCount = 0;
    if (runtimeSignals && runtimeSignals.missingRlsTables.length > 0) {
        const migrationsDir = resolve(root, "supabase/migrations");
        for (const rawTable of runtimeSignals.missingRlsTables) {
            const parsed = parseTableParts(rawTable);
            if (!parsed) continue;
            if (!(await migrationAlreadyEnablesRls(migrationsDir, parsed.table))) {
                remainingRuntimeRlsCount += 1;
            }
        }
    }

    const totalRemainingErrors = finalState.errorCount + remainingRuntimeRlsCount;
    const overallOk = totalRemainingErrors === 0 && (testVerification ? testVerification.ok : true);

    return {
        version: 1,
        ok: overallOk,
        converged: totalRemainingErrors === 0,
        write,
        roundsExecuted: rounds.length,
        maxRounds,
        remainingErrorCount: totalRemainingErrors,
        remainingWarningCount: finalState.warningCount,
        remainingDiagnostics: finalState.diagnostics,
        manualInterventionRequired: [...manualInterventionSet],
        rounds,
        ...(runtimeSignals ? { runtimeSignals } : {}),
        ...(testVerification ? { testVerification } : {}),
    };
}
