import { afterEach, expect, spyOn, test } from "bun:test";
import { Type } from "typebox";
import { runCli, suggestClosest } from "./cli";
import type { ToolSchema } from "./schema";
import type { ToolResult } from "./tool-server";

const originalExitCode = process.exitCode;

afterEach(() => {
    process.exitCode = originalExitCode ?? 0;
});

function capture(schema: ToolSchema) {
    const calls: Array<Record<string, unknown>> = [];
    const tools = {
        demo: {
            schema,
            callback: async (args: unknown): Promise<ToolResult> => {
                calls.push(args as Record<string, unknown>);
                return { content: [{ type: "text", text: "ok" }] };
            },
        },
    };
    return { calls, tools };
}

test("kebab-case CLI flags resolve to one snake_case schema field", async () => {
    const { calls, tools } = capture({
        action: Type.Optional(Type.String()),
        dry_run: Type.Optional(Type.Boolean()),
        database_url: Type.Optional(Type.String()),
    });
    await runCli(tools, ["demo", "generate", "--dry-run", "--database-url", "postgresql://db.example/app"]);
    expect(calls).toEqual([{
        action: "generate",
        dry_run: true,
        database_url: "postgresql://db.example/app",
    }]);
});

test("kebab-case and snake_case spellings of one flag are duplicates", async () => {
    const { calls, tools } = capture({
        action: Type.Optional(Type.String()),
        dry_run: Type.Optional(Type.Boolean()),
    });
    await runCli(tools, ["demo", "generate", "--dry-run", "--dry_run"]);
    expect(calls).toEqual([]);
    expect(process.exitCode).toBe(1);
});

test("an exact hyphenated schema field keeps its declared name", async () => {
    const { calls, tools } = capture({
        action: Type.Optional(Type.String()),
        "expected-active-version": Type.Optional(Type.String()),
    });
    await runCli(tools, ["demo", "deploy", "--expected-active-version", "3"]);
    expect(calls).toEqual([{ action: "deploy", "expected-active-version": "3" }]);
});

test("database operation ownership accepts a nested suggest/adopt action", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const tools = {
        db: {
            schema: {
                action: Type.Enum(["operation-ownership", "context"]),
                operation_action: Type.Optional(Type.Enum(["suggest", "adopt"])),
                write: Type.Optional(Type.Boolean()),
            },
            callback: async (args: unknown): Promise<ToolResult> => {
                calls.push(args as Record<string, unknown>);
                return { content: [{ type: "text", text: "ok" }] };
            },
        },
    };
    await runCli(tools, ["db", "operation-ownership", "suggest"]);
    expect(calls).toEqual([{ action: "operation-ownership", operation_action: "suggest" }]);
});

test("supports positional shortcuts for secrets, env use, config explain, link, logs, and open", async () => {
    const secrets = capture({
        action: Type.Enum(["put", "delete", "bulk"]),
        name: Type.Optional(Type.String()),
        file: Type.Optional(Type.String()),
    });
    const env = capture({
        action: Type.Enum(["use"]),
        environment: Type.Optional(Type.String()),
    });
    const config = capture({
        action: Type.Enum(["explain"]),
        key: Type.Optional(Type.String()),
    });
    const link = capture({
        ref: Type.Optional(Type.String()),
    });
    const logs = capture({
        type: Type.Optional(Type.Enum(["all", "auth", "database", "api"])),
        limit: Type.Optional(Type.Integer()),
        follow: Type.Optional(Type.Boolean()),
    });
    const open = capture({
        section: Type.Optional(Type.String()),
        print: Type.Optional(Type.Boolean()),
    });

    await runCli({ secrets: secrets.tools.demo }, ["secrets", "put", "OPENAI_API_KEY"]);
    await runCli({ secrets: secrets.tools.demo }, ["secrets", "delete", "OPENAI_API_KEY"]);
    await runCli({ secrets: secrets.tools.demo }, ["secrets", "bulk", ".dev.vars"]);
    await runCli({ env: env.tools.demo }, ["env", "use", "staging"]);
    await runCli({ config: config.tools.demo }, ["config", "explain", "SUPACLOUD_API_URL"]);
    await runCli({ link: link.tools.demo }, ["link", "proj_abc"]);
    await runCli({ logs: logs.tools.demo }, ["logs", "-f", "-n", "50"]);
    await runCli({ logs: logs.tools.demo }, ["logs", "--follow", "database"]);
    await runCli({ open: open.tools.demo }, ["open", "sql", "--print"]);

    expect(secrets.calls).toEqual([
        { action: "put", name: "OPENAI_API_KEY" },
        { action: "delete", name: "OPENAI_API_KEY" },
        { action: "bulk", file: ".dev.vars" },
    ]);
    expect(env.calls).toEqual([{ action: "use", environment: "staging" }]);
    expect(config.calls).toEqual([{ action: "explain", key: "SUPACLOUD_API_URL" }]);
    expect(link.calls).toEqual([{ ref: "proj_abc" }]);
    expect(logs.calls).toEqual([
        { follow: true, limit: 50 },
        { follow: true, type: "database" },
    ]);
    expect(open.calls).toEqual([{ section: "sql", print: true }]);
});

