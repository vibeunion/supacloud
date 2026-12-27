import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join, parse, resolve } from "node:path";
import { fileURLToPath } from "node:url";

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
]);

const GLOBAL_VALUE_FLAGS = new Set([
    "-e",
    "--env",
    "--env-file",
    "--confirm-production",
    "--format",
]);

const GLOBAL_BOOLEAN_FLAGS = new Set([
    "--json",
    "--quiet",
    "-q",
]);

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
            token.startsWith("--env=")
            || token.startsWith("--env-file=")
            || token.startsWith("--confirm-production=")
            || token.startsWith("--format=")
            || GLOBAL_BOOLEAN_FLAGS.has(token)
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

function hasApplicationConfigInAncestors(startDir: string): boolean {
    let cur = resolve(startDir);
    const root = parse(cur).root;
    while (true) {
        const cfgPath = join(cur, "supacloud.json");
        if (existsSync(cfgPath)) {
            try {
                const parsed: unknown = JSON.parse(readFileSync(cfgPath, "utf8"));
                if (
                    parsed !== null
                    && typeof parsed === "object"
                    && !Array.isArray(parsed)
                    && "application" in parsed
                    && parsed.application !== null
                    && typeof parsed.application === "object"
                    && !Array.isArray(parsed.application)
                ) {
                    return true;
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
    if (command === "app") {
        if (!action || action === "help") return false;
        return !REMOTE_NATIVE_APP_ACTIONS.has(action);
    }
    if (command === "db") {
        return action !== undefined && LOCAL_TS_DB_ACTIONS.has(action);
    }
    if (command === "init") {
        return true;
    }
    if (command === "deploy") {
        if (action === "init") return true;
        const hasTargetFlag = args.some((a) => a === "--target" || a.startsWith("--target="));
        if (hasTargetFlag) return false;
        const targetRoot = explicitRoot
            ? (isAbsolute(explicitRoot) ? explicitRoot : resolve(cwd, explicitRoot))
            : cwd;
        return hasApplicationConfigInAncestors(targetRoot);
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

function findOnPath(name: string, env: NodeJS.ProcessEnv): string | null {
    const pathVar = env.PATH;
    if (!pathVar) return null;
    for (const dir of pathVar.split(delimiter)) {
        if (!dir) continue;
        const candidate = join(dir, name);
        if (existsSync(candidate)) return candidate;
    }
    return null;
}

export function resolveNativeProjectCliBinary(env: NodeJS.ProcessEnv = process.env): {
    readonly binaryPath: string;
    readonly prefixArgs: readonly string[];
} | null {
    const explicit = env.SUPACLOUD_CLI_NATIVE_BIN?.trim();
    if (explicit && existsSync(explicit)) {
        return { binaryPath: explicit, prefixArgs: [] };
    }
    const here = dirname(fileURLToPath(import.meta.url));
    const packageBin = resolve(here, "../bin/supacloud-cli");
    if (existsSync(packageBin)) {
        return { binaryPath: packageBin, prefixArgs: [] };
    }
    const repoRoot = resolve(here, "../../..");
    for (const candidate of [
        resolve(repoRoot, "crates/target/release/supacloud-cli"),
        resolve(repoRoot, "crates/target/debug/supacloud-cli"),
        resolve(repoRoot, "dist/supacloud-cli"),
    ]) {
        if (existsSync(candidate)) {
            return { binaryPath: candidate, prefixArgs: [] };
        }
    }
    const pathDedicated = findOnPath("supacloud-cli", env);
    if (pathDedicated) {
        return { binaryPath: pathDedicated, prefixArgs: [] };
    }
    for (const candidate of [
        "/usr/local/bin/supacloud-cli",
        "/opt/supacloud/current/core/bin/supacloud-cli",
    ]) {
        if (existsSync(candidate)) {
            return { binaryPath: candidate, prefixArgs: [] };
        }
    }
    for (const candidate of [
        resolve(repoRoot, "crates/target/release/supacloud-platformd"),
        resolve(repoRoot, "crates/target/debug/supacloud-platformd"),
    ]) {
        if (existsSync(candidate)) {
            return { binaryPath: candidate, prefixArgs: ["project-cli"] };
        }
    }
    const pathMulti = findOnPath("supacloud-platformd", env);
    if (pathMulti) {
        return { binaryPath: pathMulti, prefixArgs: ["project-cli"] };
    }
    for (const candidate of [
        "/usr/local/bin/supacloud-platformd",
        "/opt/supacloud/current/core/bin/supacloud-platformd",
    ]) {
        if (existsSync(candidate)) {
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
    const resolved = resolveNativeProjectCliBinary(env);
    if (!resolved) return null;
    const outcome = spawnSync(resolved.binaryPath, [...resolved.prefixArgs, ...args], {
        stdio: "inherit",
        env: {
            ...env,
            SUPACLOUD_FROM_TS_CLI: "1",
        },
    });
    return outcome.status ?? 1;
}
