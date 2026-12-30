import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    isTsOwnedLocalProjectCliInvocation,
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
});
