import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { ApplicationDeployRequest } from "@supacloud/delivery";
import { ApplicationActivationHistorySchema, parseApplicationActivationHistory } from "@supacloud/delivery";
import { parseApplicationDeployPlan } from "@supacloud/delivery";
import { formatDeploymentEvidence, parseDeploymentEvidence } from "@supacloud/delivery";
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
import type { ToolSchema } from "../schema";
import { registerTool, type ToolServer } from "../tool-server";
import { resolveLocalDatabaseUrl } from "../local-vars";
import { buildToolDefinitions, type AppManifest } from "./app-tool-export";
import { initializeAppProject } from "./app-starter";
import { checkAppDatabaseSources } from "./app-database-check";
import { APPLICATION_TOOL_SCHEMA } from "./application-tools";
import { ApplicationConfigurationIdSchema, ApplicationIdSchema } from "./application-schemas";
import { parseApplicationConfigurationWrite } from "@supacloud/delivery";
import { RELEASE_CONTROL_RESPONSE_SCHEMA, releaseControlFailure, releaseControlSuccess } from "./release-control-response";
import {
    ApplicationPromotionResultSchema, parsePreviewReceipt, parsePreviewList, parsePromotionStatus,
} from "./application-workflow-schemas";
import { resourceScaffold } from "./app-resource";
import { featureScaffold, featureTestingScaffold } from "./app-feature";
import { buildSliceScaffold, parseSliceOperations, splitCompactSlice, syncSliceDbModulesContent, syncSliceSupacloudConfig } from "./app-slice";
import { buildTxCommandScaffold, parseTxCommandModels } from "./app-tx-command";
import { computeZModelSchemaDiff } from "./app-schema-diff";
import { adoptProjectSqlToZModel, syncProjectDeployManifest } from "./app-adopt-and-manifest";
import { buildMembersScaffold } from "./app-members";
import { buildJobSliceScaffold } from "./app-job-slice";
import { graduateAppProject } from "./app-graduate";
import { runAppHeal } from "./app-heal";
import { runTargetSmokeGate } from "./app-smoke";
import {
    FRONTEND_FRAMEWORKS,
    type FrontendFramework,
    UI_PRIMITIVES_SOURCE,
    detectProjectFrontendFramework,
    syncSliceFrontendRegistry,
} from "./app-frontend-templates";
import { deliveryHostScaffold } from "./app-starter-templates";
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

const execFileAsync = promisify(execFile);

function readGitOutput(root: string, args: string[]): string {
    const result = Bun.spawnSync(["git", "-C", root, ...args], {
        stdout: "pipe",
        stderr: "pipe",
    });
    if (result.exitCode !== 0) {
        throw new Error(result.stderr.toString().trim() || `git ${args.join(" ")} failed`);
    }
    return result.stdout.toString();
}

const REMOTE_APP_ACTIONS = {
    upload: "upload_release",
    "transfer-plan": "get_release_transfer_plan",
    "promote-plan": "get_promotion_plan",
    "promote-status": "get_promotion_status",
    "promote-reconcile": "reconcile_promotion",
    "preview-plan": "get_preview_plan",
    "preview-list": "list_previews",
    "preview-create": "create_preview",
    "preview-status": "get_preview",
    "preview-cleanup": "cleanup_preview",
    "preview-pr": "preview_pull_request",
    transfer: "transfer_release",
    configure: "put_configuration",
    deploy: "deploy_release",
    "deploy-plan": "get_deploy_plan",
    diff: "get_deploy_plan",
    status: "get_runtime",
    evidence: "get_deployment_evidence",
    rollback: "rollback_release",
    "rollback-plan": "get_rollback_snapshot",
    history: "get_history",
    reconcile: "reconcile_activation",
    retire: "retire_activation",
    logs: "logs",
    preview: "create_preview",
    previews: "list_previews",
    "preview-reconcile": "reconcile_preview",
} as const;

export interface AppToolOptions {
    getApplications?: () => ((args: Record<string, unknown>) => Promise<ToolResult>) | undefined;
    projectDeployment?: (args: Record<string, unknown>) => Promise<ToolResult>;
    projectRef?: string;
    environment?: string;
    applicationId?: string;
    applicationEnvironmentId?: string;
    /** Abort signal for long-running local actions (`app dev` watch), used for cancellation and tests. */
    signal?: AbortSignal;
    /** Watch progress only. The caller owns its transport; the final result is returned separately. */
    onDevProgress?: (result: ToolResult) => void;
}

const REMOTE_APP_DESCRIPTIONS: Record<string, string> = {
    ref: "[release/upload/configure/transfer-plan/transfer/promote-plan/diff/promote/promote-status/promote-reconcile/preview-plan/preview/previews/preview-list/preview-create/preview-status/preview-reconcile/preview-cleanup/deploy/deploy-plan/status/rollback/rollback-plan/history/reconcile/retire] Project ref (defaults to context)",
    id: "[release/upload/configure/transfer-plan/transfer/promote-plan/diff/promote/promote-status/promote-reconcile/preview-plan/preview/previews/preview-list/preview-create/preview-status/preview-reconcile/preview-cleanup/deploy/deploy-plan/status/rollback/rollback-plan/history/reconcile/retire] Application ID",
    environment_id: "[release/configure/promote-plan/diff/promote/promote-status/promote-reconcile/preview-plan/preview/previews/preview-list/preview-create/preview-status/preview-reconcile/preview-cleanup/deploy/deploy-plan/status/rollback/rollback-plan/history/reconcile/retire] Target environment ID",
    configuration_id: "[release/promote-plan/diff/promote/preview-plan/preview/preview-create/deploy/deploy-plan/rollback] Immutable target configuration revision",
    activation_id: "[deploy/rollback/reconcile/retire] Required explicit activation ID",
    expected_activation_id: "[deploy/rollback] Required current activation ID, or absent for first activation",
    configuration_path: "[release/configure] Configuration write JSON including revision and expected revision",
    manifest_path: "[release/upload] Local delivery.manifest.json",
    release_id: "[preview-plan/preview/preview-create/deploy/deploy-plan/diff/rollback/reconcile] Required immutable application release ID",
    source_ref: "[transfer-plan/transfer/promote-plan/diff/promote] Source project ref",
    source_release_id: "[transfer-plan/transfer/promote-plan/diff/promote] Source immutable release ID",
    source_environment_id: "[promote-plan/diff/promote] Source environment ID",
    mutation_id: "[promote-status/promote-reconcile] Stable promotion mutation ID",
    approved_migration_digest: "[promote] Exact reviewed migration execution-plan digest",
    web_release: "[release] Immutable staged Web release uploaded by the deploy profile",
    branch_ref: "[preview-plan] Preview branch identity",
    branch_name: "[preview/preview-create] Human-readable preview branch name",
    data_mode: "[preview-plan/preview/preview-create] schema_only or full_clone",
    ttl_seconds: "[preview-plan/preview/preview-create] Lifetime from 300 to 604800 seconds; creation defaults to the platform TTL",
    wait: "[preview/preview-create/preview-status] Wait for verified readiness of the selected preview",
    timeout_seconds: "[preview/preview-create/preview-status] Observation budget with --wait, from 1 to 3600 seconds (default 300)",
    preview_id: "[preview-status/preview-reconcile/preview-cleanup] Preview ID",
    cursor: "[history] Returned page cursor",
    limit: "[history] Page size, default 20 (1-100)",
};

