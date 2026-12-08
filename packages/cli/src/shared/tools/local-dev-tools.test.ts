import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildLocalDevArgs, mergeLocalDevEnvironment, registerLocalDevTools } from "./local-dev-tools";
import { executionMode } from "../execution-policy";

const tempDirs: string[] = [];

afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("unified local dev tool", () => {
    test("defaults to Lite dev with --studio and auto-detects supacloud.apphost.json", async () => {
        const root = await mkdtemp(join(tmpdir(), "supacloud-local-dev-"));
        tempDirs.push(root);
        await writeFile(join(root, "supacloud.apphost.json"), JSON.stringify({ services: [] }));

        const args = buildLocalDevArgs({}, root);
        expect(args).toEqual(["dev", "--project-dir", root, "--studio", "--apphost", join(root, "supacloud.apphost.json")]);

        const noApphost = buildLocalDevArgs({ apphost: false, studio: false, port: 54399 }, root);
        expect(noApphost).toEqual(["dev", "--project-dir", root, "--port", "54399"]);
    });

    test("executes locally without requiring Management API credentials", async () => {
        const root = await mkdtemp(join(tmpdir(), "supacloud-local-dev-exec-"));
        tempDirs.push(root);
        let captured: { command: string[]; workdir: string; inheritOutput: boolean } | undefined;
        let handler: ((args: unknown) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>) | undefined;

        registerLocalDevTools(
            {
                tool(_name, _desc, _schema, cb) {
                    handler = cb as NonNullable<typeof handler>;
                },
            },
            {
                cwd: root,
                executeLocalDev: async (command, workdir, inheritOutput) => {
                    captured = { command, workdir, inheritOutput };
                    return { exitCode: 0, stdout: '{"url":"http://127.0.0.1:54321"}\n', stderr: "" };
                },
            },
        );

        const res = await handler!({ format: "json", types_output: "src/database.types.ts" });
        expect(res.isError).toBe(false);
        expect(captured?.workdir).toBe(root);
        expect(captured?.inheritOutput).toBe(false);
        expect(captured?.command).toContain("dev");
        expect(captured?.command).toContain("--studio");
        expect(captured?.command).toContain("--types-output");
        expect(captured?.command).toContain(join(root, "src/database.types.ts"));
        expect(executionMode("dev", "dev", {})).toBe("local");
    });

    test("merges .env.local and .dev.vars cleanly with process env precedence and token filtering", async () => {
        const root = await mkdtemp(join(tmpdir(), "supacloud-local-dev-vars-"));
        tempDirs.push(root);
        await writeFile(join(root, ".env.local"), "FOO=from-env-local\nSHARED=env-local\n");
        await writeFile(join(root, ".dev.vars"), [
            "SHARED=dev-vars",
            "BAR=from-dev-vars",
            "SUPACLOUD_API_TOKEN=should-not-leak",
            "",
        ].join("\n"));

        let capturedEnv: NodeJS.ProcessEnv | undefined;
        let handler: ((args: unknown) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>) | undefined;
        registerLocalDevTools(
            {
                tool(_name, _desc, _schema, cb) {
                    handler = cb as NonNullable<typeof handler>;
                },
            },
            {
                cwd: root,
                environment: { PATH: process.env.PATH, BAR: "from-shell" },
                executeLocalDev: async (_command, _workdir, _inheritOutput, environment) => {
                    capturedEnv = environment;
                    return { exitCode: 0, stdout: "ok", stderr: "" };
                },
            },
        );

        const merged = mergeLocalDevEnvironment(root, { BAR: "from-shell" });
        expect(merged.loadedFiles).toEqual([join(root, ".env.local"), join(root, ".dev.vars")]);
        expect(merged.env).toMatchObject({
            FOO: "from-env-local",
            SHARED: "dev-vars",
            BAR: "from-shell",
        });
        expect(merged.env.SUPACLOUD_API_TOKEN).toBeUndefined();

        const res = await handler!({ format: "json" });
        expect(res.isError).toBe(false);
        expect(capturedEnv?.FOO).toBe("from-env-local");
        expect(capturedEnv?.SHARED).toBe("dev-vars");
        expect(capturedEnv?.BAR).toBe("from-shell");
        expect(capturedEnv?.SUPACLOUD_API_TOKEN).toBeUndefined();
    });
});
