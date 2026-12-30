#!/usr/bin/env bun

import { existsSync, realpathSync } from "node:fs";
import { tryRunNativeProjectCli } from "./native-cli";
import { basename, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { optional, stringEnum, validateToolArguments } from "./shared/schema";
import { cliToolResultIsError, parseCliToolArgs, runCli } from "./shared/cli";
import {
    findProjectRoot,
    resolveSupaCloudContext,
    type ContextCredentialScope,
    type ResolvedContext,
} from "./shared/context";
import { parseGlobalOptions } from "./shared/global-options";
import {
    authorizeExecution,
    resolveProductionConfirmationTarget,
    validateExecutionPolicyCoverage,
} from "./shared/execution-policy";
import { HttpTransport } from "./shared/transports/http";
import {
    redactProxyUrl,
    resolveProxyForUrl,
    type ProxyTransportConfig,
} from "./shared/transports/proxy";
import { registerDatabaseTools } from "./shared/tools/database-tools";
import { registerAuthTools } from "./shared/tools/auth-tools";
import { registerOAuthClientTools } from "./shared/tools/oauth-client-tools";
import { registerStorageTools } from "./shared/tools/storage-tools";
import { registerAdvancedTools } from "./shared/tools/advanced-tools";
import { registerFrontendTools } from "./shared/tools/frontend-tools";
import { registerApplicationTools } from "./shared/tools/application-tools";
import { logsToolSchema, registerLogsShortcutTool, registerUserProjectCliTools } from "./shared/tools/project-cli-tools";
import { registerQueueTools } from "./shared/tools/queue-tools";
import { registerPlatformServicesTools } from "./shared/tools/platform-services-tools";
import { registerGatewayTools } from "./shared/tools/gateway-tools";
import { registerBranchTools } from "./shared/tools/branch-tools";
import { registerSupabaseCliTools } from "./shared/tools/supabase-cli-tools";
import { registerLiteCliTools } from "./shared/tools/lite-cli-tools";
import { registerAiTools } from "./shared/tools/ai-tools";
import { registerMcpTools } from "./shared/tools/mcp-tools";
import { registerCompletionTools } from "./shared/tools/completion-tools";
import { registerAppTools } from "./shared/tools/app-tools";
import { registerDbGovernanceTools } from "./shared/tools/db-governance-tools";
import { registerScheduledFunctionTools } from "./shared/tools/scheduled-function-tools";
import { registerMutationTools } from "./shared/tools/mutation-tools";
import { registerReleaseTools } from "./shared/tools/release-tools";
import { deployToolSchema, findDeployConfigRoot, registerDeployTools } from "./shared/tools/deploy-tools";
import { executeProjectZeroDowntimeSaga, registerGraduationTools } from "./shared/tools/graduation-tools";
import { registerRemoteDevTools } from "./shared/tools/remote-dev-tools";
import { registerLocalDevTools } from "./shared/tools/local-dev-tools";
import { initializeProject, registerDeveloperExperienceTools } from "./shared/tools/developer-experience-tools";
import { registerCliAuthTools, runLinkAction, runLoginAction } from "./shared/tools/cli-auth-tools";
import { registerConfigurationTools } from "./shared/tools/configuration-tools";
import { registerPermissionTools } from "./shared/tools/permissions-tools";
import { registerPipelineTools } from "./shared/tools/pipeline-tools";
import { registerWorkspaceTools } from "./shared/tools/workspace-plan";
import { runProjectDeployment } from "./shared/tools/project-deployment";
import type { ToolSchema } from "./shared/schema";
import type { ToolInvocation, ToolResult, ToolServer } from "./shared/tool-server";
import packageMetadata from "../package.json" with { type: "json" };

type ToolEntry = { schema: ToolSchema; callback: (args: unknown) => Promise<ToolResult> };
type ToolMap = Record<string, ToolEntry>;

const commandName = "supacloud";
const preferredCommand = commandName;
const projectActionSchema = stringEnum([
    "get", "pause", "restore", "health", "logs", "api_keys", "settings",
    "tasks", "task_detail", "task_cancel", "task_retry", "task_stats", "dlq", "background_settings", "update_background_settings",
]);
const genericActionSchema = Type.String();

interface EndpointProbe {
    reachable: boolean;
    ok: boolean;
    httpStatus: number | null;
    error: string | null;
}

interface ProjectStatusChecks {
    configuration: { ok: boolean; missing: string[] };
    connectivity: { ok: boolean | null; reachable: boolean | null; httpStatus: number | null; error: string | null };
    authentication: { ok: boolean | null; httpStatus: number | null };
    project: { ok: boolean | null; error: string | null };
}

interface ProjectStatusProbePlan {
    apiUrl: string;
    connectivityPath: string;
    authenticationPath: string;
    authenticationHeaders: HeadersInit;
}

function successfulEndpointProbe(response: Response): EndpointProbe {
    return { reachable: true, ok: response.ok, httpStatus: response.status, error: null };
}

function failedEndpointProbe(error: unknown): EndpointProbe {
    const timedOut = error instanceof Error && error.name === "AbortError";
    return { reachable: false, ok: false, httpStatus: null, error: timedOut ? "timeout" : "unreachable" };
}

async function probeEndpoint(
    url: string,
    headers?: HeadersInit,
    insecureTls = false,
    proxyConfig?: ProxyTransportConfig,
): Promise<EndpointProbe> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 3_000);
    const proxy = resolveProxyForUrl(url, proxyConfig);
    try {
        const response = await fetch(url, {
            method: "GET",
            headers,
            redirect: "error",
            ...(new URL(url).protocol === "https:" ? { tls: { rejectUnauthorized: !insecureTls } } : {}),
            ...(proxy ? { proxy } : {}),
            signal: controller.signal,
        });
        return successfulEndpointProbe(response);
    } catch (error) {
        return failedEndpointProbe(error);
    } finally {
        clearTimeout(timeout);
    }
}

function missingProjectContextFields(context: ResolvedContext): string[] {
    if (context.credentialScope === "project_application") {
        return [
            !context.inferredSupabaseUrl ? "secureSupabaseUrl" : null,
            !context.inferredServiceRoleKey ? "serviceRoleKey" : null,
            !context.projectRef ? "projectRef" : null,
        ].filter((field): field is string => Boolean(field));
    }
    return [
        !context.apiUrl ? "apiUrl" : null,
        !context.apiToken ? "apiToken" : null,
        !context.projectRef ? "projectRef" : null,
    ].filter((field): field is string => Boolean(field));
}

function authenticatedByProbe(
    scope: ContextCredentialScope,
    authentication: EndpointProbe | null,
): boolean | null {
    if (!authentication) return null;
    if (!authentication.reachable) return false;
    if (authentication.ok) return true;
    if (scope !== "project_application" && authentication.httpStatus === 404) return null;
    return false;
}

