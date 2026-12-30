import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { ApplicationActivationHistorySchema, parseApplicationActivationHistory } from "@supacloud/delivery";
import { parseApplicationDeployPlan } from "@supacloud/delivery";
import { parseApplicationReleaseTransferPlan, parseApplicationReleaseTransferResult, parseApplicationPromotionPlan } from "@supacloud/delivery";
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
import { buildToolDefinitions, type AppManifest } from "./app-tool-export";
import { checkAppDatabaseSources } from "./app-database-check";
import { APPLICATION_TOOL_SCHEMA } from "./application-tools";
import { ApplicationConfigurationIdSchema, ApplicationIdSchema } from "./application-schemas";
import { parseApplicationConfigurationWrite } from "@supacloud/delivery";
import { RELEASE_CONTROL_RESPONSE_SCHEMA, releaseControlFailure, releaseControlSuccess } from "./release-control-response";
import {
    ApplicationPromotionResultSchema, parsePreviewReceipt, parsePreviewList, parsePromotionStatus,
} from "./application-workflow-schemas";
import { buildSliceScaffold, parseSliceOperations, splitCompactSlice, syncSliceDbModulesContent, syncSliceSupacloudConfig } from "./app-slice";
import { applyScaffoldWrites, planScaffoldWrites, scaffoldPath, ScaffoldError, type ScaffoldWrite } from "./app-scaffold-writes";
import {
    type AppToolArguments,
    type AppToolOptions,
    type ToolResult,
    buildGovernanceInspectionOptions,
    collectTsFilesRecursive,
    parseInclude,
    projectCompileConfig,
    textResult,
} from "./app-tools-scaffolds";

async function readManifest(root: string, args: AppToolArguments): Promise<AppManifest> {
    const config = await loadSupacloudConfig(root);
    const outDir = args.out_dir ? resolve(root, args.out_dir) : resolveSupacloudConfig(config, root).outDir;
    const manifestPath = join(outDir, "app.manifest.json");
    if (!existsSync(manifestPath)) {
        throw new Error(`Manifest not found: ${manifestPath}（先运行 app compile 生成）`);
    }
    const parsed = JSON.parse(await readFile(manifestPath, "utf8")) as AppManifest;
    if (!Array.isArray(parsed.modules)) {
        throw new Error(`Invalid manifest: ${manifestPath}`);
    }
    return parsed;
}

export function formatGraphText(manifest: AppManifest): string {
    const lines: string[] = [`application (${manifest.modules.length} module(s))`];
    for (const module of manifest.modules) {
        lines.push(`└─ ${module.name} (${module.file}:${module.line})`);
        if (module.imports.length > 0) lines.push(`   imports: ${module.imports.join(", ")}`);
        for (const provider of module.providers) {
            lines.push(`   provider: ${provider.token} (${provider.kind}, scope=${provider.scope})`);
        }
        for (const controller of module.controllers) {
            lines.push(`   controller: ${controller.className} ${controller.path} (scope=${controller.scope})`);
            for (const route of controller.routes) {
                lines.push(`     route: ${route.method} ${route.path} -> ${route.handler}`);
            }
        }
        for (const command of module.commands) {
            lines.push(`   command: ${command.name} (${command.className})`);
        }
        for (const query of module.queries) {
            lines.push(`   query: ${query.name} (${query.className})`);
        }
        for (const job of module.jobs ?? []) {
            lines.push(`   job: ${job.name} (${job.className})`);
        }
        if (module.exports.length > 0) lines.push(`   exports: ${module.exports.join(", ")}`);
    }
    if (manifest.externalTokens.length > 0) {
        lines.push(`externalTokens: ${manifest.externalTokens.join(", ")}`);
    }
    return lines.join("\n");
}

export async function runGraph(args: AppToolArguments): Promise<ToolResult> {
    const root = resolve(args.root || process.cwd());
    const manifest = await readManifest(root, args);
    if (args.format === "json") return textResult(JSON.stringify(manifest, null, 2));
    return textResult(formatGraphText(manifest));
}

/** token -> dependent provider/controller module and name (reverse index). */
export function reverseDependencies(manifest: AppManifest, token: string): string[] {
    const dependents: string[] = [];
    for (const module of manifest.modules) {
        for (const provider of module.providers) {
            if (provider.token !== token && provider.deps.includes(token)) {
                dependents.push(`${module.name}/${provider.token}`);
            }
        }
        for (const controller of module.controllers) {
            if (controller.deps.includes(token)) {
                dependents.push(`${module.name}/${controller.className}`);
            }
        }
    }
    return dependents;
}

function explainProvider(manifest: AppManifest, module: ModuleNode, index: number): string {
    const provider = module.providers[index];
    if (!provider) throw new Error("Provider does not exist in the manifest");
    const lines = [
        `对象: ${provider.token}`,
        `类型: provider (${provider.kind})`,
        `所属模块: ${module.name}`,
        `scope: ${provider.scope}`,
        `位置: ${provider.file}:${provider.line}`,
        `deps: ${provider.deps.length > 0 ? provider.deps.join(", ") : "(none)"}`,
    ];
    if (provider.useClass) lines.push(`useClass: ${provider.useClass}`);
    if (provider.useFactoryName) lines.push(`useFactory: ${provider.useFactoryName}`);
    if (provider.useExisting) lines.push(`useExisting: ${provider.useExisting}`);
    lines.push(`exported: ${provider.exported}`);
    const dependents = reverseDependencies(manifest, provider.token);
    lines.push(`被依赖: ${dependents.length > 0 ? dependents.join(", ") : "(none)"}`);
    return lines.join("\n");
}