const { action: _remoteAction, plan: _remotePlan, ...remoteFields } = APPLICATION_TOOL_SCHEMA;
const REMOTE_APP_SCHEMA = Type.Partial(Type.Object(remoteFields)).properties;
for (const [name, schema] of Object.entries(REMOTE_APP_SCHEMA)) {
    const description = REMOTE_APP_DESCRIPTIONS[name];
    if (description !== undefined) Object.assign(schema, { description });
}

export interface AppToolArguments {
    action: "init" | "generate" | "infer" | "dev" | "watch" | "verify-plan" | "verify" | "compile" | "check" | "graph" | "explain" | "aspects" | "export-tools" | "context" | "lens" | "doctor" | "fix"
        | "heal" | "smoke" | "upgrade" | "split" | "client-sdk" | "contract-diff" | "sql-prepare" | "schema-diff" | "adopt-sql" | "sync-manifest" | "graduate"
        | "plan" | "build" | "release" | "promote" | keyof typeof REMOTE_APP_ACTIONS;
    migrations_dir?: string;
    policies_dir?: string;
    out_file?: string;
    lang?: MultiLangTarget;
    catalog?: string;
    openapi?: string;
    baseline_openapi?: string;
    current_openapi?: string;
    baseline_asyncapi?: string;
    current_asyncapi?: string;
    baseline_catalog?: string;
    current_catalog?: string;
    baseline_graphql?: string;
    current_graphql?: string;
    baseline_rls?: string;
    current_rls?: string;
    cache_path?: string;
    offline?: boolean;
    schema_hash?: string;
    package_name?: string;
    with_tests?: boolean;
    ref?: string;
    id?: string;
    environment_id?: string;
    configuration_id?: string;
    activation_id?: string;
    expected_activation_id?: string | null;
    configuration_path?: string;
    manifest_path?: string;
    /** `app release`: reuse an existing configuration revision instead of writing configuration_path. */
    skip_build?: boolean;
    release_id?: string;
    source_ref?: string;
    source_release_id?: string;
    source_environment_id?: string;
    mutation_id?: string;
    approved_migration_digest?: string;
    web_release?: ApplicationDeployRequest["web_release"];
    branch_ref?: string;
    branch_name?: string;
    data_mode?: "schema_only" | "full_clone";
    preview_id?: string;
    cursor?: string;
    limit?: number;
    ttl_seconds?: number;
    wait?: boolean;
    timeout_seconds?: number;
    kind?: "module" | "command" | "query" | "controller" | "job" | "contract" | "aspect" | "resource" | "feature" | "slice" | "members" | "job-slice" | "tx-command" | "delivery-host";
    template?: "minimal" | "client" | "command" | "model-command" | "fullstack" | "enterprise-vibecoding" | "app";
    governance?: GovernanceProfileName;
    frontend?: FrontendFramework;
    storage_bucket?: string;
    with_relations?: boolean;
    compact?: boolean;
    aspects?: boolean;
    diff?: boolean;
    materialize?: boolean;
    strip_config?: boolean;
    "strip-config"?: boolean;
    metrics?: boolean;
    markdown?: boolean;
    models?: string;
    promote_candidates?: boolean;
    name?: string;
    model?: string;
    ops?: string;
    zmodel?: string;
    module?: string;
    permission?: string;
    read_permission?: string;
    rpc?: string;
    database_source?: string;
    database_table?: string;
    database_type?: string;
    dir?: string;
    force?: boolean;
    dry_run?: boolean;
    register_in?: string;
    root?: string;
    include?: string;
    out_dir?: string;
    strict?: boolean;
    format?: "text" | "json" | "markdown";
    target?: string;
    detail?: boolean;
    /** `app verify`: select changed source files from Git and run affected tests. */
    changed?: boolean;
    fix?: string;
    from_doctor?: string;
    fix_index?: number;
    write?: boolean;
    /** `app dev` local profile. `fast` is local/ephemeral; `integration` requires an explicit database URL; `lite` boots SupaCloud Lite + AppHost. */
    profile?: "fast" | "integration" | "lite";
    /** `app dev`: validate and report once without watching. */
    once?: boolean;
    /** `app dev`: watch for changes (default true; `--once` disables). */
    watch?: boolean;
    /** Integration dev verifies an explicit loopback database before running dev:integration. */
    database_url?: string;
    offset?: number;
    service?: string;
    search?: string;
    start?: string;
    end?: string;
    /** `app context`: bounded JSON envelope or generated execution JSON-lines file. */
    events?: string;
    /** `app context`: exact opaque request ID to correlate from events. */
    request_id?: string;
    max_rounds?: number;
    apply_schema_diff?: boolean;
    verify_tests?: boolean;
    api_url?: string;
    "api-url"?: string;
    lite_url?: string;
    "lite-url"?: string;
    auth_url?: string;
    "auth-url"?: string;
    functions_url?: string;
    "functions-url"?: string;
    "database-url"?: string;
    dist_dir?: string;
    "dist-dir"?: string;
    max_js_chunk_bytes?: number;
    "max-js-chunk-bytes"?: number;
    reject_dist_placeholders?: boolean;
    "reject-dist-placeholders"?: boolean;
    verify_agent_discovery?: boolean;
    "verify-agent-discovery"?: boolean;
    oidc_client_id?: string;
    "oidc-client-id"?: string;
    browser_smoke?: boolean;
    "browser-smoke"?: boolean;
    smoke_selector?: string;
    "smoke-selector"?: string;
}

async function initProject(args: AppToolArguments): Promise<ToolResult> {
    if (args.force) throw new Error("app init never overwrites files; choose an empty directory");
    const { root, name, files, template } = await initializeAppProject({
        root: args.root,
        name: args.name,
        template: args.template,
        frontend: args.frontend,
        ...(args.governance ? { governance: args.governance } : {}),
    });
    const resolvedFrontend = args.frontend ?? (template === "minimal" || template === "fullstack" ? "react" : "none");
    const next = template === "client"
        ? ["bun install", "bun run check"]
        : template === "fullstack"
        ? ["bun install", "bun run dev", "# Connect AI agent: supacloud mcp serve --project-dir ."]
        : template === "enterprise-vibecoding"
        ? ["bun install", "bun run compile", "bun run schema:diff", "bun run check"]
        : [
            "bun install",
            ...(template === "command" || template === "model-command" ? ["bun run db:generate"] : []),
            ...(template === "model-command" ? ["bun run compile"] : []),
            "bun run check",
            ...(template === "model-command" ? ["# Follow README.md: apply reviewed local migrations, provision the application role and configure IdentityAuthority before dev."] : []),
            "bun run dev",
        ];
    const note = template === "client"
        ? "Data-plane client only (@supabase/supabase-js). The forced default is app init (minimal compiler/Effect stack)."
        : template === "fullstack"
        ? `Full-stack ${resolvedFrontend} + Vite + Tailwind + AuthShell + PostgreSQL RLS + Lite AppHost starter; see AGENTS.md.`
        : template === "enterprise-vibecoding"
        ? "Enterprise Vibecoding golden reference (ZModel RLS, @pii, FSM, Outbox, Soft-Delete, Durable Approvals, Bilingual i18n, Office contracts, and @Schedule manifest sync); see AGENTS.md."
        : template === "model-command"
        ? "Requires an explicitly selected database, reviewed migrations and trusted HTTP/worker identity authority; see README.md."
        : resolvedFrontend === "none"
        ? "Backend compiler/Effect starter (frontend=none). Production requires persistent governance and identity adapters; see README.md."
        : `Full-stack ${resolvedFrontend} + Vite + compiler/Effect + ZModel slice + Lite AppHost default starter; see README.md.`;
    if (args.format === "json") return textResult(JSON.stringify({
        version: 1,
        ok: true,
        root,
        name,
        template,
        files,
        next,
        note,
    }, null, 2));
    return textResult([
        `Initialized ${name} in ${root} (${files.length} files, template: ${template}).`,
        `cd '${root.replaceAll("'", "'\\''")}'`,
        ...next,
        note,
    ].join("\n"));
}