function projectProbeError(
    scope: ContextCredentialScope,
    authentication: EndpointProbe | null,
): string | null {
    if (!authentication?.reachable || authentication.ok) return null;
    if (scope !== "project_application" && authentication.httpStatus === 404) return "project_not_found";
    if ([401, 403].includes(authentication.httpStatus ?? 0)) return "authentication_rejected";
    return "project_unavailable";
}

function connectivityProbeIsHealthy(
    scope: ContextCredentialScope,
    connectivity: EndpointProbe | null,
): boolean | null {
    if (!connectivity) return null;
    if (scope !== "project_application") return connectivity.ok;
    return connectivity.reachable
        && (connectivity.ok || [401, 403].includes(connectivity.httpStatus ?? 0));
}

function projectApplicationHeaders(serviceRoleKey: string): HeadersInit {
    return { Authorization: `Bearer ${serviceRoleKey}`, apikey: serviceRoleKey };
}

function projectStatusApiUrl(context: ResolvedContext): string {
    return context.credentialScope === "project_application"
        ? context.inferredSupabaseUrl
        : context.apiUrl;
}

function projectStatusProbePlan(context: ResolvedContext): ProjectStatusProbePlan {
    if (context.credentialScope === "project_application") {
        return {
            apiUrl: projectStatusApiUrl(context),
            connectivityPath: "/rest/v1/",
            authenticationPath: "/rest/v1/",
            authenticationHeaders: projectApplicationHeaders(context.inferredServiceRoleKey),
        };
    }
    return {
        apiUrl: projectStatusApiUrl(context),
        connectivityPath: "/health",
        authenticationPath: `/v1/projects/${encodeURIComponent(context.projectRef)}/health`,
        authenticationHeaders: { Authorization: `Bearer ${context.apiToken}` },
    };
}

function projectStatusChecks(
    scope: ContextCredentialScope,
    missing: string[],
    connectivity: EndpointProbe | null,
    authentication: EndpointProbe | null,
    connectivityOk: boolean | null,
): ProjectStatusChecks {
    return {
        configuration: { ok: missing.length === 0, missing },
        connectivity: {
            ok: connectivityOk,
            reachable: connectivity?.reachable ?? null,
            httpStatus: connectivity?.httpStatus ?? null,
            error: connectivity?.error ?? null,
        },
        authentication: {
            ok: authenticatedByProbe(scope, authentication),
            httpStatus: authentication?.httpStatus ?? null,
        },
        project: {
            ok: authentication?.ok ?? null,
            error: projectProbeError(scope, authentication),
        },
    };
}

async function collectProjectStatusChecks(context: ResolvedContext): Promise<ProjectStatusChecks> {
    const missing = missingProjectContextFields(context);
    const probePlan = projectStatusProbePlan(context);
    const connectivity = probePlan.apiUrl
        ? await probeEndpoint(`${probePlan.apiUrl}${probePlan.connectivityPath}`, undefined, context.insecureTls, context)
        : null;
    const connectivityOk = connectivityProbeIsHealthy(context.credentialScope, connectivity);
    const authentication = missing.length === 0 && connectivityOk
        ? await probeEndpoint(
            `${probePlan.apiUrl}${probePlan.authenticationPath}`,
            probePlan.authenticationHeaders,
            context.insecureTls,
            context,
        )
        : null;
    return projectStatusChecks(context.credentialScope, missing, connectivity, authentication, connectivityOk);
}

function projectStatusIsHealthy(checks: ProjectStatusChecks): boolean {
    return checks.configuration.ok
        && checks.connectivity.ok === true
        && checks.authentication.ok === true
        && checks.project.ok === true;
}

async function createProjectStatusResult(context: ResolvedContext) {
    const checks = await collectProjectStatusChecks(context);
    const statusApiUrl = projectStatusApiUrl(context);
    const next: string[] = [];
    if (!checks.configuration.ok) {
        if (context.credentialScope !== "project_application" && (!context.apiUrl || !context.apiToken)) {
            next.push("Run `supacloud login` to authenticate");
        }
        if (!context.projectRef) {
            next.push("Run `supacloud link` inside this project directory");
        }
    }
    const statusPayload = {
        mode: "project",
        credentialScope: context.credentialScope,
        environment: context.environment || null,
        source: { kind: context.source, path: context.sourcePath },
        projectRef: context.projectRef || null,
        apiUrl: statusApiUrl || null,
        ...(context.proxyUrl ? { proxyUrl: redactProxyUrl(context.proxyUrl) } : {}),
        readOnly: context.readOnly,
        production: context.production,
        autoLinked: Boolean(context.inferredSupabaseUrl && context.inferredServiceRoleKey),
        hasApiToken: context.credentialScope === "project_application"
            ? Boolean(context.inferredServiceRoleKey)
            : Boolean(context.apiToken),
        checks,
        ...(next.length > 0 ? { next } : {}),
    } as const;
    return {
        isError: !projectStatusIsHealthy(checks),
        content: [{ type: "text" as const, text: JSON.stringify(statusPayload, null, 2) }],
    };
}

function captureTools(register: (server: ToolServer) => void): ToolMap {
    const tools: ToolMap = {};
    const server = {
        tool(
            name: string,
            _description: string,
            schema: ToolSchema,
            callback: (args: unknown) => Promise<ToolResult>,
        ) {
            tools[name] = {
                schema,
                callback,
            };
        },
    } satisfies ToolServer;
    register(server);
    return tools;
}

