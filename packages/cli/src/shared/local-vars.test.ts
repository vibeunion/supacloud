import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    readPublicLocalVars,
    resolveLocalDatabaseUrl,
    resolveRunningLiteDatabaseUrl,
} from "./local-vars";

const dirs: string[] = [];

afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempWorkspace(): string {
    const dir = mkdtempSync(join(tmpdir(), "supacloud-local-vars-"));
    dirs.push(dir);
    return dir;
}

describe("local vars and Lite database auto-discovery", () => {
    test("prefers .dev.vars over .env.local and filters secret keys from public frontend vars", () => {
        const root = tempWorkspace();
        writeFileSync(join(root, ".env.local"), [
            "VITE_APP_NAME=FromEnvLocal",
            "SHARED_PUBLIC=env-local",
            "SUPABASE_SERVICE_ROLE_KEY=must-filter",
            "API_SECRET=must-filter",
        ].join("\n") + "\n");
        writeFileSync(join(root, ".dev.vars"), [
            "SHARED_PUBLIC=dev-vars",
            "DATABASE_URL=postgres://postgres:postgres@127.0.0.1:54322/postgres",
        ].join("\n") + "\n");

        expect(readPublicLocalVars(root)).toEqual({
            VITE_APP_NAME: "FromEnvLocal",
            SHARED_PUBLIC: "dev-vars",
        });
        expect(resolveLocalDatabaseUrl(root, ["DATABASE_URL"])).toBe(
            "postgres://postgres:postgres@127.0.0.1:54322/postgres",
        );
    });

    test("auto-discovers loopback Postgres URL from running .supacloud-lite state upward", () => {
        const root = tempWorkspace();
        const nested = join(root, "apps", "api");
        mkdirSync(join(root, ".supacloud-lite"), { recursive: true });
        mkdirSync(join(root, ".git"), { recursive: true });
        mkdirSync(nested, { recursive: true });

        writeFileSync(join(root, ".supacloud-lite", "runtime.json"), JSON.stringify({
            database_url: "postgresql://postgres:postgres@127.0.0.1:54322/postgres",
        }));

        expect(resolveRunningLiteDatabaseUrl(nested)).toBe(
            "postgresql://postgres:postgres@127.0.0.1:54322/postgres",
        );
        expect(resolveLocalDatabaseUrl(nested)).toBe(
            "postgresql://postgres:postgres@127.0.0.1:54322/postgres",
        );
    });

    test("ignores non-loopback database URLs in .supacloud-lite state", () => {
        const root = tempWorkspace();
        mkdirSync(join(root, ".supacloud-lite"), { recursive: true });
        writeFileSync(join(root, ".supacloud-lite", "state.json"), JSON.stringify({
            database_url: "postgres://postgres:secret@db.remote.example.com:5432/postgres",
        }));

        expect(resolveRunningLiteDatabaseUrl(root)).toBeUndefined();
    });
});