export interface ToolResult {
    isError?: boolean;
    content: Array<{ type: "text"; text: string }>;
}

function textResult(text: string, isError = false): ToolResult {
    return { isError, content: [{ type: "text" as const, text }] };
}

/** kebab/snake/space-separated name -> PascalCase (class name for generate). */
function pascalName(name: string): string {
    const joined = name
        .split(/[^A-Za-z0-9]+/)
        .filter(Boolean)
        .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
        .join("");
    return joined || "App";
}

/** kebab-case -> camelCase (semantic name suffix for command/query). */
function camelName(name: string): string {
    const pascal = pascalName(name);
    return pascal.charAt(0).toLowerCase() + pascal.slice(1);
}

function requireIdentifier(value: string | undefined, flag: string): string {
    const trimmed = value?.trim();
    if (!trimmed) throw new Error(`app generate requires --${flag}`);
    if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(trimmed)) {
        throw new Error(`Invalid --${flag} value: ${value}`);
    }
    return trimmed;
}

function requireFeatureCapability(value: string | undefined, flag: string): string {
    if (typeof value !== "string" || !/^[A-Za-z][A-Za-z0-9_.:-]{0,127}$/.test(value)) {
        throw new ScaffoldError("SCAFFOLD_OPTION_INVALID", `feature requires an explicit valid --${flag}; capabilities are not inferred`);
    }
    return value;
}

function requireFeatureDatabase(value: string | undefined, flag: string, pattern: RegExp): string {
    if (typeof value !== "string" || !pattern.test(value)) {
        throw new ScaffoldError("SCAFFOLD_OPTION_INVALID", `feature requires an explicit valid --${flag}`);
    }
    return value;
}

function moduleScaffold(name: string): string {
    return `import { Module } from "@supacloud/app";

@Module({
    name: ${JSON.stringify(name)},
    tags: ["type:feature"],
    providers: [],
})
export class ${pascalName(name)}Module {}
`;
}

function commandScaffold(moduleName: string, name: string): string {
    return `import { Command, Injectable } from "@supacloud/app";

@Injectable()
@Command({
    name: ${JSON.stringify(`${moduleName}.${camelName(name)}`)},
    permission: ${JSON.stringify(`${moduleName}.${camelName(name)}`)},
    transaction: "required",
    audit: ${JSON.stringify(`${moduleName}.${camelName(name)}.completed`)},
    idempotency: "required",
})
export class ${pascalName(name)}Command {
    execute(): void {
        throw new Error("Implement ${pascalName(name)}Command.execute before exposing this command");
    }
}
`;
}

function queryScaffold(moduleName: string, name: string): string {
    return `import { Injectable, Query } from "@supacloud/app";

@Injectable()
@Query({ name: ${JSON.stringify(`${moduleName}.${camelName(name)}`)} })
export class ${pascalName(name)}Query {}
`;
}

function controllerScaffold(moduleName: string): string {
    return `import { Controller } from "@supacloud/app";

@Controller("/${moduleName}")
export class ${pascalName(moduleName)}Controller {}
`;
}

function jobScaffold(moduleName: string, name: string): string {
    return `import { Injectable, Job } from "@supacloud/app";

@Injectable()
@Job({
    name: ${JSON.stringify(`${moduleName}.${camelName(name)}`)},
    mode: "task",
    // Optional: declare input/output TypeBox schemas for a validated, typed job boundary.
})
export class ${pascalName(name)}Job {
    run(): Promise<void> {
        throw new Error("Implement ${pascalName(name)}Job.run before dispatching this job");
    }
}
`;
}

function contractScaffold(moduleName: string, name: string): string {
    const prefix = pascalName(name);
    return `import { t } from "@supacloud/host";

/**
 * Input/output contract for ${moduleName}.${camelName(name)}.
 * Keep these shapes explicit and reuse them in route schemas and command decoders;
 * never widen them to unknown just to accept unvalidated request data.
 */
export const ${prefix}Body = t.Object({});
export const ${prefix}Response = t.Object({});
`;
}

function aspectScaffold(moduleName: string, name: string): string {
    const prefix = pascalName(name);
    return `import { defineStaticAspect } from "@supacloud/app/core";

/**
 * Stateless static aspect for ${moduleName}.${camelName(name)} (SC4051 immutable).
 * Delegate shared mutable state to an injected DI port via defineInjectableAspect,
 * return the continuation result unchanged, and never start nested transactions.
 */
export const ${prefix}Aspect = defineStaticAspect(
    {
        effectKind: "observer",
        role: "custom",
    },
    async (context, next) => {
        return await next(context);
    },
);
`;
}