function explainController(_manifest: AppManifest, module: ModuleNode, index: number): string {
    const controller = module.controllers[index];
    if (!controller) throw new Error("Controller does not exist in the manifest");
    const lines = [
        `对象: ${controller.className}`,
        "类型: controller",
        `所属模块: ${module.name}`,
        `路径: ${controller.path}`,
        `scope: ${controller.scope}`,
        `deps: ${controller.deps.length > 0 ? controller.deps.join(", ") : "(none)"}`,
    ];
    if (controller.fabric) {
        lines.push(`typeFabric: weave=${controller.fabric.weave?.length ?? 0}, verify=${Object.keys(controller.fabric.verify ?? {}).length}`);
    }
    for (const route of controller.routes) {
        const aspectSuffix = route.aspects && route.aspects.length > 0
            ? ` [aspects: ${route.aspects.map((a) => a.name).join(" -> ")}]`
            : "";
        const contractSuffix = route.contracts && route.contracts.length > 0
            ? ` [contracts: ${route.contracts.map((c) => c.path).join(", ")}]`
            : "";
        lines.push(`路由: ${route.method} ${controller.path}${route.path} -> ${route.handler}${aspectSuffix}${contractSuffix}`);
    }
    return lines.join("\n");
}

export async function runAspectsTool(args: AppToolArguments): Promise<ToolResult> {
    const { root, sourceDir, outDir, loadedConfig, result } = await projectCompileConfig(args);
    const target = args.target?.trim();
    if (args.metrics === true) {
        const srcFiles: Array<{ file: string; content: string }> = [];
        await collectTsFilesRecursive(sourceDir, sourceDir, srcFiles);
        const report = await computeApplicationCodeMetrics({
            graph: result.graph,
            sourceFiles: srcFiles,
        });
        const filteredOps = target
            ? report.operations.filter((op) =>
                op.module.toLowerCase().includes(target.toLowerCase())
                || op.name.toLowerCase().includes(target.toLowerCase())
                || op.ownerClass.toLowerCase().includes(target.toLowerCase()))
            : report.operations;
        if (args.format === "json") {
            return textResult(JSON.stringify(target ? { ...report, operations: filteredOps } : report, null, 2));
        }
        const lines = [
            `AST Code Metrics (modules=${report.modules.length}, classes=${report.classes.length}, operations=${filteredOps.length}, maxCC=${report.totals.maxCyclomaticComplexity}, totalLOC=${report.totals.linesOfCode})`,
            ...filteredOps.map((op) => `  - [${op.module}] ${op.kind} ${op.name}: LOC=${op.linesOfCode}, stmts=${op.statements}, CC=${op.cyclomaticComplexity}, params=${op.parameters}`),
        ];
        return textResult(lines.join("\n"));
    }
    if (args.materialize === true) {
        const stripConfigPolicies = args.strip_config === true || args["strip-config"] === true;
        const dryRun = args.write !== true || args.dry_run === true;
        const mat = await materializeProjectAspects({
            rootDir: sourceDir,
            projectDir: root,
            outDir,
            ...(loadedConfig.defaultAspects ? { defaultAspects: loadedConfig.defaultAspects } : {}),
            ...(loadedConfig.aspectPolicies ? { aspectPolicies: loadedConfig.aspectPolicies } : {}),
            ...(loadedConfig.aspectRules ? { aspectRules: loadedConfig.aspectRules } : {}),
            ...(loadedConfig.fabrics ? { fabrics: loadedConfig.fabrics } : {}),
            ...(loadedConfig.contracts ? { contracts: loadedConfig.contracts } : {}),
            ...(loadedConfig.strictExplicitAspectOrder !== undefined
                ? { strictExplicitAspectOrder: loadedConfig.strictExplicitAspectOrder }
                : {}),
            stripConfigPolicies,
            dryRun,
        });
        if (args.format === "json") {
            return textResult(JSON.stringify(mat, null, 2));
        }
        const changed = mat.files.filter((f) => f.changed);
        const lines = [
            `Aspect Materialization (${mat.dryRun ? "dry-run" : "written"}): ${mat.operationsMaterialized} operation(s), ${changed.length} file(s) changed`,
            ...changed.map((f) => f.unifiedDiff),
        ];
        return textResult(lines.join("\n\n"));
    }
    if (args.diff === true) {
        const report = renderAspectDiffPreview(result.graph, target ? { target } : {});
        return textResult(
            args.format === "json"
                ? JSON.stringify(report, null, 2)
                : formatAspectDiffText(report),
        );
    }
    const report = inspectApplicationAspects(
        result.graph,
        {
            ...buildGovernanceInspectionOptions(loadedConfig),
            ...(loadedConfig.aspectPolicies ? { aspectPolicies: loadedConfig.aspectPolicies } : {}),
        },
        target,
    );
    return textResult(
        args.format === "json"
            ? JSON.stringify(report, null, 2)
            : formatAspectInspectionText(report),
    );
}

