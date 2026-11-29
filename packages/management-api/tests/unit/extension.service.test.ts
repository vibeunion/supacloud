// @supacloud-test-isolate
import { beforeEach, describe, expect, mock, test } from "bun:test";

const unsafeCalls: string[] = [];
const taggedCalls: string[] = [];
let beginCalls = 0;
let invalidResult: unknown = undefined;
let extensionInstalled = true;
let availableExtensions: unknown[] | undefined;

const mockDbFn = Object.assign(
    async (strings: TemplateStringsArray, extension?: string): Promise<unknown> => {
        const sql = strings.join("?");
        taggedCalls.push(sql);
        if (invalidResult !== undefined && sql.includes("pg_available_extensions")) return invalidResult;
        if (availableExtensions && sql.includes("pg_available_extensions")) return availableExtensions;
        return [{ name: extension ?? "pg_stat_statements", default_version: "1.10", installed_version: extensionInstalled ? "1.10" : null, comment: "track stats", is_installed: extensionInstalled }];
    },
    {
        close: async () => { },
        unsafe: async (sql: string) => {
            unsafeCalls.push(sql);
            if (sql.startsWith("CREATE EXTENSION")) extensionInstalled = true;
            if (sql.startsWith("DROP EXTENSION")) extensionInstalled = false;
            return [{ name: "pg_stat_statements", default_version: "1.10", installed_version: "1.10", comment: "track stats", is_installed: true }];
        },
        begin: async (operation: (transaction: typeof mockDbFn) => Promise<unknown>): Promise<unknown> => {
            beginCalls += 1;
            return operation(mockDbFn);
        },
    }
);

mock.module("../../src/db", () => ({
    getProjectDb: () => mockDbFn,
    resolveDbName: async () => "project_testref123",
    resolvePgrstChannel: (ref: string) => `pgrst_${ref}`,
}));
mock.module("../../src/services/pgflow.service", () => ({
    readPgflowState: async () => ({ installed: false, enabled: false, managed: false, version: null }),
    setPgflowEnabled: async () => ({ installed: false, enabled: false, managed: false, version: null }),
}));
const { extensionService, parsePigExtensionList } = await import("../../src/services/extension.service");

describe("ExtensionService", () => {
    beforeEach(() => {
        unsafeCalls.length = 0;
        taggedCalls.length = 0;
        beginCalls = 0;
        invalidResult = undefined;
        extensionInstalled = true;
        availableExtensions = undefined;
    });

    test("listExtensions should parse DB output", async () => {
        const extensions = await extensionService.listExtensions("testref123");
        expect(extensions).toHaveLength(1);
        expect(extensions[0]?.name).toBe("pg_stat_statements");
    });

    test("enableExtension should return success", async () => {
        const result = await extensionService.enableExtension("testref123", "postgis");
        expect(result.name).toBe("postgis");
        expect(result.is_installed).toBe(true);
        expect(beginCalls).toBe(1);
        expect(taggedCalls.some((sql) => sql.includes("pg_notify"))).toBe(true);
    });

    test("enableExtension rejects retired pg_graphql in favor of Postrust", async () => {
        await expect(extensionService.enableExtension("testref123", "pg_graphql"))
            .rejects.toThrow("pg_graphql is retired");
        expect(beginCalls).toBe(0);
        expect(unsafeCalls).toHaveLength(0);
    });

    test("catalog blocks enabling pg_graphql but allows retiring an existing object", async () => {
        availableExtensions = [
            { name: "pg_graphql", default_version: "1.6.1", installed_version: null, comment: "GraphQL support", is_installed: false },
            { name: "pg_graphql", default_version: "1.6.1", installed_version: "1.6.1", comment: "GraphQL support", is_installed: true },
        ];

        const catalog = await extensionService.listExtensionCatalog("testref123");
        const available = catalog.find((row) => row.name === "pg_graphql" && !row.is_installed);
        const installed = catalog.find((row) => row.name === "pg_graphql" && row.is_installed);

        expect(available).toMatchObject({
            can_enable: false,
            can_disable: false,
            blocked_reason: expect.stringContaining("pg_graphql is retired"),
        });
        expect(installed).toMatchObject({
            can_enable: false,
            can_disable: true,
            blocked_reason: null,
        });
    });

    test.each([
        [],
        [{ name: "postgis", default_version: "3.5", installed_version: null, comment: "", is_installed: false }],
        [{ name: "postgis", default_version: "3.5", installed_version: "3.5", comment: "", is_installed: "true" }],
        [{ name: "other", default_version: "1.6.1", installed_version: "1.6.1", comment: "", is_installed: true }],
    ].map(rows => ({ rows })))("rejects invalid database read-back rather than returning synthetic success: %j", async ({ rows }) => {
        invalidResult = rows;
        await expect(extensionService.enableExtension("testref123", "postgis")).rejects.toThrow("extension state");
        expect(taggedCalls.some(sql => sql.includes("pg_notify"))).toBe(false);
    });

    test("disableExtension drops and reloads schema in one transaction", async () => {
        const result = await extensionService.disableExtension("testref123", "postgis");

        expect(result.is_installed).toBe(false);
        expect(beginCalls).toBe(1);
        expect(unsafeCalls).toEqual(['DROP EXTENSION IF EXISTS "postgis" RESTRICT']);
        expect(taggedCalls.some((sql) => sql.includes("pg_notify"))).toBe(true);
    });

    test("parsePigExtensionList should ignore psql table footers", () => {
        const extensions = parsePigExtensionList(`
 name               | default_version | installed_version | comment
--------------------+-----------------+-------------------+-------------------------
 pg_graphql         | 1.5             |                   | GraphQL support
 pg_stat_statements | 1.10            | 1.10              | track planning stats
(2 rows)
`);

        expect(extensions).toEqual([
            { name: "pg_graphql", version: "1.5", status: "available", description: "GraphQL support" },
            { name: "pg_stat_statements", version: "1.10", status: "1.10", description: "track planning stats" },
        ]);
    });

    test("parsePigExtensionList should ignore pig banners and unicode table separators", () => {
        const extensions = parsePigExtensionList(`
✓ Found 2 extensions
┌────────────────────┬─────────────────┬───────────────────┬──────────────────────┐
│ Name               │ Default Version │ Installed Version │ Comment              │
├────────────────────┼─────────────────┼───────────────────┼──────────────────────┤
│ pg_graphql         │ 1.5             │                   │ GraphQL support      │
│ pg_stat_statements │ 1.10            │ 1.10              │ track planning stats │
└────────────────────┴─────────────────┴───────────────────┴──────────────────────┘
(2 Rows)
`);

        expect(extensions).toEqual([
            { name: "pg_graphql", version: "1.5", status: "available", description: "GraphQL support" },
            { name: "pg_stat_statements", version: "1.10", status: "1.10", description: "track planning stats" },
        ]);
    });

    test("parsePigExtensionList should ignore non-pipe banners and headers", () => {
        const extensions = parsePigExtensionList(`
Found 2 extensions
Name Status Version Categories Flags Description
pg_graphql available 1.5 analytics - GraphQL support
pg_stat_statements installed 1.10 metrics - track planning stats
`);

        expect(extensions).toEqual([
            { name: "pg_graphql", version: "1.5", status: "available", description: "GraphQL support" },
            { name: "pg_stat_statements", version: "1.10", status: "installed", description: "track planning stats" },
        ]);
    });
});
