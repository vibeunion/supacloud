import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { Type } from "typebox";
import { formatDeploymentEvidence, parseDeploymentEvidence } from "@supacloud/delivery";
import {
    applyDiagnosticFix,
    assessGovernanceUpgrade,
    assessMigration,
    buildDeliveryProject,
    checkProject,
    compileProject,
    compileOptionsFromConfig,
    computeApplicationCodeMetrics,
    createContextPack,
    createExecutionContextPack,
    createDiagnosticRepairPlan,
    createInferencePlan,
    diffProjectContracts,
    formatInferencePlan,
    doctorProject,
    extractStaticSqlQueriesFromSource,
    formatContractDiffReport,
    formatDoctorCheck,
    formatAspectInspectionText,
    formatGovernancePrSummaryMarkdown,
    formatMigrationAssessment,
    formatAspectDiffText,
    generateMultiLangClient,
    inspectApplicationAspects,
    materializeProjectAspects,
    renderAspectDiffPreview,
    loadSupacloudConfig,
    migrateProject,
    parseDataCatalogDocument,
    formatDeliveryPlan,
    planDeliveryProject,
    readOpenApiJson,
    resolveSupacloudConfig,
    readExecutionMetadata,
    runGitGovernanceRatchet,
    createProjectSemanticSnapshot,
    createSemanticLens,
    watchProject,
    type AsyncApiDocument,
    type DataCatalogDocument,
    type Diagnostic,
    type GovernanceProfileName,
    type ModuleNode,
    type MultiLangTarget,
    type RlsPolicySnapshot,
    type SqlPrepareCacheDocument,
    type SqlPrepareExecutor,
    verifySqlQueriesAgainstPostgres,
} from "@supacloud/compiler";
import { optional, stringEnum, validateToolArguments, withDescription } from "../schema";
import type { ToolSchema } from "../schema";
import { registerTool, type ToolServer } from "../tool-server";
import { resolveLocalDatabaseUrl } from "../local-vars";
import { buildToolDefinitions, type AppManifest } from "./app-tool-export";
import { checkAppDatabaseSources } from "./app-database-check";
import { APPLICATION_TOOL_SCHEMA } from "./application-tools";
import { computeZModelSchemaDiff } from "./app-schema-diff";
import { adoptProjectSqlToZModel, syncProjectDeployManifest } from "./app-adopt-and-manifest";
import {
    FRONTEND_FRAMEWORKS,
    type FrontendFramework,
    UI_PRIMITIVES_SOURCE,
    detectProjectFrontendFramework,
    syncSliceFrontendRegistry,
} from "./app-frontend-templates";
import { runLocalDevelopment } from "./app-local-dev";
import {
    analyzeVibecodingProject,
    applyVibecodingFix,
    isVibecodingFix,
    type VibecodingRepairPlanItem,
} from "./vibecoding-diagnostics";
import { createVerificationPlan } from "./app-verification-plan";
import { applyScaffoldWrites, planScaffoldWrites, scaffoldPath, ScaffoldError, type ScaffoldWrite } from "./app-scaffold-writes";
import { readSecretGap } from "./configuration-tools";
import {
    type AppToolArguments,
    type AppToolOptions,
    REMOTE_APP_ACTIONS,
    REMOTE_APP_SCHEMA,
    type ToolResult,
    buildGovernanceInspectionOptions,
    camelName,
    collectTsFilesRecursive,
    execFileAsync,
    formatDiagnostic,
    formatDiagnostics,
    generateScaffold,
    initProject,
    parseInclude,
    pascalName,
    projectCompileConfig,
    readGitOutput,
    runGraduate,
    runHeal,
    runSmoke,
    sourceRoot,
    textResult,
} from "./app-tools-scaffolds";
import {
    formatGraphText,
    formatPromotionPlan,
    formatReleaseTransfer,
    formatRemoteDeployPlan,
    formatWorkflowObservation,
    historyText,
    reverseDependencies,
    runAppRelease,
    runAspectsTool,
    runDelivery,
    runExplain,
    runExportTools,
    runGraph,
    runPromotion,
    runSplit,
} from "./app-tools-release";
export { type AppToolArguments, type AppToolOptions, type ToolResult } from "./app-tools-scaffolds";

interface ProjectContextPack {
    version: 1;
    root: string;
    configFile: string | null;
    generatedDir: string;
    modules: ModuleNode[];
    externalTokens: string[];
    diagnostics: Diagnostic[];
    semantic: {
        version: 1;
        hash: string;
        sourceHash: string;
        nodeCount: number;
    };
    allowedDependencies: {
        dependencies: string[];
        devDependencies: string[];
        optionalDependencies: string[];
        peerDependencies: string[];
    };
    commands: Record<string, string>;
    inference: ReturnType<typeof createInferencePlan>;
    defaults: {
        readTransport: "postrust-supabase-js";
        writeTransport: {
            ordinaryCrud: "postrust-supabase-js";
            compilerLane: "model-command";
            governedSql: "governed-sql";
            legacyRpc: "legacy-rpc";
        };
        writeRetry: "disabled";
        externalOutcome: "receipt-reconcile";
        databaseSource: "zmodel-append-only";
    };
}

interface VibecodingTaskPack {
    schema: "supacloud.vibecoding-task.v1";
    intent: string;
    ownedFiles: string[];
    referenceFiles: string[];
    invariants: string[];
    allowedCommands: string[];
    requiredInputs: string[];
    verification: {
        tests: string[];
        commands: string[][];
        releaseGates: string[];
    };
    next: string[][];
}

function createVibecodingTaskPack(
    pack: ReturnType<typeof createContextPack>,
    verification: Awaited<ReturnType<typeof createVerificationPlan>>,
): VibecodingTaskPack {
    const commands = pack.modules.flatMap((module) => module.commands);
    const jobs = pack.modules.flatMap((module) => module.jobs ?? []);
    const invariants = [
        "Edit only ownedFiles and keep generated artifacts read-only.",
        "Business permissions, tenant rules and persistence remain explicit application inputs.",
        "Write operations use Command governance; external side effects require receipt reconciliation.",
        ...commands.map((command) =>
            `${command.name}: permission=${command.permission ?? "required-input"}, transaction=${command.transaction}, idempotency=${command.idempotency}`),
        ...jobs.map((job) => `${job.name}: background execution must declare its host and retry/idempotency policy.`),
    ];
    const requiredInputs = [
        ...commands.filter((command) => !command.permission)
            .map((command) => `${command.name}: explicit permission`),
        ...commands.filter((command) => command.transaction === "required" && !command.rpc)
            .map((command) => `${command.name}: persistent transaction adapter`),
        ...commands.filter((command) => command.rpc && command.transaction === "required")
            .map((command) => `${command.name}: verify the named RPC transaction contract`),
    ];
    const next = [
        ["supacloud", "app", "doctor", "--target", pack.subject, "--format", "json"],
        ["supacloud", "app", "compile"],
        ...verification.commands,
    ];
    return {
        schema: "supacloud.vibecoding-task.v1",
        intent: `Change the ${pack.subject} application boundary while preserving its declared contracts and governance.`,
        ownedFiles: verification.files,
        referenceFiles: pack.files,
        invariants,
        allowedCommands: [
            "supacloud app context --format json",
            "supacloud app generate",
            "supacloud app doctor",
            "supacloud app fix",
            "supacloud app compile",
            "supacloud app verify --changed",
            "bun test <focused-file>",
            "git diff --check",
        ],
        requiredInputs,
        verification: {
            tests: verification.tests,
            commands: verification.commands,
            releaseGates: verification.releaseOnly,
        },
        next,
    };
}

/** Declared package dependencies, so an agent can tell allowed imports from new packages. */
async function readAllowedDependencies(root: string): Promise<{
    dependencies: string[];
    devDependencies: string[];
    optionalDependencies: string[];
    peerDependencies: string[];
}> {
    const path = join(root, "package.json");
    if (!existsSync(path)) {
        return { dependencies: [], devDependencies: [], optionalDependencies: [], peerDependencies: [] };
    }
    try {
        const parsed = JSON.parse(await readFile(path, "utf8")) as {
            dependencies?: Record<string, string>;
            devDependencies?: Record<string, string>;
            optionalDependencies?: Record<string, string>;
            peerDependencies?: Record<string, string>;
        };
        return {
            dependencies: Object.keys(parsed.dependencies ?? {}).sort(),
            devDependencies: Object.keys(parsed.devDependencies ?? {}).sort(),
            optionalDependencies: Object.keys(parsed.optionalDependencies ?? {}).sort(),
            peerDependencies: Object.keys(parsed.peerDependencies ?? {}).sort(),
        };
    } catch {
        return { dependencies: [], devDependencies: [], optionalDependencies: [], peerDependencies: [] };
    }
}

function formatModuleContextPack(pack: ReturnType<typeof createContextPack>): string {
    return [
        `CONTEXT ${pack.subject}`,
        `  modules: ${pack.modules.map((module) => module.name).join(", ") || "-"}`,
        `  files: ${pack.files.join(", ") || "-"}`,
        `  external tokens: ${pack.externalTokens.join(", ") || "-"}`,
        `  imports: ${pack.relatedModules.imports.join(", ") || "-"}`,
        `  imported by: ${pack.relatedModules.importedBy.join(", ") || "-"}`,
        `  semantic hash: ${pack.semantic.hash}`,
        ...(pack.governance ? [
            `  governance: ${pack.governance.profile ?? "default"} (preset=${pack.governance.moduleBoundaryPreset ?? "modular-monolith"}, rules=${pack.governance.activeArchitectureRules.join(",") || "-"})`,
            `  default aspects: route=[${pack.governance.effectiveDefaultAspects.route.join(", ")}] command=[${pack.governance.effectiveDefaultAspects.command.join(", ")}] job=[${pack.governance.effectiveDefaultAspects.job.join(", ")}]`,
            ...(pack.governance.skippedAspects.length > 0
                ? [`  skipped aspects: ${pack.governance.skippedAspects.map((s) => `${s.operation}:${s.aspect} (${s.reason})`).join("; ")}`]
                : []),
        ] : []),
        ...(pack.graphql ? [
            `  graphql schema: ${pack.graphql.schema}`,
            `  graphql queries: ${pack.graphql.operations.map((operation) => operation.name).join(", ") || "-"}`,
        ] : []),
        ...pack.executionPlans.map((plan) => `  execution ${plan.name}: ${plan.stages.join(" -> ")}`),
        ...pack.diagnostics.map(formatDiagnostic),
    ].join("\n");
}

/**
 * `app context` is the AI entry point: the compiled graph and diagnostics as
 * structured data, so an agent does not need to scan the repository. A
 * `--target <name>` resolves a module or owned symbol to its module neighborhood.
 */
