import { spawnSync } from "node:child_process";
import { closeSync, existsSync, openSync, readSync, realpathSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface NativeAdminBinaryResolution {
    readonly binaryPath: string;
    readonly viaMulticall: boolean;
}

const TS_ONLY_SSH_ACTIONS = new Set([
    "setup",
    "install",
    "upgrade",
    "backup_cleanup_plan",
    "backup_cleanup_apply",
    "container_logs",
    "tenant_manage",
    "tenant_list",
    "tenant_inspect",
    "tenant_diagnose",
    "tenant_migrate",
    "troubleshoot",
]);

const GLOBAL_VALUE_FLAGS = new Set([
    "-e",
    "--env",
    "--env-file",
    "--confirm-production",
    "--confirm-target",
    "--format",
    "--host",
    "--ref",
    "--project-ref",
    "--project_ref",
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

function extractCommandAndAction(args: readonly string[]): {
    readonly command: string | undefined;
    readonly action: string | undefined;
} {
    const positionals: string[] = [];
    for (let i = 0; i < args.length; i += 1) {
        const token = args[i];
        if (!token) continue;
        if (token === "--") {
            positionals.push(...args.slice(i + 1));
            break;
        }
        if (GLOBAL_VALUE_FLAGS.has(token)) {
            i += 1;
            continue;
        }
        if (token.startsWith("-")) continue;
        positionals.push(token);
    }
    return { command: positionals[0], action: positionals[1] };
}

export function isTsOwnedAdminCliInvocation(args: readonly string[]): boolean {
    const { command, action } = extractCommandAndAction(args);
    if (!command) return false;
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
    if (command === "project") {
        if (action === "bootstrap") return true;
        if (action === "create") {
            return args.some(
                (a) =>
                    a === "--env_file"
                    || a === "--env-file"
                    || a.startsWith("--env_file=")
                    || a.startsWith("--env-file="),
            );
        }
    }
    if (command === "ssh" && action !== undefined) {
        return TS_ONLY_SSH_ACTIONS.has(action);
    }
    return false;
}

export function shouldPreferNativeAdminCli(
    env: NodeJS.ProcessEnv = process.env,
    args?: readonly string[],
): boolean {
    if (env.SUPACLOUD_FORCE_LEGACY === "true" || env.SUPACLOUD_FROM_TS_ADMIN === "1") return false;
    const pref = env.SUPACLOUD_PREFER_NATIVE_ADMIN;
    if (pref === "false" || pref === "0") return false;
    const forced = pref === "true" || pref === "1";
    if (!forced && args && isTsOwnedAdminCliInvocation(args)) return false;
    if (forced) return true;
    if (env.NODE_ENV === "test") return false;
    return true;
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

export function resolveNativeAdminBinary(
    repoRoot?: string,
    env: NodeJS.ProcessEnv = process.env,
): NativeAdminBinaryResolution | null {
    const selfFilePath = fileURLToPath(import.meta.url);
    const explicit = env.SUPACLOUD_ADMIN_NATIVE_BIN?.trim();
    if (explicit && isNonJsExecutableCandidate(explicit, selfFilePath)) {
        return { binaryPath: explicit, viaMulticall: false };
    }
    const here = dirname(selfFilePath);
    const packageBin = resolve(here, "../bin/supacloud-admin");
    if (isNonJsExecutableCandidate(packageBin, selfFilePath)) {
        return { binaryPath: packageBin, viaMulticall: false };
    }
    const effectiveRoot = repoRoot ?? resolve(here, "../../..");
    const dedicatedCandidates = [
        resolve(effectiveRoot, "crates/target/release/supacloud-admin"),
        resolve(effectiveRoot, "crates/target/debug/supacloud-admin"),
        resolve(effectiveRoot, "dist/supacloud-admin"),
    ];
    for (const candidate of dedicatedCandidates) {
        if (isNonJsExecutableCandidate(candidate, selfFilePath)) {
            return { binaryPath: candidate, viaMulticall: false };
        }
    }
    const pathDedicated = findOnPath("supacloud-admin", env, selfFilePath);
    if (pathDedicated) {
        return { binaryPath: pathDedicated, viaMulticall: false };
    }
    for (const candidate of [
        "/usr/local/bin/supacloud-admin",
        "/opt/supacloud/current/core/bin/supacloud-admin",
    ]) {
        if (isNonJsExecutableCandidate(candidate, selfFilePath)) {
            return { binaryPath: candidate, viaMulticall: false };
        }
    }
    const multicallCandidates = [
        resolve(effectiveRoot, "crates/target/release/supacloud-platformd"),
        resolve(effectiveRoot, "crates/target/debug/supacloud-platformd"),
    ];
    for (const candidate of multicallCandidates) {
        if (isNonJsExecutableCandidate(candidate, selfFilePath)) {
            return { binaryPath: candidate, viaMulticall: true };
        }
    }
    const pathMulti = findOnPath("supacloud-platformd", env, selfFilePath);
    if (pathMulti) {
        return { binaryPath: pathMulti, viaMulticall: true };
    }
    for (const candidate of [
        "/usr/local/bin/supacloud-platformd",
        "/opt/supacloud/current/core/bin/supacloud-platformd",
    ]) {
        if (isNonJsExecutableCandidate(candidate, selfFilePath)) {
            return { binaryPath: candidate, viaMulticall: true };
        }
    }
    return null;
}

export function tryRunNativeAdminCli(
    args: readonly string[],
    repoRoot?: string,
    env: NodeJS.ProcessEnv = process.env,
): number | null {
    if (!shouldPreferNativeAdminCli(env, args)) {
        return null;
    }
    const resolved = resolveNativeAdminBinary(repoRoot, env);
    if (!resolved) {
        return null;
    }
    const fullArgs = resolved.viaMulticall ? ["admin-cli", ...args] : [...args];
    const outcome = spawnSync(resolved.binaryPath, fullArgs, {
        stdio: "inherit",
        env: {
            ...env,
            SUPACLOUD_FROM_TS_ADMIN: "1",
        },
    });
    return outcome.status ?? 1;
}
