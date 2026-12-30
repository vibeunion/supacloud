import { spawnSync } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, readSync, realpathSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join, parse, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import {
    expandEnvFilePath,
    findExternalEnvironmentProfile,
    findProjectRoot,
} from "./shared/context";
import { normalizeEnvironmentName } from "./shared/global-options";
import { resolveContextProxyConfig } from "./shared/transports/proxy";

const REMOTE_NATIVE_APP_ACTIONS = new Set([
    "status",
    "evidence",
    "history",
    "logs",
    "deploy-plan",
    "diff",
    "configure",
    "upload",
    "deploy",
    "rollback",
    "rollback-plan",
    "reconcile",
    "retire",
    "preview",
    "previews",
    "preview-plan",
    "preview-create",
    "preview-list",
    "preview-status",
    "preview-reconcile",
    "preview-cleanup",
    "preview-pr",
    "promote",
    "promote-plan",
    "promote-status",
    "promote-reconcile",
    "transfer",
    "transfer-plan",
]);

const LOCAL_TS_DB_ACTIONS = new Set([
    "generate",
    "check",
    "assess",
    "sql-impact",
    "sql_impact",
    "adopt",
    "infer",
    "context",
    "lint",
    "explain",
    "module_check",
    "operation-ownership",
    "reverse",
    "role_check",
    "role_sql",
]);

const TS_ONLY_COMMANDS = new Set([
    "init",
    "dev",
    "onboard",
    "preview",
    "ship",
    "config",
    "env",
    "permissions",
    "pipeline",
]);

const GLOBAL_VALUE_FLAGS = new Set([
    "-e",
    "--env",
    "--env-file",
    "--confirm-production",
    "--format",
    "--ref",
    "--project-ref",
    "--project_ref",
    "--project-dir",
    "--project_dir",
    "--cwd",
    "--dir",
    "--workdir",
    "--url",
    "--api-url",
    "--profile",
    "--lite_url",
    "--lite-url",
]);

const GLOBAL_BOOLEAN_FLAGS = new Set([
    "--json",
    "--quiet",
    "-q",
]);

function isNonJsExecutableCandidate(candidatePath: string, selfFilePath: string): boolean {
    if (!existsSync(candidatePath)) return false;
    try {
        const realCandidate = realpathSync(candidatePath);
        const realSelf = existsSync(selfFilePath) ? realpathSync(selfFilePath) : resolve(selfFilePath);
        if (realCandidate === realSelf) return false;
        if (/\.(?:[mc]?js|[mc]?ts)$/i.test(realCandidate)) return false;
        const fd = openSync(realCandidate, "r");
        try {
            const buf = Buffer.alloc(128);
            const bytesRead = readSync(fd, buf, 0, buf.length, 0);
            if (bytesRead >= 2 && buf[0] === 0x23 && buf[1] === 0x21) {
                const header = buf.subarray(0, bytesRead).toString("utf8");
                const firstLine = header.split(/\r?\n/, 1)[0] ?? "";
                if (/\b(?:node|bun|tsx|ts-node)\b/i.test(firstLine)) {
                    return false;
                }
            }
        } finally {
            closeSync(fd);
        }
        return true;
    } catch {
        return false;
    }
}

function stripJsoncComments(raw: string): string {
    let out = "";
    let inString = false;
    let escaped = false;
    for (let i = 0; i < raw.length; i += 1) {
        const ch = raw[i];
        const next = raw[i + 1];
        if (inString) {
            out += ch;
            if (escaped) {
                escaped = false;
            } else if (ch === "\\") {
                escaped = true;
            } else if (ch === "\"") {
                inString = false;
            }
            continue;
        }
        if (ch === "\"") {
            inString = true;
            out += ch;
            continue;
        }
        if (ch === "/" && next === "/") {
            while (i < raw.length && raw[i] !== "\n") i += 1;
            out += "\n";
            continue;
        }
        if (ch === "/" && next === "*") {
            i += 2;
            while (i < raw.length && !(raw[i] === "*" && raw[i + 1] === "/")) i += 1;
            i += 1;
            continue;
        }
        out += ch;
    }
    return out.replace(/,\s*([}\]])/g, "$1");
}