function printHelp(context: ResolvedContext) {
    const autoLink = context.inferredSupabaseUrl
        ? `Project context: ${context.inferredSupabaseUrl} (${context.source})`
        : "Project context: not detected";

    console.error(`
╔═══════════════════════════════════════════════════════════╗
║  supacloud                                           ║
║  Project CLI for SupaCloud users                         ║
╚═══════════════════════════════════════════════════════════╝

USAGE

  ${preferredCommand} login [--url <studio-url>] [--device]
  ${preferredCommand} logout [--all]
  ${preferredCommand} whoami [--all]
  ${preferredCommand} link [<project-ref>] [--ref <project-ref>]
  ${preferredCommand} open [section] [--print]
  ${preferredCommand} dev [--project-dir <dir>] [--port <n>] [--studio] [--apphost]
  ${preferredCommand} [global flags] deploy [--create-site] [--flags]
  ${preferredCommand} [global flags] preview [up|preflight|list|down] [--flags]
  ${preferredCommand} [global flags] ship [deploy|preflight|status] [--flags]
  ${preferredCommand} [global flags] logs [type] [--follow|-f] [-n <limit>]
  ${preferredCommand} [global flags] tail [type] [-n <limit>]   (alias for logs --follow)
  ${preferredCommand} [global flags] <module> <action> [--flags]
  ${preferredCommand} init [--root <directory>]
  ${preferredCommand} app init [--root <directory>] [--name <name>]
  ${preferredCommand} deploy init [--root <directory>]
  ${preferredCommand} onboard [--profile solo] [--domain <domain>] [--write]
  ${preferredCommand} config <doctor|explain>
  ${preferredCommand} pipeline connect [--write] [--preview]
  ${preferredCommand} workspace plan --environment <name> (--base <commit> | --changed <file>)
  ${preferredCommand} workspace publish --environment <name> --application <id> --base <commit> --plan-sha256 <hash> --source-revision <commit> --execute
  ${preferredCommand} env <list|check|sync|pull|use|migrate> [--root <directory>]
  ${preferredCommand} completion <bash|zsh|fish>
  ${preferredCommand} [global flags] status
  ${preferredCommand} --help
  ${preferredCommand} --version

AGENT & DEVELOPER BACKBONE (8 CORE COMMANDS)

  init       ${preferredCommand} app init --name my-app (or deploy init)
  dev        ${preferredCommand} dev (unified Lite DB/Auth/Storage/Functions + Studio + AppHost)
  db         ${preferredCommand} lite migrate | lite complete | db context | db check
  check      ${preferredCommand} app check --format json (compiler + generated + database)
  test       ${preferredCommand} app verify --changed (focused tests; tolerates fresh repos)
  debug      ${preferredCommand} app doctor --format json / app fix --from-doctor doctor.json --fix-index 0
  preview    ${preferredCommand} app preview --ref <ref> --id <app> --environment_id test ...
  deploy     ${preferredCommand} --env <name> deploy

  Low-frequency & operations commands (\`remote-dev\`, \`release\`, \`gateway\`, \`branch\`,
  \`queue\`, \`scheduled_functions\`) remain available via \`${preferredCommand} <module> --help\`.

GLOBAL FLAGS

  -e, --env <name>                Select environment profile (supacloud.json / .env.supacloud.<name>).
  --env-file <path>               Load an exact file that declares SUPACLOUD_ENV.
  --confirm-production <ref>      Confirm a write to the selected production project.

  Global flags may appear before or after the command. --env and --env-file are
  mutually exclusive, and a selected source is never mixed with another source.

DEFAULT CONTEXT

  Run \`${preferredCommand} login\` once to store credentials in ~/.config/supacloud/credentials.json,
  and \`${preferredCommand} link\` inside a project directory to save non-secret defaults in supacloud.json.
  Without a selector, the CLI automatically walks up to find supacloud.json and merges
  your saved login session or named environment.
  In CI, set SUPACLOUD_API_TOKEN (plus supacloud.json, or SUPACLOUD_API_URL + SUPACLOUD_PROJECT_REF).
  Application status accepts SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY.

  SUPACLOUD_READ_ONLY=true blocks remote writes. Production writes require an
  exact --confirm-production value, and cannot override the selected project ref.

  status checks configuration, the selected API scope, connectivity, and authentication.
  It exits non-zero when a required check fails.

  ${autoLink}

EXAMPLES

  ${preferredCommand} login
  ${preferredCommand} login --device
  ${preferredCommand} link
  ${preferredCommand} whoami --all
  ${preferredCommand} open sql
  ${preferredCommand} init
  ${preferredCommand} logs database --follow
  ${preferredCommand} tail database
  ${preferredCommand} env pull
  ${preferredCommand} env use staging
  ${preferredCommand} secret list                                # alias for secrets
  ${preferredCommand} secrets put OPENAI_API_KEY
  ${preferredCommand} secrets bulk .dev.vars
  ${preferredCommand} edge_functions deploy --slug hello --code "..." --auto-cas
  ${preferredCommand} deploy --create-site
  ${preferredCommand} completion zsh
  ${preferredCommand} deploy init
  ${preferredCommand} onboard
  ${preferredCommand} config doctor --format json
  ${preferredCommand} config explain --key SUPACLOUD_API_URL
  ${preferredCommand} env check
  ${preferredCommand} permissions check --root . --format json
  ${preferredCommand} permissions sync --ref abc123 --application_id orders --dry_run
  ${preferredCommand} workspace plan --environment staging --base <commit> --format json
  ${preferredCommand} env sync --env test --write
  ${preferredCommand} env check --format json
  ${preferredCommand} status
  ${preferredCommand} dev
  ${preferredCommand} dev --project-dir . --studio --apphost
  ${preferredCommand} --env test deploy
  ${preferredCommand} --env production deploy --confirm-production <project-ref>
  ${preferredCommand} remote-dev sync --env test --target functions --function api
  ${preferredCommand} remote-dev status --env test
  ${preferredCommand} remote-dev watch --env test --target project
  ${preferredCommand} project get
  ${preferredCommand} project logs --log_type database
  ${preferredCommand} project task_stats
  ${preferredCommand} release logical_backup_create --ref abc123
  ${preferredCommand} release logical_backup_status --ref abc123 --backup_id <backup_id>
  ${preferredCommand} release logical_backup_restore --ref abc123 --backup_id <backup_id> --expected_sha256 <sha256> --restore_confirmation RESTORE_PROJECT:abc123:<backup_id>:<sha256>
  ${preferredCommand} release postrust_status --ref abc123
  ${preferredCommand} release postrust_restart --ref abc123
  ${preferredCommand} release release_canary_fixture_stage_replay --ref abc123 --subject <uuid> --request_id <uuid>
  ${preferredCommand} release release_canary_fixture_disable_replay --ref abc123 --fixture_id <uuid> --disable_request_id <uuid> --issuer <issuer-url> --subject <uuid>
  ${preferredCommand} queue stats --queue emails
  ${preferredCommand} queue dlq --queue emails --limit 20
  ${preferredCommand} frontend list --ref abc123
  ${preferredCommand} database query --sql "select now()"
  ${preferredCommand} database query --ref abc123 --file ./queries/vector-search.sql
  ${preferredCommand} database migration_inventory --ref abc123
  ${preferredCommand} database lint_migrations --dir supabase/migrations
  ${preferredCommand} database rebase_migrations --dir supabase/migrations --baseline_file backups/schema.sql --baseline_version 20261008000000 --output_dir supabase/migrations-rebased
  ${preferredCommand} database push_migrations --ref abc123 --dir supabase/migrations --dry_run
  ${preferredCommand} supabase migration_new --name add_accounts
  ${preferredCommand} supabase db_diff --schema public --name add_accounts
  ${preferredCommand} supabase push --ref abc123 --dir supabase/migrations --dry_run
  ${preferredCommand} supabase db_dump --db_url "postgresql://..." --file backups/schema.sql
  ${preferredCommand} lite handoff --project_dir .
  ${preferredCommand} lite start --project_dir . --port 54321 --format json
  ${preferredCommand} lite complete --project_dir . --module_file supabase/db/modules.ts
  ${preferredCommand} lite doctor --project_dir . --format json
  ${preferredCommand} branch create --name feature-auth --data_mode schema_only
  ${preferredCommand} branch promotion_plan --branch_ref preview123
  ${preferredCommand} branch promote --branch_ref preview123 --plan_checksum <sha256>
  ${preferredCommand} ai show_skill
  ${preferredCommand} ai install_skill --dry_run
  ${preferredCommand} mcp config --local
  ${preferredCommand} mcp serve --project-dir . --lite-url http://127.0.0.1:54321
  ${preferredCommand} app init --name my-service --frontend react
  ${preferredCommand} app generate --kind slice --model Item --permission items:approve --ops list,detail,create,update,delete,approve --storage-bucket attachments --with-relations
  ${preferredCommand} app generate --kind members --permission members:manage --register-in src/app.module.ts
  ${preferredCommand} app generate --kind delivery-host --name my-service
  ${preferredCommand} app graduate --target managed-pg
  ${preferredCommand} app schema-diff --root . --zmodel zenstack/schema.zmodel
  ${preferredCommand} app generate --kind module --name billing
  ${preferredCommand} app generate --kind command --module billing --name issue-invoice
  ${preferredCommand} app generate --kind job --module billing --name sync-orders
  ${preferredCommand} app generate --kind contract --module billing --name issue-invoice
  ${preferredCommand} app compile --root .
  ${preferredCommand} app plan --root . --format json
  ${preferredCommand} app build --root .
  ${preferredCommand} --env test app release --id orders --environment_id test --configuration_path configuration.json
  ${preferredCommand} app upload --ref abc123 --id orders --manifest_path generated/delivery/delivery.manifest.json
  ${preferredCommand} app configure --ref abc123 --id orders --environment_id test --configuration_path configuration.json
  ${preferredCommand} app deploy-plan --ref abc123 --id orders --environment_id test --release_id <sha256> --configuration_id <uuid>
  ${preferredCommand} app diff --ref abc123 --id orders --environment_id test --release_id <sha256> --configuration_id <uuid>
  ${preferredCommand} app deploy --ref abc123 --id orders --environment_id test --release_id <sha256> --configuration_id <uuid>
  ${preferredCommand} app status --ref abc123 --id orders --environment_id test
  ${preferredCommand} app evidence --ref abc123 --id orders --environment_id test
  ${preferredCommand} app diff --ref abc123 --id orders --environment_id production --source_ref staging --source_environment_id staging --source_release_id <sha256>
  ${preferredCommand} --env production app promote-plan --id orders --environment_id production --source_ref staging --source_environment_id staging --source_release_id <sha256>
  ${preferredCommand} app preview-plan --ref abc123 --id orders --environment_id test --release_id <sha256> --branch_ref preview-orders
  ${preferredCommand} app preview --ref abc123 --id orders --environment_id test --release_id <sha256> --configuration_id <uuid> --ttl_seconds 3600 --wait
  ${preferredCommand} app previews --ref abc123 --id orders --environment_id test
  ${preferredCommand} app preview-list --ref abc123 --id orders --environment_id test
  ${preferredCommand} app preview-status --ref abc123 --id orders --environment_id test --preview_id <uuid> --wait --timeout_seconds 300
  ${preferredCommand} app preview-reconcile --ref abc123 --id orders --environment_id test --preview_id <uuid>
  ${preferredCommand} app preview-cleanup --ref abc123 --id orders --environment_id test --preview_id <uuid>
  ${preferredCommand} --env production app promote --id orders --environment_id production --source_ref staging --source_environment_id staging --source_release_id <sha256> --confirm-production abc123
  ${preferredCommand} app promote-status --ref abc123 --id orders --environment_id production --mutation_id <uuid>
  ${preferredCommand} app promote-reconcile --ref abc123 --id orders --environment_id production --mutation_id <uuid>
  ${preferredCommand} app preview-create --ref abc123 --id orders --environment_id test --release_id <sha256> --data_mode schema_only
  ${preferredCommand} app preview-list --ref abc123 --id orders --environment_id test
  ${preferredCommand} app preview-cleanup --ref abc123 --id orders --environment_id test --preview_id <preview-id>
  ${preferredCommand} app logs --ref abc123 --id orders --environment_id test
  ${preferredCommand} app rollback --ref abc123 --id orders --environment_id test --release_id <old-sha256> --configuration_id <uuid> --activation_id <new-uuid> --expected_activation_id <current-uuid>
  ${preferredCommand} app check --root . --strict
  ${preferredCommand} app infer --root . --format json
  ${preferredCommand} app verify --root . --changed
  ${preferredCommand} app graph --root . --format json
  ${preferredCommand} app explain --target CaseService
  ${preferredCommand} app context --root . --format json
  ${preferredCommand} app context --root . --target CaseModule --format json
  ${preferredCommand} app context --root . --target CaseModule --events execution.ndjson --request-id request-123 --format json
  ${preferredCommand} app doctor --root .
  ${preferredCommand} app fix --root . --fix fix.json --write
  ${preferredCommand} db context --root . --module_file db/modules.ts --module cases
  ${preferredCommand} db context --root . --module_file db/modules.ts --target public.case_create
  ${preferredCommand} db lint --root . --module_file db/modules.ts
  ${preferredCommand} db explain --target public.cases --module_file db/modules.ts
  ${preferredCommand} db module_check --module_file db/modules.ts --database_url "postgresql://..."
  ${preferredCommand} db module_check --lite --project_dir .
  ${preferredCommand} db reverse --schema public --out output/database-audit/reverse
  ${preferredCommand} db diff --schema_dir supabase/schemas --out output/database-audit/diff
  ${preferredCommand} db plan --dir supabase/migrations
  ${preferredCommand} db apply --dir supabase/migrations --approved_digest <reviewed-digest>
  ${preferredCommand} db role_check --schema public
  ${preferredCommand} db role_check --remote --schema public
  ${preferredCommand} db role_sql --application_role app_user --migration_role app_migrator --database app_db
  ${preferredCommand} edge_functions get_config --ref abc123 --slug hello
  ${preferredCommand} edge_functions deploy --ref abc123 --slug hello --path ./supabase/functions/hello --expected-active-version absent --expected-activation-id legacy
  ${preferredCommand} edge_functions deploy --ref abc123 --slug hello --prebundled-path ./dist/hello.js --expected-sha256 <sha256> --expected-active-version 4 --expected-activation-id <uuid>
  ${preferredCommand} edge_functions deploy_bundle --ref abc123 --slug supauth --bundle-dir ./artifacts/supacloud-app/function-bundle --entrypoint index.ts --expected-active-version 4 --expected-activation-id <uuid>
  ${preferredCommand} edge_functions activate --ref abc123 --slug hello --version 3 --expected-active-version 4 --expected-activation-id <uuid>
  ${preferredCommand} scheduled_functions list --ref abc123
  ${preferredCommand} mutations status --ref abc123 --mutation_id 00000000-0000-4000-8000-000000000001
  ${preferredCommand} edge_functions config --ref abc123 --slug hello --verify_jwt false --background_routes "/queue/*,/render/*" --expected-activation-id <uuid>
  ${preferredCommand} edge_functions delete --ref abc123 --slug hello --expected-activation-id <uuid>
  ${preferredCommand} secrets upsert --ref abc123 --from-env API_KEY,WEBHOOK_SECRET
  ${preferredCommand} gateway routes --ref abc123
  ${preferredCommand} gateway upsert_route --ref abc123 --route_id webhook --hosts "api.example.com" --paths "/webhook/*" --upstream 10.0.0.5:8080
  ${preferredCommand} gateway config --ref abc123 --rate_limit_tier pro
  ${preferredCommand} gateway rebuild --ref abc123 --clean

SEPARATE ADMIN CLI

  Server installation, SSH diagnostics, tenant runtime operations, and
  platform-wide administration live in:

    npx @supacloud/admin --help
`);
}

