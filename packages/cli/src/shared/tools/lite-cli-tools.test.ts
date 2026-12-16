import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import {
    buildLiteArgs,
    registerLiteCliTools,
    resolveLiteCommand,
} from "./lite-cli-tools";

describe("SupaCloud Lite CLI adapter", () => {
    test("maps Lite commands without creating a Postgres DSN", () => {
        expect(buildLiteArgs({
            action: "migrate",
            project_dir: "/workspace/project",
            engine: "pglite",
        })).toEqual(["migrate", "--project-dir", "/workspace/project", "--engine", "pglite"]);

        expect(buildLiteArgs({
            action: "db_pull",
            project_dir: "/workspace/project",
            file: "remote_schema",
        })).toEqual(["db", "pull", "remote_schema", "--project-dir", "/workspace/project"]);
        expect(buildLiteArgs({ action: "db_pull", baseline: true })).toEqual(["db", "pull", "--baseline"]);
        expect(() => buildLiteArgs({ action: "db_diff", baseline: true })).toThrow("baseline requires");
        expect(buildLiteArgs({
            action: "doctor",
            project_dir: "/workspace/project",
            format: "json",
            production: true,
            runtime_mode: "strict",
            postgres_dir: "/usr/lib/postgresql/18",
            identity_module: "/workspace/project/lite.identity.ts",
            external_auth_proxy_issuer: "https://auth.example.com/auth/v1",
            external_auth_proxy_redirect_origin: "https://app.example.com",
        })).toEqual([
            "doctor",
            "--project-dir", "/workspace/project",
            "--json",
            "--production",
            "--runtime-mode", "strict",
            "--postgres-dir", "/usr/lib/postgresql/18",
            "--identity-module", "/workspace/project/lite.identity.ts",
            "--external-auth-proxy-issuer", "https://auth.example.com/auth/v1",
            "--external-auth-proxy-redirect-origin", "https://app.example.com",
        ]);
        expect(() => buildLiteArgs({ action: "start", production: true })).toThrow("production requires doctor");
        expect(buildLiteArgs({
            action: "db_check",
            module_file: "supabase/db/modules.ts",
        })).toEqual(["db", "check", "--module-file", "supabase/db/modules.ts"]);
        expect(() => buildLiteArgs({ action: "status", module_file: "supabase/db/modules.ts" })).toThrow("module_file requires");
        expect(buildLiteArgs({
            action: "handoff",
            project_dir: "/workspace/project",
        })).toEqual(["handoff", "--project-dir", "/workspace/project", "--json"]);
        expect(buildLiteArgs({
            action: "complete",
            module_file: "supabase/db/modules.ts",
            format: "json",
        })).toEqual(["complete", "--json", "--module-file", "supabase/db/modules.ts"]);
        expect(() => buildLiteArgs({ action: "keys", service_role: true } as never)).toThrow("service_role");

        expect(buildLiteArgs({
            action: "snapshot_restore",
            project_dir: "/workspace/project",
            snapshot_file: "/tmp/backup.tar.gz",
            force: true,
        })).toEqual([
            "snapshot", "restore", "/tmp/backup.tar.gz",
            "--project-dir", "/workspace/project", "--force",
        ]);
    });

    test("forwards the inbound S3 endpoint flags", () => {
        expect(buildLiteArgs({
            action: "start",
            s3_endpoint: true,
            s3_endpoint_access_key_id: "lite-access",
            s3_endpoint_region: "ap-east-1",
            s3_endpoint_buckets: "example-task-inputs,example-artifacts",
        })).toEqual([
            "start",
            "--s3-endpoint",
            "--s3-endpoint-access-key-id", "lite-access",
            "--s3-endpoint-region", "ap-east-1",
            "--s3-endpoint-buckets", "example-task-inputs,example-artifacts",
        ]);
        expect(buildLiteArgs({ action: "doctor", format: "json" })).not.toContain("--s3-endpoint");
    });

    test("resolves explicit binaries and rejects unsafe paths", () => {
        expect(resolveLiteCommand("/workspace/project", {
            SUPACLOUD_LITE_CLI_BIN: "/opt/bin/supacloud-lite",
        })).toEqual(["/opt/bin/supacloud-lite"]);
        expect(() => resolveLiteCommand("/workspace/project", {
            SUPACLOUD_LITE_CLI_BIN: "bad\0path",
        })).toThrow("Invalid SUPACLOUD_LITE_CLI_BIN");
    });

    test("keeps Lite actions local and never calls the Management callback", async () => {
        let registered: ((args: any) => Promise<any>) | undefined;
        let request: any;
        registerLiteCliTools({
            tool(_name, _description, _schema, callback) {
                registered = callback;
            },
        }, {
            executeLiteCli: async (value) => {
                request = value;
                return { exitCode: 0, stdout: "ready\n", stderr: "" };
            },
        });

        const result = await registered!({ action: "doctor", project_dir: resolve(".") });

        expect(request).toEqual({ action: "doctor", project_dir: resolve(".") });
        expect(result.isError).toBe(false);
        expect(result.content[0].text).toContain("SupaCloud Lite doctor completed");
    });

    test("handoff returns the JSON payload and refuses a service_role key", async () => {
        let registered: ((args: Record<string, unknown>) => Promise<{ isError: boolean; content: Array<{ text: string }> }>) | undefined;
        registerLiteCliTools({
            tool(_name, _description, _schema, callback) {
                registered = callback as NonNullable<typeof registered>;
            },
        }, {
            executeLiteCli: async () => ({
                exitCode: 0,
                stdout: `${JSON.stringify({
                    url: "http://127.0.0.1:54321",
                    anon_key: "anon-key",
                    next: ["supacloud-lite complete --project-dir /workspace/project"],
                })}\n`,
                stderr: "",
            }),
        });
        const result = await registered!({ action: "handoff", project_dir: "/workspace/project" });
        expect(result.isError).toBe(false);
        expect(Object.keys(JSON.parse(result.content[0]!.text)).sort()).toEqual(["anon_key", "next", "url"]);
        await expect(registered!({ action: "keys", service_role: true })).rejects.toThrow("service_role");
    });

    test("forwards dev, --studio, --apphost, --types-output, auth_dev_tokens, and auth_create_user flags", () => {
        expect(buildLiteArgs({
            action: "dev",
            project_dir: "/workspace/project",
            studio: true,
            apphost: true,
            apphost_file: "supacloud.apphost.json",
            types_output: "src/database.types.ts",
        })).toEqual([
            "dev",
            "--project-dir", "/workspace/project",
            "--studio",
            "--apphost", "supacloud.apphost.json",
            "--types-output", "src/database.types.ts",
        ]);

        expect(buildLiteArgs({
            action: "auth_dev_tokens",
            project_dir: "/workspace/project",
            users: "userA,userB,admin",
            format: "json",
        })).toEqual([
            "auth", "dev-tokens",
            "--project-dir", "/workspace/project",
            "--json",
            "--users", "userA,userB,admin",
        ]);

        expect(buildLiteArgs({
            action: "auth_create_user",
            project_dir: "/workspace/project",
            email: "dev@example.com",
            password_stdin: true,
            email_confirm: true,
        })).toEqual([
            "auth", "create-user",
            "--project-dir", "/workspace/project",
            "--email", "dev@example.com",
            "--password-stdin",
            "--email-confirm",
        ]);
    });
});
