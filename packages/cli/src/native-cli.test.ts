import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    isTsOwnedLocalProjectCliInvocation,
    prepareNativeCliInvocation,
    resolveNativeProjectCliBinary,
    shouldPreferNativeProjectCli,
} from "./native-cli";

describe("native-cli one-way Rust/TS boundary", () => {
    test("keeps local compiler, scaffolding, and libpg-query db commands in-process without TS->Rust->TS bounce", () => {
        expect(isTsOwnedLocalProjectCliInvocation(["app", "init", "--name", "demo"])).toBe(true);
        expect(isTsOwnedLocalProjectCliInvocation(["--ref", "demo", "app", "init"])).toBe(true);
        expect(isTsOwnedLocalProjectCliInvocation(["app", "generate", "--kind", "slice", "--name", "orders"])).toBe(true);
        expect(isTsOwnedLocalProjectCliInvocation(["-e", "staging", "app", "compile", "."])).toBe(true);
        expect(isTsOwnedLocalProjectCliInvocation(["app", "verify", "--changed"])).toBe(true);
        expect(isTsOwnedLocalProjectCliInvocation(["db", "check"])).toBe(true);
        expect(isTsOwnedLocalProjectCliInvocation(["db", "sql-impact"])).toBe(true);

        expect(
            shouldPreferNativeProjectCli(
                { SUPACLOUD_PREFER_NATIVE_CLI: "true" },
                ["app", "init"],
            ),
        ).toBe(false);
    });

    test("routes local MCP serve to TS while delegating remote MCP serve and config to Rust", () => {
        expect(isTsOwnedLocalProjectCliInvocation(["--profile", "staging", "mcp", "serve"])).toBe(true);
        expect(isTsOwnedLocalProjectCliInvocation(["mcp", "serve", "--remote"])).toBe(false);
        expect(isTsOwnedLocalProjectCliInvocation(["mcp", "config"])).toBe(false);
        expect(isTsOwnedLocalProjectCliInvocation(["login"])).toBe(true);
        expect(isTsOwnedLocalProjectCliInvocation(["login", "--token", "secret"])).toBe(false);
        expect(isTsOwnedLocalProjectCliInvocation(["login", "--token-stdin"])).toBe(false);
        expect(isTsOwnedLocalProjectCliInvocation(["login", "--device"])).toBe(false);
    });

    test("delegates remote control-plane commands to native Rust CLI unless re-entered from TS CLI", () => {
        expect(isTsOwnedLocalProjectCliInvocation(["app", "status", "--id", "orders-api"])).toBe(false);
        expect(isTsOwnedLocalProjectCliInvocation(["app", "deploy", "--id", "orders-api"])).toBe(false);
        expect(isTsOwnedLocalProjectCliInvocation(["project", "get"])).toBe(false);
        expect(isTsOwnedLocalProjectCliInvocation(["db", "plan", "--dir", "migrations"])).toBe(false);

        expect(
            shouldPreferNativeProjectCli(
                { SUPACLOUD_PREFER_NATIVE_CLI: "true" },
                ["app", "status", "--id", "orders-api"],
            ),
        ).toBe(true);

        expect(
            shouldPreferNativeProjectCli(
                { SUPACLOUD_PREFER_NATIVE_CLI: "true", SUPACLOUD_FROM_TS_CLI: "1" },
                ["app", "status", "--id", "orders-api"],
            ),
        ).toBe(false);
    });

    test("keeps application-configured `supacloud deploy` in TS while delegating pure frontend `supacloud deploy` to Rust", () => {
        const dir = mkdtempSync(join(tmpdir(), "supacloud-native-cli-"));
        try {
            writeFileSync(
                join(dir, "supacloud.json"),
                JSON.stringify({ schema: "supacloud.project-config.v1", frontend: { distDir: "dist" } }),
            );
            expect(isTsOwnedLocalProjectCliInvocation(["deploy"], dir)).toBe(false);

            writeFileSync(
                join(dir, "supacloud.json"),
                JSON.stringify({
                    schema: "supacloud.project-config.v1",
                    application: { id: "orders-api", target: "api" },
                }),
            );
            expect(isTsOwnedLocalProjectCliInvocation(["deploy"], dir)).toBe(true);
            expect(isTsOwnedLocalProjectCliInvocation(["deploy", "--target", "web"], dir)).toBe(false);

            writeFileSync(
                join(dir, "supacloud.json"),
                JSON.stringify({
                    schema: "supacloud.project-config.v1",
                    frontend: { distDir: "dist" },
                    backend: { functions: [{ slug: "api", entrypoint: "supabase/functions/api/index.ts" }] },
                }),
            );
            expect(isTsOwnedLocalProjectCliInvocation(["deploy"], dir)).toBe(true);
            expect(isTsOwnedLocalProjectCliInvocation(["deploy", "--plan-only"], dir)).toBe(true);
            expect(isTsOwnedLocalProjectCliInvocation(["deploy", "--assets-only"], dir)).toBe(false);

            rmSync(join(dir, "supacloud.json"));
            writeFileSync(
                join(dir, "supacloud.jsonc"),
                `{
  // "application": { "id": "ignored-comment" }
  "frontend": { "distDir": "dist" }
}
`,
            );
            expect(isTsOwnedLocalProjectCliInvocation(["deploy"], dir)).toBe(false);

            writeFileSync(
                join(dir, "supacloud.jsonc"),
                `{
  /* block comment mentioning "application" */
  "application": { "id": "orders-api", "target": "api", },
}
`,
            );
            expect(isTsOwnedLocalProjectCliInvocation(["deploy"], dir)).toBe(true);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    test("rejects JS/Bun shims when resolving native CLI binary", () => {
        const dir = mkdtempSync(join(tmpdir(), "supacloud-native-cli-bin-"));
        try {
            const bunShim = join(dir, "supacloud-cli");
            writeFileSync(bunShim, "#!/usr/bin/env bun\nconsole.log('shim');\n");
            chmodSync(bunShim, 0o755);

            expect(
                resolveNativeProjectCliBinary({
                    SUPACLOUD_CLI_NATIVE_BIN: bunShim,
                    PATH: "",
                }),
            ).toBeNull();
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    test("keeps `supacloud ship` actions in TypeScript graduation-tools", () => {
        expect(isTsOwnedLocalProjectCliInvocation(["ship", "status"])).toBe(true);
        expect(isTsOwnedLocalProjectCliInvocation(["--env", "staging", "ship", "status"])).toBe(true);
        expect(isTsOwnedLocalProjectCliInvocation(["ship", "preflight"])).toBe(true);
        expect(isTsOwnedLocalProjectCliInvocation(["ship", "deploy"])).toBe(true);
        expect(
            shouldPreferNativeProjectCli(
                { SUPACLOUD_PREFER_NATIVE_CLI: "true" },
                ["--env", "staging", "ship", "status"],
            ),
        ).toBe(false);
    });

    test("fails closed on missing --env-file and forwards XDG profile + proxy vars for native commands", () => {
        const root = mkdtempSync(join(tmpdir(), "supacloud-native-prep-"));
        try {
            const projectDir = join(root, "xigu-fa");
            const configDir = join(root, "xdg-supacloud");
            mkdirSync(projectDir, { recursive: true });
            writeFileSync(join(projectDir, "supacloud.json"), JSON.stringify({ frontend: { name: "fa-web" } }));

            // Missing --env-file (such as unexpanded f"{HOME}/...") must return null so TS fails closed
            expect(
                prepareNativeCliInvocation(
                    ["--env-file", 'f"{HOME}/.config/xigu-fa/fa.staging.env"', "app", "status", "--id", "fa"],
                    { SUPACLOUD_CONFIG_DIR: configDir },
                    projectDir,
                ),
            ).toBeNull();

            // External XDG profile rewrites --env staging -> --env-file <profile> and forwards proxy vars
            const xdgProfilesDir = join(configDir, "profiles", "xigu-fa");
            mkdirSync(xdgProfilesDir, { recursive: true });
            const stagingProfile = join(xdgProfilesDir, "staging.env");
            writeFileSync(
                stagingProfile,
                [
                    "SUPACLOUD_ENV=staging",
                    "SUPACLOUD_API_URL=https://studio.example.com",
                    "SUPACLOUD_API_TOKEN=token",
                    "SUPACLOUD_PROJECT_REF=stmiwixcxpdjuftnjxqu",
                    "SUPACLOUD_PROXY=http://127.0.0.1:18081",
                    "SUPACLOUD_NO_PROXY=127.0.0.1,localhost",
                ].join("\n") + "\n",
            );

            const prepared = prepareNativeCliInvocation(
                ["--env", "staging", "project", "get"],
                { SUPACLOUD_CONFIG_DIR: configDir },
                projectDir,
            );
            expect(prepared).not.toBeNull();
            expect(prepared!.args).toEqual(["--env-file", stagingProfile, "project", "get"]);
            expect(prepared!.env.HTTPS_PROXY).toBe("http://127.0.0.1:18081");
            expect(prepared!.env.HTTP_PROXY).toBe("http://127.0.0.1:18081");
            expect(prepared!.env.NO_PROXY).toBe("127.0.0.1,localhost");
            expect(prepared!.env.SUPACLOUD_FROM_TS_CLI).toBe("1");
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });
});
