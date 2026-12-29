import { createHash } from "node:crypto";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAppHeal } from "./app-heal";
import { runTargetSmokeGate } from "./app-smoke";
import { runAppTool } from "./app-tools";
import {
    comparePreviewSnapshots,
    decodePngRgba,
    detectBlankOrCrashedScreen,
    diffPngBuffers,
    encodePngRgba,
    readPngDimensions,
    type PreviewSnapshotMetadata,
} from "./preview-snapshot-diff";
import { loadLiteCreateBackend } from "./test-lite-helper.test-fixtures";

const tempDirs: string[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];

afterEach(async () => {
    for (const server of servers.splice(0)) server.stop(true);
    for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function makeTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
}

function makeFakeJwt(role: string): string {
    const encode = (obj: Record<string, unknown>) =>
        Buffer.from(JSON.stringify(obj), "utf8").toString("base64url");
    return `${encode({ alg: "HS256", typ: "JWT" })}.${encode({ role, iss: "supacloud" })}.signature`;
}

describe("app heal and app smoke", () => {
    test("runAppHeal preview vs write converges across strict env, edge function CORS, and missing RLS migration", async () => {
        const root = await makeTempDir("supacloud-heal-");
        await mkdir(join(root, "src/lib"), { recursive: true });
        await mkdir(join(root, "supabase/migrations"), { recursive: true });
        await mkdir(join(root, "supabase/functions/webhook"), { recursive: true });

        await writeFile(
            join(root, "src/lib/env.ts"),
            "export const demoToken = process.env.DEMO_TOKEN ?? '';\n",
            "utf8",
        );
        await writeFile(
            join(root, "supabase/migrations/20260101000000_orders.sql"),
            "CREATE TABLE public.orders (\n  id text PRIMARY KEY,\n  tenant_id text NOT NULL\n);\n",
            "utf8",
        );
        await writeFile(
            join(root, "supabase/functions/webhook/index.ts"),
            "export default async function handler(req: Request) {\n  return new Response('ok');\n}\n",
            "utf8",
        );

        const preview = await runAppHeal({ root, write: false });
        expect(preview.write).toBe(false);
        expect(preview.ok).toBe(false);
        expect(preview.roundsExecuted).toBe(1);
        expect(preview.rounds[0]!.plannedRepairs).toBeGreaterThanOrEqual(3);
        expect(await readFile(join(root, "src/lib/env.ts"), "utf8")).toContain("process.env.DEMO_TOKEN");

        const healed = await runAppHeal({ root, write: true, maxRounds: 3 });
        expect(healed.write).toBe(true);
        expect(healed.ok).toBe(true);
        expect(healed.converged).toBe(true);
        expect(healed.remainingErrorCount).toBe(0);
        expect(await readFile(join(root, "src/lib/env.ts"), "utf8")).toContain('process.env["DEMO_TOKEN"]');
        expect(await readFile(join(root, "supabase/functions/webhook/index.ts"), "utf8")).toContain("Access-Control-Allow-Origin");

        const cliRes = await runAppTool({
            action: "heal",
            root,
            dry_run: true,
            format: "json",
        });
        expect(cliRes.isError).toBeFalsy();
        const cliPayload = JSON.parse(cliRes.content[0]!.text) as { ok: boolean; write: boolean; remainingErrorCount: number };
        expect(cliPayload.ok).toBe(true);
        expect(cliPayload.write).toBe(false);
        expect(cliPayload.remainingErrorCount).toBe(0);
    });

    test("runTargetSmokeGate verifies live API + Lite RLS + unauth fail-closed + web/dist leak scan", async () => {
        const root = await makeTempDir("supacloud-smoke-");
        await mkdir(join(root, "generated"), { recursive: true });
        await mkdir(join(root, "supabase/migrations"), { recursive: true });
        await mkdir(join(root, "web/dist/assets"), { recursive: true });

        await writeFile(
            join(root, "supabase/migrations/20260101000000_orders.sql"),
            "CREATE TABLE IF NOT EXISTS public.orders (id text PRIMARY KEY, tenant_id text NOT NULL);\nALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;\n",
            "utf8",
        );
        await writeFile(
            join(root, "generated/app.manifest.json"),
            JSON.stringify({
                modules: [
                    {
                        controllers: [
                            {
                                path: "/orders",
                                routes: [{ method: "GET", path: "" }],
                            },
                        ],
                    },
                ],
            }),
            "utf8",
        );
        await writeFile(
            join(root, "web/dist/index.html"),
            '<!doctype html><html><body><div id="root"></div></body></html>\n',
            "utf8",
        );

        const createBackend = await loadLiteCreateBackend();
        const liteBackend = await createBackend({ host: "127.0.0.1", log: () => {} });
        const liteServer = Bun.serve({
            hostname: "127.0.0.1",
            port: 0,
            fetch: (req) => liteBackend.fetch(req),
        });
        servers.push(liteServer);

        const apiServer = Bun.serve({
            hostname: "127.0.0.1",
            port: 0,
            fetch(req) {
                const url = new URL(req.url);
                if (url.pathname === "/health") {
                    return Response.json({ status: "healthy" });
                }
                if (url.pathname === "/orders") {
                    return Response.json({ error: "unauthorized" }, { status: 401 });
                }
                return Response.json({ error: "not_found" }, { status: 404 });
            },
        });
        servers.push(apiServer);

        try {
            const cleanReport = await runTargetSmokeGate({
                root,
                apiUrl: apiServer.url.origin,
                liteUrl: liteServer.url.origin,
            });
            expect(cleanReport.ok).toBe(true);
            expect(cleanReport.targetKind).toBe("local-lite");
            expect(cleanReport.probedUnauthRoute).toBe("/orders");
            expect(cleanReport.leakedDistFiles).toEqual([]);
            expect(cleanReport.checks.every((c) => c.ok)).toBe(true);

            // Now simulate a leaked service_role JWT inside web/dist bundle
            await writeFile(
                join(root, "web/dist/assets/index.js"),
                `const token = ${JSON.stringify(makeFakeJwt("service_role"))};\n`,
                "utf8",
            );
            const leakyCli = await runAppTool({
                action: "smoke",
                root,
                api_url: apiServer.url.origin,
                lite_url: liteServer.url.origin,
                format: "json",
            });
            expect(leakyCli.isError).toBe(true);
            const leakyPayload = JSON.parse(leakyCli.content[0]!.text) as {
                ok: boolean;
                leakedDistFiles: string[];
                checks: Array<{ name: string; ok: boolean }>;
            };
            expect(leakyPayload.ok).toBe(false);
            expect(leakyPayload.leakedDistFiles).toEqual(["web/dist/assets/index.js"]);
            expect(leakyPayload.checks.find((c) => c.name === "web_dist_secret_scan")?.ok).toBe(false);
            expect(existsSync(join(root, "web/dist/assets/index.js"))).toBe(true);
        } finally {
            await liteBackend.close();
        }
    }, 20_000);

    test("runAppHeal consumes Lite runtime signals and runs verifyTests", async () => {
        const root = await makeTempDir("supacloud-heal-runtime-");
        await mkdir(join(root, "supabase/migrations"), { recursive: true });
        await mkdir(join(root, "src/features/demo"), { recursive: true });
        await writeFile(join(root, "src/features/demo/demo.test.ts"), "import { expect, test } from 'bun:test'; test('ok', () => expect(1).toBe(1));\n", "utf8");

        const liteServer = Bun.serve({
            hostname: "127.0.0.1",
            port: 0,
            fetch(req) {
                const url = new URL(req.url);
                if (url.pathname === "/_supacloud/debug/errors") {
                    return Response.json({
                        previewErrors: [{ kind: "runtime", message: "Uncaught render error" }],
                        serverLogs: [],
                        failedTraces: [{ id: "tr-1", status: 500 }],
                        rlsDiagnostics: [],
                    });
                }
                if (url.pathname === "/_supacloud/debug/schema") {
                    return Response.json({
                        schema: "public",
                        missingRlsTables: ["public.audit_logs"],
                    });
                }
                return Response.json({ error: "not found" }, { status: 404 });
            },
        });
        servers.push(liteServer);

        const preview = await runAppHeal({
            root,
            write: false,
            liteUrl: liteServer.url.origin,
            verifyTests: true,
        });
        expect(preview.ok).toBe(false);
        expect(preview.converged).toBe(false);
        expect(preview.runtimeSignals?.reachable).toBe(true);
        expect(preview.runtimeSignals?.previewErrorCount).toBe(1);
        expect(preview.runtimeSignals?.failedTraceCount).toBe(1);
        expect(preview.runtimeSignals?.missingRlsTables).toEqual(["public.audit_logs"]);
        expect(preview.rounds[0]?.appliedFixes.some((f) => f.source === "runtime-rls" && f.file.includes("audit_logs"))).toBe(true);
        expect(preview.testVerification?.executed).toBe(false);
        expect(preview.testVerification?.files).toEqual(["src/features/demo/demo.test.ts"]);

        const migrationsBefore = await Bun.spawn(["ls", join(root, "supabase/migrations")], { stdout: "pipe" }).exited;
        expect(migrationsBefore).toBe(0);

        const seenFiles: string[] = [];
        const healedPass = await runAppHeal({
            root,
            write: true,
            liteUrl: liteServer.url.origin,
            verifyTests: true,
            runTestCommand: async ({ files }) => {
                seenFiles.push(...files);
                return { exitCode: 0, stdout: "1 pass", stderr: "" };
            },
        });
        expect(healedPass.ok).toBe(true);
        expect(healedPass.converged).toBe(true);
        expect(healedPass.remainingErrorCount).toBe(0);
        expect(healedPass.testVerification?.executed).toBe(true);
        expect(healedPass.testVerification?.ok).toBe(true);
        expect(seenFiles).toEqual(["src/features/demo/demo.test.ts"]);

        const appliedRlsFix = healedPass.rounds[0]?.appliedFixes.find((f) => f.source === "runtime-rls");
        expect(appliedRlsFix).toBeDefined();
        const sqlText = await readFile(join(root, appliedRlsFix!.file), "utf8");
        expect(sqlText).toContain('alter table "public"."audit_logs" enable row level security;');
        expect(sqlText).toContain('alter table "public"."audit_logs" force row level security;');

        const healedFailTests = await runAppHeal({
            root,
            write: true,
            liteUrl: liteServer.url.origin,
            verifyTests: true,
            runTestCommand: async () => ({ exitCode: 1, stdout: "", stderr: "AssertionError: expected 1 to be 2" }),
        });
        expect(healedFailTests.ok).toBe(false);
        expect(healedFailTests.testVerification?.executed).toBe(true);
        expect(healedFailTests.testVerification?.ok).toBe(false);
        expect(healedFailTests.manualInterventionRequired.some((m) => m.includes("Feature test suite failed"))).toBe(true);
    });

    test("runTargetSmokeGate verifies auth_health, invalid_token_rejected, and functions_cors_preflight", async () => {
        const root = await makeTempDir("supacloud-smoke-sec-");
        await mkdir(join(root, "generated"), { recursive: true });
        await mkdir(join(root, "supabase/functions/webhook"), { recursive: true });
        await writeFile(
            join(root, "generated/app.manifest.json"),
            JSON.stringify({
                modules: [{ controllers: [{ path: "/orders", routes: [{ method: "GET", path: "" }] }] }],
            }),
            "utf8",
        );
        await writeFile(
            join(root, "supabase/functions/webhook/index.ts"),
            "export default async () => new Response('ok');\n",
            "utf8",
        );

        let allowCors = true;
        const mockServer = Bun.serve({
            hostname: "127.0.0.1",
            port: 0,
            fetch(req) {
                const url = new URL(req.url);
                if (url.pathname === "/health") return Response.json({ status: "healthy" });
                if (url.pathname === "/orders") {
                    const auth = req.headers.get("authorization");
                    if (!auth || auth.includes("malformed.invalid.token")) {
                        return Response.json({ error: "unauthorized" }, { status: 401 });
                    }
                    return Response.json({ ok: true });
                }
                if (url.pathname === "/auth/v1/health") {
                    return Response.json({ version: "v2.0" });
                }
                if (url.pathname === "/functions/v1/webhook" && req.method === "OPTIONS") {
                    return new Response(null, {
                        status: 204,
                        headers: allowCors
                            ? {
                                "access-control-allow-origin": "*",
                                "access-control-allow-headers": "authorization, content-type",
                            }
                            : {},
                    });
                }
                if (url.pathname === "/_supacloud/debug/schema") {
                    return Response.json({ schema: "public", missingRlsTables: [] });
                }
                return Response.json({ error: "not_found" }, { status: 404 });
            },
        });
        servers.push(mockServer);

        const passing = await runTargetSmokeGate({
            root,
            apiUrl: mockServer.url.origin,
            liteUrl: mockServer.url.origin,
            authUrl: mockServer.url.origin,
            functionsUrl: mockServer.url.origin,
        });
        expect(passing.ok).toBe(true);
        expect(passing.checks.find((c) => c.name === "auth_health")?.ok).toBe(true);
        expect(passing.checks.find((c) => c.name === "invalid_token_rejected")?.ok).toBe(true);
        expect(passing.checks.find((c) => c.name === "functions_cors_preflight")?.ok).toBe(true);

        allowCors = false;
        const failing = await runTargetSmokeGate({
            root,
            apiUrl: mockServer.url.origin,
            liteUrl: mockServer.url.origin,
            authUrl: mockServer.url.origin,
            functionsUrl: mockServer.url.origin,
        });
        expect(failing.ok).toBe(false);
        expect(failing.checks.find((c) => c.name === "functions_cors_preflight")?.ok).toBe(false);
    });

    test("preview-snapshot-diff reads PNG dimensions, detects blank/crashed screens, and flags regressions", () => {
        const pngHeader = new Uint8Array(24);
        pngHeader.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
        pngHeader.set([0x49, 0x48, 0x44, 0x52], 12);
        const view = new DataView(pngHeader.buffer);
        view.setUint32(16, 1280, false);
        view.setUint32(20, 720, false);
        expect(readPngDimensions(pngHeader)).toEqual({ width: 1280, height: 720 });
        expect(readPngDimensions(new Uint8Array([1, 2, 3]))).toBeNull();

        const blank = detectBlankOrCrashedScreen({
            bodyTextSnippet: "   ",
            testIds: [],
            consoleErrors: [],
            pageErrors: [],
        });
        expect(blank.isBlank).toBe(true);
        expect(blank.isCrashed).toBe(false);

        const overlay = detectBlankOrCrashedScreen({
            bodyTextSnippet: "SyntaxError in App.tsx",
            testIds: [],
            consoleErrors: [],
            pageErrors: [],
            hasViteErrorOverlay: true,
        });
        expect(overlay.isCrashed).toBe(true);

        const baseline: PreviewSnapshotMetadata = {
            name: "orders-view",
            capturedAt: "2026-12-09T00:00:00.000Z",
            title: "SupaCloud Preview",
            bodyTextLength: 120,
            testIds: ["slice-panel", "slice-table"],
            consoleErrorCount: 0,
            pageErrorCount: 0,
            hasViteErrorOverlay: false,
            screenshotBytes: 2048,
            screenshotSha256: "aaa111",
            width: 1280,
            height: 720,
        };
        const cleanCurrent: PreviewSnapshotMetadata = { ...baseline, screenshotSha256: "bbb222" };
        const cleanDiff = comparePreviewSnapshots(baseline, cleanCurrent, ".supacloud/preview-snapshots/baselines/orders-view.json");
        expect(cleanDiff.regressed).toBe(false);
        expect(cleanDiff.pixelHashChanged).toBe(true);

        const brokenCurrent: PreviewSnapshotMetadata = {
            ...baseline,
            bodyTextLength: 10,
            testIds: ["slice-panel"],
            consoleErrorCount: 2,
            screenshotSha256: "ccc333",
        };
        const regressedDiff = comparePreviewSnapshots(baseline, brokenCurrent, ".supacloud/preview-snapshots/baselines/orders-view.json");
        expect(regressedDiff.regressed).toBe(true);
        expect(regressedDiff.missingTestIds).toEqual(["slice-table"]);
        expect(regressedDiff.newErrorCountDelta).toBe(2);
    });

    test("preview-snapshot-diff decodes/encodes PNGs and enforces pixel tolerance + diff overlay PNG", () => {
        const w = 10;
        const h = 10;
        const makeSolidPng = (paintChangedCount: number): Uint8Array => {
            const rgba = new Uint8Array(w * h * 4);
            for (let i = 0; i < w * h; i += 1) {
                const idx = i * 4;
                if (i < paintChangedCount) {
                    rgba[idx] = 240;
                    rgba[idx + 1] = 20;
                    rgba[idx + 2] = 40;
                    rgba[idx + 3] = 255;
                } else {
                    rgba[idx] = 20;
                    rgba[idx + 1] = 40;
                    rgba[idx + 2] = 80;
                    rgba[idx + 3] = 255;
                }
            }
            return encodePngRgba(w, h, rgba);
        };

        const basePng = makeSolidPng(0);
        const decoded = decodePngRgba(basePng);
        expect(decoded).not.toBeNull();
        expect(decoded!.width).toBe(10);
        expect(decoded!.height).toBe(10);

        const minorDiffPng = makeSolidPng(1); // 1% change < 2% default tolerance
        const minorResult = diffPngBuffers(basePng, minorDiffPng, { maxDiffRatio: 0.02 });
        expect(minorResult.comparable).toBe(true);
        expect(minorResult.diffPixels).toBe(1);
        expect(minorResult.diffPercentage).toBe(1);
        expect(minorResult.diffPng).toBeDefined();
        expect(readPngDimensions(minorResult.diffPng!)).toEqual({ width: 10, height: 10 });

        const baselineMeta: PreviewSnapshotMetadata = {
            name: "pixel-test",
            capturedAt: "2026-12-09T00:00:00.000Z",
            title: "Pixel Test",
            bodyTextLength: 80,
            testIds: ["slice-panel"],
            consoleErrorCount: 0,
            pageErrorCount: 0,
            hasViteErrorOverlay: false,
            screenshotBytes: basePng.byteLength,
            screenshotSha256: "base",
            width: w,
            height: h,
        };
        const tolerated = comparePreviewSnapshots(
            baselineMeta,
            { ...baselineMeta, screenshotBytes: minorDiffPng.byteLength, screenshotSha256: "minor" },
            ".supacloud/preview-snapshots/baselines/pixel-test.json",
            { result: minorResult, maxPixelDiffRatio: 0.02, diffImagePath: ".supacloud/preview-snapshots/diffs/minor.png" },
        );
        expect(tolerated.regressed).toBe(false);
        expect(tolerated.pixelDiffPercentage).toBe(1);
        expect(tolerated.diffImagePath).toBe(".supacloud/preview-snapshots/diffs/minor.png");

        const majorDiffPng = makeSolidPng(25); // 25% change > 2% tolerance
        const majorResult = diffPngBuffers(basePng, majorDiffPng, { maxDiffRatio: 0.02 });
        const blocked = comparePreviewSnapshots(
            baselineMeta,
            { ...baselineMeta, screenshotBytes: majorDiffPng.byteLength, screenshotSha256: "major" },
            ".supacloud/preview-snapshots/baselines/pixel-test.json",
            { result: majorResult, maxPixelDiffRatio: 0.02, diffImagePath: ".supacloud/preview-snapshots/diffs/major.png" },
        );
        expect(blocked.regressed).toBe(true);
        expect(blocked.pixelDiffPercentage).toBe(25);
        expect(blocked.reasons.some((r) => r.includes("25% exceeded tolerance"))).toBe(true);

        const zeroResult = diffPngBuffers(basePng, basePng);
        expect(zeroResult.diffPixels).toBe(0);
        expect(zeroResult.diffPng).toBeUndefined();
        expect(decodePngRgba(new Uint8Array(40))).toBeNull();
        expect(() => encodePngRgba(0, 10, new Uint8Array(0))).toThrow("Invalid RGBA dimensions");
    });

    test("runTargetSmokeGate enforces chunk budget, placeholder scan, Agent discovery byte-parity, OIDC PKCE login, and built browser smoke", async () => {
        const root = await makeTempDir("supacloud-built-web-smoke-");
        await mkdir(join(root, "generated/.well-known"), { recursive: true });
        await mkdir(join(root, "app/fa-web/dist/.well-known"), { recursive: true });
        await mkdir(join(root, "app/fa-web/dist/assets"), { recursive: true });

        const llms = "# FA Web\n\n> Agent manifest\n";
        const mcJson = JSON.stringify({ schemaVersion: "2026-11", name: "fa-web", tools: [] }, null, 2) + "\n";
        await writeFile(join(root, "generated/llms.txt"), llms);
        await writeFile(join(root, "generated/.well-known/model-context.json"), mcJson);
        await writeFile(join(root, "app/fa-web/dist/llms.txt"), llms);
        await writeFile(join(root, "app/fa-web/dist/.well-known/model-context.json"), mcJson);
        await writeFile(
            join(root, "app/fa-web/dist/index.html"),
            '<!doctype html><html><head><title>FA Built Prod</title></head><body><div id="app" data-testid="login-ready">Ready</div></body></html>\n',
        );
        await writeFile(join(root, "app/fa-web/dist/assets/index.js"), "console.log('ok');\n".repeat(100));

        // Mock Lite/OIDC loopback server verifying real S256 PKCE code_challenge!
        const issuedChallenges = new Map<string, string>();
        const oidcServer = Bun.serve({
            hostname: "127.0.0.1",
            port: 0,
            fetch: async (req) => {
                const u = new URL(req.url);
                if (u.pathname === "/health" || u.pathname === "/auth/v1/health") {
                    return Response.json({ ok: true });
                }
                if (u.pathname === "/_supacloud/debug/schema") {
                    return Response.json({ missingRlsTables: [] });
                }
                if (u.pathname === "/auth/v1/.well-known/openid-configuration") {
                    const origin = u.origin;
                    return Response.json({
                        issuer: `${origin}/auth/v1`,
                        authorization_endpoint: `${origin}/auth/v1/oauth/authorize`,
                        token_endpoint: `${origin}/auth/v1/oauth/token`,
                        userinfo_endpoint: `${origin}/auth/v1/oauth/userinfo`,
                    });
                }
                if (u.pathname === "/auth/v1/oauth/authorize") {
                    const redirectUri = u.searchParams.get("redirect_uri")!;
                    const state = u.searchParams.get("state")!;
                    const challenge = u.searchParams.get("code_challenge")!;
                    expect(u.searchParams.get("code_challenge_method")).toBe("S256");
                    const code = "pkce_test_code_1";
                    issuedChallenges.set(code, challenge);
                    const loc = new URL(redirectUri);
                    loc.searchParams.set("code", code);
                    loc.searchParams.set("state", state);
                    return new Response(null, { status: 302, headers: { location: loc.toString() } });
                }
                if (u.pathname === "/auth/v1/oauth/token" && req.method === "POST") {
                    const form = new URLSearchParams(await req.text());
                    const code = form.get("code") ?? "";
                    const verifier = form.get("code_verifier") ?? "";
                    const expectedChallenge = issuedChallenges.get(code);
                    issuedChallenges.delete(code);
                    const actualChallenge = createHash("sha256").update(verifier).digest("base64url");
                    if (!expectedChallenge || actualChallenge !== expectedChallenge) {
                        return Response.json({ error: "invalid_grant" }, { status: 400 });
                    }
                    return Response.json({
                        access_token: "lite_access_jwt",
                        refresh_token: "lite_refresh_jwt",
                        id_token: "lite_es256_id_jwt",
                        token_type: "Bearer",
                    });
                }
                if (u.pathname === "/auth/v1/oauth/userinfo") {
                    if (req.headers.get("authorization") !== "Bearer lite_access_jwt") {
                        return new Response("Unauthorized", { status: 401 });
                    }
                    return Response.json({ sub: "u_1", email: "smoke@xigu.test", email_verified: true });
                }
                return new Response("Not Found", { status: 404 });
            },
        });

        try {
            const liteOrigin = `http://127.0.0.1:${oidcServer.port}`;
            let observedRuntimeConfig: Record<string, string> | undefined;
            let observedHtml = "";
            let observedProxiedHealth = 0;

            const passing = await runTargetSmokeGate({
                root,
                liteUrl: liteOrigin,
                distDir: "app/fa-web/dist",
                maxJsChunkBytes: 600 * 1024,
                rejectDistPlaceholders: true,
                verifyAgentDiscovery: true,
                oidcClientId: "a8098c1a-f86e-11da-bd1a-00112444be1e",
                browserSmoke: true,
                smokeSelector: "[data-testid='login-ready']",
                runtimeConfig: {
                    VITE_FA_IM_WEB_URL: "http://127.0.0.1:4173/im",
                },
                browserSmokeRunner: async ({ url }) => {
                    const htmlRes = await fetch(url);
                    observedHtml = await htmlRes.text();
                    const base = new URL(url).origin;
                    const cfgRes = await fetch(`${base}/_supacloud/runtime-config.json`);
                    expect(cfgRes.headers.get("cache-control")).toBe("no-store");
                    observedRuntimeConfig = (await cfgRes.json()) as Record<string, string>;
                    const authHealth = await fetch(`${base}/auth/v1/health`);
                    observedProxiedHealth = authHealth.status;
                    return {
                        ok: true,
                        available: true,
                        title: "FA Built Prod",
                        bodyTextSnippet: observedHtml,
                        consoleErrors: [],
                        pageErrors: [],
                    };
                },
            });

            expect(passing.ok).toBe(true);
            expect(observedHtml).toContain("FA Built Prod");
            expect(observedProxiedHealth).toBe(200);
            expect(observedRuntimeConfig).toEqual({
                VITE_FA_IM_WEB_URL: "http://127.0.0.1:4173/im",
                VITE_SUPABASE_URL: liteOrigin,
                VITE_SUPAUTH_CLIENT_ID: "a8098c1a-f86e-11da-bd1a-00112444be1e",
            });
            for (const checkName of [
                "web_dist_secret_scan",
                "web_dist_placeholder_scan",
                "web_dist_chunk_budget",
                "web_dist_agent_discovery",
                "oidc_pkce_loopback_login",
                "built_web_browser_smoke",
            ]) {
                expect(passing.checks.find((c) => c.name === checkName)?.ok).toBe(true);
            }

            // Now introduce oversized chunk + baked ci-placeholder-client + drifted llms.txt -> all 3 gates fail closed
            await writeFile(
                join(root, "app/fa-web/dist/assets/BusinessResourcePage.js"),
                `const cid = "ci-placeholder-client";\n${"x".repeat(605 * 1024)}`,
            );
            await writeFile(join(root, "app/fa-web/dist/llms.txt"), "# Drifted\n");

            const failing = await runTargetSmokeGate({
                root,
                distDir: "app/fa-web/dist",
                maxJsChunkBytes: 600 * 1024,
                rejectDistPlaceholders: true,
                verifyAgentDiscovery: true,
            });
            expect(failing.ok).toBe(false);
            expect(failing.checks.find((c) => c.name === "web_dist_placeholder_scan")?.ok).toBe(false);
            expect(failing.checks.find((c) => c.name === "web_dist_chunk_budget")?.ok).toBe(false);
            expect(failing.checks.find((c) => c.name === "web_dist_agent_discovery")?.ok).toBe(false);
        } finally {
            oidcServer.stop(true);
        }
    });
});