function authorizedToolMap(
    tools: ToolMap,
    context: ResolvedContext,
    confirmProduction?: string,
): ToolMap {
    validateExecutionPolicyCoverage(tools);
    for (const [moduleName, tool] of Object.entries(tools)) {
        const callback = tool.callback;
        tool.callback = async (args) => {
            validateToolArguments(tool.schema, args);
            authorizeExecution(moduleName, args, { context, confirmProduction });
            return callback(args);
        };
    }
    return tools;
}

// Keep stdout reserved for the final ToolResult, including one parseable JSON document.
function writeDevProgress(result: { content: Array<{ type: string; text: string }> }): void {
    for (const item of result.content) process.stderr.write(`${item.text}\n`);
}

function createCliTools(
    context: ResolvedContext,
    contextDirectory: string,
    selectedEnvironment: string | undefined,
    confirmProduction?: string,
): ToolMap {
    let pushMigrations: ToolInvocation | undefined;
    let workspaceHttp: HttpTransport | null = null;
    const tools: ToolMap = {
        status: {
            schema: {},
            callback: async () => createProjectStatusResult(context),
        },
    };

    Object.assign(tools, captureTools((server) => registerCliAuthTools(server, {
        cwd: contextDirectory,
        env: process.env,
        activeContext: context,
        selectedEnvironment,
    })));
    Object.assign(tools, captureTools((server) => registerSupabaseCliTools(server, {
        getPushMigrations: () => pushMigrations,
        projectRef: context.projectRef || undefined,
        readOnly: context.readOnly,
    })));
    Object.assign(tools, captureTools((server) => registerLiteCliTools(server)));
    Object.assign(tools, captureTools((server) => registerLocalDevTools(server, {
        cwd: contextDirectory,
    })));
    Object.assign(tools, captureTools((server) => registerAiTools(server)));
    Object.assign(tools, captureTools((server) => registerMcpTools(server, context, { cwd: contextDirectory })));
    Object.assign(tools, captureTools((server) => registerCompletionTools(server)));
    Object.assign(tools, captureTools((server) => registerDeveloperExperienceTools(server, {
        cwd: contextDirectory,
        env: process.env,
        activeContext: context,
        getHttp: () => workspaceHttp ?? undefined,
    })));
    Object.assign(tools, captureTools((server) => registerConfigurationTools(server, {
        cwd: contextDirectory,
        env: process.env,
        activeContext: context,
    })));
    Object.assign(tools, captureTools((server) => registerPermissionTools(server, {
        cwd: contextDirectory,
        projectRef: context.projectRef || undefined,
        applicationId: context.applicationId || undefined,
        getHttp: () => workspaceHttp ?? undefined,
    })));
    Object.assign(tools, captureTools((server) => registerPipelineTools(server, {
        cwd: contextDirectory,
    })));
    Object.assign(tools, captureTools((server) => registerWorkspaceTools(server, {
        cwd: contextDirectory,
        getHttp: () => workspaceHttp,
        context,
    })));
    Object.assign(tools, captureTools((server) => registerAppTools(server, {
        onDevProgress: writeDevProgress,
        environment: context.environment,
    })));
    Object.assign(tools, captureTools((server) => registerDbGovernanceTools(server, {
        projectRef: context.projectRef || undefined,
        apiUrl: context.apiUrl || undefined,
        runDatabase: () => tools.database?.callback,
    })));
    tools.init = {
        schema: {
            action: optional(stringEnum(["init"]), "Initialize project configuration (default: init)"),
            root: optional(Type.String(), "Project directory to initialize (default: current directory)"),
            name: optional(Type.String(), "Application name (for compiler/Effect app scaffold)"),
            template: optional(
                stringEnum(["frontend", "minimal", "client", "command", "model-command", "fullstack", "enterprise-vibecoding"]),
                "Scaffold template ('frontend' deploy config or compiler app template)",
            ),
            format: optional(stringEnum(["text", "json"]), "Output format (default: text)"),
        },
        callback: async (rawArgs) => {
            const input = rawArgs && typeof rawArgs === "object" ? rawArgs as Record<string, unknown> : {};
            const targetRoot = typeof input.root === "string" && input.root.trim() ? resolve(input.root.trim()) : contextDirectory;
            const template = typeof input.template === "string" ? input.template : undefined;
            const hasPackageJson = existsSync(join(targetRoot, "package.json"));
            if ((template && template !== "frontend") || (!template && !hasPackageJson)) {
                const appTool = tools.app;
                if (appTool) {
                    const derivedName = typeof input.name === "string" && input.name.trim()
                        ? input.name.trim()
                        : basename(targetRoot)
                            .toLowerCase()
                            .replace(/[^a-z0-9]+/g, "-")
                            .replace(/^-+|-+$/g, "")
                            .slice(0, 100) || "my-app";
                    return appTool.callback({
                        action: "init",
                        root: targetRoot,
                        name: derivedName,
                        ...(template ? { template } : {}),
                        ...(input.format === "json" ? { format: "json" } : {}),
                    });
                }
            }
            return initializeProject({
                root: targetRoot,
                ...(input.format === "json" ? { format: "json" } : {}),
            }, { cwd: targetRoot });
        },
    };
    const registerContextAwareHelp = () => {
        tools.project = {
            schema: { action: projectActionSchema },
            callback: async () => ({
                isError: true,
                content: [
                    {
                        type: "text" as const,
                        text: [
                            "⚠️ Project commands need a Management API context.",
                            "",
                            "Quick setup (recommended):",
                            `  1. ${preferredCommand} login`,
                            `  2. ${preferredCommand} link`,
                            "",
                            "Or provide one of these explicit sources:",
                            "  - -e / --env <name> for supacloud.json or .env.supacloud.<name>",
                            "  - --env-file <path> for a file declaring SUPACLOUD_ENV",
                            "  - SUPACLOUD_API_TOKEN (with supacloud.json, or SUPACLOUD_API_URL + SUPACLOUD_PROJECT_REF)",
                            "",
                            "Then retry commands such as:",
                            `  ${preferredCommand} project get`,
                            `  ${preferredCommand} project logs --log_type database`,
                        ].join("\n"),
                    },
                ],
            }),
        };
        for (const name of ["logs", "database", "auth", "oauth_clients", "storage", "edge_functions", "secrets", "frontend", "queue", "task_events", "scheduled_functions", "mutations", "diagnostics", "gateway", "branch", "release"]) {
            tools[name] = {
                schema: name === "logs" ? logsToolSchema : { action: genericActionSchema },
                callback: async () => ({
                    isError: true,
                    content: [
                        {
                            type: "text" as const,
                            text: `⚠️ This command requires Management API context. Run \`${preferredCommand} login\` (or \`${preferredCommand} status\` to inspect current detection).`,
                        },
                    ],
                }),
            };
        }
        const storageContextCallback = tools.storage.callback;
        const storageHelpTool = captureTools((server) => registerStorageTools(server, {} as HttpTransport)).storage;
        if (storageHelpTool) {
            tools.storage = { schema: storageHelpTool.schema, callback: storageContextCallback };
        }
        const branchContextCallback = tools.branch.callback;
        const branchHelpTool = captureTools((server) => registerBranchTools(server, {} as HttpTransport, {
            readOnly: true,
        })).branch;
        if (branchHelpTool) {
            tools.branch = { schema: branchHelpTool.schema, callback: branchContextCallback };
        }
        const frontendContextCallback = tools.frontend.callback;
        const frontendHelpTool = captureTools((server) => (
            registerFrontendTools(server, {} as HttpTransport)
        )).frontend;
        if (frontendHelpTool) {
            tools.frontend = { schema: frontendHelpTool.schema, callback: frontendContextCallback };
        }
    };

    if (context.credentialScope !== "management" || !context.apiUrl || !context.apiToken) {
        registerContextAwareHelp();
        tools.deploy = {
            schema: deployToolSchema,
            callback: async (args: unknown) => {
                const input = args && typeof args === "object" ? args as { action?: string; root?: string; format?: string } : {};
                if (input.action === "init") {
                    return initializeProject({
                        ...(typeof input.root === "string" ? { root: input.root } : {}),
                        ...(input.format === "json" ? { format: "json" } : {}),
                    }, { cwd: process.cwd() });
                }
                return {
                    isError: true,
                    content: [{
                        type: "text" as const,
                        text: `⚠️ Deploy requires Management API context. Run \`${preferredCommand} login\` and \`${preferredCommand} link\` (or \`${preferredCommand} status\` to inspect current detection).`,
                    }],
                };
            },
        };
        Object.assign(tools, captureTools((server) => registerDatabaseTools(server, undefined, {
            localOnly: true,
        })));
        Object.assign(tools, captureTools((server) => registerReleaseTools(server, undefined, {
            localOnly: true,
            projectRef: context.projectRef || undefined,
        })));
        Object.assign(tools, captureTools((server) => registerRemoteDevTools(server, {
            cwd: contextDirectory,
            host: process.env.SUPACLOUD_DEV_HOST || context.host,
            sshUser: context.sshUser,
            sshPort: context.sshPort,
            sshKey: context.sshKey,
            projectRef: context.projectRef || undefined,
            environment: context.environment,
        })));
        Object.assign(tools, captureTools((server) => registerGraduationTools(server, {
            cwd: contextDirectory,
            projectRef: context.projectRef || undefined,
            environment: context.environment,
            environmentVariables: context.environmentVariables,
        })));
        tools.setup_help = {
            schema: {},
            callback: async () => ({
                isError: true,
                content: [
                    {
                        type: "text" as const,
                        text: [
                            `⚠️ No project context found for ${preferredCommand}.`,
                            "",
                            "Recommended interactive setup:",
                            `  ${preferredCommand} login`,
                            `  ${preferredCommand} link`,
                            "",
                            "Or provide CI / file-based credentials:",
                            `  ${preferredCommand} -e test status`,
                            "  SUPACLOUD_API_URL=https://studio.example.com SUPACLOUD_API_TOKEN=... SUPACLOUD_PROJECT_REF=...",
                            "",
                            "Application SUPABASE_* profiles remain available to status and local commands.",
                            "",
                            "For server installation and tenant management, use:",
                            "  supacloud-admin",
                        ].join("\n"),
                    },
                ],
            }),
        };
        return authorizedToolMap(tools, context, confirmProduction);
    }

    const http = new HttpTransport({
        baseUrl: context.apiUrl,
        token: context.apiToken,
        insecureTls: context.insecureTls,
        proxyUrl: context.proxyUrl,
        httpsProxyUrl: context.httpsProxyUrl,
        httpProxyUrl: context.httpProxyUrl,
        noProxy: context.noProxy,
    });
    workspaceHttp = http;
    const applicationHttp = context.inferredSupabaseUrl && context.inferredServiceRoleKey
        ? new HttpTransport({
            baseUrl: context.inferredSupabaseUrl,
            token: context.inferredServiceRoleKey,
            apiKey: context.inferredServiceRoleKey,
            insecureTls: context.insecureTls,
            proxyUrl: context.proxyUrl,
            httpsProxyUrl: context.httpsProxyUrl,
            httpProxyUrl: context.httpProxyUrl,
            noProxy: context.noProxy,
        })
        : undefined;

    const assign = (extra: ToolMap) => Object.assign(tools, extra);

    const projectRef = context.projectRef || undefined;
    assign(captureTools((server) => registerUserProjectCliTools(server, http, {
        projectRef,
    })));
    assign(captureTools((server) => registerLogsShortcutTool(server, http, {
        projectRef,
    })));
    const databaseTools = captureTools((server) => registerDatabaseTools(server, http, {
        projectRef,
        readOnly: context.readOnly,
    }));
    pushMigrations = databaseTools.database?.callback;
    assign(databaseTools);
    assign(captureTools((server) => registerRemoteDevTools(server, {
        cwd: contextDirectory,
        host: process.env.SUPACLOUD_DEV_HOST || context.host,
        sshUser: context.sshUser,
        sshPort: context.sshPort,
        sshKey: context.sshKey,
        projectRef,
        environment: context.environment,
        http,
    })));
    assign(captureTools((server) => registerAuthTools(server, http, { projectRef })));
    assign(captureTools((server) => registerOAuthClientTools(server, http, { projectRef })));
    const storageTools = captureTools((server) => registerStorageTools(server, http, { projectRef }));
    assign(storageTools);
    const scheduledEnv: NodeJS.ProcessEnv = { ...process.env, ...context.environmentVariables };
    const advancedTools = captureTools((server) => registerAdvancedTools(server, http, context.environmentVariables, {
        readOnly: context.readOnly,
        projectRef,
        cwd: contextDirectory,
    }));
    assign(advancedTools);
    const scheduledTools = captureTools((server) => registerScheduledFunctionTools(server, http, scheduledEnv, {
        readOnly: context.readOnly,
        projectRef,
    }));
    assign(scheduledTools);
    assign(captureTools((server) => registerMutationTools(server, http, { projectRef })));
    assign(captureTools((server) => registerReleaseTools(server, http, {
        projectRef,
        applicationHttp,
        applicationOrigin: context.inferredSupabaseUrl || undefined,
    })));
    assign(captureTools((server) => registerFrontendTools(server, http, { projectRef })));
    const applicationTools = captureTools((server) => registerApplicationTools(server, http));
    Object.assign(tools, captureTools((server) => registerAppTools(server, {
        getApplications: () => applicationTools.applications?.callback,
        onDevProgress: writeDevProgress,
        projectRef,
        environment: context.environment,
        applicationId: context.applicationId || undefined,
        applicationEnvironmentId: context.applicationEnvironmentId || undefined,
        projectDeployment: args => runProjectDeployment(http, args),
    })));
    assign(captureTools((server) => registerDeployTools(server, http, {
        environment: context.environment,
        projectRef,
        cwd: contextDirectory,
        environmentVariables: context.environmentVariables,
        application: context.applicationId ? {
            id: context.applicationId,
            environmentId: context.applicationEnvironmentId,
            ...(context.applicationConfigurationPath ? { configurationPath: context.applicationConfigurationPath } : {}),
            ...(context.applicationConfigurationId ? { configurationId: context.applicationConfigurationId } : {}),
            ...(context.applicationManifestPath ? { manifestPath: context.applicationManifestPath } : {}),
        } : undefined,
        applicationRelease: (args) => tools.app
            ? tools.app.callback(args)
            : Promise.resolve({
                isError: true,
                content: [{ type: "text" as const, text: "Application release support is unavailable in this CLI context" }],
            }),
        zeroDowntimeSaga: (sagaInput) => executeProjectZeroDowntimeSaga({
            http,
            projectRef: sagaInput.projectRef,
            projectDir: sagaInput.configRoot,
            environment: sagaInput.environment,
            planOnly: sagaInput.planOnly,
            backendOnly: sagaInput.backendOnly,
            skipBuild: sagaInput.skipBuild,
            allowDestructive: sagaInput.allowDestructive,
            allowRemove: sagaInput.allowRemove,
            ...(sagaInput.smokePath ? { smokePath: sagaInput.smokePath } : {}),
            ...(sagaInput.apiSmokePath ? { apiSmokePath: sagaInput.apiSmokePath } : {}),
            skipSmoke: sagaInput.skipSmoke,
            json: sagaInput.json,
            environmentVariables: context.environmentVariables,
            pushMigrations,
            deployFunction: advancedTools.edge_functions?.callback,
            applySchedule: scheduledTools.scheduled_functions?.callback,
            applyStorage: storageTools.storage?.callback,
        }),
    })));
    assign(captureTools((server) => registerGatewayTools(server, http, {
        projectRef: context.projectRef || undefined,
    })));
    assign(captureTools((server) => registerBranchTools(server, http, {
        projectRef: context.projectRef || undefined,
        readOnly: context.readOnly,
    })));
    assign(captureTools((server) => registerQueueTools(server, http, {
        projectRef: context.projectRef || undefined,
    })));
    assign(captureTools((server) => registerPlatformServicesTools(server, http, {
        projectRef: context.projectRef || undefined,
    })));
    assign(captureTools((server) => registerGraduationTools(server, {
        http,
        projectRef,
        environment: context.environment,
        cwd: contextDirectory,
        environmentVariables: context.environmentVariables,
        pushMigrations,
        deployFunction: advancedTools.edge_functions?.callback,
        applySchedule: scheduledTools.scheduled_functions?.callback,
        applyStorage: storageTools.storage?.callback,
    })));

    delete tools.platform;
    return authorizedToolMap(tools, context, confirmProduction);
}

