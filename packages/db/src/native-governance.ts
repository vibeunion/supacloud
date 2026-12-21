import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface NativeDbGovernanceBinary {
    readonly binaryPath: string;
    readonly prefixArgs: readonly string[];
}

export function resolveNativeDbGovernanceBinary(
    tool: "sql-impact" | "db-governance",
): NativeDbGovernanceBinary | null {
    const explicit = process.env.SUPACLOUD_DB_GOVERNANCE_BIN?.trim();
    if (explicit && existsSync(explicit)) {
        return { binaryPath: explicit, prefixArgs: [tool === "sql-impact" ? "sql-impact" : "db"] };
    }
    const here = dirname(fileURLToPath(import.meta.url));
    const repoRoot = resolve(here, "../../..");
    const standaloneName = tool === "sql-impact" ? "supacloud-sql-impact" : "supacloud-db";
    for (const candidate of [
        resolve(repoRoot, `dist/${standaloneName}`),
        `/usr/local/bin/${standaloneName}`,
        `/opt/supacloud/current/core/bin/${standaloneName}`,
    ]) {
        if (existsSync(candidate)) {
            return { binaryPath: candidate, prefixArgs: [] };
        }
    }
    for (const candidate of [
        resolve(repoRoot, "crates/target/release/supacloud-db-governance"),
        resolve(repoRoot, "crates/target/debug/supacloud-db-governance"),
    ]) {
        if (existsSync(candidate)) {
            return {
                binaryPath: candidate,
                prefixArgs: [tool === "sql-impact" ? "sql-impact" : "db"],
            };
        }
    }
    for (const candidate of [
        resolve(repoRoot, "crates/target/release/supacloud-platformd"),
        resolve(repoRoot, "crates/target/debug/supacloud-platformd"),
        "/usr/local/bin/supacloud-platformd",
    ]) {
        if (existsSync(candidate)) {
            return { binaryPath: candidate, prefixArgs: [tool] };
        }
    }
    return null;
}

export function runNativeDbGovernance(
    tool: "sql-impact" | "db-governance",
    args: readonly string[],
): { readonly status: number; readonly stdout: string; readonly stderr: string } | null {
    const resolved = resolveNativeDbGovernanceBinary(tool);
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
