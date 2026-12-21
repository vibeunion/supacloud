import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface NativeAppCompilerBinary {
    readonly binaryPath: string;
    readonly prefixArgs: readonly string[];
}

export function resolveNativeAppCompilerBinary(): NativeAppCompilerBinary | null {
    const explicit = process.env.SUPACLOUD_APP_COMPILER_BIN?.trim();
    if (explicit && existsSync(explicit)) {
        return { binaryPath: explicit, prefixArgs: [] };
    }
    const here = dirname(fileURLToPath(import.meta.url));
    const repoRoot = resolve(here, "../../..");
    for (const candidate of [
        resolve(repoRoot, "crates/target/release/supacloud-compiler"),
        resolve(repoRoot, "crates/target/debug/supacloud-compiler"),
        resolve(repoRoot, "dist/supacloud-compiler"),
        "/usr/local/bin/supacloud-compiler",
        "/opt/supacloud/current/core/bin/supacloud-compiler",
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
            return { binaryPath: candidate, prefixArgs: ["app-compiler"] };
        }
    }
    return null;
}

export function runNativeAppCompilerSync(
    args: readonly string[],
): { readonly status: number; readonly stdout: string; readonly stderr: string } | null {
    const resolved = resolveNativeAppCompilerBinary();
    if (!resolved) return null;
    const out = spawnSync(resolved.binaryPath, [...resolved.prefixArgs, ...args], {
        encoding: "utf8",
    });
    return {
        status: out.status ?? 1,
        stdout: out.stdout ?? "",
        stderr: out.stderr ?? "",
    };
}

export function spawnNativeCompilerLsp(): ChildProcess | null {
    const resolved = resolveNativeAppCompilerBinary();
    if (!resolved) return null;
    return spawn(resolved.binaryPath, [...resolved.prefixArgs, "lsp"], {
        stdio: "inherit",
    });
}
