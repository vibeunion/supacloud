import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { DataPlaneConfig } from "./dataplane.js";

export function resolveRustLiteDataplaneBinary(): {
    readonly binaryPath: string;
    readonly prefixArgs: readonly string[];
} | null {
    const explicit = process.env.SUPACLOUD_LITE_DATAPLANE_BIN?.trim();
    if (explicit && existsSync(explicit)) {
        return { binaryPath: explicit, prefixArgs: [] };
    }
    const here = dirname(fileURLToPath(import.meta.url));
    const repoRoot = resolve(here, "../../..");
    for (const candidate of [
        resolve(repoRoot, "dist/supacloud-dataplane"),
        "/usr/local/bin/supacloud-dataplane",
        "/opt/supacloud/current/core/bin/supacloud-dataplane",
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
            return { binaryPath: candidate, prefixArgs: ["lite-dataplane"] };
        }
    }
    return null;
}

export function spawnRustLiteDataplane(config: DataPlaneConfig): ChildProcess {
    const resolved = resolveRustLiteDataplaneBinary();
    if (!resolved) {
        throw new Error(
            "Rust supacloud-dataplane binary not found; build crates/platformd first",
        );
    }
    return spawn(resolved.binaryPath, [...resolved.prefixArgs], {
        stdio: "inherit",
        env: {
            ...process.env,
            DATA_PLANE_DATABASE_URL: config.databaseUrl,
            DATA_PLANE_JWT_SECRET: config.jwtSecret,
            DATA_PLANE_HOST: config.host,
            DATA_PLANE_PORT: String(config.port),
            DATA_PLANE_SCHEMAS: config.exposedSchemas.join(","),
            ...(config.maxRows === undefined ? {} : { DATA_PLANE_MAX_ROWS: String(config.maxRows) }),
            DATA_PLANE_PROJECT_REF: config.projectRef,
        },
    });
}
