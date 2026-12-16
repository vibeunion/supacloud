import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HttpTransport } from "../transports/http";
import { readPermissionManifest, registerPermissionTools } from "./permissions-tools";

let root: string;
let manifestPath: string;

function digest(version: string, permissions: string[]): string {
    return createHash("sha256").update(JSON.stringify({ version, permissions })).digest("hex");
}

function validManifest() {
    const permissions = ["orders:read", "orders:write"];
    return {
        version: "1",
        digest: digest("1", permissions),
        permissions,
        route_permissions: [{ method: "GET", path: "/orders", permission: "orders:read" }],
    };
}

function captureCallback(http?: HttpTransport) {
    let callback!: (args: Record<string, unknown>) => Promise<{
        isError?: boolean;
        content: Array<{ type: "text"; text: string }>;
    }>;
    registerPermissionTools({
        tool(_name, _description, _schema, registered) {
            callback = registered as typeof callback;
        },
    }, {
        cwd: root,
        projectRef: "proj-1",
        applicationId: "app-1",
        getHttp: () => http,
    });
    return callback;
}

beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "supacloud-permissions-"));
    mkdirSync(join(root, "generated"), { recursive: true });
    manifestPath = join(root, "generated", "permissions.manifest.json");
    writeFileSync(manifestPath, JSON.stringify(validManifest(), null, 2));
});

afterAll(() => {
    rmSync(root, { recursive: true, force: true });
});

describe("permissions tool", () => {
    test("checks manifest integrity offline", async () => {
        const callback = captureCallback();
        const result = await callback({ action: "check", format: "json" });
        expect(result.isError).toBe(false);
        expect(JSON.parse(result.content[0]!.text)).toMatchObject({
            ok: true,
            version: "1",
            permissions: 2,
            route_bindings: 1,
        });

        writeFileSync(manifestPath, "{ bad json");
        const broken = await readPermissionManifest(manifestPath);
        expect(broken.issues.map((issue) => issue.code)).toEqual(["MANIFEST_JSON_INVALID"]);
        writeFileSync(manifestPath, JSON.stringify(validManifest(), null, 2));
    });

    test("rejects digest mismatches and duplicate route declarations", async () => {
        const callback = captureCallback();
        const tampered = { ...validManifest(), digest: "0".repeat(64) };
        writeFileSync(manifestPath, JSON.stringify(tampered));
        const mismatch = await callback({ action: "check", format: "json" });
        expect(mismatch.isError).toBe(true);
        expect(JSON.parse(mismatch.content[0]!.text).issues[0].code).toBe("MANIFEST_DIGEST_MISMATCH");

        const badRoute = { ...validManifest(), route_permissions: [{ permission: "unknown:action" }] };
        writeFileSync(manifestPath, JSON.stringify(badRoute));
        const route = await callback({ action: "check", format: "json" });
        expect(route.isError).toBe(true);
        expect(JSON.parse(route.content[0]!.text).issues[0].code).toBe("MANIFEST_ROUTE_UNKNOWN_PERMISSION");
        writeFileSync(manifestPath, JSON.stringify(validManifest(), null, 2));
    });

    test("sync --dry-run only reads the registered catalog", async () => {
        const calls: string[] = [];
        const http = {
            get: async (path: string) => {
                calls.push(`GET ${path}`);
                return { ok: true, status: 200, data: { version: "1", digest: "old", permissions: [] } };
            },
            put: async (path: string) => {
                calls.push(`PUT ${path}`);
                return { ok: true, status: 200, data: {} };
            },
        } as unknown as HttpTransport;
        const result = await captureCallback(http)({ action: "sync", dry_run: true });
        expect(result.isError).toBe(false);
        expect(calls).toEqual(["GET /v1/projects/proj-1/rbac/catalogs/app-1"]);
        expect(JSON.parse(result.content[0]!.text)).toMatchObject({
            ok: true,
            dry_run: true,
            changed: true,
            application_id: "app-1",
        });
    });

    test("sync registers the manifest and surfaces server warnings", async () => {
        const puts: unknown[] = [];
        const http = {
            get: async () => ({ ok: false, status: 404, data: { message: "not found" } }),
            put: async (_path: string, body: unknown) => {
                puts.push(body);
                return {
                    ok: true,
                    status: 200,
                    data: { application_id: "app-1", warnings: [{ code: "UNKNOWN_PERMISSION", permission: "legacy.write" }] },
                };
            },
        } as unknown as HttpTransport;
        const result = await captureCallback(http)({ action: "sync" });
        expect(result.isError).toBe(false);
        expect(JSON.parse(result.content[0]!.text)).toMatchObject({
            ok: true,
            dry_run: false,
            response: { warnings: [{ code: "UNKNOWN_PERMISSION", permission: "legacy.write" }] },
        });
        expect(puts[0]).toMatchObject({ version: "1", permissions: ["orders:read", "orders:write"] });
    });
});