async function generateScaffold(args: AppToolArguments): Promise<ToolResult> {
    const kind = args.kind;
    if (!kind || !["module", "command", "query", "controller", "job", "contract", "aspect", "resource", "feature", "slice", "members", "job-slice", "tx-command", "delivery-host"].includes(kind)) {
        throw new ScaffoldError("SCAFFOLD_KIND_INVALID", "app generate requires --kind (module|command|query|controller|job|contract|aspect|resource|feature|slice|members|job-slice|tx-command|delivery-host)");
    }
    for (const flag of ["dry_run", "force"] as const) {
        if (args[flag] !== undefined && typeof args[flag] !== "boolean") {
            throw new ScaffoldError("SCAFFOLD_OPTION_INVALID", `--${flag.replaceAll("_", "-")} must be boolean`);
        }
    }
    const root = resolve(args.root || process.cwd());
    const dir = args.dir ?? "src/features";
    let registerIn = args.register_in;
    let inferredRegistration: { target: string; evidence: string[] } | undefined;
    let inferredModule: { name: string; evidence: string[] } | undefined;
    let existingModuleTarget = false;
    if (kind === "module" && args.name !== undefined && /^[A-Za-z][A-Za-z0-9_-]*$/.test(args.name.trim())) {
        try {
            existingModuleTarget = existsSync(scaffoldPath(
                root, join(dir, args.name.trim(), `${args.name.trim()}.module.ts`),
            ));
        } catch {
            // Let the normal scaffold path validation report malformed targets.
        }
    }
    if (registerIn === undefined && !existingModuleTarget
        && (kind === "module" || kind === "resource" || kind === "feature" || kind === "slice" || kind === "members" || kind === "job-slice" || kind === "tx-command")) {
        try {
            const project = await projectCompileConfig({ ...args, action: "check" });
            const inference = createInferencePlan(project.result.graph, {
                rootDir: project.root,
                sourceDir: project.sourceDir,
                generatedDir: project.outDir,
            });
            const rootModule = inference.rootModuleCandidates.length === 1
                ? project.result.graph.modules.find((module) => module.name === inference.rootModuleCandidates[0])
                : undefined;
            if (rootModule !== undefined) {
                registerIn = projectRelativeSourcePath(project.root, project.sourceDir, rootModule.file);
                inferredRegistration = {
                    target: registerIn,
                    evidence: ["exactly one top-level application module was found"],
                };
            }
        } catch {
            // Generation remains usable for a new or intentionally incomplete project.
        }
    }
    let moduleName = args.module;
    if (moduleName === undefined && !["module", "resource", "feature", "slice", "members", "job-slice", "tx-command"].includes(kind)) {
        try {
            const project = await projectCompileConfig({ ...args, action: "check" });
            const inference = createInferencePlan(project.result.graph, {
                rootDir: project.root,
                sourceDir: project.sourceDir,
                generatedDir: project.outDir,
            });
            if (inference.rootModuleCandidates.length === 1) {
                moduleName = inference.rootModuleCandidates[0];
                inferredModule = {
                    name: moduleName!,
                    evidence: ["exactly one top-level application module was found"],
                };
            }
        } catch {
            // Keep the explicit --module contract for new or incomplete projects.
        }
    }
    if (dir !== ".") scaffoldPath(root, dir);
    if (registerIn !== undefined && kind !== "resource" && kind !== "module" && kind !== "feature" && kind !== "slice" && kind !== "members" && kind !== "job-slice" && kind !== "tx-command") {
        throw new ScaffoldError("SCAFFOLD_OPTION_INVALID", "--register-in is only supported for a new module, resource, feature, slice, members, job-slice or tx-command");
    }
    if ((kind === "resource" || kind === "feature" || kind === "slice" || kind === "members" || kind === "job-slice" || kind === "tx-command") && (args.force || args.module !== undefined)) {
        throw new ScaffoldError("SCAFFOLD_OPTION_INVALID", `${kind} creates its own module; use --name and optionally --register-in, never --force or --module`);
    }
    if (kind !== "feature" && kind !== "slice" && kind !== "members" && kind !== "job-slice" && kind !== "tx-command" && (args.permission !== undefined || args.read_permission !== undefined || args.rpc !== undefined)) {
        throw new ScaffoldError("SCAFFOLD_OPTION_INVALID", "--permission, --read-permission and --rpc are only supported for feature, slice, members, job-slice or tx-command generation");
    }
    if (kind !== "slice" && kind !== "tx-command" && args.zmodel !== undefined) {
        throw new ScaffoldError("SCAFFOLD_OPTION_INVALID", "--zmodel is only supported for slice or tx-command generation");
    }
    if (kind !== "slice" && (args.model !== undefined || args.ops !== undefined || args.storage_bucket !== undefined || args.with_relations !== undefined || args.compact !== undefined)) {
        throw new ScaffoldError("SCAFFOLD_OPTION_INVALID", "--model, --ops, --storage-bucket, --with-relations and --compact are only supported for slice generation");
    }
    if (kind !== "tx-command" && args.models !== undefined) {
        throw new ScaffoldError("SCAFFOLD_OPTION_INVALID", "--models is only supported for tx-command generation");
    }
    if (args.frontend !== undefined && kind !== "slice" && kind !== "members" && kind !== "job-slice") {
        throw new ScaffoldError("SCAFFOLD_OPTION_INVALID", "--frontend is only supported for slice, members, or job-slice generation");
    }
    const featureGovernance = kind === "feature" ? {
        permission: requireFeatureCapability(args.permission, "permission"),
        readPermission: requireFeatureCapability(args.read_permission, "read-permission"),
        rpc: requireFeatureCapability(args.rpc, "rpc"),
        database: {
            source: requireFeatureDatabase(args.database_source, "database-source",
                /^(?!\/)(?!.*\\)(?!.*(?:^|\/)\.\.(?:\/|$))[A-Za-z0-9._/-]+$/),
            table: requireFeatureDatabase(args.database_table, "database-table",
                /^[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*$/),
            rowType: requireFeatureDatabase(args.database_type, "database-type",
                /^[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)*$/),
        },
    } : undefined;
    const writes: ScaffoldWrite[] = [];
    let modulePath: string | undefined;
    let moduleSymbol: string | undefined;
    let registerModuleName: string | undefined;
    let contractName: string | undefined;
    if (kind === "slice") {
        const model = args.model?.trim();
        if (!model) {
            throw new ScaffoldError("SCAFFOLD_OPTION_REQUIRED", "app generate --kind slice requires --model <ZModelName>");
        }
        const permission = requireFeatureCapability(args.permission, "permission");
        const readPermission = args.read_permission !== undefined
            ? requireFeatureCapability(args.read_permission, "read-permission")
            : undefined;
        const rpc = args.rpc !== undefined
            ? requireFeatureCapability(args.rpc, "rpc")
            : undefined;
        const slice = await buildSliceScaffold({
            root,
            model,
            permission,
            ...(args.name?.trim() ? { name: args.name.trim() } : {}),
            ...(args.dir ? { dir: args.dir } : {}),
            ...(args.zmodel?.trim() ? { zmodelPath: args.zmodel.trim() } : {}),
            ...(readPermission ? { readPermission } : {}),
            ...(rpc ? { rpc } : {}),
            ...(args.ops !== undefined ? { ops: parseSliceOperations(args.ops) } : {}),
            ...(args.frontend !== undefined ? { frontend: args.frontend } : {}),
            ...(args.storage_bucket?.trim() ? { storageBucket: args.storage_bucket.trim() } : {}),
            ...(args.with_relations === true ? { withRelations: true } : {}),
            ...(args.compact === true ? { compact: true } : {}),
        });
        modulePath = slice.modulePath;
        moduleSymbol = slice.moduleSymbol;
        registerModuleName = slice.slug;
        for (const file of slice.files) {
            writes.push({
                path: file.path,
                content: file.content,
                ...(file.overwrite ? { overwrite: true } : {}),
            });
        }
        const registryRel = "web/src/features/registry.ts";
        if (slice.frontendPanelPath && existsSync(scaffoldPath(root, registryRel))) {
            const panelFramework = args.frontend !== undefined && args.frontend !== "none"
                ? args.frontend
                : detectProjectFrontendFramework(root);
            if (panelFramework !== "none") {
                const registryTarget = scaffoldPath(root, registryRel);
                const originalRegistry = await readFile(registryTarget, "utf8");
                const updatedRegistry = syncSliceFrontendRegistry(originalRegistry, {
                    slug: slice.slug,
                    className: slice.className,
                    title: slice.modelName,
                    framework: panelFramework,
                });
                if (updatedRegistry !== null) {
                    writes.push({
                        path: registryRel,
                        content: updatedRegistry,
                        expected: originalRegistry,
                    });
                }
            }
        }
        if (existsSync(scaffoldPath(root, "supacloud.config.ts"))) {
            const configTarget = scaffoldPath(root, "supacloud.config.ts");
            const originalConfig = await readFile(configTarget, "utf8");
            const updatedConfig = syncSliceSupacloudConfig(originalConfig, {
                zmodelPath: args.zmodel?.trim() || "zenstack/schema.zmodel",
                ...(rpc ? { rpc } : {}),
            });
            if (updatedConfig !== null) {
                writes.push({
                    path: "supacloud.config.ts",
                    content: updatedConfig,
                    expected: originalConfig,
                });
            }
        }
        if (existsSync(scaffoldPath(root, "supabase/db/modules.ts"))) {
            const modulesTarget = scaffoldPath(root, "supabase/db/modules.ts");
            const originalModules = await readFile(modulesTarget, "utf8");
            const updatedModules = syncSliceDbModulesContent(originalModules, slice.modelSchema, slice.modelTable);
            if (updatedModules !== null) {
                writes.push({
                    path: "supabase/db/modules.ts",
                    content: updatedModules,
                    expected: originalModules,
                });
            }
        }
    } else if (kind === "members") {
        const members = buildMembersScaffold({
            root,
            ...(args.dir ? { dir: args.dir } : {}),
            ...(args.permission?.trim() ? { permission: requireFeatureCapability(args.permission, "permission") } : {}),
            ...(args.frontend !== undefined ? { frontend: args.frontend } : {}),
        });
        modulePath = members.modulePath;
        moduleSymbol = members.moduleSymbol;
        registerModuleName = members.slug;
        for (const file of members.files) {
            writes.push({ path: file.path, content: file.content });
        }
        const registryRel = "web/src/features/registry.ts";
        if (members.frontendPanelPath && existsSync(scaffoldPath(root, registryRel))) {
            const panelFramework = args.frontend !== undefined && args.frontend !== "none"
                ? args.frontend
                : detectProjectFrontendFramework(root);
            if (panelFramework !== "none") {
                const registryTarget = scaffoldPath(root, registryRel);
                const originalRegistry = await readFile(registryTarget, "utf8");
                const updatedRegistry = syncSliceFrontendRegistry(originalRegistry, {
                    slug: members.slug,
                    className: members.className,
                    title: "Members & RBAC",
                    framework: panelFramework,
                });
                if (updatedRegistry !== null) {
                    writes.push({ path: registryRel, content: updatedRegistry, expected: originalRegistry });
                }
            }
        }
        if (existsSync(scaffoldPath(root, "supacloud.config.ts"))) {
            const configTarget = scaffoldPath(root, "supacloud.config.ts");
            const originalConfig = await readFile(configTarget, "utf8");
            const updatedConfig = syncSliceSupacloudConfig(originalConfig, {
                zmodelPath: args.zmodel?.trim() || "zenstack/schema.zmodel",
            });
            if (updatedConfig !== null) {
                writes.push({ path: "supacloud.config.ts", content: updatedConfig, expected: originalConfig });
            }
        }
        if (existsSync(scaffoldPath(root, "supabase/db/modules.ts"))) {
            const modulesTarget = scaffoldPath(root, "supabase/db/modules.ts");
            const originalModules = await readFile(modulesTarget, "utf8");
            const updatedModules = syncSliceDbModulesContent(originalModules, members.modelSchema, members.modelTable);
            if (updatedModules !== null) {
                writes.push({ path: "supabase/db/modules.ts", content: updatedModules, expected: originalModules });
            }
        }
    } else if (kind === "job-slice") {
        const name = requireIdentifier(args.name, "name");
        const permission = requireFeatureCapability(args.permission, "permission");
        const readPermission = args.read_permission !== undefined
            ? requireFeatureCapability(args.read_permission, "read-permission")
            : undefined;
        const jobSlice = buildJobSliceScaffold({
            root,
            name,
            permission,
            ...(readPermission ? { readPermission } : {}),
            ...(args.dir ? { dir: args.dir } : {}),
            ...(args.frontend !== undefined ? { frontend: args.frontend } : {}),
        });
        modulePath = jobSlice.modulePath;
        moduleSymbol = jobSlice.moduleSymbol;
        registerModuleName = jobSlice.slug;
        for (const file of jobSlice.files) {
            writes.push({ path: file.path, content: file.content });
        }
        if (jobSlice.frontendPanelPath && !existsSync(scaffoldPath(root, "web/src/lib/ui-primitives.ts"))) {
            writes.push({ path: "web/src/lib/ui-primitives.ts", content: UI_PRIMITIVES_SOURCE });
        }
        const registryRel = "web/src/features/registry.ts";
        if (jobSlice.frontendPanelPath && existsSync(scaffoldPath(root, registryRel))) {
            const panelFramework = args.frontend !== undefined && args.frontend !== "none"
                ? args.frontend
                : detectProjectFrontendFramework(root);
            if (panelFramework !== "none") {
                const registryTarget = scaffoldPath(root, registryRel);
                const originalRegistry = await readFile(registryTarget, "utf8");
                const updatedRegistry = syncSliceFrontendRegistry(originalRegistry, {
                    slug: jobSlice.slug,
                    className: jobSlice.className,
                    title: `${jobSlice.className} Jobs`,
                    framework: panelFramework,
                });
                if (updatedRegistry !== null) {
                    writes.push({ path: registryRel, content: updatedRegistry, expected: originalRegistry });
                }
            }
        }
        if (existsSync(scaffoldPath(root, "supacloud.config.ts"))) {
            const configTarget = scaffoldPath(root, "supacloud.config.ts");
            const originalConfig = await readFile(configTarget, "utf8");
            const updatedConfig = syncSliceSupacloudConfig(originalConfig, {
                zmodelPath: args.zmodel?.trim() || "zenstack/schema.zmodel",
            });
            if (updatedConfig !== null) {
                writes.push({ path: "supacloud.config.ts", content: updatedConfig, expected: originalConfig });
            }
        }
        if (existsSync(scaffoldPath(root, "supabase/db/modules.ts"))) {
            const modulesTarget = scaffoldPath(root, "supabase/db/modules.ts");
            const originalModules = await readFile(modulesTarget, "utf8");
            const updatedModules = syncSliceDbModulesContent(originalModules, jobSlice.modelSchema, jobSlice.modelTable);
            if (updatedModules !== null) {
                writes.push({ path: "supabase/db/modules.ts", content: updatedModules, expected: originalModules });
            }
        }
    } else if (kind === "tx-command") {
        const name = requireIdentifier(args.name, "name");
        const models = parseTxCommandModels(args.models);
        const permission = requireFeatureCapability(args.permission, "permission");
        const rpc = args.rpc !== undefined ? requireFeatureCapability(args.rpc, "rpc") : undefined;
        const txCmd = await buildTxCommandScaffold({
            root,
            name,
            models,
            permission,
            ...(rpc ? { rpc } : {}),
            ...(args.dir ? { dir: args.dir } : {}),
            ...(args.out_dir ? { outDir: args.out_dir } : {}),
            ...(args.zmodel?.trim() ? { zmodelPath: args.zmodel.trim() } : {}),
        });
        modulePath = txCmd.modulePath;
        moduleSymbol = txCmd.moduleSymbol;
        registerModuleName = txCmd.slug;
        for (const file of txCmd.files) {
            writes.push({
                path: file.path,
                content: file.content,
                ...(file.overwrite ? { overwrite: true } : {}),
            });
        }
        if (existsSync(scaffoldPath(root, "supacloud.config.ts"))) {
            const configTarget = scaffoldPath(root, "supacloud.config.ts");
            const originalConfig = await readFile(configTarget, "utf8");
            const updatedConfig = syncSliceSupacloudConfig(originalConfig, {
                zmodelPath: args.zmodel?.trim() || "zenstack/schema.zmodel",
                ...(rpc ? { rpc } : {}),
            });
            if (updatedConfig !== null) {
                writes.push({
                    path: "supacloud.config.ts",
                    content: updatedConfig,
                    expected: originalConfig,
                });
            }
        }
    } else if (kind === "module" || kind === "resource" || kind === "feature") {
        const name = requireIdentifier(args.name, "name");
        registerModuleName = name;
        modulePath = join(dir, name, kind === "feature" ? `${name}.feature.ts` : `${name}.module.ts`).replaceAll("\\", "/");
        moduleSymbol = kind === "feature" ? `${pascalName(name)}Feature` : `${pascalName(name)}Module`;
        if (kind === "module") writes.push({ path: modulePath, content: moduleScaffold(name), overwrite: args.force === true });
        else for (const [file, content] of Object.entries(kind === "feature"
            ? featureScaffold(name, pascalName(name), {
                ...featureGovernance!,
                databaseImportPath: (() => {
                    const source = relative(join(root, dir, name), join(root, featureGovernance!.database.source))
                        .replaceAll("\\", "/")
                        .replace(/\.(?:[cm]?tsx?|mts|cts)$/, "");
                    return source.startsWith(".") ? source : `./${source}`;
                })(),
            })
            : resourceScaffold(name, pascalName(name)))) {
            writes.push({ path: join(dir, name, file).replaceAll("\\", "/"), content });
        }
        if (kind === "feature" && args.with_tests) {
            for (const [file, content] of Object.entries(
                featureTestingScaffold(name, pascalName(name), featureGovernance!.database.table),
            )) {
                writes.push({ path: join(dir, name, file).replaceAll("\\", "/"), content });
            }
        }
    } else if (kind === "delivery-host") {
        const hostName = args.name?.trim() || "app";
        writes.push({
            path: "src/delivery-host.ts",
            content: deliveryHostScaffold(hostName),
            overwrite: args.force === true,
        });
    } else {
        if (!moduleName?.trim()) {
            throw new ScaffoldError("SCAFFOLD_MODULE_REQUIRED", "app generate requires --module; no unique top-level module was inferred");
        }
        const targetModule = requireIdentifier(moduleName, "module");
        const name = kind === "controller" ? targetModule : requireIdentifier(args.name, "name");
        const subdir = kind === "command" ? "commands"
            : kind === "query" ? "queries"
            : kind === "job" ? "jobs"
            : kind === "contract" ? "contracts"
            : kind === "aspect" ? "aspects"
            : "";
        const path = join(dir, targetModule, subdir, `${name}.${kind}.ts`).replaceAll("\\", "/");
        if (kind === "controller" && existsSync(scaffoldPath(root, path))) {
            throw new ScaffoldError("SCAFFOLD_EXISTS", `Controller already exists: ${path}（请手工合并路由到现有 controller）`);
        }
        const content = kind === "command" ? commandScaffold(targetModule, name)
            : kind === "query" ? queryScaffold(targetModule, name)
            : kind === "job" ? jobScaffold(targetModule, name)
            : kind === "contract" ? contractScaffold(targetModule, name)
            : kind === "aspect" ? aspectScaffold(targetModule, name)
            : controllerScaffold(targetModule);
        writes.push({ path, content, overwrite: args.force === true });
        if (kind === "contract") contractName = name;
    }
    if (registerIn !== undefined && modulePath && moduleSymbol) {
        await planScaffoldWrites(root, writes);
        // Reuse the compiler's AST edit; never regex-edit a user's module or
        // execute application code to discover where a new module belongs.
        const target = scaffoldPath(root, registerIn);
        const checked = await planScaffoldWrites(root, [{ path: registerIn, content: "", overwrite: true }]);
        const original = checked.writes[0]?.before?.content;
        if (original === undefined) throw new ScaffoldError("SCAFFOLD_REGISTRATION_INVALID", "--register-in must name an existing module file");
        if (new RegExp(`\\b${moduleSymbol}\\b`).test(original)) {
            throw new ScaffoldError("SCAFFOLD_REGISTRATION_CONFLICT", `Registration target already references ${moduleSymbol}; review the import manually`);
        }
        let importPath = relative(dirname(target), resolve(root, modulePath)).replaceAll("\\", "/").replace(/\.ts$/, "");
        if (!importPath.startsWith(".")) importPath = `./${importPath}`;
        const edit = await applyDiagnosticFix({
            type: "add_module_import", targetFile: registerIn, module: registerModuleName ?? requireIdentifier(args.name, "name"), importPath, symbol: moduleSymbol,
        }, { rootDir: root, dryRun: true });
        if (await readFile(target, "utf8") !== original) throw new ScaffoldError("SCAFFOLD_CHANGED", "Registration source changed during planning");
        writes.push({ path: registerIn, content: edit.content, expected: original });
    }
    const plan = await planScaffoldWrites(root, writes);
    if (!args.dry_run) await applyScaffoldWrites(plan);
    let sliceCompile: { ok: boolean; written: string[]; errorCount: number } | undefined;
    if ((kind === "slice" || kind === "members" || kind === "tx-command") && !args.dry_run && existsSync(join(root, "node_modules"))) {
        const loadedConfig = await loadSupacloudConfig(root);
        const defaults = resolveSupacloudConfig(loadedConfig, root);
        const configuredRoot = sourceRoot(args, root, loadedConfig.root);
        const include = parseInclude(args.include) ?? loadedConfig.include;
        const compileResult = await compileProject({
            ...compileOptionsFromConfig({
                ...loadedConfig,
                ...(configuredRoot === undefined ? {} : { root: configuredRoot }),
                outDir: args.out_dir ? resolve(root, args.out_dir) : defaults.outDir,
                ...(include === undefined ? {} : { include }),
                strict: args.strict ?? loadedConfig.strict ?? false,
            }, root),
            writeOnError: false,
        });
        const errorCount = compileResult.diagnostics.filter((diagnostic) => diagnostic.severity === "error").length;
        sliceCompile = {
            ok: errorCount === 0,
            written: compileResult.written.map((filePath) => relative(plan.root, filePath).replaceAll("\\", "/")),
            errorCount,
        };
    }
    const changes = plan.writes.map((write) => ({
        path: write.path.replaceAll("\\", "/"),
        action: write.before ? "overwritten" : "created",
        ...(args.dry_run ? { content: write.content } : {}),
    }));
    const inferenceEvidence = {
        ...(inferredRegistration ? { registerIn: inferredRegistration } : {}),
        ...(inferredModule ? { module: inferredModule } : {}),
    };
    if (args.format === "json") return textResult(JSON.stringify({
        version: 1, ok: true, kind, root: plan.root, written: !args.dry_run, changes,
        ...(sliceCompile ? { compiled: sliceCompile } : {}),
        ...(Object.keys(inferenceEvidence).length > 0 ? { inference: inferenceEvidence } : {}),
    }, null, 2));
    const lines = changes.map((change) => `${args.dry_run ? "PREVIEW" : "✅"} ${change.action}: ${join(plan.root, change.path)}`);
    if (args.dry_run) lines.push("No files written. Omit --dry-run to apply this generation.");
    if (sliceCompile) {
        lines.push(sliceCompile.ok
            ? `Compiled generated artifacts (${sliceCompile.written.length} updated).`
            : `Auto-compile reported ${sliceCompile.errorCount} error(s); run \`supacloud app check\` to inspect.`);
    }
    if (inferredRegistration) lines.push(`Inferred registration: ${inferredRegistration.target} (${inferredRegistration.evidence.join("; ")}).`);
    if (inferredModule) lines.push(`Inferred module: ${inferredModule.name} (${inferredModule.evidence.join("; ")}).`);
    if (kind === "resource") lines.push(
        "Service and controller are registered in the generated module.",
        "A unique application root module is registered automatically; use --register-in when the project has multiple roots.",
        "Implement the read port before exposing the resource.",
        "Run app compile, app check --format json and your tests. No writes, permissions or persistence are inferred.",
    );
    if (kind === "feature") lines.push(
        `Approval feature scaffold ${args.dry_run ? "planned" : "created"}; no database, authorization or job adapter is fabricated.`,
        "Bind the explicit RPC in compiler capabilities and runtime governance. Review the generated delivery checklist.",
        "Generate the client through app compile; no handwritten transport or database schema is created.",
    );
    if (kind === "slice") lines.push(
        `ZModel slice ${args.dry_run ? "planned" : "created"} (3+1 files + generated models.schema.ts/tx.ts + migration candidate).`,
        "Review db/migration-candidates/<slice>.sql and move it into supabase/migrations/ before applying.",
        "Run app compile, app check --format json and your generated slice test.",
    );
    if (kind === "members") lines.push(
        `Tenant members & RBAC feature ${args.dry_run ? "planned" : "created"} (contracts/commands/module/test + RLS candidate + web panel).`,
        "Promote db/migration-candidates/tenant_memberships.sql and run `supacloud app compile` + `bun test src/features/members/members.test.ts`.",
    );
    if (kind === "job-slice") lines.push(
        `Async background job vertical slice ${args.dry_run ? "planned" : "created"} (@Job worker, durable enqueue/advance/cancel commands, RLS candidate + web panel).`,
        "Promote db/migration-candidates/background_job_runs.sql and run `supacloud app compile`.",
    );
    if (kind === "tx-command") lines.push(
        `Atomic cross-model transaction command ${args.dry_run ? "planned" : "created"} (contracts/commands/module/test + updated generated/models.schema.ts & tx.ts).`,
        "Run `supacloud app compile`, `supacloud app check --format json` and your generated tx-command test.",
    );
    if (kind === "delivery-host") lines.push(
        `Managed PostgreSQL delivery host ${args.dry_run ? "planned" : "created"} at src/delivery-host.ts.`,
        "Install @supacloud/db-zenstack + zenstack, run `bunx zenstack generate`, and provide a non-superuser DATABASE_URL role.",
    );
    if (contractName) {
        const prefix = pascalName(contractName);
        lines.push("", "Next, bind the contract to a route so the compiler can check route/schema drift:",
            `  import { ${prefix}Body, ${prefix}Response } from "./contracts/${contractName}.contract";`,
            `  @Post("/", { body: ${prefix}Body, responses: { 200: ${prefix}Response } })`,
            "Fill in the schema fields and reuse them in command decoders; never widen them to unknown.");
    }
    return textResult(lines.join("\n"));
}

async function runGraduate(args: AppToolArguments): Promise<ToolResult> {
    const root = resolve(args.root || process.cwd());
    const result = await graduateAppProject({
        root,
        ...(args.target?.trim() ? { target: args.target.trim() } : {}),
        dryRun: args.dry_run === true,
        force: args.force === true,
        promoteCandidates: args.promote_candidates === true,
    });
    if (args.format === "json") {
        return textResult(JSON.stringify(result, null, 2));
    }
    const lines = [
        `App graduation (${result.target})${result.dryRun ? " [dry-run]" : ""}:`,
        ...(result.written.length > 0 ? result.written.map((file) => `- ${result.dryRun ? "would write" : "wrote"}: ${file}`) : ["- No changes required."]),
        ...(result.warnings.length > 0 ? ["Warnings:", ...result.warnings.map((w) => `  ! ${w}`)] : []),
        "Next steps:",
        ...result.nextSteps.map((step) => `  $ ${step}`),
    ];
    return textResult(lines.join("\n"));
}

async function runHeal(args: AppToolArguments): Promise<ToolResult> {
    const root = resolve(args.root || process.cwd());
    const write = args.write === true && args.dry_run !== true;
    const result = await runAppHeal({
        root,
        write,
        ...(args.max_rounds !== undefined ? { maxRounds: args.max_rounds } : {}),
        ...(args.apply_schema_diff !== undefined ? { applySchemaDiff: args.apply_schema_diff } : {}),
        ...(args.target ? { target: args.target } : {}),
        ...(args.lite_url ? { liteUrl: args.lite_url } : {}),
        ...(args.verify_tests !== undefined ? { verifyTests: args.verify_tests } : {}),
    });
    if (args.format === "json") {
        return textResult(JSON.stringify(result, null, 2), !result.ok);
    }
    const lines = [
        `App heal (${write ? "write" : "preview"}): ${result.ok ? "CONVERGED" : `${result.remainingErrorCount} remaining error(s)`} in ${result.roundsExecuted}/${result.maxRounds} round(s)`,
        ...result.rounds.map((r) => `  round ${r.round}: errorsBefore=${r.errorCountBefore}, planned=${r.plannedRepairs}, applied=${r.appliedFixes.length}, compile=${r.compileExecuted}`),
        ...result.manualInterventionRequired.map((msg) => `  manual: ${msg}`),
    ];
    return textResult(lines.join("\n"), !result.ok);
}

async function runSmoke(args: AppToolArguments): Promise<ToolResult> {
    const root = resolve(args.root || process.cwd());
    const apiUrl = args.api_url ?? args["api-url"];
    const liteUrl = args.lite_url ?? args["lite-url"];
    const authUrl = args.auth_url ?? args["auth-url"];
    const functionsUrl = args.functions_url ?? args["functions-url"];
    const databaseUrl = args.database_url ?? args["database-url"];
    const distDir = args.dist_dir ?? args["dist-dir"];
    const maxJsChunkBytes = args.max_js_chunk_bytes ?? args["max-js-chunk-bytes"];
    const rejectDistPlaceholders = args.reject_dist_placeholders ?? args["reject-dist-placeholders"];
    const verifyAgentDiscovery = args.verify_agent_discovery ?? args["verify-agent-discovery"];
    const oidcClientId = args.oidc_client_id ?? args["oidc-client-id"];
    const browserSmoke = args.browser_smoke ?? args["browser-smoke"];
    const smokeSelector = args.smoke_selector ?? args["smoke-selector"];
    const result = await runTargetSmokeGate({
        root,
        ...(apiUrl ? { apiUrl } : {}),
        ...(liteUrl ? { liteUrl } : {}),
        ...(authUrl ? { authUrl } : {}),
        ...(functionsUrl ? { functionsUrl } : {}),
        ...(databaseUrl ? { databaseUrl } : {}),
        ...(distDir ? { distDir } : {}),
        ...(maxJsChunkBytes !== undefined ? { maxJsChunkBytes } : {}),
        ...(rejectDistPlaceholders !== undefined ? { rejectDistPlaceholders } : {}),
        ...(verifyAgentDiscovery !== undefined ? { verifyAgentDiscovery } : {}),
        ...(oidcClientId ? { oidcClientId } : {}),
        ...(browserSmoke !== undefined ? { browserSmoke } : {}),
        ...(smokeSelector ? { smokeSelector } : {}),
    });
    if (args.format === "json") {
        return textResult(JSON.stringify(result, null, 2), !result.ok);
    }
    const lines = [
        `App smoke (${result.targetKind}): ${result.ok ? "PASSED" : "FAILED"}`,
        ...result.checks.map((c) => `  [${c.ok ? "PASS" : "FAIL"}] ${c.name}: ${c.detail}`),
    ];
    return textResult(lines.join("\n"), !result.ok);
}

function formatDiagnostic(diagnostic: Diagnostic): string {
    const code = diagnostic.errorCode && diagnostic.errorCode !== diagnostic.code
        ? `${diagnostic.code} (${diagnostic.errorCode})`
        : diagnostic.code;
    const location = diagnostic.file
        ? ` ${diagnostic.file}${diagnostic.line ? `:${diagnostic.line}` : ""}`
        : "";
    const lines = [`${diagnostic.severity} ${code}${location} ${diagnostic.message}`];
    if (diagnostic.suggestion) lines.push(`  hint: ${diagnostic.suggestion}`);
    if (diagnostic.docsUrl) lines.push(`  docs: ${diagnostic.docsUrl}`);
    if (diagnostic.fix) lines.push(`  fixable: ${diagnostic.fix.type}; apply with \`supacloud app fix --fix <file.json> --write\``);
    return lines.join("\n");
}

function formatDiagnostics(diagnostics: Diagnostic[]): string {
    if (diagnostics.length === 0) return "no diagnostics";
    return diagnostics.map(formatDiagnostic).join("\n");
}

function parseInclude(include: string | undefined): string[] | undefined {
    const patterns = include?.split(",").map((entry) => entry.trim()).filter(Boolean);
    return patterns && patterns.length > 0 ? patterns : undefined;
}

/** Convert compiler source-relative files back to the project-root contract used by scaffolding. */
function projectRelativeSourcePath(root: string, sourceDir: string, file: string): string {
    const normalized = file.replaceAll("\\", "/");
    if (isAbsolute(file)) return relative(root, file).replaceAll("\\", "/");
    const sourcePrefix = relative(root, resolve(root, sourceDir)).replaceAll("\\", "/");
    if (!sourcePrefix || sourcePrefix === "."
        || normalized === sourcePrefix || normalized.startsWith(`${sourcePrefix}/`)) {
        return normalized;
    }
    return `${sourcePrefix}/${normalized}`;
}

function sourceRoot(args: AppToolArguments, root: string, configured: string | undefined): string | undefined {
    const hasConfig = ["ts", "mts", "js", "mjs"].some((extension) =>
        existsSync(join(root, `supacloud.config.${extension}`)));
    // Preserve the legacy explicit source-directory form in unconfigured projects.
    return args.root && !hasConfig ? "." : configured;
}

/** Resolves project root/config and runs a no-write check to obtain the current graph. */
async function projectCompileConfig(args: AppToolArguments): Promise<{
    root: string;
    sourceDir: string;
    configFile: string | null;
    outDir: string;
    loadedConfig: Awaited<ReturnType<typeof loadSupacloudConfig>>;
    result: Awaited<ReturnType<typeof checkProject>>;
}> {
    const root = resolve(args.root || process.cwd());
    const configFile = ["ts", "mts", "js", "mjs"]
        .map((extension) => join(root, `supacloud.config.${extension}`))
        .find((candidate) => existsSync(candidate)) ?? null;
    const loadedConfig = await loadSupacloudConfig(root);
    const defaults = resolveSupacloudConfig(loadedConfig, root);
    const configuredRoot = sourceRoot(args, root, loadedConfig.root);
    const include = parseInclude(args.include) ?? loadedConfig.include;
    const outDir = args.out_dir ? resolve(root, args.out_dir) : defaults.outDir;
    const compileOptions = compileOptionsFromConfig({
        ...loadedConfig,
        ...(configuredRoot === undefined ? {} : { root: configuredRoot }),
        outDir,
        ...(include === undefined ? {} : { include }),
        strict: args.strict ?? loadedConfig.strict ?? false,
    }, root);
    const result = await checkProject(compileOptions);
    return { root, sourceDir: compileOptions.rootDir, configFile, outDir, loadedConfig, result };
}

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

function buildGovernanceInspectionOptions(loadedConfig: Awaited<ReturnType<typeof loadSupacloudConfig>>) {
    return {
        ...(loadedConfig.governance ? { profile: loadedConfig.governance } : {}),
        ...(loadedConfig.moduleBoundaryPreset ? { moduleBoundaryPreset: loadedConfig.moduleBoundaryPreset } : {}),
        ...(loadedConfig.defaultAspects ? { defaultAspects: loadedConfig.defaultAspects } : {}),
        ...(loadedConfig.architectureRules ? { architectureRules: loadedConfig.architectureRules } : {}),
        ...(loadedConfig.hygiene ? { hygiene: loadedConfig.hygiene } : {}),
    };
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

async function collectTsFilesRecursive(dir: string, rootDir: string, out: Array<{ file: string; content: string }>): Promise<void> {
    if (!existsSync(dir)) return;
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
        if (entry.name === "node_modules" || entry.name === "generated" || entry.name.startsWith(".")) continue;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
            await collectTsFilesRecursive(full, rootDir, out);
        } else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
            out.push({
                file: relative(rootDir, full).replaceAll("\\", "/"),
                content: await readFile(full, "utf8"),
            });
        }
    }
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