export async function runExplain(args: AppToolArguments): Promise<ToolResult> {
    if (args.aspects === true && args.diff === true) {
        const { result } = await projectCompileConfig(args);
        const target = args.target?.trim();
        const report = renderAspectDiffPreview(result.graph, target ? { target } : {});
        return textResult(
            args.format === "json"
                ? JSON.stringify(report, null, 2)
                : formatAspectDiffText(report),
        );
    }
    if (args.aspects === true) {
        const { loadedConfig, result } = await projectCompileConfig(args);
        const report = inspectApplicationAspects(
            result.graph,
            {
                ...buildGovernanceInspectionOptions(loadedConfig),
                ...(loadedConfig.aspectPolicies ? { aspectPolicies: loadedConfig.aspectPolicies } : {}),
            },
            args.target?.trim(),
        );
        return textResult(
            args.format === "json"
                ? JSON.stringify(report, null, 2)
                : formatAspectInspectionText(report),
        );
    }
    const target = args.target?.trim();
    if (!target) throw new Error("app explain requires --target（provider 类名 / token 名 / command 名 / job 名）");
    const root = resolve(args.root || process.cwd());
    const manifest = await readManifest(root, args);

    for (const module of manifest.modules) {
        const job = module.jobs?.find(
            (entry) => entry.name === target || entry.className === target,
        );
        if (job) {
            const lines = [
                `对象: ${job.name}`,
                "类型: job",
                `所属模块: ${module.name}`,
                `类: ${job.className}`,
                `scope: ${job.scope}`,
            ];
            if (job.mode) lines.push(`mode: ${job.mode}`);
            if (job.timeoutSec !== undefined) lines.push(`timeoutSec: ${job.timeoutSec}`);
            if (job.maxAttempts !== undefined) lines.push(`maxAttempts: ${job.maxAttempts}`);
            if (job.idempotency) lines.push(`idempotency: ${job.idempotency}`);
            if (job.aspects && job.aspects.length > 0) {
                lines.push(`aspects: ${job.aspects.map((a) => a.name).join(" -> ")}`);
            }
            if (job.contracts && job.contracts.length > 0) {
                lines.push(`contracts: ${job.contracts.map((c) => c.path).join(", ")}`);
            }
            const dependents = reverseDependencies(manifest, job.className);
            lines.push(`被依赖: ${dependents.length > 0 ? dependents.join(", ") : "(none)"}`);
            return textResult(lines.join("\n"));
        }

        const providerIndex = module.providers.findIndex(
            (provider) => provider.token === target || provider.useClass === target,
        );
        if (providerIndex >= 0) return textResult(explainProvider(manifest, module, providerIndex));

        const controllerIndex = module.controllers.findIndex(
            (controller) => controller.className === target,
        );
        if (controllerIndex >= 0) return textResult(explainController(manifest, module, controllerIndex));

        const command = module.commands.find(
            (entry) => entry.name === target || entry.className === target,
        );
        if (command) {
            const lines = [
                `对象: ${command.name}`,
                "类型: command",
                `所属模块: ${module.name}`,
                `类: ${command.className}`,
            ];
            if (command.permission) lines.push(`permission: ${command.permission}`);
            if (command.transaction) lines.push(`transaction: ${command.transaction}`);
            if (command.audit) lines.push(`audit: ${command.audit}`);
            if (command.idempotency) lines.push(`idempotency: ${command.idempotency}`);
            if (command.aspects && command.aspects.length > 0) {
                lines.push(`aspects: ${command.aspects.map((a) => a.name).join(" -> ")}`);
            }
            if (command.contracts && command.contracts.length > 0) {
                lines.push(`contracts: ${command.contracts.map((c) => c.path).join(", ")}`);
            }
            const dependents = reverseDependencies(manifest, command.className);
            lines.push(`被依赖: ${dependents.length > 0 ? dependents.join(", ") : "(none)"}`);
            return textResult(lines.join("\n"));
        }

        const query = module.queries.find(
            (entry) => entry.name === target || entry.className === target,
        );
        if (query) {
            return textResult([
                `对象: ${query.name}`,
                "类型: query",
                `所属模块: ${module.name}`,
                `类: ${query.className}`,
            ].join("\n"));
        }
    }

    for (const module of manifest.modules) {
        if (module.name === target || module.className === target) {
            const lines = [
                `对象: ${module.name}`,
                "类型: module",
                `类: ${module.className}`,
                `位置: ${module.file}:${module.line}`,
                `imports: ${module.imports.length > 0 ? module.imports.join(", ") : "(none)"}`,
                `exports: ${module.exports.length > 0 ? module.exports.join(", ") : "(none)"}`,
            ];
            if (module.aspects && module.aspects.length > 0) {
                lines.push(`aspects: ${module.aspects.map((a) => a.name).join(" -> ")}`);
            }
            if (module.fabric) {
                lines.push(`fabric: weave=${module.fabric.weave?.length ?? 0}, verify=${Object.keys(module.fabric.verify ?? {}).length}${module.fabric.importers ? ", importers=yes" : ""}`);
            }
            return textResult(lines.join("\n"));
        }
    }

    if (manifest.externalTokens.includes(target)) {
        const dependents = reverseDependencies(manifest, target);
        return textResult([
            `对象: ${target}`,
            "类型: externalToken（平台注入，无模块提供）",
            `被依赖: ${dependents.length > 0 ? dependents.join(", ") : "(none)"}`,
        ].join("\n"));
    }

    return textResult(`未找到对象: ${target}`, true);
}