const MANAGEMENT_INTERACTIVE_COMMANDS = new Set([
    "open",
    "project",
    "logs",
    "database",
    "auth",
    "oauth_clients",
    "storage",
    "edge_functions",
    "scheduled_functions",
    "mutations",
    "release",
    "secrets",
    "frontend",
    "gateway",
    "branch",
    "queue",
    "services",
    "applications",
    "remote-dev",
]);

const REMOTE_APP_INTERACTIVE_ACTIONS = new Set([
    "release", "upload", "configure", "transfer-plan", "transfer",
    "promote-plan", "promote", "promote-status", "promote-reconcile",
    "deploy", "deploy-plan", "diff", "status", "evidence",
    "rollback", "rollback-plan", "history", "reconcile", "retire", "logs",
    "preview-plan", "preview", "previews", "preview-list", "preview-create",
    "preview-status", "preview-cleanup", "preview-pr", "preview-reconcile",
]);

function requestsJsonOutput(args: string[]): boolean {
    if (args.some((arg) => arg === "--format=json" || arg === "--json")) return true;
    const idx = args.indexOf("--format");
    return idx !== -1 && args[idx + 1] === "json";
}

function commandRequiresManagementContext(args: string[]): boolean {
    const command = args[0] ?? "";
    const action = args[1] ?? "";
    if (!command) return false;
    if (command === "deploy") return action !== "init";
    if (command === "preview" || command === "ship") return action !== "preflight";
    if (command === "env") return action === "pull";
    if (command === "db") return args.includes("--remote");
    if (command === "supabase") return action === "push";
    if (command === "mcp") return args.includes("--remote") || args.includes("--stdio");
    if (command === "app") return REMOTE_APP_INTERACTIVE_ACTIONS.has(action);
    return MANAGEMENT_INTERACTIVE_COMMANDS.has(command);
}