async function runContext(args: AppToolArguments): Promise<ToolResult> {
    const { root, sourceDir, configFile, outDir, loadedConfig, result } = await projectCompileConfig(args);
    const subject = args.target?.trim();
    if (subject) {
        const pack = createContextPack(
            { ...result.graph, diagnostics: result.diagnostics },
            subject,
            undefined,
            buildGovernanceInspectionOptions(loadedConfig),
        );
        const execution = args.events === undefined ? undefined : createExecutionContextPack(
            { ...result.graph, diagnostics: result.diagnostics },
            subject,
            await readExecutionMetadata(resolve(root, args.events)),
            args.request_id!,
        );
        const verification = await createVerificationPlan(root, result.graph, pack.subject, sourceDir);
        const repairs = createDiagnosticRepairPlan(pack.diagnostics);
        const task = createVibecodingTaskPack(pack, verification);
        const workflow = {
            root,
            sourceRoot: sourceDir,
            generatedDir: outDir,
            allowedDependencies: await readAllowedDependencies(root),
            editFiles: verification.files,
            referenceFiles: pack.files,
            verification,
            repairs,
            rules: {
                generatedFiles: "do-not-edit",
                permissions: "explicit-business-input-required",
                writeRetry: "disabled",
                fixDefault: "preview",
            },
            daily: [
                ["supacloud", "app", "doctor", "--target", pack.subject, "--format", "json"],
                ["supacloud", "app", "fix", "--fix", "<reviewed-fix.json>"],
                ["supacloud", "app", "compile"],
                ...verification.commands,
            ],
            completion: verification.completion,
            release: {
                first: ["supacloud", "app", "check", "--format", "json"],
                rule: "Check committed artifacts before any regeneration; never repair drift to make this gate pass",
                additionalEvidence: verification.releaseOnly,
            },
            executed: false,
        };
        return textResult(args.format === "json" ? JSON.stringify({ ...pack, ...(execution ? { execution } : {}), task, workflow }, null, 2) : [
            formatModuleContextPack(pack),
            `  task: ${task.intent}`,
            `  owned files: ${task.ownedFiles.join(", ") || "-"}`,
            `  required inputs: ${task.requiredInputs.join(", ") || "-"}`,
            `  edit files (project-relative): ${workflow.editFiles.join(", ") || "-"}`,
            `  focused tests: ${verification.tests.join(", ") || "-"}`,
            ...verification.manual.map(item => `  manual: ${item}`),
            "  fixes: preview first; business policy requires explicit input",
            "  release: app check before regeneration; local tests do not prove deployment",
            `  completion: not done until ${verification.completion.commands.map(command => command.join(" ")).join("; ")}`,
        ].join("\n"));
    }
    const semantic = await createProjectSemanticSnapshot(result.graph, root, outDir);
    const project: ProjectContextPack = {
        version: 1,
        root,
        configFile,
        generatedDir: outDir,
        modules: result.graph.modules,
        externalTokens: result.graph.externalTokens,
        diagnostics: result.diagnostics,
        semantic: {
            version: 1,
            hash: semantic.semanticHash,
            sourceHash: semantic.sourceHash,
            nodeCount: semantic.nodes.length,
        },
        allowedDependencies: await readAllowedDependencies(root),
        commands: {
            check: "supacloud app check",
            compile: "supacloud app compile",
            infer: "supacloud app infer --format json",
            context: "supacloud app context --format json",
            doctor: "supacloud app doctor",
            fix: "supacloud app fix --fix <fix.json>",
            graph: "supacloud app graph --format json",
            explain: "supacloud app explain --target <name>",
        },
        defaults: {
            readTransport: "postrust-supabase-js",
            writeTransport: {
                ordinaryCrud: "postrust-supabase-js",
                compilerLane: "model-command",
                governedSql: "governed-sql",
                legacyRpc: "legacy-rpc",
            },
            writeRetry: "disabled",
            externalOutcome: "receipt-reconcile",
            databaseSource: "zmodel-append-only",
        },
        inference: createInferencePlan(result.graph, {
            rootDir: root,
            sourceDir,
            generatedDir: outDir,
        }),
    };
    if (args.format === "json") return textResult(JSON.stringify(project, null, 2));
    return textResult([
        `CONTEXT ${root}`,
        `  config: ${configFile ?? "(none)"}`,
        `  generated: ${outDir}`,
        `  semantic hash: ${project.semantic.hash}`,
        `  source hash: ${project.semantic.sourceHash}`,
        `  modules: ${project.modules.map((module) => module.name).join(", ") || "-"}`,
        `  external tokens: ${project.externalTokens.join(", ") || "-"}`,
        `  dependencies: ${project.allowedDependencies.dependencies.join(", ") || "-"}`,
        `  dev dependencies: ${project.allowedDependencies.devDependencies.join(", ") || "-"}`,
        `  optional dependencies: ${project.allowedDependencies.optionalDependencies.join(", ") || "-"}`,
        `  peer dependencies: ${project.allowedDependencies.peerDependencies.join(", ") || "-"}`,
        ...project.diagnostics.map(formatDiagnostic),
    ].join("\n"));
}

/** Read-only structural inference shared by humans, generators and agents. */
async function runInference(args: AppToolArguments): Promise<ToolResult> {
    const { root, sourceDir, outDir, result } = await projectCompileConfig(args);
    const plan = createInferencePlan(result.graph, {
        rootDir: root,
        sourceDir,
        generatedDir: outDir,
    });
    const blocking = result.diagnostics.some((diagnostic) => diagnostic.severity === "error");
    if (args.format === "json") {
        return textResult(JSON.stringify({
            ...plan,
            diagnostics: result.diagnostics,
            ready: !blocking,
        }, null, 2), blocking);
    }
    return textResult([
        formatInferencePlan(plan),
        "",
        ...result.diagnostics.map(formatDiagnostic),
        "",
        blocking
            ? "Inference is incomplete because the current graph has blocking diagnostics."
            : "Inference is read-only. Safe items may be applied by generators or reviewed by an agent.",
    ].join("\n"), blocking);
}

/**
 * `app lens` exposes the compiler's immutable semantic projection. It is a
 * compact, source-location-free view for agents and CI; it never writes or
 * interprets the projection as a deployment authority.
 */
async function runLens(args: AppToolArguments): Promise<ToolResult> {
    const { root, sourceDir, outDir, result } = await projectCompileConfig(args);
    const graph = { ...result.graph, diagnostics: result.diagnostics };
    const target = args.target?.trim();
    const snapshot = await createProjectSemanticSnapshot(result.graph, root, outDir);
    const lens = createSemanticLens(graph, target, { snapshot, detail: args.detail === true });
    const context = target ? createContextPack(graph, lens.subject ?? target, snapshot) : undefined;
    const output = {
        version: 1,
        root,
        sourceRoot: sourceDir,
        generatedDir: outDir,
        ...lens,
        ...(context ? { context } : {}),
        diagnostics: result.diagnostics,
    };
    if (args.format === "json") return textResult(JSON.stringify(output, null, 2), lens.conflicts.some(conflict => conflict.severity === "error"));
    const lines = [`LENS ${context?.subject ?? "application"}`, `  semantic hash: ${lens.snapshot.semanticHash}`, `  source hash: ${lens.snapshot.sourceHash}`];
    for (const item of lens.nodes) lines.push(`  ${item.kind} ${item.id} ${item.hash}`);
    for (const conflict of lens.conflicts) lines.push(`  ${conflict.severity.toUpperCase()} ${conflict.code}: ${conflict.message}`);
    return textResult(lines.join("\n"), lens.conflicts.some(conflict => conflict.severity === "error"));
}

function doctorFixPlan(
    doctor: ReturnType<typeof doctorProject>,
    inference?: ReturnType<typeof createInferencePlan>,
    vibecodingRepairs: readonly VibecodingRepairPlanItem[] = [],
) {
    const diagnostics = createDiagnosticRepairPlan(doctor.diagnostics ?? [])
        .map((repair, index) => ({
            ...repair,
            command: `supacloud app fix --from-doctor <doctor.json> --fix-index ${index}`,
        }));
    // A compiler diagnostic can already carry the same fix; keep one preview per
    // target instead of offering an identical repair twice.
    const existing = new Set(diagnostics.map((repair) => JSON.stringify(repair.fix)));
    const inferred = (inference?.items ?? [])
        .filter((item) => item.readiness === "safe" && item.fix !== undefined
            && !existing.has(JSON.stringify(item.fix)))
        .map((item, index) => ({
            code: `inference:${item.id}`,
            type: item.fix!.type,
            targetFile: item.fix!.targetFile,
            fix: item.fix!,
            readiness: "preview" as const,
            reason: item.evidence.join("; "),
            command: `supacloud app fix --from-doctor <doctor.json> --fix-index ${diagnostics.length + index}`,
        }));
    const vibecoding = vibecodingRepairs.map((item, index) => ({
        code: item.code,
        category: item.category,
        type: item.type,
        targetFile: item.targetFile,
        fix: item.fix,
        readiness: item.readiness,
        reason: item.reason,
        command: `supacloud app fix --from-doctor <doctor.json> --fix-index ${diagnostics.length + inferred.length + index}`,
    }));
    return [...diagnostics, ...inferred, ...vibecoding];
}

interface UnwiredContract {
    file: string;
    symbols: string[];
}

/**
 * Detects generated `*.contract.ts` schemas that no controller or barrel imports.
 * A contract that is never referenced is either dead code or a missing route
 * binding; both are worth surfacing before an agent trusts it as a boundary.
 */
async function findUnwiredContracts(rootDir: string): Promise<UnwiredContract[]> {
    const files: string[] = [];
    const skip = new Set(["node_modules", "dist", "generated", ".git", ".svelte-kit", "coverage"]);
    async function walk(directory: string): Promise<void> {
        let entries;
        try {
            entries = await readdir(directory, { withFileTypes: true });
        } catch {
            return;
        }
        for (const entry of entries) {
            if (skip.has(entry.name)) continue;
            const path = join(directory, entry.name);
            if (entry.isDirectory()) await walk(path);
            else if (entry.isFile() && entry.name.endsWith(".ts")) files.push(path);
        }
    }
    await walk(rootDir);
    const contracts = files.filter((file) => file.endsWith(".contract.ts"));
    if (contracts.length === 0) return [];
    const otherSources = await Promise.all(files
        .filter((file) => !contracts.includes(file))
        .map(async (file) => await readFile(file, "utf8").catch(() => "")));
    const unwired: UnwiredContract[] = [];
    for (const contract of contracts) {
        const source = await readFile(contract, "utf8").catch(() => "");
        const symbols = [...source.matchAll(/export\s+const\s+([A-Za-z_$][A-Za-z0-9_$]*)/g)]
            .map((match) => match[1]!);
        if (symbols.length === 0) continue;
        const moduleName = basename(contract).replace(/\.ts$/, "");
        const wired = otherSources.some((text) =>
            text.includes(moduleName)
            || symbols.some((symbol) => new RegExp(`\\b${symbol}\\b`).test(text)));
        if (!wired) unwired.push({ file: relative(rootDir, contract), symbols });
    }
    return unwired;
}