export async function runExportTools(args: AppToolArguments): Promise<ToolResult> {
    const root = resolve(args.root || process.cwd());
    const manifest = await readManifest(root, { ...args, out_dir: undefined });
    const definitions = buildToolDefinitions(manifest);

    const outDir = resolve(args.out_dir || join(root, "generated"));
    if (args.format === "json") {
        // JSON mode returns the combined contract on stdout without writing artifacts.
        return textResult(JSON.stringify(definitions, null, 2));
    }

    await mkdir(outDir, { recursive: true });
    const openaiPath = join(outDir, "tool-definitions.openai.json");
    const mcpPath = join(outDir, "tool-definitions.mcp.json");
    await writeFile(openaiPath, JSON.stringify(definitions.openai, null, 2), "utf8");
    await writeFile(mcpPath, JSON.stringify(definitions.mcp, null, 2), "utf8");

    const summary = [
        `exported ${definitions.openai.length} tool(s):`,
        `  openai → ${openaiPath}`,
        `  mcp    → ${mcpPath}`,
        "",
        definitions.openai.map((t) => `  ${t.function.name}`).join("\n"),
    ].join("\n");
    return textResult(summary);
}

export async function runDelivery(args: AppToolArguments): Promise<ToolResult> {
    const root = resolve(args.root || process.cwd());
    if (args.action === "build") {
        const database = checkAppDatabaseSources(root);
        if (database && !database.ok) {
            return textResult(JSON.stringify({ ok: false, database, written: [] }, null, 2), true);
        }
    }
    const loaded = await loadSupacloudConfig(root);
    const options = compileOptionsFromConfig({
        ...loaded,
        ...(args.out_dir === undefined ? {} : { outDir: resolve(root, args.out_dir) }),
        ...(args.include === undefined ? {} : { include: parseInclude(args.include) }),
        ...(args.strict === undefined ? {} : { strict: args.strict }),
    }, root);
    if (args.action === "plan") {
        const result = await planDeliveryProject(options, loaded.delivery);
        return textResult(args.format === "json" ? JSON.stringify(result, null, 2) : formatDeliveryPlan(result), !result.ok);
    }
    const result = await buildDeliveryProject(options, loaded.delivery);
    return textResult(JSON.stringify(result, null, 2), !result.ok);
}

function resultObject(result: ToolResult): Record<string, unknown> | undefined {
    try {
        const value: unknown = JSON.parse(result.content[0]?.text ?? "");
        return value !== null && typeof value === "object" && !Array.isArray(value)
            ? value as Record<string, unknown> : undefined;
    } catch {
        return undefined;
    }
}

function resultErrorCode(result: ToolResult, fallback: string): string {
    const payload = resultObject(result);
    const error = payload?.error;
    const errorRecord = error !== null && typeof error === "object" && !Array.isArray(error)
        ? error as Record<string, unknown> : undefined;
    return typeof errorRecord?.code === "string" ? errorRecord.code : fallback;
}

function releasePhaseFailure(
    phase: string,
    result: ToolResult,
    completed: Record<string, unknown>,
): ToolResult {
    const phaseResult = resultObject(result);
    const upload = completed.upload !== null && typeof completed.upload === "object" && !Array.isArray(completed.upload)
        ? completed.upload as Record<string, unknown> : undefined;
    const configure = completed.configure !== null && typeof completed.configure === "object"
        && !Array.isArray(completed.configure) ? completed.configure as Record<string, unknown> : undefined;
    const releaseId = typeof upload?.release_id === "string" ? upload.release_id : undefined;
    const configurationId = typeof configure?.configuration_id === "string" ? configure.configuration_id : undefined;
    const payload: Record<string, unknown> = {
        schema: RELEASE_CONTROL_RESPONSE_SCHEMA,
        ok: false,
        operation: "applications.release",
        phase,
        phases: completed,
        error: { code: resultErrorCode(result, phase === "build" ? "BUILD_FAILED" : "PHASE_FAILED") },
        ...(releaseId === undefined ? {} : { release_id: releaseId }),
        ...(configurationId === undefined ? {} : { configuration_id: configurationId }),
        ...(phaseResult === undefined ? {} : { phase_result: phaseResult }),
    };
    if (phaseResult?.activation_id !== undefined) payload.activation_id = phaseResult.activation_id;
    if (typeof phaseResult?.deployment_id === "string") payload.deployment_id = phaseResult.deployment_id;
    if (phaseResult?.expected_activation_id !== undefined) {
        payload.expected_activation_id = phaseResult.expected_activation_id;
    }
    return textResult(JSON.stringify(payload, null, 2), true);
}

function releaseField(payload: Record<string, unknown> | undefined, container: string, field: string): string | undefined {
    const value = payload?.[container];
    if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
    const record = value as Record<string, unknown>;
    return typeof record[field] === "string" ? record[field] : undefined;
}