function commandRequiresProjectLink(args: string[]): boolean {
    const command = args[0] ?? "";
    const action = args[1] ?? "";
    if (!commandRequiresManagementContext(args)) return false;
    if (args.some((arg) => arg === "--ref" || arg.startsWith("--ref="))) return false;
    if (command === "open" && (!action || action.startsWith("-"))) return false;
    if (command === "project" && action === "list") return false;
    if (command === "edge_functions" && (action === "check" || action === "scaffold")) return false;
    if (command === "storage" && action === "status") return false;
    if (command === "applications") return false;
    return true;
}

export function canPromptInteractively(input: {
    args: string[];
    envFile?: string;
    isTty: boolean;
    env: NodeJS.ProcessEnv;
}): boolean {
    if (!input.isTty) return false;
    if (input.env.CI?.trim()) return false;
    if (input.envFile) return false;
    if (input.args.length === 0) return false;
    if (input.args.includes("--help") || input.args.includes("-h") || input.args.includes("--version")) {
        return false;
    }
    if (requestsJsonOutput(input.args)) return false;
    return commandRequiresManagementContext(input.args);
}

export function canPromptProductionConfirm(input: {
    args: string[];
    isTty: boolean;
    env: NodeJS.ProcessEnv;
    context: ResolvedContext;
    confirmProduction?: string;
}): boolean {
    if (!input.isTty) return false;
    if (input.env.CI?.trim()) return false;
    if (!input.context.production || input.context.readOnly) return false;
    if (input.confirmProduction) return false;
    if (input.args.length === 0) return false;
    if (input.args.includes("--help") || input.args.includes("-h") || input.args.includes("--version")) {
        return false;
    }
    if (requestsJsonOutput(input.args)) return false;
    return true;
}

