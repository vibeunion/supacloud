import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    isTsOwnedAdminCliInvocation,
    resolveNativeAdminBinary,
    shouldPreferNativeAdminCli,
} from "./native-bridge";

describe("admin native-bridge boundary", () => {
    test("keeps interactive login, project bootstrap/env_file create, and TS-only ssh actions in TS", () => {
        expect(isTsOwnedAdminCliInvocation(["login"])).toBe(true);
        expect(isTsOwnedAdminCliInvocation(["login", "--token", "secret"])).toBe(false);
        expect(isTsOwnedAdminCliInvocation(["login", "--token-stdin"])).toBe(false);
        expect(isTsOwnedAdminCliInvocation(["login", "--device"])).toBe(false);

        expect(isTsOwnedAdminCliInvocation(["project", "bootstrap"])).toBe(true);
        expect(isTsOwnedAdminCliInvocation(["project", "create", "--env_file", ".env"])).toBe(true);
        expect(isTsOwnedAdminCliInvocation(["project", "create", "--name", "demo"])).toBe(false);

        expect(isTsOwnedAdminCliInvocation(["ssh", "tenant_list"])).toBe(true);
        expect(isTsOwnedAdminCliInvocation(["--host", "prod", "ssh", "tenant_list"])).toBe(true);
        expect(isTsOwnedAdminCliInvocation(["ssh", "exec"])).toBe(false);
    });

    test("honors SUPACLOUD_FROM_TS_ADMIN=1 loop breaker", () => {
        expect(
            shouldPreferNativeAdminCli(
                { SUPACLOUD_PREFER_NATIVE_ADMIN: "true" },
                ["project", "list"],
            ),
        ).toBe(true);
        expect(
            shouldPreferNativeAdminCli(
                { SUPACLOUD_PREFER_NATIVE_ADMIN: "true", SUPACLOUD_FROM_TS_ADMIN: "1" },
                ["project", "list"],
            ),
        ).toBe(false);
    });

    test("rejects JS/Bun shims and allows shell/native executables", () => {
        const dir = mkdtempSync(join(tmpdir(), "supacloud-admin-bridge-"));
        try {
            const jsFile = join(dir, "supacloud-admin.js");
            writeFileSync(jsFile, "#!/usr/bin/env sh\nexit 0\n");
            chmodSync(jsFile, 0o755);

            const bunShim = join(dir, "bun-shim");
            writeFileSync(bunShim, "#!/usr/bin/env bun\nconsole.log('hi');\n");
            chmodSync(bunShim, 0o755);

            const nodeShim = join(dir, "node-shim");
            writeFileSync(nodeShim, "#!/usr/bin/env node\nconsole.log('hi');\n");
            chmodSync(nodeShim, 0o755);

            const shBin = join(dir, "supacloud-admin");
            writeFileSync(shBin, "#!/usr/bin/env sh\nexit 0\n");
            chmodSync(shBin, 0o755);

            expect(
                resolveNativeAdminBinary(dir, {
                    SUPACLOUD_ADMIN_NATIVE_BIN: jsFile,
                    PATH: "",
                }),
            ).toBeNull();
            expect(
                resolveNativeAdminBinary(dir, {
                    SUPACLOUD_ADMIN_NATIVE_BIN: bunShim,
                    PATH: "",
                }),
            ).toBeNull();
            expect(
                resolveNativeAdminBinary(dir, {
                    SUPACLOUD_ADMIN_NATIVE_BIN: nodeShim,
                    PATH: "",
                }),
            ).toBeNull();
            expect(
                resolveNativeAdminBinary(dir, {
                    SUPACLOUD_ADMIN_NATIVE_BIN: shBin,
                    PATH: "",
                }),
            ).toEqual({ binaryPath: shBin, viaMulticall: false });
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});