export async function runAppRelease(
    request: AppToolArguments,
    options: AppToolOptions,
    delegate: (args: Record<string, unknown>) => Promise<ToolResult>,
): Promise<ToolResult> {
    const ref = request.ref ?? options.projectRef;
    const id = request.id?.trim() || options.applicationId?.trim();
    const environmentId = request.environment_id?.trim()
        || options.applicationEnvironmentId?.trim()
        || options.environment?.trim();
    if (!ref || !id || !environmentId) {
        throw new Error("app release requires --ref, --id and --environment_id (or linked application/project context)");
    }
    if (!Value.Check(ApplicationIdSchema, id) || !Value.Check(ApplicationIdSchema, environmentId)) {
        throw new Error("app release requires valid --id and --environment_id");
    }
    if (request.configuration_id !== undefined
        && !Value.Check(ApplicationConfigurationIdSchema, request.configuration_id)) {
        throw new Error("app release requires a valid --configuration_id");
    }
    if (request.configuration_path !== undefined && request.configuration_id !== undefined) {
        throw new Error("app release accepts either --configuration_path or --configuration_id, not both");
    }
    if (request.activation_id !== undefined || request.expected_activation_id !== undefined) {
        throw new Error("app release generates one activation identity; use app deploy for an exact retry");
    }

    const root = resolve(request.root || process.cwd());
    const completed: Record<string, unknown> = {};
    let manifestPath: string;
    let buildReceipt: Record<string, unknown> | undefined;

    if (request.skip_build === true) {
        if (request.manifest_path === undefined) {
            throw new Error("app release --skip_build requires --manifest_path");
        }
        manifestPath = resolve(root, request.manifest_path);
        completed.build = { skipped: true, manifest_path: manifestPath };
    } else {
        const built = await runDelivery({ ...request, action: "build", root, format: "json" });
        buildReceipt = resultObject(built);
        if (built.isError || !buildReceipt?.ok || buildReceipt.manifest === null
            || buildReceipt.manifest === undefined) {
            return releasePhaseFailure("build", built, completed);
        }
        const loaded = await loadSupacloudConfig(root);
        const resolved = resolveSupacloudConfig(loaded, root);
        manifestPath = join(resolved.outDir, "delivery", "delivery.manifest.json");
        completed.build = {
            ok: true,
            manifest_path: manifestPath,
            written: Array.isArray(buildReceipt.written) ? buildReceipt.written.length : 0,
        };
    }

    const uploadArgs = {
        action: "upload_release",
        ref, id, manifest_path: manifestPath,
    };
    validateToolArguments(APPLICATION_TOOL_SCHEMA, uploadArgs);
    const uploaded = await delegate(uploadArgs);
    const uploadReceipt = resultObject(uploaded);
    if (uploaded.isError || !uploadReceipt?.ok) {
        return releasePhaseFailure("upload", uploaded, completed);
    }
    const releaseId = releaseField(uploadReceipt, "release", "release_id");
    if (!releaseId) return releasePhaseFailure("upload", releaseControlFailure(
        "applications.upload_release", "INVALID_RESPONSE", null, { project_ref: ref, application_id: id },
    ), completed);
    completed.upload = { ok: true, release_id: releaseId };

    let configurationId = request.configuration_id;
    let configurationWrite: unknown;
    const activationId = crypto.randomUUID();
    if (request.configuration_path !== undefined) {
        const configurationPath = resolve(root, request.configuration_path);
        try {
            configurationWrite = parseApplicationConfigurationWrite(await Bun.file(configurationPath).json());
            configurationId = (configurationWrite as { configuration_id: string }).configuration_id;
        } catch {
            return releasePhaseFailure("configure", releaseControlFailure(
                "applications.deploy_application", "INVALID_RESPONSE", null,
                { project_ref: ref, application_id: id, environment_id: environmentId },
            ), completed);
        }
        completed.configure = { delegated: true, configuration_id: configurationId };
    } else {
        completed.configure = {
            delegated: false,
            resolved_by: "platform",
            ...(configurationId === undefined ? {} : { configuration_id: configurationId }),
        };
    }

    const deployArgs = {
        action: "deploy_application",
        ref, id, environment_id: environmentId, release_id: releaseId,
        mutation_id: activationId,
        ...(configurationId === undefined ? {} : { configuration_id: configurationId }),
        ...(configurationWrite === undefined ? {} : { configuration_write: configurationWrite }),
        ...(request.web_release === undefined ? {} : { web_release: request.web_release }),
    };
    validateToolArguments(APPLICATION_TOOL_SCHEMA, deployArgs);
    if (!options.projectDeployment) {
        throw new Error("Application release requires the unified project deployment handler");
    }
    const deployed = await options.projectDeployment(deployArgs);
    const deployReceipt = resultObject(deployed);
    const resolvedConfigurationId = typeof deployReceipt?.configuration_id === "string"
        ? deployReceipt.configuration_id : undefined;
    if (resolvedConfigurationId !== undefined) {
        configurationId = resolvedConfigurationId;
        const configure = completed.configure;
        completed.configure = configure && typeof configure === "object" && !Array.isArray(configure)
            ? { ...configure, configuration_id: resolvedConfigurationId }
            : { delegated: false, resolved_by: "platform", configuration_id: resolvedConfigurationId };
    }
    if (deployed.isError || !deployReceipt?.ok) {
        return releasePhaseFailure("deploy", deployed, completed);
    }
    completed.deploy = deployReceipt;
    const result = {
        schema: RELEASE_CONTROL_RESPONSE_SCHEMA,
        ok: true,
        operation: "applications.release",
        ...(deployReceipt.status === "accepted" ? { status: "accepted" } : {}),
        project_ref: ref,
        application_id: id,
        environment_id: environmentId,
        release_id: releaseId,
        ...(typeof deployReceipt.deployment_id === "string" ? { deployment_id: deployReceipt.deployment_id } : {}),
        ...(configurationId === undefined ? {} : { configuration_id: configurationId }),
        manifest_path: manifestPath,
        build: buildReceipt ? completed.build : { skipped: true, manifest_path: manifestPath },
        phases: completed,
        no_op: deployReceipt.action === "no-op" || deployReceipt.no_op === true,
        ...(deployReceipt.status === "accepted" ? {} : { execution_performed: deployReceipt.execution_performed === true }),
        ...(typeof deployReceipt.activation_id === "string" ? { activation_id: deployReceipt.activation_id } : {}),
        ...(deployReceipt.web === undefined ? {} : { web: deployReceipt.web }),
    };
    return request.format === "json"
        ? textResult(JSON.stringify(result, null, 2))
        : textResult([
            `${ref}/${id}/${environmentId}: ${deployReceipt.status === "accepted" ? "accepted" : result.no_op ? "no-op" : "released"}`,
            `Release: ${releaseId}`,
            `Configuration: ${configurationId}`,
            `Activation: ${result.activation_id ?? "not performed"}`,
            ...(result.deployment_id === undefined ? [] : [`Deployment: ${result.deployment_id}`]),
            ...(deployReceipt.status === "accepted" && result.deployment_id !== undefined
                ? [`Status: supacloud deploy --status ${result.deployment_id}`] : []),
            `Build: ${request.skip_build ? "skipped" : "completed"}`,
        ].join("\n"));
}

