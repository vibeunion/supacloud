import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { resolveLiteCommand } from "./lite-cli-command";
export { resolveLiteCommand } from "./lite-cli-command";
import { Type } from "typebox";
import { optional, stringEnum, withDescription } from "../schema";
import type { ToolSchema } from "../schema";
import { registerTool, type ToolServer } from "../tool-server";

export type LiteCliAction =
    | "version" | "start" | "dev" | "handoff" | "complete" | "migrate" | "status" | "keys" | "gen_types"
    | "auth_create_user" | "auth_dev_tokens"
    | "db_reset" | "db_diff" | "db_pull" | "db_check" | "snapshot_create" | "snapshot_restore"
    | "upgrade" | "inspect" | "doctor";

export interface LiteCliArgs {
    action: LiteCliAction;
    workdir?: string;
    project_dir?: string;
    state_dir?: string;
    data_dir?: string;
    storage_dir?: string;
    storage_backend?: "fs" | "memory" | "s3";
    s3_prefix?: string;
    /** [start/doctor] expose the inbound S3-compatible endpoint at /storage/v1/s3 */
    s3_endpoint?: boolean;
    s3_endpoint_access_key_id?: string;
    s3_endpoint_region?: string;
    s3_endpoint_buckets?: string;
    engine?: "pglite" | "native";
    host?: string;
    port?: number;
    api_url?: string;
    site_url?: string;
    replication_profile?: "powersync";
    replication_host?: string;
    replication_port?: number;
    replication_allow_cidrs?: string;
    powersync_tables?: string;
    replication_tls_cert?: string;
    replication_tls_key?: string;
    output?: string;
    file?: string;
    snapshot_file?: string;
    force?: boolean;
    memory?: boolean;
    format?: "text" | "json";
    baseline?: boolean;
    production?: boolean;
    runtime_mode?: "development" | "strict";
    postgres_dir?: string;
    identity_module?: string;
    external_auth_proxy_issuer?: string;
    external_auth_proxy_redirect_origin?: string;
    module_file?: string;
    studio?: boolean;
    apphost?: boolean;
    apphost_file?: string;
    types_output?: string;
    users?: string;
    email?: string;
    password_stdin?: boolean;
    email_confirm?: boolean;
}

export interface LiteCliExecutionResult {
    exitCode: number;
    stdout: string;
    stderr: string;
}

type LiteCliExecutor = (request: LiteCliArgs) => Promise<LiteCliExecutionResult>;

export interface LiteCliToolOptions {
    executeLiteCli?: LiteCliExecutor;
    environment?: NodeJS.ProcessEnv;
    currentWorkingDirectory?: string;
}

function requireWorkdir(workdir: string | undefined, fallback: string): string {
    const resolved = resolve(workdir || fallback);
    if (!existsSync(resolved) || !statSync(resolved).isDirectory()) {
        throw new Error(`Lite workdir not found: ${resolved}`);
    }
    return resolved;
}

function optionalFlag(args: string[], flag: string, value: string | number | undefined): void {
    if (value !== undefined) args.push(flag, String(value));
}

function booleanFlag(args: string[], flag: string, value: boolean | undefined): void {
    if (value === true) args.push(flag);
}