async function runDoctor(args: AppToolArguments, options: AppToolOptions = {}): Promise<ToolResult> {
    const { root, sourceDir, outDir, result } = await projectCompileConfig(args);
    const inference = createInferencePlan(result.graph, {
        rootDir: root,
        sourceDir,
        generatedDir: outDir,
    });
    const target = args.target?.trim();
    const context = target ? createContextPack({ ...result.graph, diagnostics: result.diagnostics }, target) : undefined;
    const doctor = doctorProject(root, outDir,
        { ...result.graph, ...(context ? { modules: context.modules } : {}), diagnostics: [] },
        result.upToDate, context?.diagnostics ?? result.diagnostics);
    const selectedEnvironment = options.environment?.trim() || process.env.SUPACLOUD_ENV?.trim() || "";
    const secretGap = await readSecretGap(root, selectedEnvironment);
    if (secretGap.missing.length > 0) {
        doctor.errors += 1;
        doctor.diagnostics = [...(doctor.diagnostics ?? []), {
            severity: "error",
            code: "SUPACLOUD_SECRET_MISSING",
            message: `Missing environment secrets: ${secretGap.missing.join(", ")}`,
        }];
    }
    const database = context ? null : checkAppDatabaseSources(root);
    if (database) {
        doctor.checks.push(database);
        if (!database.ok) doctor.errors += 1;
    }
    const vibecoding = context ? { diagnostics: [], repairs: [] } : await analyzeVibecodingProject(root);
    for (const item of vibecoding.diagnostics) {
        if (item.severity === "error") doctor.errors += 1;
    }
    const ratchet = context ? { ok: true, skipped: true, diagnostics: [] } : await runGitGovernanceRatchet(root);
    if (!ratchet.ok) {
        doctor.errors += ratchet.diagnostics.filter((d) => d.severity === "error").length;
        doctor.diagnostics = [...(doctor.diagnostics ?? []), ...ratchet.diagnostics];
    }
    const fixPlan = doctorFixPlan(doctor, inference, vibecoding.repairs);
    const inferredSafe = inference.items.filter((item) => item.readiness === "safe");
    const inferredConfirm = inference.items.filter((item) => item.readiness === "confirm");
    const inferredNever = inference.items.filter((item) => item.readiness === "never");
    const autoFixable = fixPlan.filter((repair) => repair.readiness === "preview").length;
    const inputRequired = fixPlan.filter((repair) => repair.readiness === "input-required").length;
    const manualFixes = fixPlan.filter((repair) => repair.readiness === "manual").length;
    const next = doctor.errors === 0
        ? ["supacloud app compile", "supacloud app verify-plan --target <module>"]
        : [
            ...fixPlan.filter((repair) => repair.readiness === "preview").slice(0, 1).map((repair) => repair.command),
            "supacloud app check --format json",
            "supacloud app doctor --format json",
        ];
    const unwiredContracts = context ? [] : await findUnwiredContracts(root);
    const scope = context ? {
        target: context.subject, files: context.files,
        omittedProjectDiagnostics: result.diagnostics.length - context.diagnostics.length,
        notChecked: ["unwired contracts outside graph", "additional database source CLI check"],
        generatedArtifactCheck: "project-wide",
    } : undefined;
    if (args.format === "json") {
        return textResult(
            JSON.stringify({ ok: doctor.errors === 0, next, autoFixable, inputRequired, manualFixes, fixPlan,
                inference: { safe: inferredSafe.length, confirm: inferredConfirm.length, never: inferredNever.length, plan: inference },
                unwiredContracts,
                secretGap,
                ...(vibecoding.diagnostics.length > 0 ? { vibecodingDiagnostics: vibecoding.diagnostics } : {}),
                ...(scope ? { scope } : {}), ...doctor }, null, 2),
            doctor.errors > 0,
        );
    }
    const lines = doctor.checks.map((check) => formatDoctorCheck(check));
    if (secretGap.required.length > 0) {
        lines.push(`Environment secrets (${secretGap.environment}): ${secretGap.missing.length === 0 ? "ready" : `missing ${secretGap.missing.join(", ")}`}`);
    }
    if (scope) lines.unshift(`TARGET ${scope.target}; omitted project diagnostics=${scope.omittedProjectDiagnostics}; generated drift remains project-wide`);
    for (const diagnostic of doctor.diagnostics ?? []) {
        lines.push(formatDiagnostic(diagnostic));
    }
    for (const item of vibecoding.diagnostics) {
        lines.push(`${item.severity.toUpperCase()} ${item.code}${item.file ? ` (${item.file})` : ""}: ${item.message} -> ${item.suggestion}`);
    }
    lines.push("");
    lines.push(doctor.errors === 0
        ? "No blocking issues. Run `supacloud app compile` to refresh generated artifacts."
        : `${doctor.errors} blocking issue(s). Run \`supacloud app check\` for the full diagnostic list.`);
    if (autoFixable > 0) {
        lines.push(`${autoFixable} preview-ready fix(es): run \`supacloud app doctor --format json > doctor.json\`, then preview with \`supacloud app fix --from-doctor doctor.json --fix-index <n>\`. Add --write only after review.`);
    }
    if (inputRequired > 0 || manualFixes > 0) {
        lines.push(`${inputRequired} fix(es) require explicit input; ${manualFixes} require manual implementation.`);
        for (const repair of fixPlan.filter((entry) => entry.readiness !== "preview")) {
            lines.push(`  ${repair.code}: ${repair.reason}`);
        }
    }
    if (unwiredContracts.length > 0) {
        lines.push(`${unwiredContracts.length} unwired contract file(s): ${unwiredContracts.map((contract) => contract.file).join(", ")}. Import their schemas into a controller route or remove them.`);
    }
    lines.push(`Inference: ${inferredSafe.length} safe, ${inferredConfirm.length} confirm, ${inferredNever.length} explicit/manual.`);
    if (inferredConfirm.length > 0) lines.push("  Review candidates with `supacloud app infer --format json`.");
    return textResult(lines.join("\n"), doctor.errors > 0);
}

/**
 * `app fix` applies one machine-readable DiagnosticFix (from `doctor --format
 * json`). It previews by default and only writes with `--write`, so an agent can
 * inspect the exact change before mutating source.
 */
async function runFix(args: AppToolArguments): Promise<ToolResult> {
    const root = resolve(args.root || process.cwd());
    const fixPath = args.fix?.trim();
    const doctorPath = args.from_doctor?.trim();
    if (fixPath && doctorPath) throw new Error("app fix accepts either --fix or --from-doctor, not both");
    if (!fixPath && !doctorPath) throw new Error("app fix requires --fix <fix.json> or --from-doctor <doctor.json> --fix-index <n>");
    let parsed: unknown;
    let source: "fix" | "doctor" = "fix";
    let repair: { code?: string; readiness?: string; fix?: unknown } | undefined;
    if (doctorPath) {
        const rawIndex = args.fix_index;
        if (!Number.isSafeInteger(rawIndex) || rawIndex === undefined || rawIndex < 0) {
            throw new Error("app fix --from-doctor requires a non-negative --fix-index <n>");
        }
        const doctor = JSON.parse(await readFile(resolve(root, doctorPath), "utf8")) as unknown;
        if (!doctor || typeof doctor !== "object" || !Array.isArray((doctor as { fixPlan?: unknown }).fixPlan)) {
            throw new Error("Invalid doctor output: expected a fixPlan array");
        }
        const plan = (doctor as { fixPlan: unknown[] }).fixPlan;
        if (rawIndex >= plan.length) throw new Error(`--fix-index ${rawIndex} is outside fixPlan (0..${plan.length - 1})`);
        const entry = plan[rawIndex];
        if (!entry || typeof entry !== "object" || !("fix" in entry)) {
            throw new Error(`fixPlan[${rawIndex}] does not contain a fix payload`);
        }
        const repairEntry = entry as { code?: string; readiness?: string; fix?: unknown };
        if (repairEntry.readiness !== undefined && repairEntry.readiness !== "preview") {
            throw new Error(`fixPlan[${rawIndex}] is ${repairEntry.readiness}; only preview-ready repairs can be applied automatically`);
        }
        repair = repairEntry;
        parsed = repairEntry.fix;
        source = "doctor";
    } else {
        parsed = JSON.parse(await readFile(resolve(root, fixPath!), "utf8")) as unknown;
    }
    const write = args.write === true;
    const applied = isVibecodingFix(parsed)
        ? await applyVibecodingFix(parsed, { rootDir: root, dryRun: !write })
        : await applyDiagnosticFix(parsed as Parameters<typeof applyDiagnosticFix>[0], { rootDir: root, dryRun: !write });
    return textResult(JSON.stringify({
        ok: true,
        source,
        ...(source === "doctor" ? {
            index: args.fix_index,
            ...(repair?.code === undefined ? {} : { code: repair.code }),
        } : {}),
        written: write,
        file: applied.file,
        changed: applied.changed,
        ...(write ? {} : { preview: applied.content }),
    }, null, 2));
}

type DevProfile = "fast" | "integration";

const DEV_NOT_VERIFIED: Record<DevProfile, string[]> = {
    fast: [
        "external database transaction and concurrency semantics",
        "real queue, object storage and external adapter behavior",
    ],
    integration: [
        "this command does not connect to, migrate or seed the integration database",
        "real queue and object storage behavior unless the project configures them",
    ],
};

/** Validate the supported URL shape before reporting only its non-credential components. */
function devDatabase(profile: DevProfile, explicit: string | undefined, root: string) {
    if (profile === "fast") {
        if (explicit !== undefined) {
            throw new ScaffoldError("SCAFFOLD_OPTION_INVALID", "--database-url applies only to app dev --profile integration");
        }
        // An ambient integration setting must not make the fast report claim an external binding.
        return { mode: "local", configured: false, url: null };
    }
    const rawCandidate = explicit !== undefined
        ? explicit
        : (process.env.SUPACLOUD_DEV_DATABASE_URL !== undefined
            ? process.env.SUPACLOUD_DEV_DATABASE_URL
            : resolveLocalDatabaseUrl(root, ["SUPACLOUD_DEV_DATABASE_URL", "DATABASE_URL"]));
    const value = rawCandidate?.trim();
    if (!value) {
        throw new ScaffoldError("SCAFFOLD_OPTION_INVALID",
            "app dev --profile integration requires an explicit database URL via --database-url, SUPACLOUD_DEV_DATABASE_URL, or .dev.vars");
    }
    try {
        const parsed = new URL(value);
        if (!(["postgres:", "postgresql:"].includes(parsed.protocol)) || !parsed.hostname
            || /[\x00-\x20\x7f]/.test(value)) throw new Error("Invalid database URL");
        return { mode: "explicit", configured: true, url: `${parsed.protocol}//${parsed.host}${parsed.pathname}` };
    } catch {
        // URL parser errors can contain the entire credential-bearing input. Never propagate them.
        throw new ScaffoldError("SCAFFOLD_OPTION_INVALID", "Integration database URL must be a valid postgres:// or postgresql:// URL with a host");
    }
}

function readManifestModules(outDir: string): string[] {
    try {
        const parsed = JSON.parse(readFileSync(join(outDir, "app.manifest.json"), "utf8")) as AppManifest;
        return Array.isArray(parsed.modules) ? parsed.modules.map((module) => module.name) : [];
    } catch {
        return [];
    }
}

function shutdownWaiter(signal: AbortSignal | undefined) {
    let resolveDone: () => void = () => {};
    const done = new Promise<void>(resolvePromise => { resolveDone = resolvePromise; });
    const dispose = () => {
        signal?.removeEventListener("abort", stop);
        process.removeListener("SIGINT", stop);
        process.removeListener("SIGTERM", stop);
    };
    const stop = () => { dispose(); resolveDone(); };
    // Install before initial compilation, not after it, so shutdown during startup is retained.
    signal?.addEventListener("abort", stop, { once: true });
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    if (signal?.aborted) stop();
    return { done, stop, dispose };
}