export function formatReleaseTransfer(result: ToolResult): ToolResult {
    if (result.isError) return result;
    try {
        const payload: unknown = JSON.parse(result.content[0]?.text ?? "");
        if (!payload || typeof payload !== "object" || !("ok" in payload) || payload.ok !== true) return result;
        const plan = "plan" in payload ? parseApplicationReleaseTransferPlan(payload.plan) : null;
        const receipt = !plan && "transfer" in payload ? parseApplicationReleaseTransferResult(payload.transfer) : null;
        const data = plan ?? receipt;
        if (!data) return result;
        return textResult([
            `${data.project_ref}/${data.application_id}: ${plan ? plan.action === "no-op" ? "No changes" : "Transfer required" : "Artifact transferred"}`,
            `Source: ${data.source.project_ref} / ${data.source.release_id}`,
            `Target release: ${data.candidate_release_id}`,
            `Manifest: ${data.source.manifest_sha256}`,
            "Activation: not performed",
        ].join("\n"));
    } catch { return result; }
}
const historyReceiptSchema = Type.Object({
    schema: Type.Literal(RELEASE_CONTROL_RESPONSE_SCHEMA),
    ok: Type.Literal(true),
    operation: Type.Literal("applications.get_history"),
    project_ref: Type.String(), application_id: Type.String(), environment_id: Type.String(),
    history: ApplicationActivationHistorySchema,
}, { additionalProperties: false });

export function historyText(result: ToolResult, request: AppToolArguments, projectRef: string | undefined): ToolResult {
    if (result.isError) return result;
    try {
        if (result.content.length !== 1 || result.content[0]!.text.length > 262_144) throw new Error();
        const receipt: unknown = JSON.parse(result.content[0]!.text);
        if (!Value.Check(historyReceiptSchema, receipt)) throw new Error();
        const history = parseApplicationActivationHistory(receipt.history);
        if (history.project_ref !== projectRef || history.application_id !== request.id
            || history.environment_id !== request.environment_id
            || receipt.project_ref !== history.project_ref || receipt.application_id !== history.application_id
            || receipt.environment_id !== history.environment_id) throw new Error();
        const lines = [
            `Activation History: ${history.project_ref}/${history.application_id}/${history.environment_id}`,
            `Active activation: ${history.active_activation_id ?? "none"}`,
            "",
        ];
        if (history.activations.length === 0) lines.push("No successful activations on this page.");
        else {
            lines.push(`${"Completed (UTC)".padEnd(29)}  ${"State".padEnd(7)}  ${"Activation ID".padEnd(36)}  Release (12)`);
            for (const entry of history.activations) lines.push(
                `${entry.completed_at.padEnd(29)}  ${(entry.is_active ? "current" : "-").padEnd(7)}  ${entry.activation_id}  ${entry.release_id.slice(0, 12)}`,
            );
        }
        if (history.next_cursor) lines.push("", `Next cursor: ${history.next_cursor}`);
        return textResult(lines.join("\n"));
    } catch {
        return releaseControlFailure("applications.get_history", "INVALID_RESPONSE", null);
    }
}

