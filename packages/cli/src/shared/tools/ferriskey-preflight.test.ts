import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BROWSER_SUPABASE_CLIENT_SOURCE } from "./app-frontend-web-scaffold";
import { deliveryHostScaffold } from "./app-starter-templates";
import { runHostedCompatPreflight } from "./hosted-compat-preflight";

const tempDirs: string[] = [];

afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
        await rm(dir, { recursive: true, force: true });
    }
});

describe("Zero-Fork FerrisKey OIDC 2.1 PKCE CLI & Preflight Migration Tooling", () => {
    test("emits legacy_gotrue_password_auth warning on GoTrue password/signup calls without blocking clean PKCE apps", async () => {
        const legacyRoot = await mkdtemp(join(tmpdir(), "fk-preflight-legacy-"));
        tempDirs.push(legacyRoot);
        await mkdir(join(legacyRoot, "src"), { recursive: true });
        await writeFile(
            join(legacyRoot, "package.json"),
            JSON.stringify({ name: "legacy-web", private: true, dependencies: { vite: "^6.0.0" } }),
        );
        await writeFile(
            join(legacyRoot, "src", "login.ts"),
            "export async function login(sb: any, email: string, password: string) { return sb.auth.signInWithPassword({ email, password }); }\n",
        );

        const legacyReport = await runHostedCompatPreflight({ projectDir: legacyRoot });
        expect(legacyReport.ok).toBe(true);
        expect(legacyReport.warnings.some((w) => w.code === "legacy_gotrue_password_auth" && w.file === "src/login.ts")).toBe(true);

        const pkceRoot = await mkdtemp(join(tmpdir(), "fk-preflight-pkce-"));
        tempDirs.push(pkceRoot);
        await mkdir(join(pkceRoot, "src"), { recursive: true });
        await writeFile(
            join(pkceRoot, "package.json"),
            JSON.stringify({ name: "pkce-web", private: true, dependencies: { vite: "^6.0.0" } }),
        );
        await writeFile(
            join(pkceRoot, "src", "login.ts"),
            "export function startLogin(oidc: { buildAuthorizationUrl: () => Promise<{ url: string }> }) { return oidc.buildAuthorizationUrl(); }\n",
        );

        const pkceReport = await runHostedCompatPreflight({ projectDir: pkceRoot });
        expect(pkceReport.ok).toBe(true);
        expect(pkceReport.warnings.some((w) => w.code === "legacy_gotrue_password_auth")).toBe(false);
    });

    test("scaffolds standard OIDC 2.1 PKCE helper and OIDC sub UserInfo verification in starter templates", () => {
        expect(BROWSER_SUPABASE_CLIENT_SOURCE).toContain("buildFerrisKeyOidcPkceAuthorizeUrl");
        expect(BROWSER_SUPABASE_CLIENT_SOURCE).toContain("code_challenge_method");
        expect(BROWSER_SUPABASE_CLIENT_SOURCE).toContain("/auth/v1/authorize");

        const hostSource = deliveryHostScaffold("seagoo");
        expect(hostSource).toContain("SupaCloudFerrisKeyOidcClient");
        expect(hostSource).toContain('payload["sub"]');
    });
});