/** Launch the project dev loop, or preserve explicit compile-only inspection. */
async function runAppDev(args: AppToolArguments, options: AppToolOptions): Promise<ToolResult> {
    if (args.action === "dev" && args.once !== true && args.watch !== false) {
        const result = await runLocalDevelopment({
            root: args.root || process.cwd(),
            profile: args.profile,
            databaseUrl: args.database_url,
            signal: options.signal,
            onOutput: (text) => options.onDevProgress?.(textResult(
                args.format === "json" ? JSON.stringify({ version: 1, source: "application", output: text }) : text,
            )),
        });
        return textResult(JSON.stringify({ version: 1, ok: result.exitCode === 0, ...result }), result.exitCode !== 0);
    }
    const profile = args.profile ?? "fast";
    if (profile !== "fast" && profile !== "integration") {
        throw new ScaffoldError("SCAFFOLD_OPTION_INVALID", "app dev --profile must be fast or integration");
    }
    const root = resolve(args.root || process.cwd());
    const database = devDatabase(profile, args.database_url, root);
    const loadedConfig = await loadSupacloudConfig(root);
    const defaults = resolveSupacloudConfig(loadedConfig, root);
    const configuredRoot = sourceRoot(args, root, loadedConfig.root);
    const include = parseInclude(args.include) ?? loadedConfig.include;
    const outDir = args.out_dir ? resolve(root, args.out_dir) : defaults.outDir;
    const watch = args.once !== true && args.watch !== false;
    const compileOptions = compileOptionsFromConfig({
        ...loadedConfig,
        ...(configuredRoot === undefined ? {} : { root: configuredRoot }),
        outDir,
        ...(include === undefined ? {} : { include }),
        strict: args.strict ?? loadedConfig.strict ?? false,
    }, root);

    type DevCompilation = { diagnostics: Diagnostic[]; written: string[] };
    const report = (event: DevCompilation, state: "once" | "watching" | "stopped", progress = false): ToolResult => {
        const hasError = event.diagnostics.some((diagnostic) => diagnostic.severity === "error");
        // writeOnError preserves previous successful artifacts, not the current graph's modules.
        const modules = hasError ? [] : readManifestModules(outDir);
        const artifacts = hasError ? "not-current" : "current";
        const notVerified = DEV_NOT_VERIFIED[profile];
        if (args.format === "json") {
            return textResult(JSON.stringify({
                version: 1, ok: !hasError, profile, root, outDir, watch, state, artifacts,
                database, modules, diagnostics: event.diagnostics, written: event.written, notVerified,
            }, null, progress ? undefined : 2), hasError);
        }
        return textResult([
            `app watch (compile-only, profile: ${profile}, watch: ${watch ? "on" : "off"}, state: ${state})`,
            `  root:     ${root}`,
            `  outDir:   ${outDir}`,
            `  database: ${profile === "fast" ? "local profile (no database provisioned or connected)" : `explicit ${database.url} (credentials omitted; not connected)`}`,
            `  modules:  ${hasError ? "(current compile failed; any previous artifacts are retained)" : modules.length > 0 ? modules.join(", ") : "(none)"}`,
            `  written:  ${event.written.length} file(s)`,
            "", formatDiagnostics(event.diagnostics), "",
            state === "watching" ? "Watching for changes. Press Ctrl+C to stop. Remote test-server sync moved to `supacloud remote-dev sync`."
                : state === "stopped" ? "Watch stopped."
                : "Single validation pass. Omit --once and --watch=false to watch for changes.",
            `Not verified in this profile: ${notVerified.join("; ")}.`,
        ].join("\n"), hasError);
    };

    if (!watch) {
        // --once must not create filesystem watchers or install process signal handlers.
        const result = await compileProject({ ...compileOptions, writeOnError: false });
        return report(result, "once");
    }

    const shutdown = shutdownWaiter(options.signal);
    let lastEvent: DevCompilation = { diagnostics: [], written: [] };
    let progressFailure: { error: unknown } | undefined;
    const publish = (event: DevCompilation) => {
        try { options.onDevProgress?.(report(event, "watching", true)); }
        catch (error) { progressFailure = { error }; shutdown.stop(); }
    };
    let watcher: ReturnType<typeof watchProject> | undefined;
    try {
        watcher = watchProject({
            ...compileOptions,
            writeOnError: false,
            onEvent: (event) => {
                if (event.type === "compile-start") return;
                lastEvent = event;
                if (!event.initial) publish(event);
            },
        });
        lastEvent = await watcher.ready;
        // Initial progress means the watcher has actually been installed and can observe edits.
        publish(lastEvent);
        await shutdown.done;
    } finally {
        shutdown.dispose();
        await watcher?.close();
    }
    if (progressFailure) throw progressFailure.error;
    return report(lastEvent, "stopped");
}

async function runCompile(args: AppToolArguments): Promise<ToolResult> {
    const root = resolve(args.root || process.cwd());
    const loadedConfig = await loadSupacloudConfig(root);
    const defaults = resolveSupacloudConfig(loadedConfig, root);
    const configuredRoot = sourceRoot(args, root, loadedConfig.root);
    const include = parseInclude(args.include) ?? loadedConfig.include;
    const result = await compileProject({
        ...compileOptionsFromConfig({
            ...loadedConfig,
            ...(configuredRoot === undefined ? {} : { root: configuredRoot }),
            outDir: args.out_dir ? resolve(root, args.out_dir) : defaults.outDir,
            ...(include === undefined ? {} : { include }),
            strict: args.strict ?? loadedConfig.strict ?? false,
        }, root),
        writeOnError: false,
    });
    const hasError = result.diagnostics.some((diagnostic) => diagnostic.severity === "error");
    if (args.format === "json") return textResult(JSON.stringify({
        version: 1, ok: !hasError, diagnostics: result.diagnostics, written: result.written,
    }, null, 2), hasError);
    const text = [
        formatDiagnostics(result.diagnostics),
        "",
        `written (${result.written.length}):`,
        ...result.written.map((path) => `  ${path}`),
    ].join("\n");
    return textResult(text, hasError);
}

async function runCheck(args: AppToolArguments): Promise<ToolResult> {
    const root = resolve(args.root || process.cwd());
    const database = checkAppDatabaseSources(root);
    const loadedConfig = await loadSupacloudConfig(root);
    const defaults = resolveSupacloudConfig(loadedConfig, root);
    const configuredRoot = sourceRoot(args, root, loadedConfig.root);
    const include = parseInclude(args.include) ?? loadedConfig.include;
    const config = compileOptionsFromConfig({
        ...loadedConfig,
        ...(configuredRoot === undefined ? {} : { root: configuredRoot }),
        outDir: args.out_dir ? resolve(root, args.out_dir) : defaults.outDir,
        ...(include === undefined ? {} : { include }),
        strict: args.strict ?? loadedConfig.strict ?? false,
    }, root);
    const result = await checkProject(config);
    const combinedDiagnostics = result.diagnostics;
    const diagnosticError = combinedDiagnostics.some((diagnostic) => diagnostic.severity === "error");
    const hasError = diagnosticError || result.mismatches.length > 0 || database?.ok === false;
    const next = hasError
        ? diagnosticError || database?.ok === false
            ? ["supacloud app doctor --format json"]
            : ["supacloud app compile", "supacloud app check --format json"]
        : ["supacloud app verify-plan --target <module>"];
    if (args.format === "json") return textResult(JSON.stringify({
        version: 1, ok: !hasError, next, source: "declaration", diagnostics: combinedDiagnostics,
        mismatches: result.mismatches, upToDate: result.upToDate, written: [],
        modules: result.graph.modules.map((module) => module.name),
        ...(database ? { database } : {}),
    }, null, 2), hasError);
    const summary = `checked ${result.graph.modules.length} module(s), no files written`;
    return textResult([
        formatDiagnostics(combinedDiagnostics),
        ...result.mismatches.map((path) => `generated artifact mismatch: ${path}`),
        ...(database ? [formatDoctorCheck(database)] : []),
        "", summary,
    ].join("\n"), hasError);
}

