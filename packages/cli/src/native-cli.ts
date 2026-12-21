import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function resolveNativeProjectCliBinary(): {
    readonly binaryPath: string;
    readonly prefixArgs: readonly string[];
} | null {
    const explicit = process.env.SUPACLOUD_CLI_NATIVE_BIN?.trim();
    if (explicit && existsSync(explicit)) {
        return { binaryPath: explicit, prefixArgs: [] };
    }
    const here = dirname(fileURLToPath(import.meta.url));
    const repoRoot = resolve(here, "../../..");
    for (const candidate of [
        resolve(repoRoot, "crates/target/release/supacloud-cli"),
        resolve(repoRoot, "crates/target/debug/supacloud-cli"),
        resolve(repoRoot, "dist/supacloud-cli"),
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
        "/usr/local/bin/supacloud-platformd",
    ]) {
        if (existsSync(candidate)) {
            return { binaryPath: candidate, prefixArgs: ["project-cli"] };
        }
    }
    return null;
}

export function tryRunNativeProjectCli(args: readonly string[]): number | null {
    if (process.env.SUPACLOUD_PREFER_NATIVE_CLI === "false" || process.env.SUPACLOUD_FORCE_LEGACY === "true") {
        return null;
    }
    const resolved = resolveNativeProjectCliBinary();
    if (!resolved) return null;
    const outcome = spawnSync(resolved.binaryPath, [...resolved.prefixArgs, ...args], {
        stdio: "inherit",
    });
    return outcome.status ?? 1;
}