function extractPositionalCommandAndAction(args: readonly string[]): {
    readonly command: string | undefined;
    readonly action: string | undefined;
    readonly explicitRoot: string | undefined;
} {
    const positionals: string[] = [];
    let explicitRoot: string | undefined;
    for (let i = 0; i < args.length; i += 1) {
        const token = args[i];
        if (!token) continue;
        if (token === "--") {
            positionals.push(...args.slice(i + 1));
            break;
        }
        if ((token === "--root" || token === "-r") && args[i + 1]) {
            explicitRoot = args[i + 1];
            i += 1;
            continue;
        }
        if (token.startsWith("--root=")) {
            explicitRoot = token.slice("--root=".length);
            continue;
        }
        if (GLOBAL_VALUE_FLAGS.has(token)) {
            i += 1;
            continue;
        }
        if (
            GLOBAL_BOOLEAN_FLAGS.has(token)
            || token.startsWith("--env=")
            || token.startsWith("--env-file=")
            || token.startsWith("--confirm-production=")
            || token.startsWith("--format=")
            || token.startsWith("--ref=")
            || token.startsWith("--project-ref=")
            || token.startsWith("--project_ref=")
            || token.startsWith("--project-dir=")
            || token.startsWith("--project_dir=")
            || token.startsWith("--cwd=")
            || token.startsWith("--dir=")
            || token.startsWith("--workdir=")
            || token.startsWith("--url=")
            || token.startsWith("--api-url=")
            || token.startsWith("--profile=")
            || token.startsWith("--lite_url=")
            || token.startsWith("--lite-url=")
        ) {
            continue;
        }
        if (token.startsWith("-")) {
            continue;
        }
        positionals.push(token);
    }
    return {
        command: positionals[0],
        action: positionals[1],
        explicitRoot,
    };
}

function hasTsOrchestratedDeployConfigInAncestors(startDir: string, assetsOnly: boolean): boolean {
    if (process.env.SUPACLOUD_APPLICATION_ID?.trim()) {
        return true;
    }
    let cur = resolve(startDir);
    const root = parse(cur).root;
    while (true) {
        for (const filename of ["supacloud.jsonc", "supacloud.json"]) {
            const cfgPath = join(cur, filename);
            if (!existsSync(cfgPath)) continue;
            try {
                const raw = readFileSync(cfgPath, "utf8");
                const parsed: unknown = JSON.parse(
                    filename.endsWith(".jsonc") ? stripJsoncComments(raw) : raw,
                );
                if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
                    const hasApp =
                        "application" in parsed
                        && parsed.application !== null
                        && typeof parsed.application === "object"
                        && !Array.isArray(parsed.application);
                    const hasBackend =
                        !assetsOnly
                        && "backend" in parsed
                        && parsed.backend !== null
                        && typeof parsed.backend === "object"
                        && !Array.isArray(parsed.backend);
                    if (hasApp || hasBackend) {
                        return true;
                    }
                }
            } catch {
                // Ignore malformed JSON here; main command parser surfaces detailed diagnostics.
            }
            return false;
        }
        if (cur === root) break;
        const parent = dirname(cur);
        if (parent === cur) break;
        cur = parent;
    }
    return false;
}

/**
 * Identifies commands owned directly by the in-process TypeScript toolchain (`@supacloud/compiler`,
 * `@supacloud/db` `libpg-query`, and local `application` deploy orchestration) so `@supacloud/cli`
 * never spawns the native Rust CLI only for Rust to spawn Bun/Node back.
 */
export function isTsOwnedLocalProjectCliInvocation(
    args: readonly string[],
    cwd: string = process.cwd(),
): boolean {
    const { command, action, explicitRoot } = extractPositionalCommandAndAction(args);
    if (!command) return false;
    if (TS_ONLY_COMMANDS.has(command)) return true;
    if (command === "mcp") {
        return (action === undefined || action === "serve") && !args.includes("--remote");
    }
    if (command === "login") {
        const hasNonInteractive = args.some(
            (a) =>
                a === "--token"
                || a.startsWith("--token=")
                || a === "--token-stdin"
                || a === "--token_stdin"
                || a === "--device",
        );
        return !hasNonInteractive;
    }
    if (command === "app") {
        if (!action || action === "help") return false;
        return !REMOTE_NATIVE_APP_ACTIONS.has(action);
    }
    if (command === "db") {
        return action !== undefined && LOCAL_TS_DB_ACTIONS.has(action);
    }
    if (command === "deploy") {
        if (action === "init") return true;
        if (args.some((a) => a === "--plan-only" || a === "--plan_only")) return true;
        const hasTargetFlag = args.some((a) => a === "--target" || a.startsWith("--target="));
        if (hasTargetFlag) return false;
        const assetsOnly = args.some((a) => a === "--assets-only" || a === "--assets_only");
        const targetRoot = explicitRoot
            ? (isAbsolute(explicitRoot) ? explicitRoot : resolve(cwd, explicitRoot))
            : cwd;
        return hasTsOrchestratedDeployConfigInAncestors(targetRoot, assetsOnly);
    }
    return false;
}

