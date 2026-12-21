import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

export interface NativeAdminBinaryResolution {
    readonly binaryPath: string;
    readonly viaMulticall: boolean;
}

export function resolveNativeAdminBinary(repoRoot?: string): NativeAdminBinaryResolution | null {
    const explicit = process.env.SUPACLOUD_ADMIN_NATIVE_BIN?.trim();
    if (explicit && existsSync(explicit)) {
        return { binaryPath: explicit, viaMulticall: false };
    }
    const dedicatedCandidates = [
        ...(repoRoot
            ? [
                resolve(repoRoot, "crates/target/release/supacloud-admin"),
                resolve(repoRoot, "crates/target/debug/supacloud-admin"),
                resolve(repoRoot, "dist/supacloud-admin"),
            ]
            : []),
        "/usr/local/bin/supacloud-admin",
        "/opt/supacloud/current/core/bin/supacloud-admin",
    ];
    for (const candidate of dedicatedCandidates) {
        if (existsSync(candidate)) {
            return { binaryPath: candidate, viaMulticall: false };
        }
    }
    const multicallCandidates = [
        ...(repoRoot
            ? [
                resolve(repoRoot, "crates/target/release/supacloud-platformd"),
                resolve(repoRoot, "crates/target/debug/supacloud-platformd"),
            ]
            : []),
        "/usr/local/bin/supacloud-platformd",
        "/opt/supacloud/current/core/bin/supacloud-platformd",
    ];
    for (const candidate of multicallCandidates) {
        if (existsSync(candidate)) {
            return { binaryPath: candidate, viaMulticall: true };
        }
    }
    return null;
}

export function tryRunNativeAdminCli(args: readonly string[], repoRoot?: string): number | null {
    if (process.env.SUPACLOUD_PREFER_NATIVE_ADMIN === "false" || process.env.SUPACLOUD_FORCE_LEGACY === "true") {
        return null;
    }
    const resolved = resolveNativeAdminBinary(repoRoot);
    if (!resolved) {
        return null;
    }
    const fullArgs = resolved.viaMulticall ? ["admin-cli", ...args] : [...args];
    const outcome = spawnSync(resolved.binaryPath, fullArgs, { stdio: "inherit" });
    return outcome.status ?? 1;
}