export function formatRemoteDeployPlan(result: ToolResult): ToolResult {
    if (result.isError) return result;
    try {
        const payload: unknown = JSON.parse(result.content[0]?.text ?? "");
        if (!payload || typeof payload !== "object" || !("ok" in payload) || payload.ok !== true
            || !("plan" in payload)) return result;
        const plan = parseApplicationDeployPlan(payload.plan);
        const names = (values: string[], prefix: string) => values.map(name => `${prefix}${name}`);
        const targets = [
            ...names(plan.changes.targets.added, "+"), ...names(plan.changes.targets.removed, "-"),
            ...names(plan.changes.targets.changed, "~"),
        ];
        return textResult([
            `${plan.project_ref}/${plan.application_id} [${plan.environment_id}]: ${plan.action === "no-op" ? "No changes" : "Activation required"}`,
            `Release: ${plan.candidate.release_id} (${plan.changes.release ? "changed" : "unchanged"})`,
            `Configuration: ${plan.candidate.configuration_id} (${plan.changes.configuration ? "changed" : "unchanged"})`,
            `Targets: ${targets.length ? targets.join(", ") : "unchanged"}`,
            `Migrations: ${!plan.migrations.ledger_compatible ? "ledger conflict" : plan.migrations.project_migrations_applied ? "applied" : "pending"}`,
            `Provisioning: ${plan.migrations.operator_provisioning}`,
            `Expected activation: ${plan.expected_activation_id ?? "absent"}`,
        ].join("\n"));
    } catch { return result; }
}

export function formatPromotionPlan(result: ToolResult): ToolResult {
    if (result.isError) return result;
    try {
        const payload: unknown = JSON.parse(result.content[0]?.text ?? "");
        if (!payload || typeof payload !== "object" || !("plan" in payload)) return result;
        const plan = parseApplicationPromotionPlan(payload.plan);
        return textResult([
            `${plan.project_ref}/${plan.application_id}/${plan.environment_id}: ${plan.action}`,
            `Source: ${plan.source.project_ref}/${plan.source.environment_id}`,
            ...(plan.blockers.length ? [`Blocked: ${plan.blockers.join(", ")}`] : []),
            ...(plan.steps.length ? [`Next: ${plan.steps.join(" -> ")}`] : []),
            "Execution: not performed",
        ].join("\n"));
    } catch { return result; }
}

function formatPromotionExecution(result: ToolResult): ToolResult {
    if (result.isError) return result;
    try {
        const payload: unknown = JSON.parse(result.content[0]?.text ?? "");
        if (!payload || typeof payload !== "object") return result;
        const operation = "operation" in payload && typeof payload.operation === "string" ? payload.operation : "";
        if (operation !== "applications.promote_application") return result;
        if ("result" in payload && Value.Check(ApplicationPromotionResultSchema, payload.result)) {
            const envelope = payload as Record<string, unknown>;
            const receipt = payload.result;
            if (receipt.project_ref !== envelope.project_ref || receipt.application_id !== envelope.application_id
                || receipt.environment_id !== envelope.environment_id || receipt.mutation_id !== envelope.mutation_id
                || receipt.plan_sha256 !== envelope.plan_sha256) return result;
            return textResult([
                `${String(envelope.project_ref)}/${String(envelope.application_id)}/${String(envelope.environment_id)}: promoted`,
                `Mutation: ${String(envelope.mutation_id)}`,
                `Activation: ${String(receipt.activation_id)}`,
                `Replayed: ${String(receipt.replayed)}`,
            ].join("\n"));
        }
    } catch { /* Keep the structured receipt on parse failure. */ }
    return result;
}

export function formatWorkflowObservation(result: ToolResult, action: AppToolArguments["action"]): ToolResult {
    if (result.isError) return result;
    try {
        const payload: unknown = JSON.parse(result.content[0]?.text ?? "");
        if (!payload || typeof payload !== "object") return result;
        const data = payload as Record<string, unknown>;
        if (typeof data.project_ref !== "string" || typeof data.application_id !== "string"
            || typeof data.environment_id !== "string") return result;
        const identity = {
            project_ref: data.project_ref, application_id: data.application_id, environment_id: data.environment_id,
        };
        const label = `${identity.project_ref}/${identity.application_id}/${identity.environment_id}`;
        if (action === "promote-status" || action === "promote-reconcile") {
            if (!data.mutation || typeof data.mutation !== "object"
                || !("mutation_id" in data.mutation) || typeof data.mutation.mutation_id !== "string") return result;
            const status = parsePromotionStatus({ ...identity, mutation: data.mutation, promotion: data.promotion },
                { ...identity, mutation_id: data.mutation.mutation_id });
            return textResult([
                `${label}: ${status.mutation.status}`,
                `Mutation: ${status.mutation.mutation_id}`,
                `Phase: ${status.promotion.phase ?? "not recorded"}`,
                ...(status.promotion.backup_id ? [`Backup: ${status.promotion.backup_id}`] : []),
            ].join("\n"));
        }
        if (action === "preview-list" || action === "previews") {
            const list = parsePreviewList({ ...identity, previews: data.previews }, identity);
            return textResult([`${label}: ${list.previews.length} preview(s)`,
                ...list.previews.map(preview => `${preview.preview_id}  ${preview.status}  ${preview.resources.database_branch.branch_ref}`),
            ].join("\n"));
        }
        if (action === "preview-pr") {
            const status = typeof data.status === "string" ? data.status : "unknown";
            const previewId = typeof data.preview_id === "string" ? data.preview_id : "unknown";
            return textResult(`${label}: PR preview ${status}\nPreview: ${previewId}`);
        }
        if (["preview-plan", "preview-create", "preview-status", "preview-reconcile", "preview-cleanup", "preview-pr"].includes(action)) {
            const preview = parsePreviewReceipt(data.preview ?? data, identity);
            return textResult([
                `${label}: ${preview.status}`,
                `Preview: ${preview.preview_id}`,
                `Branch: ${preview.resources.database_branch.branch_ref} (${preview.resources.database_branch.data_mode})`,
                `Cleanup: ${preview.cleanup.completed ? "completed" : preview.cleanup.required ? "required" : "not required"}`,
            ].join("\n"));
        }
    } catch { /* Preserve the validated structured response when no summary is available. */ }
    return result;
}