export function buildLiteArgs(request: LiteCliArgs): string[] {
    const args: string[] = [];
    if (request.action === "version") return ["--version"];

    switch (request.action) {
        case "start": case "dev": case "handoff": case "complete": case "migrate": case "status": case "keys":
        case "upgrade": case "inspect": case "doctor":
            args.push(request.action);
            break;
        case "auth_create_user": args.push("auth", "create-user"); break;
        case "auth_dev_tokens": args.push("auth", "dev-tokens"); break;
        case "gen_types": args.push("gen", "types"); break;
        case "db_reset": args.push("db", "reset"); break;
        case "db_diff": args.push("db", "diff"); break;
        case "db_pull":
            args.push("db", "pull");
            if (request.file) args.push(request.file);
            break;
        case "db_check": args.push("db", "check"); break;
        case "snapshot_create": args.push("snapshot", "create"); break;
        case "snapshot_restore":
            if (!request.snapshot_file) throw new Error("snapshot_restore requires --snapshot_file");
            args.push("snapshot", "restore", request.snapshot_file);
            break;
        default: throw new Error(`Unsupported Lite CLI action: ${String(request.action)}`);
    }

    optionalFlag(args, "--project-dir", request.project_dir);
    optionalFlag(args, "--state-dir", request.state_dir);
    optionalFlag(args, "--data-dir", request.data_dir);
    optionalFlag(args, "--storage-dir", request.storage_dir);
    optionalFlag(args, "--storage-backend", request.storage_backend);
    optionalFlag(args, "--s3-prefix", request.s3_prefix);
    booleanFlag(args, "--s3-endpoint", request.s3_endpoint);
    optionalFlag(args, "--s3-endpoint-access-key-id", request.s3_endpoint_access_key_id);
    optionalFlag(args, "--s3-endpoint-region", request.s3_endpoint_region);
    optionalFlag(args, "--s3-endpoint-buckets", request.s3_endpoint_buckets);
    optionalFlag(args, "--engine", request.engine);
    optionalFlag(args, "--host", request.host);
    optionalFlag(args, "--port", request.port);
    optionalFlag(args, "--api-url", request.api_url);
    optionalFlag(args, "--site-url", request.site_url);
    optionalFlag(args, "--replication-profile", request.replication_profile);
    optionalFlag(args, "--replication-host", request.replication_host);
    optionalFlag(args, "--replication-port", request.replication_port);
    optionalFlag(args, "--replication-allow-cidrs", request.replication_allow_cidrs);
    optionalFlag(args, "--powersync-tables", request.powersync_tables);
    optionalFlag(args, "--replication-tls-cert", request.replication_tls_cert);
    optionalFlag(args, "--replication-tls-key", request.replication_tls_key);
    optionalFlag(args, "--output", request.output);
    optionalFlag(args, "--file", request.action === "db_diff" ? request.file : undefined);
    if ((request as { service_role?: boolean }).service_role === true) {
        throw new Error("The Lite agent adapter cannot print or forward the service_role key");
    }
    booleanFlag(args, "--force", request.force);
    booleanFlag(args, "--memory", request.memory);
    if (request.action === "handoff" || request.format === "json") args.push("--json");
    if (request.baseline && request.action !== "db_pull") throw new Error("baseline requires db_pull");
    booleanFlag(args, "--baseline", request.baseline);
    if (request.production && request.action !== "doctor") throw new Error("production requires doctor");
    booleanFlag(args, "--production", request.production);
    if (request.module_file && !["db_check", "complete", "handoff", "start", "dev"].includes(request.action)) {
        throw new Error("module_file requires db_check, complete, handoff, start, or dev");
    }
    optionalFlag(args, "--module-file", request.module_file);
    optionalFlag(args, "--runtime-mode", request.runtime_mode);
    optionalFlag(args, "--postgres-dir", request.postgres_dir);
    optionalFlag(args, "--identity-module", request.identity_module);
    optionalFlag(args, "--external-auth-proxy-issuer", request.external_auth_proxy_issuer);
    optionalFlag(args, "--external-auth-proxy-redirect-origin", request.external_auth_proxy_redirect_origin);
    if ((request.studio || request.apphost || request.apphost_file) && request.action !== "start" && request.action !== "dev") {
        throw new Error("studio/apphost require start or dev");
    }
    booleanFlag(args, "--studio", request.studio);
    if (request.apphost || request.apphost_file) {
        args.push("--apphost");
        if (request.apphost_file) args.push(request.apphost_file);
    }
    if (request.types_output && request.action !== "dev") {
        throw new Error("types_output requires dev");
    }
    optionalFlag(args, "--types-output", request.types_output);
    if (request.users && request.action !== "auth_dev_tokens") {
        throw new Error("users requires auth_dev_tokens");
    }
    optionalFlag(args, "--users", request.users);
    if ((request.email !== undefined || request.password_stdin || request.email_confirm) && request.action !== "auth_create_user") {
        throw new Error("email, password_stdin, and email_confirm require auth_create_user");
    }
    optionalFlag(args, "--email", request.email);
    booleanFlag(args, "--password-stdin", request.password_stdin);
    booleanFlag(args, "--email-confirm", request.email_confirm);
    return args;
}

