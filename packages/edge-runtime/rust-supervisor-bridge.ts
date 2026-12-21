import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

export interface RustEdgeSupervisorLaunchOptions {
    readonly host?: string;
    readonly port?: number;
    readonly functionsDir?: string;
    readonly workerUpstreamUrl?: string;
    readonly repoRoot?: string;
}

export function resolveRustEdgeSupervisorBinary(
    repoRoot?: string,
): { readonly binaryPath: string; readonly prefixArgs: readonly string[] } | null {
    const explicit = process.env.SUPACLOUD_EDGE_SUPERVISOR_BIN?.trim();
    if (explicit && existsSync(explicit)) {
        return { binaryPath: explicit, prefixArgs: [] };
    }
    const root = repoRoot ?? resolve(import.meta.dir, "../..");
    const directCandidates = [
        resolve(root, "crates/target/release/supacloud-edge-supervisor"),
        resolve(root, "crates/target/debug/supacloud-edge-supervisor"),
        "/usr/local/bin/supacloud-edge-supervisor",
        "/opt/supacloud/current/core/bin/supacloud-edge-supervisor",
    ];
    for (const candidate of directCandidates) {
        if (existsSync(candidate)) {
            return { binaryPath: candidate, prefixArgs: [] };
        }
    }
    const platformdCandidates = [
        resolve(root, "crates/target/release/supacloud-platformd"),
        resolve(root, "crates/target/debug/supacloud-platformd"),
        "/usr/local/bin/supacloud-platformd",
        "/opt/supacloud/current/core/bin/supacloud-platformd",
    ];
    for (const candidate of platformdCandidates) {
        if (existsSync(candidate)) {
            return { binaryPath: candidate, prefixArgs: ["edge-supervisor"] };
        }
    }
    return null;
}

export function spawnRustEdgeSupervisor(
    options: RustEdgeSupervisorLaunchOptions = {},
): ChildProcess {
    const resolved = resolveRustEdgeSupervisorBinary(options.repoRoot);
    if (!resolved) {
        throw new Error(
            "supacloud-edge-supervisor Rust binary not found; build crates/edge-supervisor or crates/platformd",
        );
    }
    const cliArgs: string[] = [...resolved.prefixArgs];
    if (options.host) cliArgs.push("--host", options.host);
    if (options.port !== undefined) cliArgs.push("--port", String(options.port));
    if (options.functionsDir) cliArgs.push("--functions-dir", options.functionsDir);
    if (options.workerUpstreamUrl) cliArgs.push("--worker-upstream", options.workerUpstreamUrl);

    return spawn(resolved.binaryPath, cliArgs, {
        stdio: "inherit",
        env: process.env,
    });
}
