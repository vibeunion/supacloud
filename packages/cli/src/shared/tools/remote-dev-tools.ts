import { existsSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { Type } from "typebox";
import { compileProject } from "@supacloud/compiler";
import { findProjectConfigFile, parseJsonc } from "../jsonc";
import { optional, stringEnum, withDescription } from "../schema";
import type { HttpTransport } from "../transports/http";
import { registerTool, type ToolServer } from "../tool-server";

type CommandResult = { exitCode: number; stdout: string; stderr: string };
type CommandExecutor = (command: string, args: string[], cwd: string) => Promise<CommandResult>;

export interface RemoteDevToolOptions {
    cwd?: string;
    host?: string;
    sshUser?: string;
    sshPort?: number;
    sshKey?: string;
    projectRef?: string;
    environment?: string;
    http?: HttpTransport;
    execute?: CommandExecutor;
}

interface DevConfig {
    host?: string;
    user?: string;
    port?: number;
    key?: string;
    remoteRoot?: string;
    reloadCommand?: string;
    statusCommand?: string;
    excludes?: string[];
    compile?: boolean;
    compileRoot?: string;
    compileOutDir?: string;
    compileStrict?: boolean;
}

interface ProjectConfig {
    dev?: DevConfig;
    targets?: Record<string, { type?: string; root?: string; slug?: string }>;
}

const SAFE_TOKEN = /^[A-Za-z0-9._:@/+,-]+$/;
const SAFE_REMOTE_ROOT = /^\/(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+\/?$/;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export const remoteDevToolSchema = {
    action: withDescription(
        stringEnum(["sync", "watch", "status", "session_start", "session_heartbeat", "session_stop"]),
        "Remote development action",
    ),
    ref: optional(Type.String(), "Project ref override for SSH-free HTTP dev sessions"),
    target: optional(stringEnum(["db", "functions", "frontend", "project"]), "Sync target (default: project)"),
    project_dir: optional(Type.String(), "Local project directory (default: current directory)"),
    remote_root: optional(Type.String(), "Remote development root"),
    remote_host: optional(Type.String(), "Remote test server host"),
    remote_user: optional(Type.String(), "SSH user"),
    remote_port: optional(Type.Number(), "SSH port"),
    remote_key: optional(Type.String(), "SSH private key path"),
    function: optional(Type.String(), "Function slug"),
    upstream_origin: optional(Type.String(), "[session_start] HTTP(S) origin of local dev tunnel/worker"),
    session_id: optional(Type.String(), "[session_heartbeat/session_stop] Ephemeral dev session UUIDv4"),
    ttl_seconds: optional(Type.Number(), "[session_start] Session TTL in seconds (30..3600, default: 900)"),
    delete: optional(Type.Boolean(), "Delete remote files absent locally"),
    reload: optional(Type.Boolean(), "Reload the affected target after sync (default: true)"),
    interval_ms: optional(Type.Number(), "Watch debounce interval in milliseconds (default: 300)"),
};

function isProductionEnv(envName: string | undefined): boolean {
    const lower = (envName || "").trim().toLowerCase();
    return (
        lower === "production"
        || lower === "prod"
        || lower.startsWith("prod-")
        || lower.startsWith("production-")
    );
}

async function runProcess(executable: string, args: string[], cwd: string): Promise<CommandResult> {
    const child = Bun.spawn([executable, ...args], { cwd, stdio: ["ignore", "pipe", "pipe"] });
    const [stdout, stderr, exitCode] = await Promise.all([
        child.stdout ? new Response(child.stdout).text() : Promise.resolve(""),
        child.stderr ? new Response(child.stderr).text() : Promise.resolve(""),
        child.exited,
    ]);
    return { exitCode: exitCode ?? 1, stdout, stderr };
}

async function readProjectConfig(root: string): Promise<ProjectConfig> {
    const file = findProjectConfigFile(root);
    if (!file) return {};
    try {
        const parsed: unknown = parseJsonc(await readFile(file, "utf8"));
        if (parsed && typeof parsed === "object" && "dev" in parsed && parsed.dev
            && typeof parsed.dev === "object" && "database" in parsed.dev) {
            throw new Error("dev.database was removed; use db:plan/db:apply through the Management API");
        }
        return parsed && typeof parsed === "object" ? parsed as ProjectConfig : {};
    } catch (error) {
        throw new Error(`Invalid supacloud configuration: ${error instanceof Error ? error.message : String(error)}`);
    }
}

async function readDevConfig(root: string): Promise<DevConfig> {
    const config = await readProjectConfig(root);
    return config.dev || {};
}

async function sourceFingerprint(root: string): Promise<string> {
    const files: string[] = [];
    const visit = async (directory: string): Promise<void> => {
        const entries = await readdir(directory, { withFileTypes: true });
        for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
            const path = join(directory, entry.name);
            if (entry.isDirectory() && ![".git", "node_modules", "dist", "generated", ".supacloud"].includes(entry.name)) await visit(path);
            else if (entry.isFile()) files.push(path);
        }
    };
    await visit(root);
    const hash = createHash("sha256");
    for (const file of files) {
        hash.update(file.slice(root.length).replace(/\\/g, "/"));
        hash.update(await readFile(file));
    }
    return hash.digest("hex");
}

function safeToken(value: string, label: string): string {
    if (!value || !SAFE_TOKEN.test(value)) throw new Error(`Invalid ${label}`);
    return value;
}

function remoteRoot(value: string): string {
    const normalized = value.trim().replace(/\\/g, "/");
    if (!SAFE_REMOTE_ROOT.test(normalized) || normalized.includes("..")) throw new Error("Invalid remote_root");
    return normalized.replace(/\/$/, "");
}

function targetDirectory(root: string, target: string, functionSlug?: string, config: Record<string, unknown> = {}): string {
    if (target === "db") return join(root, "supabase", "migrations");
    if (target === "functions") {
        const targets = config["targets"];
        const entries: unknown[] = targets && typeof targets === "object" ? Object.values(targets) : [];
        const match = entries.find((entry): entry is { type: "edge_function"; root?: string; slug?: string } =>
            entry !== null && typeof entry === "object" && "type" in entry && entry.type === "edge_function"
            && (!("root" in entry) || typeof entry.root === "string")
            && (!("slug" in entry) || typeof entry.slug === "string")
            && (!functionSlug || ("slug" in entry && entry.slug === functionSlug)));
        const base = match?.root ? resolve(root, match.root) : join(root, "supabase", "functions");
        return match?.root ? base : functionSlug ? join(base, safeToken(functionSlug, "function")) : base;
    }
    if (target === "frontend") {
        const targets = config["targets"];
        const entries: unknown[] = targets && typeof targets === "object" ? Object.values(targets) : [];
        const match = entries.find((entry): entry is { type: "frontend"; root?: string } =>
            entry !== null && typeof entry === "object" && "type" in entry && entry.type === "frontend"
            && (!("root" in entry) || typeof entry.root === "string"));
        return match?.root ? resolve(root, match.root) : join(root, "apps", "web");
    }
    return root;
}

function remoteTargetRoot(root: string, target: string, functionSlug?: string): string {
    if (target === "db") return `${root}/database/migrations`;
    if (target === "functions") return `${root}/functions/${functionSlug ? safeToken(functionSlug, "function") : ""}`.replace(/\/$/, "");
    if (target === "frontend") return `${root}/frontend`;
    return `${root}/project`;
}

function connectionArgs(options: RemoteDevToolOptions, config: DevConfig, args: Record<string, unknown>): { host: string; user: string; port: number; key: string } {
    const host = String(args.remote_host || config.host || options.host || "").trim();
    const user = String(args.remote_user || config.user || options.sshUser || "").trim();
    const port = Number(args.remote_port || config.port || options.sshPort || 22);
    const key = String(args.remote_key || config.key || options.sshKey || "").trim();
    if (!host) throw new Error("Remote dev requires SUPACLOUD_HOST, --remote_host, or a logged-in SupaCloud context (`supacloud login`).");
    safeToken(host, "remote_host");
    safeToken(user, "remote_user");
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid remote_port");
    if (!key || key.includes("\0") || key.includes("\n")) throw new Error("Invalid remote_key");
    return { host, user, port, key };
}

function targetConfigPath(target: string): string {
    return target === "project" ? "project" : target;
}

function reloadCommand(config: DevConfig, target: string, projectRef: string | undefined, functionSlug?: string): string[] {
    const command = config.reloadCommand?.trim() || "supacloud-dev-agent reload";
    if (!/^[A-Za-z0-9._/-]+(?: [A-Za-z0-9._:/=-]+)*$/.test(command)) throw new Error("Invalid reloadCommand in supacloud.json");
    return [...command.split(" "), "--project-ref", safeToken(projectRef || "test", "project_ref"), "--target", targetConfigPath(target), ...(functionSlug ? ["--function", safeToken(functionSlug, "function")] : [])];
}

function sshArgs(connection: { host: string; user: string; port: number; key: string }, remoteCommand: string[]): string[] {
    return ["-p", String(connection.port), "-i", resolve(connection.key), "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", `${connection.user}@${connection.host}`, ...remoteCommand];
}

function rsyncArgs(connection: { host: string; user: string; port: number; key: string }, source: string, destination: string, excludes: string[], deleteRemote: boolean): string[] {
    const args = ["-az", "--checksum", "--partial", "--protect-args", "-e", `ssh -p ${connection.port} -i ${resolve(connection.key)} -o BatchMode=yes -o StrictHostKeyChecking=yes`];
    if (deleteRemote) args.push("--delete-delay");
    for (const exclude of excludes) {
        if (!/^\/?[A-Za-z0-9._*/-]+$/.test(exclude)) throw new Error("Invalid dev exclude pattern");
        args.push("--exclude", exclude);
    }
    args.push(`${source.replace(/\/$/, "")}/`, `${connection.user}@${connection.host}:${destination.replace(/\/$/, "")}/`);
    return args;
}

async function syncOnce(args: Record<string, unknown>, options: RemoteDevToolOptions): Promise<Record<string, unknown>> {
    const root = resolve(String(args.project_dir || options.cwd || process.cwd()));
    const projectConfig = await readProjectConfig(root);
    const config = projectConfig.dev || {};
    const target = String(args.target || "project");
    const source = targetDirectory(root, target, typeof args.function === "string" ? args.function : undefined, projectConfig as Record<string, unknown>);
    if (!existsSync(source)) throw new Error(`Dev source directory not found: ${source}`);
    let compiled = false;
    if (config.compile === true && target !== "db") {
        const compileRoot = resolve(root, config.compileRoot || ".");
        const compileOutDir = resolve(root, config.compileOutDir || "generated");
        const compilation = await compileProject({
            rootDir: compileRoot,
            outDir: compileOutDir,
            strict: config.compileStrict !== false,
        });
        const errors = compilation.diagnostics.filter((diagnostic) => diagnostic.severity === "error");
        if (errors.length > 0) {
            throw new Error(`DI compile failed: ${errors.map((diagnostic) => `${diagnostic.code} ${diagnostic.message}`).join("; ")}`);
        }
        compiled = true;
    }
    const remoteBase = remoteRoot(String(args.remote_root || config.remoteRoot || `/var/lib/supacloud/dev/${options.projectRef || "project"}`));
    const slug = typeof args.function === "string" ? args.function : undefined;
    const destination = remoteTargetRoot(remoteBase, target, slug);
    const connection = connectionArgs(options, config, args);
    const execute = options.execute || ((command, commandArgs, cwd) => runProcess(command, commandArgs, cwd));
    const mkdir = await execute("ssh", sshArgs(connection, ["mkdir", "-p", destination]), root);
    if (mkdir.exitCode !== 0) throw new Error(`Remote dev prepare failed: ${mkdir.stderr.trim() || `exit ${mkdir.exitCode}`}`);
    const excludes = Array.isArray(config.excludes) ? config.excludes : ["node_modules", ".git", ".env*", "dist", ".supacloud"];
    const sync = await execute("rsync", rsyncArgs(connection, source, destination, excludes, args.delete === true), root);
    if (sync.exitCode !== 0) throw new Error(`Remote dev sync failed: ${sync.stderr.trim() || `exit ${sync.exitCode}`}`);
    const shouldReload = args.reload !== false;
    if (shouldReload) {
        const reload = await execute("ssh", sshArgs(connection, reloadCommand(config, target, options.projectRef, slug)), root);
        if (reload.exitCode !== 0) throw new Error(`Remote dev reload failed: ${reload.stderr.trim() || `exit ${reload.exitCode}`}`);
    }
    return { ok: true, mode: "dev", action: "sync", environment: options.environment || null, target, source, destination, host: connection.host, compiled, reloaded: shouldReload };
}

export function registerRemoteDevTools(server: ToolServer, options: RemoteDevToolOptions = {}): void {
    registerTool(server, "remote-dev", "Remote development sync and SSH-free HTTP ephemeral dev sessions. It never targets production and never syncs secrets.", remoteDevToolSchema, async (args) => {
        if (isProductionEnv(options.environment)) {
            throw new Error("Remote dev mode is forbidden for production environments");
        }
        if (args.action === "session_start" || args.action === "session_heartbeat" || args.action === "session_stop") {
            if (!options.http) {
                throw new Error("SSH-free remote dev sessions require a logged-in Management API context (`supacloud login`).");
            }
            const projectRef = (typeof args.ref === "string" && args.ref.trim()) || options.projectRef;
            if (!projectRef) {
                throw new Error("SSH-free remote dev sessions require a project ref (`supacloud link` or `--ref <ref>`).");
            }
            const base = `/v1/projects/${encodeURIComponent(projectRef)}/dev-sessions`;
            if (args.action === "session_start") {
                const upstreamOrigin = typeof args.upstream_origin === "string" ? args.upstream_origin.trim() : "";
                if (!upstreamOrigin) {
                    throw new Error("'upstream_origin' is required for session_start");
                }
                const envId = (options.environment || "dev").trim();
                if (isProductionEnv(envId)) {
                    throw new Error("Remote dev mode is forbidden for production environments");
                }
                const body: Record<string, unknown> = {
                    environment_id: envId,
                    upstream_origin: upstreamOrigin,
                    ...(typeof args.function === "string" && args.function.trim()
                        ? { function_slug: args.function.trim() }
                        : {}),
                    ...(typeof args.ttl_seconds === "number" ? { ttl_seconds: args.ttl_seconds } : {}),
                };
                const res = await options.http.post(base, body);
                return {
                    content: [{
                        type: "text" as const,
                        text: JSON.stringify({
                            ok: res.ok,
                            transport: "http-ephemeral-session",
                            action: "session_start",
                            status: res.status,
                            session: res.data,
                        }, null, 2),
                    }],
                    isError: !res.ok,
                };
            }
            const sessionId = typeof args.session_id === "string" ? args.session_id.trim() : "";
            if (!UUID_V4.test(sessionId)) {
                throw new Error("'session_id' must be a lowercase UUIDv4");
            }
            if (args.action === "session_heartbeat") {
                const res = await options.http.post(`${base}/${encodeURIComponent(sessionId)}/heartbeat`);
                return {
                    content: [{
                        type: "text" as const,
                        text: JSON.stringify({
                            ok: res.ok,
                            transport: "http-ephemeral-session",
                            action: "session_heartbeat",
                            status: res.status,
                            session: res.data,
                        }, null, 2),
                    }],
                    isError: !res.ok,
                };
            }
            const res = await options.http.delete(`${base}/${encodeURIComponent(sessionId)}`);
            return {
                content: [{
                    type: "text" as const,
                    text: JSON.stringify({
                        ok: res.ok,
                        transport: "http-ephemeral-session",
                        action: "session_stop",
                        status: res.status,
                        result: res.data,
                    }, null, 2),
                }],
                isError: !res.ok,
            };
        }
        if (args.action === "status") {
            const root = resolve(String(args.project_dir || options.cwd || process.cwd()));
            const config = await readDevConfig(root);
            const connection = connectionArgs(options, config, args);
            const execute = options.execute || ((command, commandArgs, cwd) => runProcess(command, commandArgs, cwd));
            const status = await execute("ssh", sshArgs(connection, ["supacloud-dev-agent", "status", "--project-ref", safeToken(options.projectRef || "test", "project_ref")]), root);
            return { content: [{ type: "text" as const, text: JSON.stringify({ ok: status.exitCode === 0, mode: "dev", action: "status", host: connection.host, output: status.stdout.trim(), error: status.stderr.trim() }, null, 2) }], isError: status.exitCode !== 0 };
        }
        if (args.action === "sync") {
            return { content: [{ type: "text" as const, text: JSON.stringify(await syncOnce(args, options), null, 2) }] };
        }
        if (args.action === "watch") {
            const root = resolve(String(args.project_dir || options.cwd || process.cwd()));
            const interval = Math.max(100, Math.min(10_000, Number(args.interval_ms || 300)));
            let fingerprint = "";
            let lastSync: Record<string, unknown> | null = null;
            for (;;) {
                const nextFingerprint = await sourceFingerprint(root);
                if (nextFingerprint !== fingerprint) {
                    lastSync = await syncOnce(args, options);
                    fingerprint = nextFingerprint;
                    process.stdout.write(`${JSON.stringify({ ...lastSync, watching: true })}\n`);
                }
                await new Promise((resolveDelay) => setTimeout(resolveDelay, interval));
            }
        }
        throw new Error("Unsupported remote dev action");
    });
}
