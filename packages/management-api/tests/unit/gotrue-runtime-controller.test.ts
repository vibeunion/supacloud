import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GotrueRuntimeController } from "../../src/services/tenant-runtime.service";

function writeExecutable(path: string, source: string): void {
    writeFileSync(path, source);
    chmodSync(path, 0o755);
}

const originalPath = process.env.PATH;
let root: string;
let logFile: string;
let stateFile: string;
let maskFile: string;
let startFailureFile: string;
const servers: Array<ReturnType<typeof Bun.serve>> = [];

async function serveHealth(status: number): Promise<number> {
    const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: () => new Response(status === 200 ? "ok" : "unavailable", { status }),
    });
    servers.push(server);
    return server.port!;
}

beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "gotrue-runtime-controller-"));
    const bin = join(root, "bin");
    mkdirSync(bin);
    logFile = join(root, "systemctl.log");
    stateFile = join(root, "unit-active");
    maskFile = join(root, "unit-masked");
    startFailureFile = join(root, "start-fails");
    writeFileSync(logFile, "");
    writeExecutable(join(bin, "systemctl"), `#!/usr/bin/env bash
set -u
printf '%s\\n' "$*" >> "$FAKE_SYSTEMCTL_LOG"
action="$1"
shift
case "$action" in
    is-active)
        [[ -f "$FAKE_SYSTEMCTL_STATE" ]] && exit 0
        exit 3
        ;;
    is-failed)
        exit 1
        ;;
    enable)
        if [[ -f "$FAKE_SYSTEMCTL_MASK" ]]; then
            echo "Failed to enable unit: Unit $1 is masked." >&2
            exit 1
        fi
        exit 0
        ;;
    start|restart)
        if [[ -f "$FAKE_SYSTEMCTL_MASK" ]]; then
            echo "Failed to start $1: Unit $1 is masked." >&2
            exit 1
        fi
        if [[ -f "$FAKE_SYSTEMCTL_START_FAILURE" ]]; then
            echo "Failed to start $1: Process exited before boot" >&2
            exit 1
        fi
        : > "$FAKE_SYSTEMCTL_STATE"
        exit 0
        ;;
    stop)
        rm -f "$FAKE_SYSTEMCTL_STATE"
        exit 0
        ;;
esac
exit 0
`);
    process.env.PATH = `${bin}${originalPath ? `:${originalPath}` : ""}`;
    process.env.FAKE_SYSTEMCTL_LOG = logFile;
    process.env.FAKE_SYSTEMCTL_STATE = stateFile;
    process.env.FAKE_SYSTEMCTL_MASK = maskFile;
    process.env.FAKE_SYSTEMCTL_START_FAILURE = startFailureFile;
});

afterEach(() => {
    for (const server of servers.splice(0)) server.stop(true);
    process.env.PATH = originalPath;
    for (const name of [
        "FAKE_SYSTEMCTL_LOG",
        "FAKE_SYSTEMCTL_STATE",
        "FAKE_SYSTEMCTL_MASK",
        "FAKE_SYSTEMCTL_START_FAILURE",
    ]) {
        delete process.env[name];
    }
    rmSync(root, { recursive: true, force: true });
});

function calls(): string[] {
    return readFileSync(logFile, "utf8").split("\n").filter(Boolean);
}

describe("GoTrue runtime controller", () => {
    test("rejects a masked unit instead of reporting a successful start", async () => {
        const port = await serveHealth(200);
        writeFileSync(maskFile, "");
        const controller = new GotrueRuntimeController();

        await expect(controller.startOrRepair("tenant", port, "repair")).rejects.toThrow(/masked/);

        expect(calls()).toContain("enable supacloud-gotrue@tenant");
        expect(calls()).not.toContain("start supacloud-gotrue@tenant");
    });

    test("surfaces a failed systemctl start", async () => {
        const port = await serveHealth(200);
        writeFileSync(startFailureFile, "");
        const controller = new GotrueRuntimeController();

        await expect(controller.startOrRepair("tenant", port, "repair")).rejects.toThrow(
            /Failed to start supacloud-gotrue@tenant: Process exited before boot/,
        );
    });

    test("rejects when the unit is active but never becomes healthy", async () => {
        const port = await serveHealth(500);
        const controller = new GotrueRuntimeController();

        await expect(controller.startOrRepair("tenant", port, "repair", 2, 1)).rejects.toThrow(
            /GoTrue supacloud-gotrue@tenant is error after start: GoTrue health check failed with HTTP 500/,
        );
        expect(calls()).toContain("start supacloud-gotrue@tenant");
    });

    test("resolves only after the unit reports healthy", async () => {
        const port = await serveHealth(200);
        const controller = new GotrueRuntimeController();

        const status = await controller.startOrRepair("tenant", port, "repair", 2, 1);

        expect(status).toMatchObject({
            component: "gotrue",
            actual: "running",
            health: "healthy",
            unit: "supacloud-gotrue@tenant",
            port,
        });
        expect(calls()).toEqual([
            "is-active supacloud-gotrue@tenant",
            "is-failed supacloud-gotrue@tenant",
            "enable supacloud-gotrue@tenant",
            "start supacloud-gotrue@tenant",
            "is-active supacloud-gotrue@tenant",
        ]);
    });
});