async function spawnLiteCommand(
    command: string[],
    workdir: string,
    environment: NodeJS.ProcessEnv,
    inheritOutput: boolean,
): Promise<LiteCliExecutionResult> {
    const child = Bun.spawn(command, {
        cwd: workdir,
        env: { ...environment, NO_COLOR: "1" },
        stdio: inheritOutput ? ["inherit", "inherit", "inherit"] : [process.stdin.isTTY ? "ignore" : "inherit", "pipe", "pipe"],
    });

    const forwardSignal = (signal: NodeJS.Signals) => {
        try { child.kill(signal); } catch {}
    };
    process.once("SIGINT", forwardSignal);
    process.once("SIGTERM", forwardSignal);
    const cleanup = () => {
        process.off("SIGINT", forwardSignal);
        process.off("SIGTERM", forwardSignal);
    };

    if (inheritOutput) {
        try {
            const exitCode = await child.exited;
            cleanup();
            return { exitCode: exitCode ?? 1, stdout: "", stderr: "" };
        } catch (error) {
            cleanup();
            throw error;
        }
    }

    try {
        const [stdout, stderr, exitCode] = await Promise.all([
            child.stdout ? new Response(child.stdout).text() : Promise.resolve(""),
            child.stderr ? new Response(child.stderr).text() : Promise.resolve(""),
            child.exited,
        ]);
        cleanup();
        return { exitCode: exitCode ?? 1, stdout, stderr };
    } catch (error) {
        cleanup();
        throw error;
    }
}

async function executeLiteCli(
    request: LiteCliArgs,
    environment: NodeJS.ProcessEnv,
    fallbackWorkdir: string,
): Promise<LiteCliExecutionResult> {
    const workdir = requireWorkdir(request.workdir, fallbackWorkdir);
    const command = [...resolveLiteCommand(workdir, environment), ...buildLiteArgs({ ...request, workdir })];
    try {
        return await spawnLiteCommand(command, workdir, environment, request.action === "start" || request.action === "dev");
    } catch (error) {
        const failureMessage = error instanceof Error ? error.message : String(error);
        throw new Error([
            "SupaCloud Lite CLI could not be started.",
            "Install @supacloud/lite, put supacloud-lite on PATH, or set SUPACLOUD_LITE_CLI_BIN.",
            failureMessage,
        ].join(" "));
    }
}

