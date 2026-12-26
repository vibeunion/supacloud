import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function shouldPreferNativeProjectCli(env: NodeJS.ProcessEnv = process.env): boolean {
    if (env.SUPACLOUD_FORCE_LEGACY === "true") return false;
    const pref = env.SUPACLOUD_PREFER_NATIVE_CLI;
    if (pref === "false" || pref === "0") return false;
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
): number | null {
    if (!shouldPreferNativeProjectCli(env)) {
        return null;
    }
    const resolved = resolveNativeProjectCliBinary(env);
    if (!resolved) return null;
    const outcome = spawnSync(resolved.binaryPath, [...resolved.prefixArgs, ...args], {
        stdio: "inherit",
        env,
    });
    return outcome.status ?? 1;
}
