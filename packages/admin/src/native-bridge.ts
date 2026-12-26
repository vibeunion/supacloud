import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface NativeAdminBinaryResolution {
    readonly binaryPath: string;
    readonly viaMulticall: boolean;
}

export function shouldPreferNativeAdminCli(env: NodeJS.ProcessEnv = process.env): boolean {
    if (env.SUPACLOUD_FORCE_LEGACY === "true") return false;
    const pref = env.SUPACLOUD_PREFER_NATIVE_ADMIN;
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

export function resolveNativeAdminBinary(
    repoRoot?: string,
    env: NodeJS.ProcessEnv = process.env,
): NativeAdminBinaryResolution | null {
    const explicit = env.SUPACLOUD_ADMIN_NATIVE_BIN?.trim();
    if (explicit && existsSync(explicit)) {
        return { binaryPath: explicit, viaMulticall: false };
    }
    const here = dirname(fileURLToPath(import.meta.url));
    const packageBin = resolve(here, "../bin/supacloud-admin");
    if (existsSync(packageBin)) {
        return { binaryPath: packageBin, viaMulticall: false };
    }
    const effectiveRoot = repoRoot ?? resolve(here, "../../..");
    const dedicatedCandidates = [
        resolve(effectiveRoot, "crates/target/release/supacloud-admin"),
        resolve(effectiveRoot, "crates/target/debug/supacloud-admin"),
        resolve(effectiveRoot, "dist/supacloud-admin"),
    ];
    for (const candidate of dedicatedCandidates) {
        if (existsSync(candidate)) {
            return { binaryPath: candidate, viaMulticall: false };
        }
    }
    const pathDedicated = findOnPath("supacloud-admin", env);
    if (pathDedicated) {
        return { binaryPath: pathDedicated, viaMulticall: false };
    }
    for (const candidate of [
        "/usr/local/bin/supacloud-admin",
        "/opt/supacloud/current/core/bin/supacloud-admin",
    ]) {
        if (existsSync(candidate)) {
            return { binaryPath: candidate, viaMulticall: false };
        }
    }
    const multicallCandidates = [
        resolve(effectiveRoot, "crates/target/release/supacloud-platformd"),
        resolve(effectiveRoot, "crates/target/debug/supacloud-platformd"),
    ];
    for (const candidate of multicallCandidates) {
        if (existsSync(candidate)) {
            return { binaryPath: candidate, viaMulticall: true };
        }
    }
    const pathMulti = findOnPath("supacloud-platformd", env);
    if (pathMulti) {
        return { binaryPath: pathMulti, viaMulticall: true };
    }
    for (const candidate of [
        "/usr/local/bin/supacloud-platformd",
        "/opt/supacloud/current/core/bin/supacloud-platformd",
    ]) {
        if (existsSync(candidate)) {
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
    if (!shouldPreferNativeAdminCli(env)) {
        return null;
    }
    const resolved = resolveNativeAdminBinary(repoRoot, env);
    if (!resolved) {
        return null;
    }
    const fullArgs = resolved.viaMulticall ? ["admin-cli", ...args] : [...args];
    const outcome = spawnSync(resolved.binaryPath, fullArgs, { stdio: "inherit", env });
    return outcome.status ?? 1;
}