function containsPrivilegedProjectKey(text: string): boolean {
    if (/service_role key\s*:/i.test(text)) return true;
    for (const match of text.matchAll(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g)) {
        const payload = match[0]?.split(".")[1];
        if (!payload) continue;
        try {
            const claims = JSON.parse(Buffer.from(payload.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8")) as { role?: unknown };
            if (claims.role === "service_role") return true;
        } catch {
            // Non-JWT tokens are not project keys.
        }
    }
    return false;
}

function agentJsonResult(action: LiteCliAction, request: LiteCliArgs): boolean {
    return action === "handoff" || (request.format === "json" && (action === "keys" || action === "complete" || action === "auth_dev_tokens" || action === "auth_create_user"));
}

function formatExecutionText(action: LiteCliAction, execution: LiteCliExecutionResult): string {
    const combinedOutput = [execution.stdout.trim(), execution.stderr.trim()].filter(Boolean).join("\n");
    const heading = execution.exitCode === 0
        ? `✅ SupaCloud Lite ${action} completed`
        : `❌ SupaCloud Lite ${action} failed (exit ${execution.exitCode})`;
    return combinedOutput ? `${heading}\n${combinedOutput}` : heading;
}

export function registerLiteCliTools(server: ToolServer, options: LiteCliToolOptions = {}): void {
    const environment = options.environment || process.env;
    const fallbackWorkdir = options.currentWorkingDirectory || process.cwd();
    const execute = options.executeLiteCli || ((request) => executeLiteCli(request, environment, fallbackWorkdir));
    registerTool(server,
        "lite",
        "Controlled adapter for the local SupaCloud Lite CLI. One worktree uses one project database. handoff returns only the project URL, the anon key, and the next commands. Schema and seed changes go through forward migrations. complete runs the existing RLS reconcile and is not done when that check is skipped. This adapter never prints the service_role key and never calls the Management API.",
        {
            action: withDescription(stringEnum([
                "version", "start", "dev", "handoff", "complete", "migrate", "status", "keys", "gen_types",
                "auth_create_user", "auth_dev_tokens",
                "db_reset", "db_diff", "db_pull",
                "snapshot_create", "snapshot_restore", "upgrade", "inspect", "doctor", "db_check",
            ]), "Lite CLI action"),
            workdir: optional(Type.String(), "[*] Process working directory (default: current directory)"),
            project_dir: optional(Type.String(), "[*] Project containing supabase/"),
            state_dir: optional(Type.String(), "[*] Lite state root"),
            data_dir: optional(Type.String(), "[*] PGlite/native data directory"),
            storage_dir: optional(Type.String(), "[*] Object storage directory"),
            storage_backend: optional(stringEnum(["fs", "memory", "s3"]), "[*] Storage backend"),
            s3_prefix: optional(Type.String(), "[*] S3 object key prefix"),
            s3_endpoint: optional(Type.Boolean(), "[start/doctor] Expose the inbound S3-compatible endpoint at /storage/v1/s3"),
            s3_endpoint_access_key_id: optional(Type.String(), "[start] Access key id for the inbound S3 endpoint"),
            s3_endpoint_region: optional(Type.String(), "[start] SigV4 region for the inbound S3 endpoint"),
            s3_endpoint_buckets: optional(Type.String(), "[start] Comma-separated bucket allowlist for the inbound S3 endpoint"),
            engine: optional(stringEnum(["pglite", "native"]), "[*] Database engine"),
            host: optional(Type.String(), "[start] Listen host"),
            port: optional(Type.Number(), "[start] Listen port"),
            api_url: optional(Type.String(), "[start] Public API URL"),
            site_url: optional(Type.String(), "[start] Auth site URL"),
            replication_profile: optional(stringEnum(["powersync"]), "[start/doctor] Replication profile"),
            replication_host: optional(Type.String(), "[start] Replication listener host"),
            replication_port: optional(Type.Number(), "[start] Replication listener port"),
            replication_allow_cidrs: optional(Type.String(), "[start] Replication client CIDRs"),
            powersync_tables: optional(Type.String(), "[start] PowerSync publication tables"),
            replication_tls_cert: optional(Type.String(), "[start] Replication TLS certificate"),
            replication_tls_key: optional(Type.String(), "[start] Replication TLS private key"),
            output: optional(Type.String(), "[gen_types/snapshot_create/upgrade] Output path"),
            file: optional(Type.String(), "[db_diff/db_pull] Migration suffix or name"),
            snapshot_file: optional(Type.String(), "[snapshot_restore] Snapshot archive"),
            force: optional(Type.Boolean(), "[snapshot_restore] Replace non-empty restore targets"),
            memory: optional(Type.Boolean(), "[*] Use an in-memory PGlite database"),
            format: optional(stringEnum(["text", "json"]), "[start/keys/complete/doctor] Output format. start, keys, and handoff JSON is the agent handoff."),
            baseline: optional(Type.Boolean(), "[db_pull] Record already-present schema in local migration history after review"),
            production: optional(Type.Boolean(), "[doctor] Add single-node production readiness checks"),
            runtime_mode: optional(stringEnum(["development", "strict"]), "[*] Lite runtime mode"),
            postgres_dir: optional(Type.String(), "[native] Operator-managed PostgreSQL installation"),
            identity_module: optional(Type.String(), "[*] Trusted external identity bridge module"),
            external_auth_proxy_issuer: optional(Type.String(), "[start] Same-origin OAuth proxy issuer"),
            external_auth_proxy_redirect_origin: optional(Type.String(), "[start] Allowed logout redirect origins"),
            module_file: optional(Type.String(), "[db_check/complete/handoff/start/dev] Database module manifest"),
            studio: optional(Type.Boolean(), "[start/dev] Print Local Studio dashboard URL (loopback only)"),
            apphost: optional(Type.Boolean(), "[start/dev] Start multi-process AppHost services from supacloud.apphost.json"),
            apphost_file: optional(Type.String(), "[start/dev] Explicit AppHost manifest path"),
            types_output: optional(Type.String(), "[dev] Write regenerated database.types.ts to this path"),
            users: optional(Type.String(), "[auth_dev_tokens] Comma-separated dev user labels (default: userA,userB,admin)"),
            email: optional(Type.String(), "[auth_create_user] Account email"),
            password_stdin: optional(Type.Boolean(), "[auth_create_user] Read password from redirected stdin"),
            email_confirm: optional(Type.Boolean(), "[auth_create_user] Mark email as confirmed"),
        },
        async (request) => {
            if ((request as { service_role?: boolean }).service_role === true) {
                throw new Error("The Lite agent adapter cannot print or forward the service_role key");
            }
            buildLiteArgs(request);
            const execution = await execute(request);
            if (containsPrivilegedProjectKey(`${execution.stdout}\n${execution.stderr}`)) {
                throw new Error("Refusing to return a service_role key to the agent");
            }
            const text = agentJsonResult(request.action, request)
                ? execution.stdout.trim()
                : formatExecutionText(request.action, execution);
            return {
                isError: execution.exitCode !== 0,
                content: [{ type: "text" as const, text }],
            };
        },
    );
}
