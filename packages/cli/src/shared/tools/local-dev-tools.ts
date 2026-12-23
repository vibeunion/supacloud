import { existsSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { Type } from "typebox";
import { optional, stringEnum, withDescription } from "../schema";
import { registerTool, type ToolServer } from "../tool-server";
import { readLocalVarsFiles } from "../local-vars";
import { resolveLiteCommand } from "./lite-cli-command";

export interface LocalDevCliArgs {
    action?: "dev" | "start";
    project_dir?: string;
    root?: string;
    port?: number;
    host?: string;
    engine?: "pglite" | "native";
    studio?: boolean;
    apphost?: boolean;
    apphost_file?: string;
    types_output?: string;
    memory?: boolean;
    format?: "text" | "json";
}

export interface LocalDevExecutionResult {
    exitCode: number;
    stdout: string;
    stderr: string;
}

export interface LocalDevToolsOptions {
    cwd?: string;
    environment?: NodeJS.ProcessEnv;
    executeLocalDev?: (
        command: string[],
        workdir: string,
        inheritOutput: boolean,
        environment?: NodeJS.ProcessEnv,
    ) => Promise<LocalDevExecutionResult>;
}

const EXCLUDED_LOCAL_DEV_VARS = new Set([
    "SUPACLOUD_API_TOKEN",
    "MANAGEMENT_API_TOKEN",
    "SUPABASE_ACCESS_TOKEN",
]);

/**
 * Load `.env.local` and `.dev.vars` from `projectDir` for `supacloud dev`,
 * keeping control-plane tokens excluded and giving explicit `baseEnv` precedence.
 */
export function mergeLocalDevEnvironment(
    projectDir: string,
    baseEnv: NodeJS.ProcessEnv = process.env,
): { env: NodeJS.ProcessEnv; loadedFiles: string[] } {
    const { vars, files } = readLocalVarsFiles(projectDir);
    const filtered: Record<string, string> = {};
    for (const [key, value] of Object.entries(vars)) {
        if (EXCLUDED_LOCAL_DEV_VARS.has(key)) continue;
        filtered[key] = value;
    }
    return {
        env: { ...filtered, ...baseEnv },
        loadedFiles: files,
    };
}

export const localDevToolSchema = {
    action: optional(withDescription(stringEnum(["dev", "start"]), "Local stack mode (default: dev)"), "Local stack mode (default: dev)"),
    project_dir: optional(Type.String(), "Project directory containing supabase/ and/or supacloud.apphost.json (default: current directory)"),
    root: optional(Type.String(), "Alias for project_dir"),
    port: optional(Type.Number(), "Local API/Studio port (default: 54321)"),
    host: optional(Type.String(), "Listen host (default: 127.0.0.1)"),
    engine: optional(stringEnum(["pglite", "native"]), "Database engine (default: pglite)"),
    studio: optional(Type.Boolean(), "Enable Local Studio dashboard on loopback (default: true)"),
    apphost: optional(Type.Boolean(), "Start AppHost child services (default: auto when supacloud.apphost.json exists)"),
    apphost_file: optional(Type.String(), "Explicit AppHost manifest path"),
    types_output: optional(Type.String(), "Output path for hot-reloaded database.types.ts"),
    memory: optional(Type.Boolean(), "Use an ephemeral in-memory PGlite database"),
    format: optional(stringEnum(["text", "json"]), "Output format (default: text)"),
};

export function findDefaultAppHostManifest(projectDir: string): string | undefined {
    const candidates = [
        join(projectDir, "supacloud.apphost.json"),
        join(projectDir, ".supacloud", "apphost.json"),
        join(projectDir, ".supacloud-lite", "apphost.json"),
    ];
    return candidates.find((candidate) => existsSync(candidate));
}

export function buildLocalDevArgs(
    request: LocalDevCliArgs,
    projectDir: string,
): string[] {
    const subcommand = request.action === "start" ? "start" : "dev";
    const args: string[] = [subcommand, "--project-dir", projectDir];
    if (request.studio !== false) args.push("--studio");

    const explicitManifest = request.apphost_file ? resolve(projectDir, request.apphost_file) : undefined;
    const autoManifest = request.apphost !== false ? findDefaultAppHostManifest(projectDir) : undefined;
    const manifestToUse = explicitManifest ?? autoManifest;
    if (request.apphost === true || manifestToUse) {
        args.push("--apphost");
        if (manifestToUse) args.push(manifestToUse);
    }

    if (request.port !== undefined) args.push("--port", String(request.port));
    if (request.host !== undefined) args.push("--host", request.host);
    if (request.engine !== undefined) args.push("--engine", request.engine);
    if (request.types_output !== undefined && subcommand === "dev") {
        args.push("--types-output", resolve(projectDir, request.types_output));
    }
    if (request.memory === true) args.push("--memory");
    if (request.format === "json") args.push("--json");
    return args;
}

async function defaultExecuteLocalDev(
    command: string[],
    workdir: string,
    inheritOutput: boolean,
    environment: NodeJS.ProcessEnv,
): Promise<LocalDevExecutionResult> {
    const child = Bun.spawn(command, {
        cwd: workdir,
        env: { ...environment, NO_COLOR: "1" },
        stdio: inheritOutput ? ["inherit", "inherit", "inherit"] : ["ignore", "pipe", "pipe"],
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
    try {
        if (inheritOutput) {
            const exitCode = await child.exited;
            cleanup();
            return { exitCode: exitCode ?? 1, stdout: "", stderr: "" };
        }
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

export function registerLocalDevTools(server: ToolServer, options: LocalDevToolsOptions = {}): void {
    const environment = options.environment || process.env;
    const fallbackCwd = options.cwd || process.cwd();
    registerTool(
        server,
        "dev",
        "Unified full-stack local development server powered by SupaCloud Lite + AppHost (database, Auth, Storage, Realtime, Edge Functions, Local Studio, and app/frontend processes). Use `remote-dev` for SSH/rsync sync to a remote test host.",
        localDevToolSchema,
        async (rawArgs) => {
            const request = (rawArgs && typeof rawArgs === "object" ? rawArgs : {}) as LocalDevCliArgs;
            const projectDir = resolve(request.project_dir || request.root || fallbackCwd);
            if (!existsSync(projectDir) || !statSync(projectDir).isDirectory()) {
                throw new Error(`Project directory not found: ${projectDir}`);
            }
            const liteBin = resolveLiteCommand(projectDir, environment);
            const command = [...liteBin, ...buildLocalDevArgs(request, projectDir)];
            const { env: devEnv } = mergeLocalDevEnvironment(projectDir, environment);
            const inheritOutput = request.format !== "json";
            const execResult = options.executeLocalDev
                ? await options.executeLocalDev(command, projectDir, inheritOutput, devEnv)
                : await defaultExecuteLocalDev(command, projectDir, inheritOutput, devEnv);
            const output = [execResult.stdout.trim(), execResult.stderr.trim()].filter(Boolean).join("\n");
            return {
                isError: execResult.exitCode !== 0,
                content: [{
                    type: "text" as const,
                    text: output || (execResult.exitCode === 0 ? "✅ SupaCloud local dev stack stopped" : `❌ SupaCloud local dev stack failed (exit ${execResult.exitCode})`),
                }],
            };
        },
    );
}