test("rejects combining a positional argument with the explicit flag for the same field", async () => {
    const { calls, tools } = capture({
        action: Type.Enum(["put"]),
        name: Type.Optional(Type.String()),
    });
    await runCli({ secrets: tools.demo }, ["secrets", "put", "OPENAI_API_KEY", "--name", "OTHER"]);
    expect(calls).toEqual([]);
    expect(process.exitCode).toBe(1);
});

test("supports positional shortcuts for database query, edge_functions source, and project task_detail", async () => {
    const db = capture({ action: Type.Enum(["query"]), sql: Type.Optional(Type.String()) });
    const fn = capture({ action: Type.Enum(["source"]), slug: Type.Optional(Type.String()) });
    const proj = capture({ action: Type.Enum(["task_detail"]), task_id: Type.Optional(Type.String()) });
    const logs = capture({
        type: Type.Optional(Type.Enum(["all", "auth", "database", "api"])),
        limit: Type.Optional(Type.Integer()),
        follow: Type.Optional(Type.Boolean()),
    });

    await runCli({ database: db.tools.demo }, ["database", "query", "select 1"]);
    await runCli({ database: db.tools.demo }, ["database", "query", "--", "-- leading sql comment\nselect 1"]);
    await runCli({ edge_functions: fn.tools.demo }, ["edge_functions", "source", "hello"]);
    await runCli({ project: proj.tools.demo }, ["project", "task_detail", "task_123"]);
    await runCli({ logs: logs.tools.demo }, ["logs", "-n=50", "--follow=true", "api"]);

    expect(db.calls).toEqual([
        { action: "query", sql: "select 1" },
        { action: "query", sql: "-- leading sql comment\nselect 1" },
    ]);
    expect(fn.calls).toEqual([{ action: "source", slug: "hello" }]);
    expect(proj.calls).toEqual([{ action: "task_detail", task_id: "task_123" }]);
    expect(logs.calls).toEqual([{ limit: 50, follow: true, type: "api" }]);
});

test("suggests closest command or action on typos without breaking validation errors", async () => {
    expect(suggestClosest("log", ["login", "logs", "logout", "status"])).toBe("logs");
    expect(suggestClosest("lst", ["list", "upsert", "put", "delete"])).toBe("list");
    expect(suggestClosest("zzzzzz", ["list", "put"])).toBeNull();

    const secrets = capture({ action: Type.Enum(["list", "put"]) });
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
        await runCli({ logs: secrets.tools.demo }, ["log"]);
        expect(process.exitCode).toBe(1);
        expect(errors).toHaveBeenCalledWith("Did you mean: supacloud logs?");

        errors.mockClear();
        await runCli({ secrets: secrets.tools.demo }, ["secrets", "lst"]);
        expect(process.exitCode).toBe(1);
        expect(errors).toHaveBeenCalledWith("Did you mean: supacloud secrets list?");
    } finally {
        errors.mockRestore();
    }
});
