#!/usr/bin/env node

import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { realpathSync } from "node:fs";
import { tryRunNativeAdminCli } from "./native-bridge";
import { cliToolResultIsError, parseAdminCliArgs, runCli } from "./shared/cli";
import { findAdminProjectRoot, resolveSupaCloudContext, type ResolvedContext } from "./shared/context";
import { parseGlobalAdminOptions, normalizeEnvironmentName } from "./shared/global-options";
import { registerAdminAuthTools, runAdminLoginAction } from "./shared/tools/admin-auth-tools";
import { registerAdminHostTools } from "./shared/tools/admin-host-tools";
import {
    authorizeExecution,
    executionMode,
    resolveProductionConfirmationTarget,
    validateExecutionPolicyCoverage,
} from "./shared/execution-policy";
import { HttpTransport } from "./shared/transports/http";
import { SshTransport } from "./shared/transports/ssh";
import { registerSshTools } from "./shared/tools/ssh-tools";
import { registerAdvancedTools } from "./shared/tools/advanced-tools";
import { registerAdminProjectCliTools } from "./shared/tools/project-cli-tools";
import { registerGatewayTools } from "./shared/tools/gateway-tools";
import { registerFrontendTools } from "./shared/tools/frontend-tools";
import { registerAdminCompletionTools } from "./shared/tools/completion-tools";
import { parseToolArguments, type ToolInvocation, type ToolServer, type ToolSchema } from "@supacloud/cli/tool-runtime";
import packageMetadata from "../package.json" with { type: "json" };

type ToolEntry = { schema: ToolSchema; callback: ToolInvocation };
type ToolMap = Record<string, ToolEntry>;

function captureTools(register: (server: ToolServer) => void): ToolMap {
    const tools: ToolMap = {};
    const server: ToolServer = {
        tool(name, _description, schema, callback) {
            tools[name] = { schema, callback };
        },
    };
    register(server);
    return tools;
}

function unavailableTool(schema: ToolEntry["schema"], message: string): ToolEntry {
    return {
        schema,
        callback: async () => ({
            isError: true,
            content: [{ type: "text" as const, text: message }],
        }),
    };
}

function unavailableAdminSchemas(): Record<"project" | "platform" | "gateway" | "frontend" | "ssh", ToolEntry["schema"]> {
    const schemaOnlyHttp = {} as HttpTransport;
    return {
        project: captureTools((server) =>
            registerAdminProjectCliTools(server, schemaOnlyHttp)).project.schema,
        platform: captureTools((server) =>
            registerAdvancedTools(server, schemaOnlyHttp)).platform.schema,
        gateway: captureTools((server) =>
            registerGatewayTools(server, schemaOnlyHttp)).gateway.schema,
        frontend: captureTools((server) =>
            registerFrontendTools(server, schemaOnlyHttp)).frontend.schema,
        ssh: captureTools((server) =>
            registerSshTools(server, {} as SshTransport)).ssh.schema,
    };
}

function registerUnavailableAdminTools(tools: ToolMap): void {
    const schemas = unavailableAdminSchemas();
    tools.project = unavailableTool(schemas.project,
        "⚠️ Project lifecycle commands require admin login. Run `supacloud-admin login` (or set SUPACLOUD_API_URL and SUPACLOUD_API_TOKEN).");
    tools.platform = unavailableTool(schemas.platform,
        "⚠️ Platform commands require admin login. Run `supacloud-admin login` (or set SUPACLOUD_API_URL and SUPACLOUD_API_TOKEN).");
    tools.ssh = unavailableTool(schemas.ssh,
        "⚠️ SSH commands require SUPACLOUD_HOST (or `supacloud-admin host add`), SSH credentials, and SUPACLOUD_SSH_HOST_FINGERPRINT.");
    tools.gateway = unavailableTool(schemas.gateway,
        "⚠️ Gateway (Pingap) commands require admin login. Run `supacloud-admin login` (or set SUPACLOUD_API_URL and SUPACLOUD_API_TOKEN).");
    tools.frontend = unavailableTool(schemas.frontend,
        "⚠️ Frontend commands require admin login. Run `supacloud-admin login` (or set SUPACLOUD_API_URL and SUPACLOUD_API_TOKEN).");
}