function formatGraphText(manifest: AppManifest): string {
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

async function runGraph(args: AppToolArguments): Promise<ToolResult> {
    const root = resolve(args.root || process.cwd());
    const manifest = await readManifest(root, args);
    if (args.format === "json") return textResult(JSON.stringify(manifest, null, 2));
    return textResult(formatGraphText(manifest));
}

/** token -> dependent provider/controller module and name (reverse index). */
function reverseDependencies(manifest: AppManifest, token: string): string[] {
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

async function runAspectsTool(args: AppToolArguments): Promise<ToolResult> {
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

async function runExplain(args: AppToolArguments): Promise<ToolResult> {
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

async function runExportTools(args: AppToolArguments): Promise<ToolResult> {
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

async function runDelivery(args: AppToolArguments): Promise<ToolResult> {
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

async function runAppRelease(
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

function formatReleaseTransfer(result: ToolResult): ToolResult {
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

function historyText(result: ToolResult, request: AppToolArguments, projectRef: string | undefined): ToolResult {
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

function formatRemoteDeployPlan(result: ToolResult): ToolResult {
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

function formatPromotionPlan(result: ToolResult): ToolResult {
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

function formatWorkflowObservation(result: ToolResult, action: AppToolArguments["action"]): ToolResult {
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

async function runPromotion(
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

async function runSplit(args: AppToolArguments): Promise<ToolResult> {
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
            template: optional(stringEnum(["minimal", "client", "command", "model-command", "fullstack", "enterprise-vibecoding", "app"]), "[init] minimal (default) is the compiler/Effect + Vite frontend full-stack starter; client is @supabase/supabase-js only; fullstack is UI + Auth + RLS + AppHost; enterprise-vibecoding is the full Round 1-4 enterprise Vibecoding golden blueprint; command is the native-SQL reference; model-command adds ZenStack HTTP/worker commands; app is an alias of minimal"),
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