export function shouldPreferNativeProjectCli(
    env: NodeJS.ProcessEnv = process.env,
    args?: readonly string[],
    cwd: string = process.cwd(),
): boolean {
    if (env.SUPACLOUD_FORCE_LEGACY === "true" || env.SUPACLOUD_FROM_TS_CLI === "1") return false;
    const pref = env.SUPACLOUD_PREFER_NATIVE_CLI;
    if (pref === "false" || pref === "0") return false;
    if (args && isTsOwnedLocalProjectCliInvocation(args, cwd)) return false;
    if (pref === "true" || pref === "1") return true;
    if (env.NODE_ENV === "test") return false;
    return true;
}

function readProfileVarsForNativeForwarding(filePath: string): Record<string, string> {
    try {
        const parsed = parseEnv(readFileSync(filePath, "utf8"));
        const out: Record<string, string> = {};
        for (const [key, value] of Object.entries(parsed)) {
            if (typeof value === "string") out[key] = value;
        }
        return out;
    } catch {
        return {};
    }
}

/**
 * Normalizes `--env-file` / `--env` before delegating to the native Rust CLI:
 *
 * 1. Fails closed (returns `null` so TS `resolveSupaCloudContext` emits an explicit error)
 *    whenever `--env-file` points to a missing path (e.g. an unexpanded `f"{HOME}/..."` typo)
 *    instead of letting an older native binary silently ignore the missing file.
 * 2. Rewrites `--env <name>` to `--env-file <xdgProfile>` when the profile lives outside
 *    the worktree under `~/.config/supacloud/profiles/...`.
 * 3. Forwards `SUPACLOUD_PROXY` / `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY` declared inside
 *    the selected profile file into the native child environment.
 */
export function prepareNativeCliInvocation(
    args: readonly string[],
    env: NodeJS.ProcessEnv = process.env,
    cwd: string = process.cwd(),
): { args: string[]; env: NodeJS.ProcessEnv } | null {
    const rewrittenArgs: string[] = [];
    const childEnv: NodeJS.ProcessEnv = {
        ...env,
        SUPACLOUD_FROM_TS_CLI: "1",
    };
    let profilePathToInspect: string | null = null;
    let selectedEnvName: string | null = null;

    for (let i = 0; i < args.length; i += 1) {
        const token = args[i]!;
        if (token === "--") {
            rewrittenArgs.push(...args.slice(i));
            break;
        }
        if (token === "--env-file") {
            const rawValue = args[i + 1];
            if (!rawValue) return null;
            const resolvedPath = expandEnvFilePath(cwd, rawValue, env);
            if (!existsSync(resolvedPath)) return null;
            profilePathToInspect = resolvedPath;
            rewrittenArgs.push("--env-file", resolvedPath);
            i += 1;
            continue;
        }
        if (token.startsWith("--env-file=")) {
            const rawValue = token.slice("--env-file=".length);
            if (!rawValue) return null;
            const resolvedPath = expandEnvFilePath(cwd, rawValue, env);
            if (!existsSync(resolvedPath)) return null;
            profilePathToInspect = resolvedPath;
            rewrittenArgs.push(`--env-file=${resolvedPath}`);
            continue;
        }
        if (token === "--env" || token === "-e" || token.startsWith("--env=")) {
            const isInline = token.startsWith("--env=");
            const selector = isInline ? token.slice("--env=".length) : args[i + 1];
            if (!selector) return null;
            let normalized: string;
            try {
                normalized = normalizeEnvironmentName(selector);
            } catch {
                return null;
            }
            selectedEnvName = normalized;
            const projectRoot = findProjectRoot(cwd, selector);
            const worktreeProfile = resolve(projectRoot, `.env.supacloud.${selector}`);
            if (existsSync(worktreeProfile)) {
                profilePathToInspect = worktreeProfile;
                if (isInline) rewrittenArgs.push(token);
                else {
                    rewrittenArgs.push(token, selector);
                    i += 1;
                }
                continue;
            }
            const externalProfile = findExternalEnvironmentProfile(env, projectRoot, selector);
            if (externalProfile) {
                profilePathToInspect = externalProfile;
                rewrittenArgs.push("--env-file", externalProfile);
                if (!isInline) i += 1;
                continue;
            }
            if (isInline) rewrittenArgs.push(token);
            else {
                rewrittenArgs.push(token, selector);
                i += 1;
            }
            continue;
        }
        rewrittenArgs.push(token);
    }

    if (profilePathToInspect) {
        const profileVars = readProfileVarsForNativeForwarding(profilePathToInspect);
        if (selectedEnvName && !profileVars.SUPACLOUD_ENV && !childEnv.SUPACLOUD_ENV) {
            childEnv.SUPACLOUD_ENV = selectedEnvName;
        }
        try {
            const proxy = resolveContextProxyConfig(profileVars, env);
            if (proxy.httpsProxyUrl) childEnv.HTTPS_PROXY = proxy.httpsProxyUrl;
            if (proxy.httpProxyUrl) childEnv.HTTP_PROXY = proxy.httpProxyUrl;
            if (proxy.noProxy) childEnv.NO_PROXY = proxy.noProxy;
        } catch {
            // Invalid proxy URL in profile: let TS CLI report the validation error cleanly.
            return null;
        }
    }

    return { args: rewrittenArgs, env: childEnv };
}

