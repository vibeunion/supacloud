/// <reference path="../types/jsonl.d.ts" />

import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import embeddedTrustedRootJsonl from "./sigstore-public-good-trusted-root.jsonl" with { type: "text" };

export const SUPACLOUD_UPGRADE_LOCK_PATH = "/run/lock/supacloud-upgrade.lock";
export const SIGSTORE_PUBLIC_GOOD_TRUSTED_ROOT_FILENAME = "trusted_root.jsonl";
export const SIGSTORE_PUBLIC_GOOD_TRUSTED_ROOT_TUF_TARGET_SHA256 =
    "6494e21ea73fa7ee769f85f57d5a3e6a08725eae1e38c755fc3517c9e6bc0b66";
export const SIGSTORE_PUBLIC_GOOD_TRUSTED_ROOT_SHA256 =
    "3c2cc7f357dc064ec527fdcd78da6e9245c21a381e1abaa0f2b62b186bcac1a1";
export const SIGSTORE_PUBLIC_GOOD_TRUSTED_ROOT_SIZE = 5_748;

function sha256(text: string): string {
    return createHash("sha256").update(text).digest("hex");
}

function validateEmbeddedTrustedRoot(jsonl: string): string {
    if (
        Buffer.byteLength(jsonl) !== SIGSTORE_PUBLIC_GOOD_TRUSTED_ROOT_SIZE
        || sha256(jsonl) !== SIGSTORE_PUBLIC_GOOD_TRUSTED_ROOT_SHA256
    ) {
        throw new Error("Embedded Sigstore Public Good trusted root does not match its pinned digest");
    }
    if (!jsonl.endsWith("\n") || jsonl.slice(0, -1).includes("\n")) {
        throw new Error("Embedded Sigstore Public Good trusted root must be compact JSONL");
    }
    return jsonl;
}

export const SIGSTORE_PUBLIC_GOOD_TRUSTED_ROOT_JSONL: string =
    validateEmbeddedTrustedRoot(embeddedTrustedRootJsonl);

function resolvePlatformdBin(): string | null {
    const fromEnv = process.env["SUPACLOUD_PLATFORMD_BIN"];
    if (fromEnv && existsSync(fromEnv)) return fromEnv;
    const moduleDir = path.dirname(fileURLToPath(import.meta.url));
    const repoRoot = path.resolve(moduleDir, "../../../../..");
    for (const candidate of [
        "/usr/local/bin/supacloud-platformd",
        path.join(repoRoot, "crates/target/release/supacloud-platformd"),
        path.join(repoRoot, "crates/target/debug/supacloud-platformd"),
    ]) {
        if (existsSync(candidate)) return candidate;
    }
    return null;
}

export function buildUpgradeLockScript(lockPath: string): string {
    const bin = resolvePlatformdBin();
    if (bin) {
        const res = spawnSync(bin, ["upgrade-lock", "render-script", lockPath], { encoding: "utf8" });
        if (res.status === 0 && res.stdout.trim().length > 0) {
            return res.stdout.trimEnd();
        }
    }
    const quoted = `'${lockPath.split("'").join("'\\''")}'`;
    return [
        `UPGRADE_LOCK=${quoted}`,
        "test ! -L \"$UPGRADE_LOCK\" || { echo 'SupaCloud upgrade lock must not be a symlink' >&2; exit 1; }",
        "if [ ! -e \"$UPGRADE_LOCK\" ]; then (umask 077; : >> \"$UPGRADE_LOCK\"); fi",
        "test -f \"$UPGRADE_LOCK\" && test ! -L \"$UPGRADE_LOCK\" || { echo 'SupaCloud upgrade lock must be a regular file' >&2; exit 1; }",
        "test \"$(stat -c '%u:%g' \"$UPGRADE_LOCK\")\" = \"$(id -u):$(id -g)\" || { echo 'SupaCloud upgrade lock has an unexpected owner' >&2; exit 1; }",
        "LOCK_MODE=$(stat -c '%a' \"$UPGRADE_LOCK\")",
        "case \"$LOCK_MODE\" in [0-7]|[0-7][0-7]|[0-7][0-7][0-7]) ;; *) echo 'SupaCloud upgrade lock has special permission bits' >&2; exit 1 ;; esac",
        "(( (8#$LOCK_MODE & 0022) == 0 )) || { echo 'SupaCloud upgrade lock is group/other writable' >&2; exit 1; }",
        "exec 9<>\"$UPGRADE_LOCK\"",
        "flock -E 75 -n 9 || { echo 'Another SupaCloud upgrade is already running' >&2; exit 75; }",
        "export SUPACLOUD_UPGRADE_LOCK_FD=9",
    ].join("\n");
}

export type SigstoreVerificationDirectory = {
    directory: string;
    trustedRootPath: string;
};

export function createSigstoreVerificationDirectory(): SigstoreVerificationDirectory {
    const directory = mkdtempSync(path.join(tmpdir(), "supacloud-sigstore-"));
    try {
        chmodSync(directory, 0o700);
        const trustedRootPath = path.join(directory, SIGSTORE_PUBLIC_GOOD_TRUSTED_ROOT_FILENAME);
        writeFileSync(trustedRootPath, SIGSTORE_PUBLIC_GOOD_TRUSTED_ROOT_JSONL, {
            flag: "wx",
            mode: 0o600,
        });
        chmodSync(trustedRootPath, 0o600);
        return { directory, trustedRootPath };
    } catch (operationError: unknown) {
        try {
            rmSync(directory, { recursive: true });
        } catch (cleanupError: unknown) {
            throw new AggregateError(
                [operationError, cleanupError],
                "Sigstore trusted root creation failed and temporary directory cleanup did not complete",
            );
        }
        throw operationError;
    }
}

export async function withSigstoreVerificationDirectory<T>(
    operation: (resources: SigstoreVerificationDirectory) => Promise<T>,
): Promise<T> {
    const resources = createSigstoreVerificationDirectory();
    let resultValue: { ok: true; value: T } | { ok: false; error: unknown };
    try {
        resultValue = { ok: true, value: await operation(resources) };
    } catch (error: unknown) {
        resultValue = { ok: false, error };
    }
    try {
        rmSync(resources.directory, { recursive: true });
    } catch (cleanupError: unknown) {
        if (!resultValue.ok) {
            throw new AggregateError(
                [resultValue.error, cleanupError],
                "Sigstore verification failed and temporary trusted root cleanup did not complete",
            );
        }
        throw new AggregateError(
            [cleanupError],
            "Temporary Sigstore trusted root cleanup did not complete",
        );
    }
    if (!resultValue.ok) {
        throw resultValue.error;
    }
    return resultValue.value;
}