async function promptStderrLine(question: string): Promise<string> {
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    try {
        const answer = await new Promise<string>((resolvePrompt) => {
            rl.question(question, (value) => resolvePrompt(value));
        });
        return answer.trim();
    } finally {
        rl.close();
    }
}

async function confirmStderrPrompt(question: string): Promise<boolean> {
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    try {
        const answer = await new Promise<string>((resolvePrompt) => {
            rl.question(question, (value) => resolvePrompt(value));
        });
        const normalized = answer.trim().toLowerCase();
        return normalized === "" || normalized === "y" || normalized === "yes";
    } finally {
        rl.close();
    }
}

async function main() {
    const rawArgs = process.argv.slice(2);
    if (rawArgs.length === 1 && (rawArgs[0] === "--version" || rawArgs[0] === "-v")) {
        console.log(packageMetadata.version);
        return;
    }
    const globalOptions = parseGlobalOptions(rawArgs);
    const args = globalOptions.args;
    if (args[0] === "secret") {
        args[0] = "secrets";
    } else if (args[0] === "tail") {
        args.splice(0, 1, "logs", "--follow");
    }
    const contextDirectory = ["deploy", "preview", "ship"].includes(args[0] ?? "")
        ? await findDeployConfigRoot(process.cwd(), globalOptions.environmentName)
        : findProjectRoot(process.cwd(), globalOptions.environmentName);
    let context = resolveSupaCloudContext(process.env, contextDirectory, {
        environmentName: globalOptions.environmentName,
        envFile: globalOptions.envFile,
        allowMissingEnvironment: ["login", "logout", "link", "init"].includes(args[0] ?? ""),
    });
    if (args.length === 0 || args[0] === "--help" || args[0] === "-h") {
        printHelp(context);
        process.exitCode = 0;
        return;
    }

    if (canPromptInteractively({
        args,
        envFile: globalOptions.envFile,
        isTty: Boolean(process.stdin.isTTY && process.stderr.isTTY),
        env: process.env,
    })) {
        if (context.credentialScope !== "management" || !context.apiUrl || !context.apiToken) {
            if (await confirmStderrPrompt("Not logged in to SupaCloud. Log in now? [Y/n] ")) {
                const loginResult = await runLoginAction({}, {
                    cwd: contextDirectory,
                    env: process.env,
                    activeContext: context,
                    selectedEnvironment: globalOptions.environmentName,
                });
                if (cliToolResultIsError(loginResult)) {
                    process.exitCode = 1;
                    return;
                }
                context = resolveSupaCloudContext(process.env, contextDirectory, {
                    environmentName: globalOptions.environmentName,
                    envFile: globalOptions.envFile,
                    allowMissingEnvironment: true,
                });
            }
        }
        if (
            context.credentialScope === "management"
            && context.apiUrl
            && context.apiToken
            && !context.projectRef
            && commandRequiresProjectLink(args)
        ) {
            if (await confirmStderrPrompt("No linked SupaCloud project found in this directory. Link one now? [Y/n] ")) {
                const linkResult = await runLinkAction({}, {
                    cwd: contextDirectory,
                    env: process.env,
                    activeContext: context,
                    selectedEnvironment: globalOptions.environmentName,
                });
                if (!cliToolResultIsError(linkResult)) {
                    context = resolveSupaCloudContext(process.env, contextDirectory, {
                        environmentName: globalOptions.environmentName,
                        envFile: globalOptions.envFile,
                        allowMissingEnvironment: true,
                    });
                }
            }
        }
    }

    let confirmProduction = globalOptions.confirmProduction;
    let cliTools = createCliTools(
        context,
        contextDirectory,
        globalOptions.environmentName,
        confirmProduction,
    );
    if (canPromptProductionConfirm({
        args,
        isTty: Boolean(process.stdin.isTTY && process.stderr.isTTY),
        env: process.env,
        context,
        confirmProduction,
    })) {
        const targetTool = cliTools[args[0] ?? ""];
        if (targetTool) {
            let parsedArgs: Record<string, unknown> = {};
            try {
                parsedArgs = parseCliToolArgs(args[0]!, targetTool, args);
            } catch {
                parsedArgs = {};
            }
            const expectedTarget = resolveProductionConfirmationTarget(args[0]!, parsedArgs, context);
            if (expectedTarget) {
                const actionLabel = typeof parsedArgs.action === "string" && parsedArgs.action
                    ? `${args[0]}.${parsedArgs.action}`
                    : args[0];
                const typed = await promptStderrLine(
                    `Production write (${actionLabel}) targets project '${expectedTarget}'.\nType '${expectedTarget}' to confirm (or press Enter to cancel): `,
                );
                if (typed === expectedTarget) {
                    confirmProduction = typed;
                    cliTools = createCliTools(
                        context,
                        contextDirectory,
                        globalOptions.environmentName,
                        confirmProduction,
                    );
                }
            }
        }
    }
    if (args.length === 1 && !["ai", "supabase", "lite", "app", "db", "env", "workspace", "completion"].includes(args[0]) && cliTools[args[0]]) {
        if ("action" in cliTools[args[0]].schema && !["deploy", "dev", "preview", "ship", "init"].includes(args[0])) {
            if (context.credentialScope !== "management" || !context.apiUrl || !context.apiToken) {
                console.error(`This command requires Management API context. Run \`${preferredCommand} login\` (or \`${preferredCommand} status\` to inspect current detection).`);
                process.exitCode = 1;
                return;
            }
            await runCli(cliTools, args, { commandName });
            return;
        }
        const result = await cliTools[args[0]].callback({});
        if (result?.content && Array.isArray(result.content)) {
            for (const chunk of result.content) {
                if (chunk.type === "text") {
                    console.log(chunk.text);
                }
            }
            if (cliToolResultIsError(result)) process.exitCode = 1;
            return;
        }
        console.log(JSON.stringify(result, null, 2));
        return;
    }
    await runCli(cliTools, args, { commandName });
}

function isDirectRun(): boolean {
    if (!process.argv[1]) return false;
    try {
        return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]));
    } catch {
        return false;
    }
}

if (isDirectRun()) {
    const _nativeCliStatus = tryRunNativeProjectCli(process.argv.slice(2));
    if (_nativeCliStatus !== null) {
        process.exit(_nativeCliStatus);
    }
    main().catch((error) => {
        console.error(`${commandName} failed:`, error);
        process.exitCode = 1;
    });
}