function findOnPath(name: string, env: NodeJS.ProcessEnv, selfFilePath: string): string | null {
    const pathVar = env.PATH;
    if (!pathVar) return null;
    for (const dir of pathVar.split(delimiter)) {
        if (!dir) continue;
        const candidate = join(dir, name);
        if (isNonJsExecutableCandidate(candidate, selfFilePath)) return candidate;
    }
    return null;
}

export function resolveNativeProjectCliBinary(env: NodeJS.ProcessEnv = process.env): {
    readonly binaryPath: string;
    readonly prefixArgs: readonly string[];
} | null {
    const selfFilePath = fileURLToPath(import.meta.url);
    const explicit = env.SUPACLOUD_CLI_NATIVE_BIN?.trim();
    if (explicit && isNonJsExecutableCandidate(explicit, selfFilePath)) {
        return { binaryPath: explicit, prefixArgs: [] };
    }
    const here = dirname(selfFilePath);
    const packageBin = resolve(here, "../bin/supacloud-cli");
    if (isNonJsExecutableCandidate(packageBin, selfFilePath)) {
        return { binaryPath: packageBin, prefixArgs: [] };
    }
    const repoRoot = resolve(here, "../../..");
    for (const candidate of [
        resolve(repoRoot, "crates/target/release/supacloud-cli"),
        resolve(repoRoot, "crates/target/debug/supacloud-cli"),
        resolve(repoRoot, "dist/supacloud-cli"),
    ]) {
        if (isNonJsExecutableCandidate(candidate, selfFilePath)) {
            return { binaryPath: candidate, prefixArgs: [] };
        }
    }
    const pathDedicated = findOnPath("supacloud-cli", env, selfFilePath);
    if (pathDedicated) {
        return { binaryPath: pathDedicated, prefixArgs: [] };
    }
    for (const candidate of [
        "/usr/local/bin/supacloud-cli",
        "/opt/supacloud/current/core/bin/supacloud-cli",
    ]) {
        if (isNonJsExecutableCandidate(candidate, selfFilePath)) {
            return { binaryPath: candidate, prefixArgs: [] };
        }
    }
    for (const candidate of [
        resolve(repoRoot, "crates/target/release/supacloud-platformd"),
        resolve(repoRoot, "crates/target/debug/supacloud-platformd"),
    ]) {
        if (isNonJsExecutableCandidate(candidate, selfFilePath)) {
            return { binaryPath: candidate, prefixArgs: ["project-cli"] };
        }
    }
    const pathMulti = findOnPath("supacloud-platformd", env, selfFilePath);
    if (pathMulti) {
        return { binaryPath: pathMulti, prefixArgs: ["project-cli"] };
    }
    for (const candidate of [
        "/usr/local/bin/supacloud-platformd",
        "/opt/supacloud/current/core/bin/supacloud-platformd",
    ]) {
        if (isNonJsExecutableCandidate(candidate, selfFilePath)) {
            return { binaryPath: candidate, prefixArgs: ["project-cli"] };
        }
    }
    return null;
}

export function tryRunNativeProjectCli(
    args: readonly string[],
    env: NodeJS.ProcessEnv = process.env,
    cwd: string = process.cwd(),
): number | null {
    if (!shouldPreferNativeProjectCli(env, args, cwd)) {
        return null;
    }
    const prepared = prepareNativeCliInvocation(args, env, cwd);
    if (!prepared) {
        return null;
    }
    const resolved = resolveNativeProjectCliBinary(env);
    if (!resolved) return null;
    const outcome = spawnSync(resolved.binaryPath, [...resolved.prefixArgs, ...prepared.args], {
        stdio: "inherit",
        env: prepared.env,
    });
    return outcome.status ?? 1;
}
