import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolServer } from "@supacloud/cli/tool-runtime";
import { resolveSupaCloudContext } from "../context";
import { registerAdminHostTools } from "./admin-host-tools";

const dirs: string[] = [];

afterEach(async () => {
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function setupConfigDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "supacloud-admin-host-"));
    dirs.push(dir);
    return dir;
}

function captureHostTools(env: NodeJS.ProcessEnv) {
    const tools = new Map<string, (args: Record<string, unknown>) => Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }>>();
    const server: ToolServer = {
        tool(name, _description, _schema, callback) {
            tools.set(name, callback as (args: Record<string, unknown>) => Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }>);
        },
    };
    registerAdminHostTools(server, { env });
    return tools;
}

describe("admin host tools", () => {
    test("add, list, use, and remove SSH hosts with 0600 store and context auto-resolution", async () => {
        const configDir = await setupConfigDir();
        const env: NodeJS.ProcessEnv = { SUPACLOUD_CONFIG_DIR: configDir };
        const tools = captureHostTools(env);
        const host = tools.get("host")!;

        await expect(host({
            action: "add",
            name: "prod",
            host: "10.0.0.10",
            fingerprint: "not-sha256",
        })).rejects.toThrow("SHA256:");

        const addedProd = await host({
            action: "add",
            name: "prod",
            host: "10.0.0.10",
            user: "ubuntu",
            port: 2222,
            fingerprint: "SHA256:abcdefghijklmnopqrstuvwxyz0123456789",
            environment: "production",
            format: "json",
        });
        expect(addedProd.isError).not.toBe(true);
        const addedData = JSON.parse(addedProd.content[0].text) as { file: string };
        expect(await stat(addedData.file).then((s) => s.mode & 0o777)).toBe(0o600);

        const resolved = resolveSupaCloudContext(env, configDir);
        expect(resolved).toMatchObject({
            host: "10.0.0.10",
            sshUser: "ubuntu",
            sshPort: 2222,
            sshHostFingerprint: "SHA256:abcdefghijklmnopqrstuvwxyz0123456789",
            source: "auth_store",
        });

        await host({
            action: "add",
            name: "staging",
            host: "10.0.0.20",
            fingerprint: "SHA256:0123456789abcdefghijklmnopqrstuvwxyz",
        });
        await host({ action: "use", name: "staging", format: "json" });
        const listRes = await host({ action: "list", format: "json" });
        const listData = JSON.parse(listRes.content[0].text) as { defaultHost: string; hosts: Array<{ name: string }> };
        expect(listData.defaultHost).toBe("staging");
        expect(listData.hosts).toHaveLength(2);

        const removed = await host({ action: "remove", name: "staging", format: "json" });
        expect(JSON.parse(removed.content[0].text)).toMatchObject({ ok: true, removed: true });
    });
});