async function runUpgrade(args: AppToolArguments): Promise<ToolResult> {
    const root = resolve(args.root || process.cwd());
    const loadedConfig = await loadSupacloudConfig(root);
    if (args.governance) {
        const assessment = await assessGovernanceUpgrade({
            projectDir: root,
            config: loadedConfig,
            targetGovernance: args.governance,
        });
        let wroteConfig = false;
        let compiledAfterUpgrade = false;
        if (args.write === true && assessment.ready) {
            const configPath = join(root, "supacloud.config.ts");
            if (existsSync(configPath)) {
                const raw = await readFile(configPath, "utf8");
                const nextConfig = /\bgovernance\s*:\s*["'][^"']+["']/.test(raw)
                    ? raw.replace(/\bgovernance\s*:\s*["'][^"']+["']/, `governance: ${JSON.stringify(args.governance)}`)
                    : raw.replace(/defineSupacloudConfig\s*\(\s*\{/, `defineSupacloudConfig({\n  governance: ${JSON.stringify(args.governance)},`);
                await writeFile(configPath, nextConfig, "utf8");
            } else {
                await writeFile(
                    configPath,
                    `import { defineSupacloudConfig } from "@supacloud/compiler";\n\nexport default defineSupacloudConfig({\n  governance: ${JSON.stringify(args.governance)},\n});\n`,
                    "utf8",
                );
            }
            wroteConfig = true;
            const reloaded = await loadSupacloudConfig(root);
            const recompiled = await compileProject(compileOptionsFromConfig(reloaded, root));
            compiledAfterUpgrade = recompiled.diagnostics.every((d) => d.severity !== "error");
        }
        const ok = assessment.ready && (args.write !== true || compiledAfterUpgrade);
        const payload = {
            version: 1,
            kind: "governance-upgrade",
            ok,
            dryRun: args.write !== true,
            wroteConfig,
            compiledAfterUpgrade,
            ...assessment,
        };
        if (args.format === "json") {
            return textResult(JSON.stringify(payload, null, 2), !ok);
        }
        return textResult(
            [
                `Governance upgrade (${assessment.currentGovernance} -> ${assessment.targetGovernance}, ${args.write === true ? "write" : "preview"}): ${ok ? "READY" : "BLOCKED"}`,
                `  blockers: ${assessment.blockers.length} (autofixable: ${assessment.autofixableBlockerCount}), warnings: ${assessment.warnings.length}`,
                ...(assessment.compactSliceTargets.length > 0 ? [`  compact slices: ${assessment.compactSliceTargets.join(", ")}`] : []),
                ...assessment.blockers.slice(0, 10).map((b) => `  - [${b.errorCode ?? b.code}] ${b.file ?? "-"}: ${b.message}`),
                ...assessment.nextSteps.map((step) => `  next: ${step}`),
            ].join("\n"),
            !ok,
        );
    }
    const defaults = resolveSupacloudConfig(loadedConfig, root);
    const configuredRoot = sourceRoot(args, root, loadedConfig.root);
    const include = parseInclude(args.include) ?? loadedConfig.include;
    const compile = compileOptionsFromConfig({
        ...loadedConfig,
        ...(configuredRoot === undefined ? {} : { root: configuredRoot }),
        outDir: args.out_dir ? resolve(root, args.out_dir) : defaults.outDir,
        ...(include === undefined ? {} : { include }),
        strict: args.strict ?? loadedConfig.strict ?? false,
    }, root);
    const assessment = await assessMigration({ projectDir: root, compile });
    const migrated = await migrateProject({ rootDir: compile.rootDir, include, write: args.write === true });
    const ok = assessment.ok && migrated.issues.length === 0;
    const payload = {
        version: 1,
        ok,
        dryRun: args.write !== true,
        status: assessment.status,
        findings: assessment.findings,
        migrations: migrated,
    };
    if (args.format === "json") {
        return textResult(JSON.stringify(payload, null, 2), !ok);
    }
    return textResult(
        [
            formatMigrationAssessment(assessment),
            "",
            `Migration ${args.write === true ? "applied" : "preview"}: ${migrated.files.length} file(s) scanned, ${migrated.changedFiles.length} changed.`,
        ].join("\n"),
        !ok,
    );
}

async function runClientSdk(args: AppToolArguments): Promise<ToolResult> {
    const root = resolve(args.root || process.cwd());
    const language = args.lang;
    if (language !== "python" && language !== "go" && language !== "dart") {
        return textResult("app client-sdk requires --lang python|go|dart", true);
    }
    const catalogFile = args.catalog ? resolve(root, args.catalog) : undefined;
    const openapiFile = args.openapi ? resolve(root, args.openapi) : undefined;
    const catalog = catalogFile && existsSync(catalogFile)
        ? parseDataCatalogDocument(JSON.parse(await readFile(catalogFile, "utf8")))
        : undefined;
    const openapi = openapiFile && existsSync(openapiFile)
        ? await readOpenApiJson(openapiFile)
        : undefined;
    const generated = generateMultiLangClient({
        language,
        catalog,
        openapi,
        packageName: args.package_name,
    });
    if (args.out_dir) {
        const targetDir = resolve(root, args.out_dir);
        await mkdir(targetDir, { recursive: true });
        const targetFile = join(targetDir, generated.filename);
        await writeFile(targetFile, generated.content, "utf8");
        if (args.format === "json") {
            return textResult(JSON.stringify({ ok: true, language, file: targetFile, summary: generated.summary }, null, 2));
        }
        return textResult(`Generated ${language} SDK -> ${targetFile}`);
    }
    if (args.format === "json") {
        return textResult(JSON.stringify({ ok: true, ...generated }, null, 2));
    }
    return textResult(generated.content);
}

async function runContractDiff(args: AppToolArguments): Promise<ToolResult> {
    const root = resolve(args.root || process.cwd());
    const loadedConfig = await loadSupacloudConfig(root);
    const defaults = resolveSupacloudConfig(loadedConfig, root);
    const outDir = args.out_dir ? resolve(root, args.out_dir) : defaults.outDir;

    const resolveOptionalJson = async <T = unknown>(
        explicitPath: string | undefined,
        fallbackPath?: string,
    ): Promise<T | undefined> => {
        const candidate = explicitPath ? resolve(root, explicitPath) : fallbackPath;
        if (!candidate || !existsSync(candidate)) return undefined;
        return JSON.parse(await readFile(candidate, "utf8")) as T;
    };
    const resolveOptionalText = async (
        explicitPath: string | undefined,
        fallbackPath?: string,
    ): Promise<string | undefined> => {
        const candidate = explicitPath ? resolve(root, explicitPath) : fallbackPath;
        if (!candidate || !existsSync(candidate)) return undefined;
        return await readFile(candidate, "utf8");
    };

    const baselineOpenApi = args.baseline_openapi
        ? await readOpenApiJson(resolve(root, args.baseline_openapi))
        : undefined;
    const currentOpenApi = baselineOpenApi
        ? await resolveOptionalJson(args.current_openapi, join(outDir, "openapi.json"))
        : undefined;
    const baselineAsyncApi = await resolveOptionalJson<AsyncApiDocument>(args.baseline_asyncapi);
    const currentAsyncApi = baselineAsyncApi
        ? await resolveOptionalJson<AsyncApiDocument>(args.current_asyncapi, join(outDir, "asyncapi.json"))
        : undefined;
    const baselineCatalog = await resolveOptionalJson<DataCatalogDocument>(args.baseline_catalog);
    const currentCatalog = baselineCatalog
        ? await resolveOptionalJson<DataCatalogDocument>(args.current_catalog, join(outDir, "data-catalog.json"))
        : undefined;
    const baselineRls = await resolveOptionalJson<readonly RlsPolicySnapshot[]>(args.baseline_rls);
    const currentRls = baselineRls
        ? await resolveOptionalJson<readonly RlsPolicySnapshot[]>(args.current_rls)
        : undefined;
    const baselineGraphqlSdl = await resolveOptionalText(args.baseline_graphql);
    const currentGraphqlSdl = baselineGraphqlSdl
        ? await resolveOptionalText(args.current_graphql, join(outDir, "catalog.graphql"))
        : undefined;

    if (!baselineOpenApi && !baselineAsyncApi && !baselineCatalog && !baselineRls && !baselineGraphqlSdl) {
        return textResult(
            "app contract-diff requires at least one baseline contract (--baseline_openapi, --baseline_asyncapi, --baseline_catalog, --baseline_rls, or --baseline_graphql)",
            true,
        );
    }

    const report = diffProjectContracts({
        ...(baselineOpenApi && currentOpenApi ? { baselineOpenApi, currentOpenApi } : {}),
        ...(baselineAsyncApi && currentAsyncApi ? { baselineAsyncApi, currentAsyncApi } : {}),
        ...(baselineCatalog && currentCatalog ? { baselineCatalog, currentCatalog } : {}),
        ...(baselineRls && currentRls ? { baselineRls, currentRls } : {}),
        ...(baselineGraphqlSdl && currentGraphqlSdl ? { baselineGraphqlSdl, currentGraphqlSdl } : {}),
    });
    if (args.format === "json") {
        return textResult(JSON.stringify(report, null, 2), !report.ok);
    }
    return textResult(formatContractDiffReport(report), !report.ok);
}

async function runSqlPrepare(args: AppToolArguments): Promise<ToolResult> {
    const root = resolve(args.root || process.cwd());
    const srcFiles: Array<{ file: string; content: string }> = [];
    await collectTsFilesRecursive(join(root, "src"), root, srcFiles);
    const queries = extractStaticSqlQueriesFromSource(srcFiles);
    const cacheFile = args.cache_path
        ? resolve(root, args.cache_path)
        : join(root, ".supacloud", "sql-prepare-cache.json");

    const offline = args.offline === true || !args.database_url;
    if (offline) {
        const cache = existsSync(cacheFile)
            ? (JSON.parse(await readFile(cacheFile, "utf8")) as SqlPrepareCacheDocument)
            : undefined;
        const report = await verifySqlQueriesAgainstPostgres({
            queries,
            cache,
            offline: true,
            ...(args.schema_hash ? { schemaHash: args.schema_hash } : {}),
        });
        if (args.format === "json") {
            return textResult(JSON.stringify(report, null, 2), !report.ok);
        }
        return textResult(
            report.ok
                ? `SQL prepare offline verification passed (${report.verifiedCount} query/queries).`
                : report.diagnostics.map((d) => `${d.errorCode ?? d.code}: ${d.message}`).join("\n"),
            !report.ok,
        );
    }

    const dbUrl = args.database_url!;
    const pgClient = new Bun.SQL(dbUrl);
    let seq = 0;
    const executor: SqlPrepareExecutor = {
        async prepare(sqlText: string) {
            const cleanSql = sqlText.trim().replace(/;+$/, "").trim();
            if (!cleanSql) return { ok: false, error: "SQL statement must not be empty" };
            seq += 1;
            const stmt = `supacloud_cli_prepare_${seq}`;
            try {
                await pgClient.unsafe(`PREPARE ${stmt} AS ${cleanSql}`);
                const meta = await pgClient.unsafe(
                    "SELECT parameter_types::text[] AS param_types FROM pg_prepared_statements WHERE name = $1",
                    [stmt],
                );
                const firstRow = Array.isArray(meta) ? (meta[0] as { param_types?: unknown } | undefined) : undefined;
                const paramTypes = Array.isArray(firstRow?.param_types)
                    ? firstRow.param_types.filter((t): t is string => typeof t === "string")
                    : [];
                return { ok: true, paramTypes, columns: [] };
            } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                const code = err && typeof err === "object" && "code" in err && typeof err.code === "string"
                    ? err.code
                    : undefined;
                return { ok: false, error: msg, ...(code ? { code } : {}) };
            } finally {
                await pgClient.unsafe(`DEALLOCATE ${stmt}`).catch(() => {});
            }
        },
    };

    try {
        const report = await verifySqlQueriesAgainstPostgres({
            queries,
            executor,
            ...(args.schema_hash ? { schemaHash: args.schema_hash } : {}),
        });
        if (report.ok && args.write === true) {
            await mkdir(dirname(cacheFile), { recursive: true });
            await writeFile(cacheFile, `${JSON.stringify(report.cache, null, 2)}\n`, "utf8");
        }
        if (args.format === "json") {
            return textResult(JSON.stringify(report, null, 2), !report.ok);
        }
        return textResult(
            report.ok
                ? `SQL prepare live verification passed (${report.verifiedCount} query/queries).`
                : report.diagnostics.map((d) => `${d.errorCode ?? d.code}: ${d.message}`).join("\n"),
            !report.ok,
        );
    } finally {
        await pgClient.close();
    }
}

async function runSchemaDiff(args: AppToolArguments): Promise<ToolResult> {
    const root = resolve(args.root || process.cwd());
    const result = await computeZModelSchemaDiff({
        root,
        ...(args.zmodel?.trim() ? { zmodelPath: args.zmodel.trim() } : {}),
        ...(args.migrations_dir?.trim() ? { migrationsDir: args.migrations_dir.trim() } : {}),
        ...(args.out_file?.trim() ? { outFile: args.out_file.trim() } : {}),
        write: args.write === true,
    });
    if (args.format === "json") {
        return textResult(JSON.stringify(result, null, 2));
    }
    if (!result.hasChanges && result.reviewWarnings.length === 0) {
        return textResult(`No ZModel schema drift between ${result.zmodelPath} and ${result.migrationsDir}.`);
    }
    const lines = [
        `ZModel schema diff (${result.zmodelPath} vs ${result.migrationsDir}):`,
        ...(result.addedTables.length > 0 ? [`- Added tables: ${result.addedTables.join(", ")}`] : []),
        ...(result.addedColumns.length > 0 ? [`- Added columns: ${result.addedColumns.join(", ")}`] : []),
        ...(result.addedPolicies.length > 0 ? [`- Added policies: ${result.addedPolicies.join(", ")}`] : []),
        ...(result.updatedPolicies.length > 0 ? [`- Updated policies: ${result.updatedPolicies.join(", ")}`] : []),
        ...(result.removedPolicies.length > 0 ? [`- Removed policies: ${result.removedPolicies.join(", ")}`] : []),
        ...(result.addedIndexes.length > 0 ? [`- Added indexes: ${result.addedIndexes.join(", ")}`] : []),
        ...(result.addedForeignKeys.length > 0 ? [`- Added foreign keys: ${result.addedForeignKeys.join(", ")}`] : []),
        ...(result.reviewWarnings.length > 0 ? [`- Review warnings:\n${result.reviewWarnings.map((w) => `  * ${w}`).join("\n")}`] : []),
        ...(result.writtenFile ? [`Wrote forward migration: ${result.writtenFile}`] : ["Preview only; re-run with --write to emit migration file."]),
    ];
    if (result.sql) {
        lines.push("", result.sql.trimEnd());
    }
    return textResult(lines.join("\n"));
}

function projectRelativePath(root: string, path: string): string | undefined {
    const value = relative(root, path).replaceAll("\\", "/");
    return value === ".." || value.startsWith("../") || value.startsWith("/") ? undefined : value;
}

async function readChangedProjectFiles(root: string): Promise<string[]> {
    try {
        const repoRootOutput = readGitOutput(root, ["rev-parse", "--show-toplevel"]);
        const repoRoot = resolve(repoRootOutput.trim());
        const [realRepoRoot, realProjectRoot] = await Promise.all([realpath(repoRoot), realpath(root)]);
        let hasHead = false;
        try {
            readGitOutput(repoRoot, ["rev-parse", "--verify", "HEAD"]);
            hasHead = true;
        } catch {
            hasHead = false;
        }
        const diff = hasHead
            ? readGitOutput(repoRoot, ["diff", "--name-only", "HEAD", "--"])
            : readGitOutput(repoRoot, ["diff", "--cached", "--name-only", "--"]);
        const untracked = readGitOutput(repoRoot, ["ls-files", "--others", "--exclude-standard"]);
        const paths = `${diff}\n${untracked}`
            .split(/\r?\n/)
            .map((entry) => entry.trim())
            .filter(Boolean)
            .map((entry) => projectRelativePath(realProjectRoot, resolve(realRepoRoot, entry)))
            .filter((entry): entry is string => entry !== undefined);
        return [...new Set(paths)].sort();
    } catch {
        throw new Error("app verify --changed requires a Git worktree with a readable HEAD");
    }
}

function moduleOwnsChangedPath(
    module: ModuleNode,
    graph: Awaited<ReturnType<typeof projectCompileConfig>>["result"]["graph"],
    projectRoot: string,
    sourceDir: string,
    changedPath: string,
): boolean {
    const changed = resolve(projectRoot, changedPath);
    const files = [
        module.file,
        ...module.providers.map((provider) => provider.file),
        ...module.controllers.map((controller) => controller.file),
        ...(module.featureSpec?.file ? [module.featureSpec.file] : []),
        ...(graph.moduleHandlerFiles?.[module.name] ?? []),
    ].map((file) => resolve(sourceDir, file));
    if (files.some((file) => changed === file)) return true;

    const stripTsExt = (filePath: string) => filePath.replace(/\.(?:[cm]?tsx?|jsx?)$/, "");
    const changedNoExt = stripTsExt(changed);
    const schemaImports = [
        ...module.controllers.flatMap((controller) => Object.values(controller.schemaImports ?? {})),
        ...(module.jobs ?? []).flatMap((job) => Object.values(job.schemaImports ?? {})),
    ];
    return schemaImports.some((specifier) => {
        const resolved = resolve(sourceDir, specifier);
        return resolved === changed || stripTsExt(resolved) === changedNoExt;
    });
}

async function runFocusedVerificationTests(root: string, tests: string[]): Promise<{
    executed: boolean;
    ok: boolean;
    exitCode: number | null;
}> {
    if (tests.length === 0) return { executed: false, ok: true, exitCode: null };
    const executable = process.versions.bun ? process.execPath : "bun";
    try {
        await execFileAsync(executable, ["--no-env-file", "test", ...tests], {
            cwd: root,
            encoding: "utf8",
            maxBuffer: 2 * 1024 * 1024,
        });
        return { executed: true, ok: true, exitCode: 0 };
    } catch (error) {
        const exitCode = error && typeof error === "object" && "code" in error && typeof error.code === "number"
            ? error.code : 1;
        return { executed: true, ok: false, exitCode };
    }
}

async function runDiffCheck(root: string): Promise<{ ok: boolean; exitCode: number }> {
    try {
        let hasHead = false;
        try {
            readGitOutput(root, ["rev-parse", "--verify", "HEAD"]);
            hasHead = true;
        } catch {
            hasHead = false;
        }
        await execFileAsync("git", ["-C", root, "diff", ...(hasHead ? [] : ["--cached"]), "--check"], {
            encoding: "utf8",
            maxBuffer: 512 * 1024,
        });
        return { ok: true, exitCode: 0 };
    } catch (error) {
        const exitCode = error && typeof error === "object" && "code" in error && typeof error.code === "number"
            ? error.code : 1;
        return { ok: false, exitCode };
    }
}

async function runVerify(args: AppToolArguments): Promise<ToolResult> {
    if (args.changed !== true) {
        throw new Error("app verify requires --changed; use app verify-plan --target <module> for a read-only plan");
    }
    const { root, sourceDir, outDir, loadedConfig, result } = await projectCompileConfig(args);
    const changed = await readChangedProjectFiles(root);
    const affectedModules = result.graph.modules
        .filter((module) => changed.some((path) => moduleOwnsChangedPath(module, result.graph, root, sourceDir, path)))
        .map((module) => module.name)
        .sort();
    const plans = await Promise.all(affectedModules.map((target) =>
        createVerificationPlan(root, result.graph, target, sourceDir)));
    const tests = [...new Set(plans.flatMap((plan) => plan.tests))].sort();
    const ratchet = await runGitGovernanceRatchet(root);
    const allDiagnostics = [...result.diagnostics, ...ratchet.diagnostics];
    const diagnosticError = allDiagnostics.some((diagnostic) => diagnostic.severity === "error");
    const artifactError = result.mismatches.length > 0;
    const database = checkAppDatabaseSources(root);
    const databaseError = database?.ok === false;
    const testsResult = diagnosticError || artifactError || databaseError
        ? { executed: false, ok: false, exitCode: null }
        : await runFocusedVerificationTests(root, tests);
    const diff = await runDiffCheck(root);
    const ok = !diagnosticError && !artifactError && !databaseError && ratchet.ok && testsResult.ok && diff.ok;
    const next = ok
        ? [["git", "diff", "--check"], ["supacloud", "app", "check", "--format", "json"]]
        : [["supacloud", "app", "doctor", "--format", "json"], ["supacloud", "app", "context", "--format", "json"]];
    if (args.markdown === true || args.format === "markdown") {
        const aspectReport = inspectApplicationAspects(result.graph, buildGovernanceInspectionOptions(loadedConfig));
        return textResult(
            formatGovernancePrSummaryMarkdown({
                ok,
                ...(loadedConfig.governance ? { profile: loadedConfig.governance } : {}),
                changedFiles: changed,
                affectedModules,
                diagnostics: allDiagnostics,
                ratchetOk: ratchet.ok,
                ...(ratchet.skipped === undefined ? {} : { ratchetSkipped: ratchet.skipped }),
                aspectReport,
            }),
            !ok,
        );
    }
    const payload = {
        version: 1,
        schema: "supacloud.vibecoding-verification.v1",
        ok,
        root,
        sourceRoot: sourceDir,
        generatedDir: outDir,
        changed,
        affectedModules,
        tests,
        plans,
        diagnostics: allDiagnostics,
        mismatches: result.mismatches,
        ...(database ? { database } : {}),
        checks: {
            compiler: { ok: !diagnosticError },
            generatedArtifacts: { ok: !artifactError },
            database: database ? { ok: !databaseError } : { ok: true, skipped: true },
            governanceRatchet: ratchet.skipped ? { ok: true, skipped: true } : { ok: ratchet.ok },
            focusedTests: testsResult,
            diffCheck: diff,
        },
        next,
    };
    if (args.format === "json") return textResult(JSON.stringify(payload, null, 2), !ok);
    const lines = [
        `app verify --changed: ${ok ? "PASS" : "FAIL"}`,
        `  changed: ${changed.join(", ") || "-"}`,
        `  affected modules: ${affectedModules.join(", ") || "-"}`,
        `  focused tests: ${tests.join(", ") || "-"}`,
        `  compiler: ${diagnosticError ? "FAIL" : "OK"}`,
        `  generated artifacts: ${artifactError ? "FAIL" : "OK"}`,
        `  governance ratchet: ${ratchet.skipped ? "SKIPPED" : ratchet.ok ? "OK" : "FAIL"}`,
        `  focused tests: ${testsResult.executed ? (testsResult.ok ? "OK" : `FAIL (exit ${testsResult.exitCode ?? 1})`) : "SKIPPED"}`,
        `  git diff --check: ${diff.ok ? "OK" : "FAIL"}`,
        ...allDiagnostics.map(formatDiagnostic),
        ...result.mismatches.map((path) => `generated artifact mismatch: ${path}`),
        ...plans.flatMap((plan) => plan.manual.map((item) => `manual: ${plan.target}: ${item}`)),
        "",
        ok ? "Changed-scope verification passed." : "Verification failed. Run app doctor/context for the next repair step.",
    ];
    return textResult(lines.join("\n"), !ok);
}

export async function runAppTool(request: AppToolArguments, options: AppToolOptions = {}): Promise<ToolResult> {
    if (request.events !== undefined || request.request_id !== undefined) {
        if (request.action !== "context" || !request.events?.trim() || !request.target?.trim()
            || !request.request_id || !/^[A-Za-z0-9._:-]{1,256}$/.test(request.request_id)
            || request.format !== "json" || request.write !== undefined) {
            throw new Error("Execution context requires app context, --target, --events, --request-id and --format json; --write is not supported");
        }
    }
    if (request.register_in !== undefined && request.action !== "generate") {
        throw new ScaffoldError("SCAFFOLD_OPTION_INVALID", "--register-in applies only to app generate");
    }
    if (request.dry_run !== undefined && request.action !== "generate" && request.action !== "graduate" && request.action !== "heal" && request.action !== "aspects") {
        throw new ScaffoldError("SCAFFOLD_OPTION_INVALID", "--dry-run applies only to app generate, app graduate, app heal, or app aspects");
    }
    if (request.database_url !== undefined && request.action !== "dev" && request.action !== "watch" && request.action !== "smoke") {
        throw new ScaffoldError("SCAFFOLD_OPTION_INVALID", "--database-url applies only to app dev --profile integration or app smoke");
    }
    if (request.changed !== undefined && request.action !== "verify") {
        throw new ScaffoldError("SCAFFOLD_OPTION_INVALID", "--changed applies only to app verify");
    }
    if (request.action === "promote") {
        const delegate = options.getApplications?.();
        if (!delegate) return textResult("App remote actions require a Management API context.", true);
        return runPromotion(request, options, delegate);
    }
    if (request.action === "release") {
        const delegate = options.getApplications?.();
        if (!delegate) return textResult("App remote actions require a Management API context.", true);
        return runAppRelease(request, options, delegate);
    }
    if (Object.hasOwn(REMOTE_APP_ACTIONS, request.action)) {
        const delegate = options.getApplications?.();
        if (!delegate) return textResult("App remote actions require a Management API context.", true);
        const promotionDiff = request.action === "diff"
            && request.source_ref !== undefined
            && request.source_environment_id !== undefined
            && request.source_release_id !== undefined;
        const action = promotionDiff ? "get_promotion_plan"
            : REMOTE_APP_ACTIONS[request.action as keyof typeof REMOTE_APP_ACTIONS];
        const { format, ...remoteRequest } = request;
        const resolvedId = request.id?.trim() || options.applicationId?.trim();
        const resolvedEnvironmentId = request.environment_id?.trim()
            || options.applicationEnvironmentId?.trim()
            || options.environment?.trim();
        const args = {
            ...remoteRequest,
            action,
            ref: request.ref ?? options.projectRef,
            ...(resolvedId ? { id: resolvedId } : {}),
            ...(resolvedEnvironmentId ? { environment_id: resolvedEnvironmentId } : {}),
        };
        validateToolArguments(APPLICATION_TOOL_SCHEMA, args);
        const result = await delegate(args);
        if (request.action === "evidence" && format !== "json" && !result.isError) {
            try {
                const payload: unknown = JSON.parse(result.content[0]!.text);
                if (payload === null || typeof payload !== "object"
                    || !("project_ref" in payload) || payload.project_ref !== args.ref
                    || !("application_id" in payload) || payload.application_id !== args.id
                    || !("environment_id" in payload) || payload.environment_id !== args.environment_id
                    || !("evidence" in payload)) throw new Error();
                if (payload.evidence === null) return textResult(
                    "DEPLOYMENT incomplete: no recorded evidence. Read runtime status and obtain authenticated smoke and recovery evidence.",
                );
                const evidence = parseDeploymentEvidence(payload.evidence);
                if (evidence.scope.project_ref !== args.ref || evidence.scope.application_id !== args.id
                    || evidence.scope.environment_id !== args.environment_id) throw new Error();
                return textResult(formatDeploymentEvidence(evidence));
            } catch {
                return textResult("DEPLOYMENT unknown: invalid or mismatched evidence; no mutation was attempted.", true);
            }
        }
        if (request.action === "history" && format !== "json") {
            return historyText(result, request, args.ref);
        }
        if ((request.action === "deploy-plan" || request.action === "diff") && format !== "json"
            && (request.action === "deploy-plan" || request.source_ref === undefined
                || request.source_environment_id === undefined || request.source_release_id === undefined)) {
            return formatRemoteDeployPlan(result);
        }
        if (request.action === "promote-plan" || (request.action === "diff"
            && request.source_ref !== undefined && request.source_environment_id !== undefined
            && request.source_release_id !== undefined)) {
            if (!result.isError && format !== "json") return formatPromotionPlan(result);
        }
        return (request.action === "transfer-plan" || request.action === "transfer") && format !== "json"
            ? formatReleaseTransfer(result) : format !== "json"
                ? formatWorkflowObservation(result, request.action) : result;
    }
    switch (request.action) {
        case "verify-plan": {
            if (!request.target?.trim()) throw new Error("verify-plan requires --target; it never defaults to a full test suite");
            const { root, sourceDir, result } = await projectCompileConfig(request);
            const plan = await createVerificationPlan(root, result.graph, request.target.trim(), sourceDir);
            const ready = plan.ready && !result.diagnostics.some(item => item.severity === "error");
            return textResult(JSON.stringify({ ...plan, ready, diagnostics: result.diagnostics }, null, 2), !ready);
        }
        case "infer": return runInference(request);
        case "verify": return runVerify(request);
        case "dev":
        case "watch": return runAppDev(request, options);
        case "plan":
        case "build": return runDelivery(request);
        case "init": return initProject(request);
        case "generate": {
            try { return await generateScaffold(request); }
            catch (error) {
                if (request.format !== "json") throw error;
                return textResult(JSON.stringify({
                    version: 1, ok: false,
                    code: error instanceof ScaffoldError ? error.code : "SCAFFOLD_FAILED",
                    message: error instanceof Error ? error.message : "Scaffold generation failed",
                }, null, 2), true);
            }
        }
        case "compile": return runCompile(request);
        case "check": return runCheck(request);
        case "graph": return runGraph(request);
        case "explain": return runExplain(request);
        case "aspects": return runAspectsTool(request);
        case "export-tools": return runExportTools(request);
        case "context": return runContext(request);
        case "lens": return runLens(request);
        case "doctor": return runDoctor(request, options);
        case "fix": return runFix(request);
        case "upgrade": return runUpgrade(request);
        case "split": return runSplit(request);
        case "client-sdk": return runClientSdk(request);
        case "contract-diff": return runContractDiff(request);
        case "sql-prepare": return runSqlPrepare(request);
        case "schema-diff": return runSchemaDiff(request);
        case "adopt-sql": {
            const root = resolve(request.root || process.cwd());
            const res = await adoptProjectSqlToZModel({
                root,
                ...(request.migrations_dir?.trim() ? { migrationsDir: request.migrations_dir.trim() } : {}),
                ...(request.zmodel?.trim() ? { zmodelPath: request.zmodel.trim() } : {}),
                ...(request.policies_dir?.trim() ? { policiesDir: request.policies_dir.trim() } : {}),
                write: request.write === true,
                force: request.force === true,
            });
            if (request.format === "json") {
                return textResult(JSON.stringify(res, null, 2));
            }
            return textResult([
                `SQL -> ZModel adoption (${res.dryRun ? "preview" : "write"}): ${res.modelsCount} model(s), ${res.enumsCount} enum(s) from ${res.scannedSqlFiles.length} migration file(s)`,
                ...(res.customPolicyFiles.length > 0 ? [`  composite SQL policy files: ${res.customPolicyFiles.join(", ")}`] : []),
                ...(res.warnings.length > 0 ? [`  warnings: ${res.warnings.join("; ")}`] : []),
                ...(res.writtenFiles.length > 0 ? [`  wrote: ${res.writtenFiles.join(", ")}`] : ["", res.zmodel.trimEnd()]),
            ].join("\n"));
        }
        case "sync-manifest": {
            const root = resolve(request.root || process.cwd());
            const res = await syncProjectDeployManifest({
                root,
                ...(request.manifest_path?.trim() ? { manifestPath: request.manifest_path.trim() } : {}),
                write: request.write === true,
            });
            if (request.format === "json") {
                return textResult(JSON.stringify(res, null, 2));
            }
            return textResult([
                `Deploy manifest sync (${res.manifestPath}, ${res.dryRun ? "preview" : "write"}): ${res.changed ? `drift converged (${res.driftReasons.join(", ")})` : "already in sync"}`,
                ...(res.writtenFile ? [`  wrote: ${res.writtenFile}`] : []),
            ].join("\n"));
        }
        case "graduate": return runGraduate(request);
        case "heal": return runHeal(request);
        case "smoke": return runSmoke(request);
        default:
            return textResult(`Unknown app action: ${String(request.action)}`, true);
    }
}

export function registerAppTools(server: ToolServer, options: AppToolOptions = {}): void {
    registerTool(server,
        "app",
        "Application authoring and delivery. Plan is read-only; build, upload and configure never deploy. Deploy/rollback explicitly activate a release; rollback never downgrades schema.",
        {
            ...REMOTE_APP_SCHEMA,
            action: withDescription(stringEnum(["init", "generate", "infer", "dev", "watch", "verify-plan", "verify", "compile", "check", "graph", "explain", "aspects", "export-tools", "context", "lens", "doctor", "fix", "heal", "smoke", "upgrade", "split", "client-sdk", "contract-diff", "sql-prepare", "schema-diff", "adopt-sql", "sync-manifest", "graduate",
                "plan", "build", "release", "upload", "configure", "transfer-plan", "transfer", "promote-plan", "deploy", "deploy-plan", "diff", "status", "evidence", "rollback", "rollback-plan", "history", "reconcile", "retire", "logs",
                "preview-plan", "preview", "previews", "preview-list", "preview-create", "preview-status", "preview-cleanup", "preview-pr",
                "preview-reconcile", "promote", "promote-status", "promote-reconcile"]), "App action; promote obtains and verifies its plan before one mutation request"),
            kind: optional(stringEnum(["module", "command", "query", "controller", "job", "contract", "aspect", "resource", "feature", "slice", "members", "job-slice", "tx-command", "delivery-host"]), "[generate] Scaffold kind"),
            template: optional(stringEnum(["minimal", "client", "command", "model-command", "fullstack", "enterprise-vibecoding"]), "[init] minimal (default) is the compiler/Effect + Vite frontend full-stack starter; client is @supabase/supabase-js only; fullstack is UI + Auth + RLS + AppHost; enterprise-vibecoding is the full Round 1-4 enterprise Vibecoding golden blueprint; command is the native-SQL reference; model-command adds ZenStack HTTP/worker commands"),
            governance: optional(stringEnum(["starter", "standard", "enterprise"]), "[init/upgrade] Progressive governance profile (starter | standard | enterprise; default standard)"),
            frontend: optional(stringEnum([...FRONTEND_FRAMEWORKS]), "[init/generate slice/members] Frontend framework (react | vue | svelte | none)"),
            name: optional(Type.String(), "[init/generate] Project or object name"),
            model: optional(Type.String(), "[generate slice] ZenStack model name from zenstack/schema.zmodel"),
            models: optional(Type.String(), "[generate tx-command] Comma-separated participating ZModel names (at least 2)"),
            ops: optional(Type.String(), "[generate slice] Comma-separated slice operations (list,detail,create,update,delete,approve)"),
            storage_bucket: optional(Type.String(), "[generate slice] Optional private Storage bucket name to create with tenant/owner RLS + signed upload UI"),
            with_relations: optional(Type.Boolean(), "[generate slice] Include outgoing FK dropdowns and incoming related child rows UI"),
            compact: optional(Type.Boolean(), "[generate slice] Combine commands/controller/module into one <slug>.feature.ts file for starter ergonomics"),
            aspects: optional(Type.Boolean(), "[explain] Inspect compile-time aspect onion weaving and skipAspects exemptions"),
            diff: optional(Type.Boolean(), "[aspects / explain --aspects] Render Metalama-style before/after woven aspect unified diffs"),
            materialize: optional(Type.Boolean(), "[aspects] Materialize implicit fabrics/policies into explicit aspects arrays (dry-run unless --write)"),
            strip_config: optional(Type.Boolean(), "[aspects --materialize] Strip woven fabrics/policies from config and decorator cascades"),
            metrics: optional(Type.Boolean(), "[aspects] Compute deterministic AST code metrics (LOC, statements, cyclomatic complexity, parameters, deps)"),
            markdown: optional(Type.Boolean(), "[verify] Render a PR-ready Markdown governance scorecard"),
            promote_candidates: optional(Type.Boolean(), "[graduate] Promote unapplied db/migration-candidates/*.sql into supabase/migrations/ in parent-before-child FK order"),
            zmodel: optional(Type.String(), "[generate slice/schema-diff/adopt-sql] Project-relative ZModel schema path (default: zenstack/schema.zmodel)"),
            migrations_dir: optional(Type.String(), "[schema-diff/adopt-sql] Migrations directory (default: supabase/migrations)"),
            policies_dir: optional(Type.String(), "[schema-diff/adopt-sql] Composite SQL policies directory (default: db/policies)"),
            out_file: optional(Type.String(), "[schema-diff] Explicit relative SQL output path when --write is set"),
            module: optional(Type.String(), "[generate] Target feature module; inferred when the project has one top-level module"),
            permission: optional(Type.String(), "[generate feature/slice] Explicit approval permission; not inferred from name"),
            read_permission: optional(Type.String(), "[generate feature/slice] Explicit read permission; not inferred from name"),
            rpc: optional(Type.String(), "[generate feature/slice] Explicit durable RPC capability; must be registered by the host"),
            database_source: optional(Type.String(), "[generate feature] Project-relative database source path"),
            database_table: optional(Type.String(), "[generate feature] Schema-qualified table owned by the feature"),
            database_type: optional(Type.String(), "[generate feature] Exported row type derived from the database source"),
            dir: optional(Type.String(), "[generate] Feature root directory (default: src/features)"),
            force: optional(Type.Boolean(), "[generate] Overwrite a single regular file; resource/feature/controller never overwrite"),
            dry_run: optional(Type.Boolean(), "[generate] Validate and preview the complete change set without writing"),
            register_in: optional(Type.String(), "[generate] Existing parent module file for module/resource/feature; uses the compiler AST editor"),
            root: optional(Type.String(), "[dev/plan/build/release/compile/check] Project directory containing supacloud.config.ts (default: current directory)"),
            include: optional(Type.String(), "[dev/compile/check] Comma-separated glob patterns for source files"),
            out_dir: optional(Type.String(), "[dev/compile/plan/build/export-tools] Output directory (default: configured outDir)"),
            strict: optional(Type.Boolean(), "[dev/compile/check] Promote warnings to errors"),
            format: optional(stringEnum(["text", "json", "markdown"]), "[*] Output format (default: text)"),
            profile: optional(stringEnum(["fast", "integration", "lite"]), "[dev] Run dev, dev:integration, or local SupaCloud Lite + AppHost stack"),
            once: optional(Type.Boolean(), "[dev] Validate and report once without watching"),
            watch: optional(Type.Boolean(), "[dev] Watch for changes (default: true; --once disables)"),
            database_url: optional(Type.String(), "[dev/smoke] Explicit database URL; watch/once only inspect its shape"),
            max_rounds: optional(Type.Number({ minimum: 1, maximum: 5, multipleOf: 1 }), "[heal] Maximum self-heal convergence rounds (1..5, default 3)"),
            apply_schema_diff: optional(Type.Boolean(), "[heal] Apply additive forward ZModel schema-diff migration when drift exists"),
            verify_tests: optional(Type.Boolean(), "[heal] Run matching slice/feature unit tests after applying heal fixes"),
            api_url: optional(Type.String(), "[smoke] Target API base URL for live health and fail-closed auth probe"),
            lite_url: optional(Type.String(), "[heal/smoke] SupaCloud Lite URL for live runtime preview and RLS schema verification"),
            auth_url: optional(Type.String(), "[smoke] Target GoTrue Auth URL for health and fail-closed probe"),
            functions_url: optional(Type.String(), "[smoke] Target Edge Functions base URL for CORS/preflight probe"),
            dist_dir: optional(Type.String(), "[smoke] Built frontend output directory (default: web/dist or dist)"),
            max_js_chunk_bytes: optional(Type.Number({ minimum: 1024 }), "[smoke] Maximum byte budget per emitted JS chunk"),
            reject_dist_placeholders: optional(Type.Boolean(), "[smoke] Fail when built assets still contain ci-placeholder-* tokens"),
            verify_agent_discovery: optional(Type.Boolean(), "[smoke] Verify built llms.txt and .well-known/model-context.json match generated artifacts"),
            oidc_client_id: optional(Type.String(), "[smoke] Verify OIDC OAuth 2.1 PKCE S256 login round-trip against auth_url/lite_url"),
            browser_smoke: optional(Type.Boolean(), "[smoke] Serve built dist on loopback with runtime-config and run headless Playwright smoke"),
            smoke_selector: optional(Type.String(), "[smoke] CSS selector required during --browser-smoke"),
            target: optional(Type.String(), "[explain/context/lens/verify-plan] Provider class name / token name / command name / job name / module name"),
            detail: optional(Type.Boolean(), "[lens] Include the per-node value payload (larger output)"),
            changed: optional(Type.Boolean(), "[verify] Read changed files from Git and run only affected focused tests"),
            events: optional(Type.String(), "[context] Project-relative execution metadata JSON or generated JSON-lines file"),
            request_id: optional(Type.String(), "[context] Opaque request ID or Workflow run ID selected from --events"),
            fix: optional(Type.String(), "[fix] Path to a DiagnosticFix JSON file produced by `doctor --format json`"),
            from_doctor: optional(Type.String(), "[fix] Read one fix from a doctor --format json output"),
            fix_index: optional(Type.Number({ minimum: 0, multipleOf: 1 }), "[fix] Zero-based fixPlan index used with --from-doctor"),
            write: optional(Type.Boolean(), "[fix/upgrade/client-sdk] Write changes or generated SDK files to disk (default: preview only)"),
            skip_build: optional(Type.Boolean(), "[release] Reuse --manifest_path instead of running the local delivery build"),
            lang: optional(stringEnum(["python", "go", "dart"]), "[client-sdk] Target client language"),
            catalog: optional(Type.String(), "[client-sdk] Path to data-catalog.json"),
            openapi: optional(Type.String(), "[client-sdk] Path to OpenAPI JSON document"),
            baseline_openapi: optional(Type.String(), "[contract-diff] Baseline OpenAPI JSON path"),
            current_openapi: optional(Type.String(), "[contract-diff] Current OpenAPI JSON path"),
            baseline_asyncapi: optional(Type.String(), "[contract-diff] Baseline AsyncAPI JSON path"),
            current_asyncapi: optional(Type.String(), "[contract-diff] Current AsyncAPI JSON path"),
            baseline_catalog: optional(Type.String(), "[contract-diff] Baseline DataCatalog JSON path"),
            current_catalog: optional(Type.String(), "[contract-diff] Current DataCatalog JSON path"),
            baseline_graphql: optional(Type.String(), "[contract-diff] Baseline GraphQL SDL path"),
            current_graphql: optional(Type.String(), "[contract-diff] Current GraphQL SDL path"),
            baseline_rls: optional(Type.String(), "[contract-diff] Baseline RLS snapshot JSON path"),
            current_rls: optional(Type.String(), "[contract-diff] Current RLS snapshot JSON path"),
            cache_path: optional(Type.String(), "[sql-prepare] SQL prepare cache path (default: .supacloud/sql-prepare-cache.json)"),
            offline: optional(Type.Boolean(), "[sql-prepare] Verify SQL against offline cache without connecting to PostgreSQL"),
            schema_hash: optional(Type.String(), "[sql-prepare] Expected ZModel schema hash for drift check"),
            package_name: optional(Type.String(), "[client-sdk] Package/module name for generated client"),
            with_tests: optional(Type.Boolean(), "[generate feature] Also scaffold a @supacloud/testing test file"),
        },
        (request) => runAppTool(request, options),
    );
}

const APP_ALIAS_ACTIONS = ["generate", "verify", "compile", "check", "graph", "explain", "aspects", "context", "doctor", "fix", "heal", "smoke", "split", "schema-diff", "graduate"] as const;

/**
 * Promotes the single-entry development verbs to top-level commands so an AI or
 * developer does not need to remember the `app` namespace. The `app` tool and
 * these aliases share one implementation and one execution-policy classification.
 */
export function registerAppAliases(server: ToolServer): void {
    const schema: ToolSchema = {
        kind: optional(stringEnum(["module", "command", "query", "controller", "job", "contract", "aspect", "resource", "feature", "slice", "members", "job-slice", "tx-command", "delivery-host"]), "[generate] Scaffold kind"),
        name: optional(Type.String(), "[generate] Object name"),
        model: optional(Type.String(), "[generate slice] ZenStack model name from zenstack/schema.zmodel"),
        models: optional(Type.String(), "[generate tx-command] Comma-separated participating ZModel names (at least 2)"),
        ops: optional(Type.String(), "[generate slice] Comma-separated slice operations (list,detail,create,update,delete,approve)"),
        storage_bucket: optional(Type.String(), "[generate slice] Optional private Storage bucket name to create with tenant/owner RLS + signed upload UI"),
        with_relations: optional(Type.Boolean(), "[generate slice] Include outgoing FK dropdowns and incoming related child rows UI"),
        compact: optional(Type.Boolean(), "[generate slice] Combine commands/controller/module into one <slug>.feature.ts file"),
        aspects: optional(Type.Boolean(), "[explain] Inspect compile-time aspect onion weaving and skipAspects exemptions"),
        diff: optional(Type.Boolean(), "[aspects / explain --aspects] Render Metalama-style before/after woven aspect unified diffs"),
        materialize: optional(Type.Boolean(), "[aspects] Materialize implicit fabrics/policies into explicit aspects arrays"),
        strip_config: optional(Type.Boolean(), "[aspects --materialize] Strip woven fabrics/policies from config and decorator cascades"),
        "strip-config": optional(Type.Boolean(), "[aspects --materialize] CLI alias of strip_config"),
        metrics: optional(Type.Boolean(), "[aspects] Compute deterministic AST code metrics"),
        markdown: optional(Type.Boolean(), "[verify] Render a PR-ready Markdown governance scorecard"),
        promote_candidates: optional(Type.Boolean(), "[graduate] Promote unapplied db/migration-candidates/*.sql into supabase/migrations/ in parent-before-child FK order"),
        "promote-candidates": optional(Type.Boolean(), "[graduate] CLI alias of promote_candidates"),
        zmodel: optional(Type.String(), "[generate slice/schema-diff] Project-relative ZModel schema path (default: zenstack/schema.zmodel)"),
        migrations_dir: optional(Type.String(), "[schema-diff] Migrations directory (default: supabase/migrations)"),
        out_file: optional(Type.String(), "[schema-diff] Explicit relative SQL output path when --write is set"),
        frontend: optional(stringEnum([...FRONTEND_FRAMEWORKS]), "[generate slice] Frontend UI panel framework override (react | vue | svelte | none)"),
        module: optional(Type.String(), "[generate] Target feature module"),
        permission: optional(Type.String(), "[generate feature/slice] Explicit approval permission; not inferred from name"),
        read_permission: optional(Type.String(), "[generate feature/slice] Explicit read permission; not inferred from name"),
        rpc: optional(Type.String(), "[generate feature/slice] Explicit durable RPC capability; must be registered by the host"),
        database_source: optional(Type.String(), "[generate feature] Project-relative database source path"),
        database_table: optional(Type.String(), "[generate feature] Schema-qualified table owned by the feature"),
        database_type: optional(Type.String(), "[generate feature] Exported row type derived from the database source"),
        dir: optional(Type.String(), "[generate] Feature root directory (default: src/features)"),
        force: optional(Type.Boolean(), "[generate] Overwrite a single regular file; resource/feature/controller never overwrite"),
        dry_run: optional(Type.Boolean(), "[generate] Validate and preview the complete change set without writing"),
        "dry-run": optional(Type.Boolean(), "[generate] CLI alias of dry_run"),
        register_in: optional(Type.String(), "[generate] Existing parent module file for module/resource/feature; uses the compiler AST editor"),
        "register-in": optional(Type.String(), "[generate] CLI alias of register_in"),
        root: optional(Type.String(), "Project directory containing supacloud.config.ts (default: current directory)"),
        include: optional(Type.String(), "[compile/check] Comma-separated glob patterns for source files"),
        out_dir: optional(Type.String(), "[compile/export-tools] Output directory (default: <root>/generated)"),
        strict: optional(Type.Boolean(), "[compile/check] Promote warnings to errors"),
        format: optional(stringEnum(["text", "json", "markdown"]), "Output format (default: text)"),
        target: optional(Type.String(), "[explain/context] Provider class name / token name / command name / job name / module name"),
        changed: optional(Type.Boolean(), "[verify] Read changed files from Git and run only affected focused tests"),
        events: optional(Type.String(), "[context] Project-relative execution metadata JSON or generated JSON-lines file"),
        request_id: optional(Type.String(), "[context] Opaque request ID or Workflow run ID selected from --events"),
        fix: optional(Type.String(), "[fix] Path to a DiagnosticFix JSON file produced by `doctor --format json`"),
        from_doctor: optional(Type.String(), "[fix] Read one fix from a doctor --format json output"),
        fix_index: optional(Type.Number({ minimum: 0, multipleOf: 1 }), "[fix] Zero-based fixPlan index used with --from-doctor"),
        write: optional(Type.Boolean(), "[fix/heal] Write fixes to disk (default: preview only)"),
        max_rounds: optional(Type.Number({ minimum: 1, maximum: 5, multipleOf: 1 }), "[heal] Maximum self-heal convergence rounds (1..5, default 3)"),
        "max-rounds": optional(Type.Number({ minimum: 1, maximum: 5, multipleOf: 1 }), "[heal] CLI alias of max_rounds"),
        apply_schema_diff: optional(Type.Boolean(), "[heal] Apply additive forward ZModel schema-diff migration when drift exists"),
        "apply-schema-diff": optional(Type.Boolean(), "[heal] CLI alias of apply_schema_diff"),
        verify_tests: optional(Type.Boolean(), "[heal] Run matching slice/feature unit tests after applying heal fixes"),
        "verify-tests": optional(Type.Boolean(), "[heal] CLI alias of verify_tests"),
        api_url: optional(Type.String(), "[smoke] Target API base URL for live health and fail-closed auth probe"),
        "api-url": optional(Type.String(), "[smoke] CLI alias of api_url"),
        lite_url: optional(Type.String(), "[heal/smoke] SupaCloud Lite URL for live runtime preview and RLS schema verification"),
        "lite-url": optional(Type.String(), "[heal/smoke] CLI alias of lite_url"),
        auth_url: optional(Type.String(), "[smoke] Target GoTrue Auth URL for health and fail-closed probe"),
        "auth-url": optional(Type.String(), "[smoke] CLI alias of auth_url"),
        functions_url: optional(Type.String(), "[smoke] Target Edge Functions base URL for CORS/preflight probe"),
        "functions-url": optional(Type.String(), "[smoke] CLI alias of functions_url"),
        database_url: optional(Type.String(), "[smoke] Explicit PostgreSQL database URL"),
        "database-url": optional(Type.String(), "[smoke] CLI alias of database_url"),
        dist_dir: optional(Type.String(), "[smoke] Built frontend output directory (default: web/dist or dist)"),
        "dist-dir": optional(Type.String(), "[smoke] CLI alias of dist_dir"),
        max_js_chunk_bytes: optional(Type.Number({ minimum: 1024 }), "[smoke] Maximum byte budget per emitted JS chunk"),
        "max-js-chunk-bytes": optional(Type.Number({ minimum: 1024 }), "[smoke] CLI alias of max_js_chunk_bytes"),
        reject_dist_placeholders: optional(Type.Boolean(), "[smoke] Fail when built assets still contain ci-placeholder-* tokens"),
        "reject-dist-placeholders": optional(Type.Boolean(), "[smoke] CLI alias of reject_dist_placeholders"),
        verify_agent_discovery: optional(Type.Boolean(), "[smoke] Verify built llms.txt and .well-known/model-context.json match generated artifacts"),
        "verify-agent-discovery": optional(Type.Boolean(), "[smoke] CLI alias of verify_agent_discovery"),
        oidc_client_id: optional(Type.String(), "[smoke] Verify OIDC OAuth 2.1 PKCE S256 login round-trip against auth_url/lite_url"),
        "oidc-client-id": optional(Type.String(), "[smoke] CLI alias of oidc_client_id"),
        browser_smoke: optional(Type.Boolean(), "[smoke] Serve built dist on loopback with runtime-config and run headless Playwright smoke"),
        "browser-smoke": optional(Type.Boolean(), "[smoke] CLI alias of browser_smoke"),
        smoke_selector: optional(Type.String(), "[smoke] CSS selector required during --browser-smoke"),
        "smoke-selector": optional(Type.String(), "[smoke] CLI alias of smoke_selector"),
    };
    for (const action of APP_ALIAS_ACTIONS) {
        registerTool(server, action, `Top-level alias of \`app ${action}\`.`, schema,
            (request) => runAppTool({ ...request, action } as AppToolArguments));
    }
}

// For testing and internal reuse
export const __internal = {
    pascalName,
    camelName,
    formatGraphText,
    reverseDependencies,
    readChangedProjectFiles,
};