export async function runPromotion(
    request: AppToolArguments,
    options: AppToolOptions,
    delegate: (args: Record<string, unknown>) => Promise<ToolResult>,
): Promise<ToolResult> {
    const ref = request.ref ?? options.projectRef;
    const id = request.id?.trim() || options.applicationId?.trim();
    const environmentId = request.environment_id?.trim()
        || options.applicationEnvironmentId?.trim()
        || options.environment?.trim();
    if (request.mutation_id !== undefined) throw new Error("app promote generates a new mutation ID; use promote-status or promote-reconcile to inspect an existing mutation");
    const { format, ...remoteRequest } = request;
    const planArgs = {
        ...remoteRequest,
        action: "get_promotion_plan",
        ref,
        ...(id ? { id } : {}),
        ...(environmentId ? { environment_id: environmentId } : {}),
    };
    validateToolArguments(APPLICATION_TOOL_SCHEMA, planArgs);
    const planned = await delegate(planArgs);
    if (planned.isError) return planned;
    let payload: unknown;
    try { payload = JSON.parse(planned.content[0]?.text ?? ""); }
    catch { return textResult("Promotion plan response was not valid JSON.", true); }
    if (!payload || typeof payload !== "object" || !("plan" in payload)) {
        return textResult("Promotion plan response was invalid.", true);
    }
    let plan;
    try { plan = parseApplicationPromotionPlan(payload.plan); }
    catch { return textResult("Promotion plan failed immutable validation.", true); }
    const identity = { project_ref: ref, application_id: id, environment_id: environmentId };
    if (plan.project_ref !== ref || plan.application_id !== id || plan.environment_id !== environmentId
        || plan.source.project_ref !== request.source_ref || plan.source.environment_id !== request.source_environment_id
        || plan.source.release_id !== request.source_release_id
        || request.configuration_id !== undefined && plan.target.configuration_id !== request.configuration_id) {
        return releaseControlFailure("applications.promote_application", "INVALID_RESPONSE", null, identity);
    }
    if (plan.action === "no-op") {
        const noOp = releaseControlSuccess("applications.promote_application", {
            project_ref: plan.project_ref, application_id: plan.application_id,
            environment_id: plan.environment_id, plan, no_op: true, execution_performed: false,
        });
        return format === "json" ? noOp
            : textResult(`${plan.project_ref}/${plan.application_id}/${plan.environment_id}: no-op\nExecution: skipped`);
    }
    if (plan.blockers.some(code => !["MIGRATION_PENDING", "BACKUP_REQUIRED"].includes(code))) {
        return releaseControlFailure("applications.promote_application", "MUTATION_NOT_SUCCEEDED", null,
            { ...identity, plan, execution_performed: false });
    }
    if (!plan.target.configuration_id) return textResult("Promotion plan has no target configuration revision.", true);
    const mutationId = crypto.randomUUID();
    const executeArgs = {
        ...remoteRequest,
        action: "promote_application",
        ref,
        ...(id ? { id } : {}),
        ...(environmentId ? { environment_id: environmentId } : {}),
        mutation_id: mutationId, source_ref: plan.source.project_ref,
        source_environment_id: plan.source.environment_id, source_release_id: plan.source.release_id,
        configuration_id: plan.target.configuration_id, plan,
    };
    validateToolArguments(APPLICATION_TOOL_SCHEMA, executeArgs);
    const result = await delegate(executeArgs);
    return format === "json" ? result : formatPromotionExecution(result);
}

export async function runSplit(args: AppToolArguments): Promise<ToolResult> {
    const target = args.target?.trim() || args.name?.trim();
    if (!target) {
        throw new ScaffoldError("SCAFFOLD_OPTION_REQUIRED", "app split requires --target <feature-slug>");
    }
    const root = resolve(args.root || process.cwd());
    const res = await splitCompactSlice({
        root,
        target,
        ...(args.dry_run === true ? { dryRun: true } : {}),
    });
    if (args.format === "json") {
        return textResult(JSON.stringify(res, null, 2));
    }
    return textResult([
        `Split compact slice ${res.slug}:`,
        `  created: ${res.created.join(", ")}`,
        `  updated: ${res.updated.join(", ") || "(none)"}`,
        `  removed: ${res.removed.join(", ")}`,
    ].join("\n"));
}