function printHelp(context = resolveSupaCloudContext()) {
    console.error(`
╔═══════════════════════════════════════════════════════════╗
║  supacloud-admin                                         ║
║  Platform administration CLI for SupaCloud operators     ║
╚═══════════════════════════════════════════════════════════╝

USAGE

  supacloud-admin [global flags] <module> <action> [--flags]
  supacloud-admin [global flags] status
  supacloud-admin --help
  supacloud-admin --version

GLOBAL FLAGS

  -e, --env <name>                Load stored profile or .env.supacloud.<name> from the project root.
  --env-file <path>               Load an exact file that declares SUPACLOUD_ENV.
  --confirm-production <target>   Confirm the exact production project or platform target.

  Global flags may appear before or after the command. -e / --env and --env-file are
  mutually exclusive, and a selected source is never mixed with another source.

AUTHENTICATION

  supacloud-admin login [--url https://studio.example.com] [--device] [--token-stdin]
  supacloud-admin whoami [--all]
  supacloud-admin logout [--all]
  supacloud-admin host <add|list|use|remove>
  supacloud-admin completion <bash|zsh|fish>

EXPECTED CONTEXT

  Platform commands typically rely on:
    SUPACLOUD_HOST
    SUPACLOUD_SSH_KEY / SUPACLOUD_SSH_PASS
    SUPACLOUD_SSH_HOST_FINGERPRINT=SHA256:...
    SUPACLOUD_API_URL
    SUPACLOUD_API_TOKEN
    SUPACLOUD_ENV
    SUPACLOUD_READ_ONLY

  Environment: ${context.environment || "(unclassified)"}
  Context source: ${context.source}${context.sourcePath ? ` (${context.sourcePath})` : ""}
  Detected host: ${context.host || "(none)"}
  Detected API URL: ${context.apiUrl || "(none)"}

  SUPACLOUD_READ_ONLY=true blocks every remote write. Production project writes
  require the exact project ref. Production writes without a project ref use
  platform:<API host> or host:<SSH host[:port]> as the confirmation target.

EXAMPLES

  supacloud-admin status
  supacloud-admin ssh ping
  supacloud-admin ssh versions
  supacloud-admin ssh install --public_domain api.example.com --studio_domain studio.example.com
  supacloud-admin project create --name my-app --domain example.com --env_file /secure/path/.env.project-credentials.test --environment test
  supacloud-admin project bootstrap --from ./supacloud.yaml --wait
  supacloud-admin project bootstrap_status --ref abc123
  supacloud-admin project bootstrap_reconcile --ref abc123
  supacloud-admin project list
  supacloud-admin project services --ref abc123
  supacloud-admin project runtime_snapshot --ref abc123
  supacloud-admin project service_control --ref abc123 --service gotrue --service_action stop
  supacloud-admin platform metrics
  supacloud-admin platform effective_settings
  supacloud-admin platform set_settings --setting_key management_api_write_rate_limit_max --setting_value 240
  supacloud-admin platform logs --unit edge_runtime --limit 100
  supacloud-admin platform service_control --service edge_runtime --service_action restart
  supacloud-admin platform gc_plan
  supacloud-admin platform gc_apply --plan_sha256 <sha256>
  supacloud-admin platform upgrade_trigger --version 0.139.3 --edge_runtime_version 0.139.3
  supacloud-admin platform db_switchover --cluster pg-meta
  supacloud-admin platform list_logical_backups --ref abc123
  supacloud-admin platform create_logical_backup --ref abc123
  supacloud-admin platform restore_logical_backup --ref abc123 --backup_id BACKUP_ID --expected_sha256 SHA256 --confirmation RESTORE_PROJECT:abc123:BACKUP_ID:SHA256
  supacloud-admin gateway routes --ref abc123
  supacloud-admin gateway upsert_route --ref abc123 --route_id webhook --hosts "api.example.com" --paths "/webhook/*" --upstream 10.0.0.5:8080
  supacloud-admin gateway config --ref abc123 --rate_limit_tier pro
  supacloud-admin gateway rebuild --ref abc123 --clean
  supacloud-admin frontend list_releases --ref abc123 --id web
  supacloud-admin frontend upload_release --ref abc123 --id web --archive_path /secure/site.tar.zst
  supacloud-admin frontend activate_release --ref abc123 --id web --release_id <sha256> --expected_active_release_id absent --expected_activation_id absent --mutation_id <uuid-v4>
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
        tool.callback = async (input) => {
            const args = parseToolArguments(tool.schema, input);
            authorizeExecution(moduleName, args, { context, confirmProduction });
            return callback(args);
        };
    }
    return tools;
}

export function createAdminTools(
    context: ResolvedContext = resolveSupaCloudContext(),
    confirmProduction?: string,
    selectedEnvironment?: string,
    authEnv: NodeJS.ProcessEnv = process.env,
): ToolMap {
    const tools: ToolMap = {
        status: {
            schema: {},
            callback: async () => ({
                content: [
                    {
                        type: "text" as const,
                        text: JSON.stringify(
                            {
                                mode: "admin",
                                host: context.host || null,
                                apiUrl: context.apiUrl || null,
                                hasApiToken: Boolean(context.apiToken),
                                hasSshKey: Boolean(context.sshKey),
                                hasSshHostFingerprint: Boolean(context.sshHostFingerprint),
                                environment: context.environment || null,
                                production: context.production,
                                readOnly: context.readOnly,
                                source: { kind: context.source, path: context.sourcePath },
                            },
                            null,
                            2,
                        ),
                    },
                ],
            }),
        },
    };

    Object.assign(tools, captureTools((server) => registerAdminAuthTools(server, {
        env: authEnv,
        activeContext: context,
        selectedEnvironment,
    })));
    Object.assign(tools, captureTools((server) => registerAdminHostTools(server, { env: authEnv })));
    Object.assign(tools, captureTools((server) => registerAdminCompletionTools(server)));

    registerUnavailableAdminTools(tools);

    if (context.host && context.sshHostFingerprint) {
        try {
            const ssh = new SshTransport({
                host: context.host,
                port: context.sshPort,
                username: context.sshUser,
                privateKeyPath: context.sshKey || undefined,
                password: context.sshPass || undefined,
                hostFingerprint: context.sshHostFingerprint,
            });
            Object.assign(tools, captureTools((server) => registerSshTools(server, ssh)));
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            tools.ssh = {
                schema: tools.ssh.schema,
                callback: async () => ({
                    isError: true,
                    content: [{
                        type: "text" as const,
                        text: `⚠️ SSH host fingerprint is invalid; SSH actions remain disabled. ${message}`,
                    }],
                }),
            };
        }
    } else if (context.host) {
        tools.ssh = {
            schema: tools.ssh.schema,
            callback: async () => ({
                isError: true,
                content: [{
                    type: "text" as const,
                    text: [
                        "⚠️ SSH actions are disabled because host-key verification is not configured.",
                        "Set SUPACLOUD_SSH_HOST_FINGERPRINT to the server's OpenSSH SHA256 fingerprint.",
                        `Verify it out-of-band first, for example: ssh-keyscan -p ${context.sshPort} ${context.host} | ssh-keygen -lf -`,
                    ].join("\n"),
                }],
            }),
        };
    }

    if (context.apiUrl && context.apiToken) {
        const http = new HttpTransport({
            baseUrl: context.apiUrl,
            token: context.apiToken,
        });

        Object.assign(tools, captureTools((server) => registerAdminProjectCliTools(server, http)));
        Object.assign(tools, captureTools((server) => registerGatewayTools(server, http)));
        Object.assign(tools, captureTools((server) => registerFrontendTools(server, http)));

        const advancedTools = captureTools((server) => registerAdvancedTools(server, http));
        if (advancedTools.platform) {
            tools.platform = advancedTools.platform;
        }
    }

    if (!context.host && !(context.apiUrl && context.apiToken)) {
        tools.setup_help = {
            schema: {},
            callback: async () => ({
                isError: true,
                content: [
                    {
                        type: "text" as const,
                        text: [
                            "⚠️ No admin context configured.",
                            "",
                            "Quick setup:",
                            "  supacloud-admin login",
                            "",
                            "Or provide environment credentials:",
                            "  SUPACLOUD_HOST + SSH credentials + SUPACLOUD_SSH_HOST_FINGERPRINT",
                            "  SUPACLOUD_API_URL + SUPACLOUD_API_TOKEN",
                            "",
                            "This CLI is intended for server installation, diagnostics, and",
                            "platform-wide administration.",
                        ].join("\n"),
                    },
                ],
            }),
        };
    }

    return authorizedToolMap(tools, context, confirmProduction);
}

const ADMIN_INTERACTIVE_COMMANDS = new Set(["project", "platform", "gateway", "frontend"]);

function requestsJsonOutput(args: string[]): boolean {
    if (args.some((arg) => arg === "--format=json" || arg === "--json")) return true;
    const idx = args.indexOf("--format");
    return idx !== -1 && args[idx + 1] === "json";
}

export function canPromptAdminInteractively(input: {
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
    return ADMIN_INTERACTIVE_COMMANDS.has(input.args[0] ?? "");
}

export function canPromptAdminEnvironmentSelect(input: {
    args: string[];
    isTty: boolean;
    env: NodeJS.ProcessEnv;
    context: ResolvedContext;
}): boolean {
    if (!input.isTty) return false;
    if (input.env.CI?.trim()) return false;
    if (input.context.source !== "auth_store" || input.context.environment || input.context.readOnly) {
        return false;
    }
    if (input.args.length === 0) return false;
    if (input.args.includes("--help") || input.args.includes("-h") || input.args.includes("--version")) {
        return false;
    }
    if (requestsJsonOutput(input.args)) return false;
    return true;
}

export function canPromptAdminProductionConfirm(input: {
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

async function promptAdminStderrLine(question: string): Promise<string> {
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

async function confirmAdminStderrPrompt(question: string): Promise<boolean> {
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
    const globalOptions = parseGlobalAdminOptions(rawArgs);
    const args = globalOptions.args;
    const contextDirectory = findAdminProjectRoot(process.cwd(), globalOptions.environmentName);
    let context = resolveSupaCloudContext(process.env, contextDirectory, {
        environmentName: globalOptions.environmentName,
        envFile: globalOptions.envFile,
        allowMissingEnvironment: ["login", "logout", "host"].includes(args[0] ?? ""),
    });
    if (args.length === 0 || args[0] === "--help" || args[0] === "-h") {
        printHelp(context);
        process.exitCode = 0;
        return;
    }

    if (
        canPromptAdminInteractively({
            args,
            envFile: globalOptions.envFile,
            isTty: Boolean(process.stdin.isTTY && process.stderr.isTTY),
            env: process.env,
        })
        && (!context.apiUrl || !context.apiToken)
    ) {
        if (await confirmAdminStderrPrompt("Not logged in to SupaCloud Admin CLI. Log in now? [Y/n] ")) {
            const loginResult = await runAdminLoginAction({}, {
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

    let confirmProduction = globalOptions.confirmProduction;
    let cliTools = createAdminTools(context, confirmProduction, globalOptions.environmentName, process.env);
    const isInteractiveTty = Boolean(process.stdin.isTTY && process.stderr.isTTY);
    if (canPromptAdminEnvironmentSelect({
        args,
        isTty: isInteractiveTty,
        env: process.env,
        context,
    })) {
        const targetTool = cliTools[args[0] ?? ""];
        if (targetTool) {
            const parsedArgs = parseAdminCliArgs(args[0]!, targetTool, args);
            const actionName = typeof parsedArgs.action === "string" ? parsedArgs.action : "";
            if (actionName && executionMode(args[0]!, actionName, parsedArgs) === "write") {
                const typedEnv = await promptAdminStderrLine(
                    `No environment is bound to this admin session.\nSelect target environment for ${args[0]}.${actionName} [test/staging/production] (or press Enter to cancel): `,
                );
                if (typedEnv) {
                    const selectedEnv = normalizeEnvironmentName(typedEnv);
                    context = {
                        ...context,
                        environment: selectedEnv,
                        production: selectedEnv === "production",
                    };
                    cliTools = createAdminTools(context, confirmProduction, globalOptions.environmentName, process.env);
                }
            }
        }
    }
    if (canPromptAdminProductionConfirm({
        args,
        isTty: isInteractiveTty,
        env: process.env,
        context,
        confirmProduction,
    })) {
        const targetTool = cliTools[args[0] ?? ""];
        if (targetTool) {
            const parsedArgs = parseAdminCliArgs(args[0]!, targetTool, args);
            const expectedTarget = resolveProductionConfirmationTarget(args[0]!, parsedArgs, context);
            if (expectedTarget) {
                const actionLabel = typeof parsedArgs.action === "string" && parsedArgs.action
                    ? `${args[0]}.${parsedArgs.action}`
                    : args[0];
                const typed = await promptAdminStderrLine(
                    `Production write (${actionLabel}) targets '${expectedTarget}'.\nType '${expectedTarget}' to confirm (or press Enter to cancel): `,
                );
                if (typed === expectedTarget) {
                    confirmProduction = typed;
                    cliTools = createAdminTools(context, confirmProduction, globalOptions.environmentName, process.env);
                }
            }
        }
    }
    if (args.length === 1 && !["completion", "host"].includes(args[0]) && cliTools[args[0]]) {
        const toolResponse = await cliTools[args[0]].callback({});
        if (toolResponse?.content && Array.isArray(toolResponse.content)) {
            for (const chunk of toolResponse.content) {
                if (chunk.type === "text") {
                    console.log(chunk.text);
                }
            }
        } else {
            console.log(JSON.stringify(toolResponse, null, 2));
        }
        if (cliToolResultIsError(toolResponse)) process.exitCode = 1;
        return;
    }
    await runCli(cliTools, args, { commandName: "supacloud-admin" });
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
    const nativeStatus = tryRunNativeAdminCli(process.argv.slice(2));
    if (nativeStatus !== null) {
        process.exit(nativeStatus);
    }
    main().catch((error) => {
        console.error("supacloud-admin failed:", error);
        process.exit(1);
    });
}
