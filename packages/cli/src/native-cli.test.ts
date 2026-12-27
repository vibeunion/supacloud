import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    isTsOwnedLocalProjectCliInvocation,
    shouldPreferNativeProjectCli,
} from "./native-cli";

describe("native-cli one-way Rust/TS boundary", () => {
    test("keeps local compiler, scaffolding, and libpg-query db commands in-process without TS->Rust->TS bounce", () => {
        expect(isTsOwnedLocalProjectCliInvocation(["app", "init", "--name", "demo"])).toBe(true);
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
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});
