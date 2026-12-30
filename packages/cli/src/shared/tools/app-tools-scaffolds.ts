import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { Type } from "typebox";
import type { ApplicationDeployRequest } from "@supacloud/delivery";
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
import { initializeAppProject } from "./app-starter";
import { APPLICATION_TOOL_SCHEMA } from "./application-tools";
import { resourceScaffold } from "./app-resource";
import { featureScaffold, featureTestingScaffold } from "./app-feature";
import { buildSliceScaffold, parseSliceOperations, splitCompactSlice, syncSliceDbModulesContent, syncSliceSupacloudConfig } from "./app-slice";
import { buildTxCommandScaffold, parseTxCommandModels } from "./app-tx-command";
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
import { applyScaffoldWrites, planScaffoldWrites, scaffoldPath, ScaffoldError, type ScaffoldWrite } from "./app-scaffold-writes";

export const execFileAsync = promisify(execFile);

export function readGitOutput(root: string, args: string[]): string {
    const result = Bun.spawnSync(["git", "-C", root, ...args], {
        stdout: "pipe",
        stderr: "pipe",
    });
    if (result.exitCode !== 0) {
        throw new Error(result.stderr.toString().trim() || `git ${args.join(" ")} failed`);
    }
    return result.stdout.toString();
}

export const REMOTE_APP_ACTIONS = {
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
export const REMOTE_APP_SCHEMA = Type.Partial(Type.Object(remoteFields)).properties;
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
    template?: "minimal" | "client" | "command" | "model-command" | "fullstack" | "enterprise-vibecoding";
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

export async function initProject(args: AppToolArguments): Promise<ToolResult> {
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

export function textResult(text: string, isError = false): ToolResult {
    return { isError, content: [{ type: "text" as const, text }] };
}

/** kebab/snake/space-separated name -> PascalCase (class name for generate). */
export function pascalName(name: string): string {
    const joined = name
        .split(/[^A-Za-z0-9]+/)
        .filter(Boolean)
        .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
        .join("");
    return joined || "App";
}

/** kebab-case -> camelCase (semantic name suffix for command/query). */
export function camelName(name: string): string {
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

export async function generateScaffold(args: AppToolArguments): Promise<ToolResult> {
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

export async function runGraduate(args: AppToolArguments): Promise<ToolResult> {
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

export async function runHeal(args: AppToolArguments): Promise<ToolResult> {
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

export async function runSmoke(args: AppToolArguments): Promise<ToolResult> {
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

export function formatDiagnostic(diagnostic: Diagnostic): string {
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

export function formatDiagnostics(diagnostics: Diagnostic[]): string {
    if (diagnostics.length === 0) return "no diagnostics";
    return diagnostics.map(formatDiagnostic).join("\n");
}

export function parseInclude(include: string | undefined): string[] | undefined {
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

export function sourceRoot(args: AppToolArguments, root: string, configured: string | undefined): string | undefined {
    const hasConfig = ["ts", "mts", "js", "mjs"].some((extension) =>
        existsSync(join(root, `supacloud.config.${extension}`)));
    // Preserve the legacy explicit source-directory form in unconfigured projects.
    return args.root && !hasConfig ? "." : configured;
}

/** Resolves project root/config and runs a no-write check to obtain the current graph. */
export async function projectCompileConfig(args: AppToolArguments): Promise<{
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

export function buildGovernanceInspectionOptions(loadedConfig: Awaited<ReturnType<typeof loadSupacloudConfig>>) {
    return {
        ...(loadedConfig.governance ? { profile: loadedConfig.governance } : {}),
        ...(loadedConfig.moduleBoundaryPreset ? { moduleBoundaryPreset: loadedConfig.moduleBoundaryPreset } : {}),
        ...(loadedConfig.defaultAspects ? { defaultAspects: loadedConfig.defaultAspects } : {}),
        ...(loadedConfig.architectureRules ? { architectureRules: loadedConfig.architectureRules } : {}),
        ...(loadedConfig.hygiene ? { hygiene: loadedConfig.hygiene } : {}),
    };
}

export async function collectTsFilesRecursive(dir: string, rootDir: string, out: Array<{ file: string; content: string }>): Promise<void> {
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
