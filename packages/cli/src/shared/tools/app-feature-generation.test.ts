import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerAppTools, runAppTool, type ToolResult } from "./app-tools";

const roots: string[] = [];
const require = createRequire(import.meta.url);
const { compileProject } = require("../../../../compiler/dist/index.js") as typeof import("@supacloud/compiler");
const feature = {
    action: "generate", kind: "feature", name: "case-approval",
    permission: "cases:approve", read_permission: "cases:read", rpc: "approveCase",
    database_source: "db/schema.ts", database_table: "public.reviews", database_type: "ReviewRow",
    format: "json",
} as const;
type Plan = { ok: boolean; written?: boolean; code?: string; changes: { path: string; content: string }[] };
function data(result: ToolResult): Plan {
    return JSON.parse(result.content.map(part => part.text).join("\n")) as Plan;
}
async function fixture() {
    const root = await mkdtemp(join(tmpdir(), "feature-generation-"));
    roots.push(root);
    return root;
}
afterEach(async () => {
    for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

test("feature preview and apply share a complete, non-overwriting plan", async () => {
    const root = await fixture();
    const preview = data(await runAppTool({ ...feature, root, dry_run: true }));
    expect(preview).toMatchObject({ ok: true, written: false });
    expect(preview.changes).toHaveLength(9);
    expect(await readdir(root)).toEqual([]);
    const applied = data(await runAppTool({ ...feature, root }));
    expect(applied).toMatchObject({ ok: true, written: true });
    for (const change of preview.changes) {
        expect(await readFile(join(root, change.path), "utf8")).toBe(change.content);
    }
    expect(data(await runAppTool({ ...feature, root })).code).toBe("SCAFFOLD_EXISTS");
    expect(await readdir(root)).toEqual(["src"]);
});

test("aspect generation creates an explicit defineStaticAspect slice", async () => {
    const root = await fixture();
    const res = data(await runAppTool({
        action: "generate",
        kind: "aspect",
        name: "audit-timing",
        module: "orders",
        root,
        format: "json",
    }));
    expect(res).toMatchObject({ ok: true, written: true });
    expect(res.changes[0]?.path).toBe("src/features/orders/aspects/audit-timing.aspect.ts");
    const generated = await readFile(join(root, res.changes[0]!.path), "utf8");
    expect(generated).toContain("defineStaticAspect");
    expect(generated).toContain('effectKind: "observer"');
    expect(generated).not.toContain("defineOperationAspect");
});

test("app aspects inspects woven onion order, diff preview, AST code metrics, and dry-run materialization", async () => {
    const root = await fixture();
    await mkdir(join(root, "src"), { recursive: true });
    const { existsSync } = await import("node:fs");
    const cliNm = join(import.meta.dir, "../../../node_modules");
    const workspaceNm = join(import.meta.dir, "../../../../../node_modules");
    await symlink(existsSync(cliNm) ? cliNm : workspaceNm, join(root, "node_modules"), "dir");
    await writeFile(
        join(root, "tsconfig.json"),
        JSON.stringify({
            compilerOptions: {
                experimentalDecorators: true,
                strict: true,
                skipLibCheck: true,
                module: "ESNext",
                moduleResolution: "bundler",
                target: "ES2022",
                noEmit: true,
                paths: {
                    "@supacloud/app": [join(import.meta.dir, "../../../../app/src/index.ts")],
                    "@supacloud/app/core": [join(import.meta.dir, "../../../../app/src/core.ts")],
                },
            },
            include: ["src/**/*.ts"],
        }),
    );
    await writeFile(
        join(root, "src/orders.module.ts"),
        `import { Controller, Get, Module, defineControllerFabric } from "@supacloud/app";
import { defineStaticAspect } from "@supacloud/app/core";
export const traceAspect = defineStaticAspect({ effectKind: "observer", role: "telemetry" }, async (ctx, next) => next(ctx));
@Controller({
  path: "/orders",
  fabric: defineControllerFabric({
    weave: [{ id: "ctrl-trace", aspect: traceAspect }],
  }),
})
export class OrdersController {
  @Get("/")
  list() { return []; }
}
@Module({ name: "orders", tags: ["type:feature"], controllers: [OrdersController] })
export class OrdersModule {}
`,
    );

    const inspected = JSON.parse((await runAppTool({ action: "aspects", root, format: "json" })).content[0]!.text) as {
        operations: Array<{ operation: string; policyAspects?: string[] }>;
    };
    expect(inspected.operations[0]?.operation).toBe("GET /orders");
    expect(inspected.operations[0]?.policyAspects).toContain("traceAspect");

    const diffRes = JSON.parse((await runAppTool({ action: "aspects", root, diff: true, format: "json" })).content[0]!.text) as {
        entries: Array<{ hasWovenAspects: boolean }>;
    };
    expect(diffRes.entries[0]?.hasWovenAspects).toBe(true);

    const metricsRes = JSON.parse((await runAppTool({ action: "aspects", root, metrics: true, format: "json" })).content[0]!.text) as {
        totals: { maxCyclomaticComplexity: number };
    };
    expect(metricsRes.totals.maxCyclomaticComplexity).toBeGreaterThanOrEqual(1);

    const matRes = JSON.parse((await runAppTool({ action: "aspects", root, materialize: true, strip_config: true, format: "json" })).content[0]!.text) as {
        dryRun: boolean;
        operationsMaterialized: number;
    };
    expect(matRes.dryRun).toBe(true);
    expect(matRes.operationsMaterialized).toBe(1);
});

test("feature generation refuses guessed governance and overwrites", async () => {
    const root = await fixture();
    for (const args of [
        { permission: undefined }, { read_permission: undefined }, { rpc: undefined }, { database_source: undefined },
        { database_table: undefined }, { database_type: undefined }, { permission: " " },
        { rpc: "../unsafe" }, { permission: 'bad"permission' }, { force: true }, { module: "existing" },
    ]) {
        expect(data(await runAppTool({ ...feature, root, ...args }))).toMatchObject({
            ok: false, code: "SCAFFOLD_OPTION_INVALID",
        });
    }
    expect(data(await runAppTool({ ...feature, root, kind: "resource" }))).toMatchObject({
        ok: false, code: "SCAFFOLD_OPTION_INVALID",
    });
    expect(await readdir(root)).toEqual([]);
});

test("explicit parent registration imports the feature factory, not a fabricated module", async () => {
    const root = await fixture();
    await mkdir(join(root, "src"));
    await writeFile(join(root, "src/app.module.ts"), `import { Module } from "@supacloud/app";
@Module({ name: "app", tags: ["type:app"], imports: [] })
export class AppModule {}
`);
    const result = await runAppTool({ ...feature, root, register_in: "src/app.module.ts" });
    expect(result.isError, JSON.stringify(data(result))).toBe(false);
    const source = await readFile(join(root, "src/app.module.ts"), "utf8");
    expect(source).toContain("CaseApprovalFeature");
    expect(source).toContain("./features/case-approval/case-approval.feature");
});

test("feature conflicts fail before writing siblings or changing a parent", async () => {
    const root = await fixture();
    const directory = join(root, "src/features/case-approval");
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "case-approval.model.ts"), "user source");
    const result = await runAppTool({ ...feature, root });
    expect(data(result)).toMatchObject({ ok: false, code: "SCAFFOLD_EXISTS" });
    expect(await readdir(directory)).toEqual(["case-approval.model.ts"]);
});

test("the app tool exposes feature and explicit governance", () => {
    const schemas: Record<string, Record<string, unknown>> = {};
    const server = { tool(name: string, _description: string, schema: Record<string, unknown>) { schemas[name] = schema; } };
    registerAppTools(server);
    const name = "app";
    {
        expect(JSON.stringify(schemas[name]?.kind)).toContain("feature");
        expect(JSON.stringify(schemas[name]?.kind)).toContain("aspect");
        expect(schemas[name]).toHaveProperty("permission");
        expect(schemas[name]).toHaveProperty("read_permission");
        expect(schemas[name]).toHaveProperty("rpc");
        expect(schemas[name]).toHaveProperty("database_source");
        expect(schemas[name]).toHaveProperty("database_table");
        expect(schemas[name]).toHaveProperty("database_type");
    }
});

async function generatedFixture(options: { bindAdapters?: boolean } = { bindAdapters: true }) {
    const root = await fixture();
    expect((await runAppTool({ ...feature, root })).isError).toBe(false);
    if (options.bindAdapters) {
        const featurePath = join(root, "src/features/case-approval/case-approval.feature.ts");
        const source = await readFile(featurePath, "utf8");
        const bound = source
            .replace(
                'import { CaseApprovalRefresher } from "./case-approval.model";',
                [
                    'import {',
                    '    CaseApprovalJobStatuses, CaseApprovalReader, CaseApprovalReceipts,',
                    '    CaseApprovalRefresher, CaseApprovalWriter,',
                    '} from "./case-approval.model";',
                ].join("\n"),
            )
            .replace(
                "        CaseApprovalService,",
                [
                    "        CaseApprovalService,",
                    '        { provide: CaseApprovalReader, useValue: {}, scope: "request" },',
                    '        { provide: CaseApprovalWriter, useValue: {}, scope: "request" },',
                    '        { provide: CaseApprovalReceipts, useValue: {}, scope: "request" },',
                    '        { provide: CaseApprovalJobStatuses, useValue: {}, scope: "request" },',
                    '        { provide: CaseApprovalRefresher, useValue: {}, scope: "job" },',
                ].join("\n"),
            );
        await writeFile(featurePath, bound);
    }
    await mkdir(join(root, "db"), { recursive: true });
    await writeFile(join(root, "db/schema.ts"), "export type ReviewRow = { id: string; state: string; version: number };\n");
    await symlink(join(import.meta.dir, "../../../node_modules"), join(root, "node_modules"), "dir");
    await writeFile(join(root, "tsconfig.json"), JSON.stringify({
        compilerOptions: {
            experimentalDecorators: true, strict: true, skipLibCheck: true,
            module: "ESNext", moduleResolution: "bundler", target: "ES2022", noEmit: true, types: ["bun"],
            paths: {
                "@supacloud/app/core": [join(import.meta.dir, "../../../../app/src/core.ts")],
                "@supacloud/app": [join(import.meta.dir, "../../../../app/src/core.ts")],
                "@supacloud/contracts/client": [join(import.meta.dir, "../../../../contracts/src/client.ts")],
            },
        },
        include: ["src/**/*.ts"],
    }));
    return root;
}

test("the generated approval compiles only with the explicit persistent capability", async () => {
    const root = await generatedFixture();
    const options = { rootDir: join(root, "src"), outDir: join(root, "generated"), strict: true };
    const blocked = await compileProject(options);
    expect(blocked.diagnostics.some(item => item.severity === "error" && item.code.startsWith("command-"))).toBe(true);
    expect(blocked.written).toEqual([]);
    const compiled = await compileProject({
        ...options,
        commandCapabilities: {
            requirePersistentAdapters: true, permission: true,
            rpc: { approveCase: { boundary: "database", transaction: true, idempotency: true, audit: true } },
        },
    });
    expect(compiled.diagnostics.filter(item => item.severity === "error")).toEqual([]);
    const featureModule = compiled.graph.modules.find(module => module.featureSpec);
    expect(featureModule?.featureSpec?.transitions[0]?.permission).toBe("cases:approve");
    expect((featureModule?.featureSpec?.transitions[0] as { job?: string } | undefined)?.job)
        .toBe("case-approval.refresh");
    expect(featureModule?.commands[0]?.rpc).toBe("approveCase");
    expect(featureModule?.queries).toHaveLength(4);
    const featureSource = await readFile(join(root, "src/features/case-approval/case-approval.feature.ts"), "utf8");
    expect(featureSource).toContain('database: {"source":"db/schema.ts","table":"public.reviews","rowType":"ReviewRow"}');
    const contractsSource = await readFile(join(root, "src/features/case-approval/case-approval.contracts.ts"), "utf8");
    expect(contractsSource).toContain('import type { ReviewRow } from "../../../db/schema";');
    expect(contractsSource).toContain("export type CaseApprovalDatabaseRow = ReviewRow;");
    expect(contractsSource).toContain("Transport projection; the business result type is derived from the database source");
    expect(featureSource).toContain('tenantField: "tenant_id"');
    expect(featureSource).toContain('"CaseApprovalReader"');
    expect(featureSource).toContain('"CaseApprovalRefresher"');
    expect(featureSource).toContain('CaseApprovalRefresher: "job"');
    expect(await readFile(join(root, "src/features/case-approval/case-approval.feature.ts"), "utf8"))
        .toContain('tenantScope: "required"');
    expect(featureSource).toContain('@Query({ name: "case-approval.detail", permission: "cases:read", tenantScope: "required" })');
    expect(featureSource).toContain('@Query({ name: "case-approval.receipt", permission: "cases:read", tenantScope: "required" })');
    expect(featureSource).toContain('@Query({ name: "case-approval.job-status", permission: "cases:read", tenantScope: "required" })');
    expect(featureSource).toContain('permission: "cases:read",\n        query: CaseApprovalListQuery');
    expect(featureSource).toContain('permission: "cases:read",\n        params: CaseApprovalParams');
    expect(featureSource).toContain("DetailCaseApprovalQuery");
    expect(featureSource).toContain("ReceiptCaseApprovalQuery");
    expect(featureSource).toContain("JobStatusCaseApprovalQuery");
    expect(featureSource).toContain("providers: [");
    expect(await readFile(join(root, "src/features/case-approval/case-approval.feature.ts"), "utf8"))
        .toContain('idempotency: "required",\n        effect:');
    expect(await readFile(join(root, "src/features/case-approval/case-approval.feature.ts"), "utf8"))
        .toContain('code: "COMMAND_IDEMPOTENCY_CONFLICT"');
    expect(await readFile(join(root, "src/features/case-approval/case-approval.feature.ts"), "utf8"))
        .toContain('code: "FEATURE_OPERATION_RESULT_MISMATCH"');
    expect(await readFile(join(root, "src/features/case-approval/case-approval.feature.ts"), "utf8"))
        .toContain("type CaseApprovalApproveError =");
    expect(await readFile(join(root, "src/features/case-approval/case-approval.feature.ts"), "utf8"))
        .toContain('Effect.Effect<CaseApprovalResult, CaseApprovalApproveError, never>');
    expect(await readFile(join(root, "src/features/case-approval/case-approval.feature.ts"), "utf8"))
        .toContain('invalidateTags: [\n                "case-approval.list",');
    expect(await readFile(join(root, "src/features/case-approval/case-approval.feature.ts"), "utf8"))
        .toContain('"/:id/operations/:operationId"');
    expect(await readFile(join(root, "src/features/case-approval/case-approval.feature.ts"), "utf8"))
        .toContain('"/:id/operations/:operationId/status"');
    expect(await readFile(join(root, "src/features/case-approval/case-approval.feature.ts"), "utf8"))
        .toContain('tags: ["case-approval.list"]');
    expect(await readFile(join(root, "src/features/case-approval/case-approval.model.ts"), "utf8"))
        .toContain("export interface CaseApprovalReceiptPort");
    expect(await readFile(join(root, "src/features/case-approval/case-approval.model.ts"), "utf8"))
        .toContain("export interface CaseApprovalJobStatusPort");
    expect(await readFile(join(root, "src/features/case-approval/case-approval.contracts.ts"), "utf8"))
        .toContain("export const CaseApprovalReceipt =");
    expect(await readFile(join(root, "src/features/case-approval/case-approval.contracts.ts"), "utf8"))
        .toContain("export const CaseApprovalJobStatus =");
    expect(await readFile(join(root, "src/features/case-approval/case-approval.contracts.ts"), "utf8"))
        .toContain("export const CaseApprovalApproveInvalidateTags");
    const featureClientSource = await readFile(join(root, "src/features/case-approval/case-approval.client.ts"), "utf8");
    expect(featureClientSource).toContain("createFeatureSliceCommandClient");
    expect(featureClientSource).toContain("CaseApprovalApproveInvalidateTags");
    expect(featureClientSource).toContain("FeatureSliceCommandClientOptions");
    expect(await readFile(join(root, "src/features/case-approval/case-approval.feature.ts"), "utf8"))
        .toContain("requireFeatureJobContext(this.jobContext, input.operationId)");
    expect(await readFile(join(root, "src/features/case-approval/case-approval.feature.ts"), "utf8"))
        .toContain("input: CaseApprovalRefreshInput");
    expect(await readFile(join(root, "src/features/case-approval/case-approval.contracts.ts"), "utf8"))
        .toContain("export const CaseApprovalRefreshInput = t.Object");
    expect(await readFile(join(root, "src/features/case-approval/case-approval.contracts.ts"), "utf8"))
        .toContain('operationId: t.String({ minLength: 1, maxLength: 512, pattern: "^[A-Za-z0-9._:-]+$" })');
    expect(await readFile(join(root, "src/features/case-approval/case-approval.contracts.ts"), "utf8"))
        .toContain('t.Union([t.Literal("draft"), t.Literal("approved")])');
    const contractsManifest = JSON.parse(
        await readFile(join(root, "generated/contracts.manifest.json"), "utf8"),
    ) as {
        features?: Array<{ transitions?: Array<{
            invalidateTags?: string[];
            jobDetails?: { input?: string };
        }> }>;
    };
    expect(contractsManifest.features?.[0]?.transitions?.[0]?.jobDetails?.input)
        .toBe("CaseApprovalRefreshInput");
    expect(contractsManifest.features?.[0]?.transitions?.[0]?.invalidateTags)
        .toEqual(["case-approval.list", "case-approval.detail", "case-approval.receipt", "case-approval.job-status"]);
    const clientCompilation = await compileProject({
        ...options,
        generateClient: true,
        commandCapabilities: {
            requirePersistentAdapters: true, permission: true,
            rpc: { approveCase: { boundary: "database", transaction: true, idempotency: true, audit: true } },
        },
    });
    expect(clientCompilation.diagnostics.filter(item => item.severity === "error")).toEqual([]);
    const generatedClient = await readFile(join(root, "generated/client.ts"), "utf8");
    expect(generatedClient).toContain("/case-approval/:id/approve");
    expect(generatedClient).toContain("/case-approval/");
    expect(generatedClient).toContain("/case-approval");
    const generatedE2E = await readFile(join(root, "src/features/case-approval/case-approval.e2e.test.ts"), "utf8");
    expect(generatedE2E).toContain('test.skipIf(!enabled)');
    expect(generatedE2E).toContain('expect(replay.status).toBe(first.status)');
    expect(generatedE2E).toContain('expect(await object(replay)).toEqual(firstBody)');
    expect(generatedE2E).toContain('status: "confirmed", state: firstBody["state"], version: firstBody["version"]');
    expect(generatedE2E).toContain('conflicting replay');
    expect(generatedE2E).toContain('Promise.all');
    expect(generatedE2E).toContain('SUPACLOUD_FEATURE_E2E_OTHER_AUTHORIZATION');
    expect(generatedE2E).toContain('SUPACLOUD_FEATURE_E2E_REQUIRED');
    expect(generatedE2E).toContain('SUPACLOUD_FEATURE_E2E_RACE_ID');
    expect(generatedE2E).toContain('cross-tenant reads, writes and receipt disclosure');
    const factoryPath = join(root, "generated/application.ts");
    const before = await readFile(factoryPath, "utf8");
    const missingAdapter = await compileProject(options);
    expect(missingAdapter.diagnostics.some(item => item.severity === "error" && item.code.startsWith("command-"))).toBe(true);
    expect(missingAdapter.written).toEqual([]);
    expect(await readFile(factoryPath, "utf8")).toBe(before);
// Three cold compiles on a CI runner can exceed 30s; let the assertions decide.
}, { timeout: 120_000 });

async function runGeneratedAcceptance(root: string, configuration: Record<string, string>) {
    const env = Object.fromEntries(Object.entries(process.env)
        .filter(([key, value]) => !key.startsWith("SUPACLOUD_FEATURE_E2E_") && value !== undefined));
    const child = Bun.spawn([
        process.execPath, "--no-env-file", "test", "src/features/case-approval/case-approval.e2e.test.ts",
    ], { cwd: root, env: { ...env, ...configuration }, stdout: "pipe", stderr: "pipe" });
    const [code, stdout, stderr] = await Promise.all([
        child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ]);
    return { code, output: stdout + stderr };
}

test("generated acceptance skips only an entirely unconfigured developer run", async () => {
    const root = await fixture();
    expect((await runAppTool({ ...feature, root })).isError).toBe(false);
    const skipped = await runGeneratedAcceptance(root, {});
    expect(skipped.code).toBe(0);
    expect(skipped.output).toContain("2 skip");
    const configurations: Record<string, string>[] = [
        { SUPACLOUD_FEATURE_E2E_REQUIRED: "1" },
        { SUPACLOUD_FEATURE_E2E_URL: "https://unused.invalid" },
    ];
    for (const configuration of configurations) {
        const failed = await runGeneratedAcceptance(root, configuration);
        expect(failed.code).not.toBe(0);
        expect(failed.output).toContain("Feature acceptance requires");
    }
});

test.each([
    "valid", "first-conflict", "no-winner", "two-winners", "foreign-receipt",
    "unknown-receipt", "receipt-disclosure", "status-disclosure", "replay-disclosure",
] as const)("generated HTTP acceptance rejects false green: %s", async mode => {
    const root = await fixture();
    expect((await runAppTool({ ...feature, root })).isError).toBe(false);
    const rows = new Map([
        ["approval", { id: "approval", state: "draft", version: 4 }],
        ["race", { id: "race", state: "draft", version: 7 }],
    ]);
    const receipts = new Map<string, { body: string; row: { id: string; state: string; version: number } }>();
    const requests: string[] = [];
    // Protocol double only: proves the generated acceptance rejects broken responses, not DB atomicity.
    const server = Bun.serve({
        hostname: "127.0.0.1", port: 0,
        async fetch(req) {
            const segments = new URL(req.url).pathname.split("/").filter(Boolean);
            requests.push(`${req.method} ${segments.join("/")}`);
            const other = req.headers.get("authorization") === "Bearer other";
            const id = segments[1];
            if (segments.length === 1) return Response.json(other ? [] : [...rows.values()]);
            if (other) {
                const leak = (mode === "receipt-disclosure" && segments[2] === "operations" && segments.length === 4)
                    || (mode === "status-disclosure" && segments[4] === "status")
                    || (mode === "replay-disclosure" && req.method === "POST");
                return Response.json({}, { status: leak ? 200 : 403 });
            }
            const row = rows.get(id ?? "");
            if (!row) return Response.json({}, { status: 404 });
            if (segments.length === 2) return Response.json(row);
            if (segments[2] === "operations") {
                if (segments[4] === "status") {
                    return Response.json({ id, operationId: segments[3], status: "queued" });
                }
                return Response.json({
                    ...row, id: mode === "foreign-receipt" ? "foreign" : id,
                    operationId: segments[3], status: mode === "unknown-receipt" ? "unknown" : "confirmed",
                });
            }
            const body = await req.text();
            const key = req.headers.get("idempotency-key") ?? "";
            const receipt = receipts.get(key);
            if (receipt) return Response.json(receipt.row, { status: receipt.body === body ? 200 : 409 });
            if ((mode === "first-conflict" && id === "approval") || (mode === "no-winner" && id === "race")) {
                return Response.json({}, { status: 409 });
            }
            const input: unknown = JSON.parse(body);
            if (!(mode === "two-winners" && id === "race")
                && (row.state !== "draft" || input === null || typeof input !== "object"
                    || !("expectedVersion" in input) || input.expectedVersion !== row.version)) {
                return Response.json({}, { status: 409 });
            }
            const approved = { ...row, state: "approved", version: row.version + 1 };
            rows.set(id!, approved);
            receipts.set(key, { body, row: approved });
            return Response.json(approved);
        },
    });
    try {
        const result = await runGeneratedAcceptance(root, {
            SUPACLOUD_FEATURE_E2E_REQUIRED: "1",
            SUPACLOUD_FEATURE_E2E_URL: server.url.toString(),
            SUPACLOUD_FEATURE_E2E_AUTHORIZATION: "Bearer reviewer",
            SUPACLOUD_FEATURE_E2E_OTHER_AUTHORIZATION: "Bearer other",
            SUPACLOUD_FEATURE_E2E_ID: "approval",
            SUPACLOUD_FEATURE_E2E_RACE_ID: "race",
            SUPACLOUD_FEATURE_E2E_IDEMPOTENCY_KEY: "operation",
        });
        if (mode === "valid") {
            expect({ code: result.code, errors: result.code ? result.output : "" }).toEqual({ code: 0, errors: "" });
            expect(result.output).toContain("2 pass");
            expect(receipts.size).toBe(2);
        } else {
            expect(result.code, result.output).not.toBe(0);
        }
        expect(requests.length).toBeGreaterThan(0);
    } finally {
        server.stop(true);
    }
});

test("the generated approval blocks missing adapter bindings at compile time", async () => {
    const root = await generatedFixture({ bindAdapters: false });
    const result = await compileProject({
        rootDir: join(root, "src"), outDir: join(root, "generated"), strict: true,
        commandCapabilities: {
            requirePersistentAdapters: true, permission: true,
            rpc: { approveCase: { boundary: "database", transaction: true, idempotency: true, audit: true } },
        },
    });
    expect(result.diagnostics.filter(item => item.code === "feature-adapter-unresolved")).toHaveLength(5);
    expect(result.written).toEqual([]);
}, { timeout: 120_000 });

test("the generated approval tests enforce read and write adapter boundaries", async () => {
    const root = await generatedFixture();
    const child = Bun.spawn([
        process.execPath, "--no-env-file", "test", "src/features/case-approval/case-approval.feature.test.ts",
    ], { cwd: root, stdout: "pipe", stderr: "pipe" });
    const [code, stdout, stderr] = await Promise.all([
        child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ]);
    expect({ code, errors: code ? stdout + stderr : "" }).toEqual({ code: 0, errors: "" });
// Spawning the generated suite cold can exceed 30s on CI.
}, { timeout: 120_000 });

test("the generated approval passes strict TypeScript checking", async () => {
    const root = await generatedFixture();
    const types = Bun.spawn([
        process.execPath, join(root, "node_modules/typescript/bin/tsc"), "--project", join(root, "tsconfig.json"),
    ], { cwd: root, stdout: "pipe", stderr: "pipe" });
    const [typeCode, typeOut, typeErr] = await Promise.all([
        types.exited, new Response(types.stdout).text(), new Response(types.stderr).text(),
    ]);
    expect({ code: typeCode, errors: typeCode ? typeOut + typeErr : "" }).toEqual({ code: 0, errors: "" });
// A cold tsc pass over the generated project can exceed 30s on CI.
}, { timeout: 120_000 });

test("request contract changes flow into the write port and diagnose stale adapters", async () => {
    const root = await generatedFixture();
    const directory = join(root, "src/features/case-approval");
    const contractPath = join(directory, "case-approval.contracts.ts");
    const original = await readFile(contractPath, "utf8");
    const changed = original.replace(
        "reason: t.Optional(t.String({ maxLength: 2000 })),",
        "reason: t.Optional(t.String({ maxLength: 2000 })),\n    reference: t.Optional(t.String()),",
    );
    expect(changed).not.toBe(original);
    await writeFile(contractPath, changed);
    await writeFile(join(directory, "business-adapter.ts"), `import type { CaseApprovalWritePort } from "./case-approval.model";
export const writer: CaseApprovalWritePort = {
    async approve(_context, input) {
        const reference: string | undefined = input.reference;
        void reference;
        return { id: input.id, state: "approved", version: input.expectedVersion + 1 };
    },
};
`);
    async function check() {
        const child = Bun.spawn([
            process.execPath, join(root, "node_modules/typescript/bin/tsc"), "--project", join(root, "tsconfig.json"),
        ], { cwd: root, stdout: "pipe", stderr: "pipe" });
        const [code, stdout, stderr] = await Promise.all([
            child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
        ]);
        return { code, output: stdout + stderr };
    }
    expect(await check()).toEqual({ code: 0, output: "" });
    await writeFile(contractPath, changed.replace("reference: t.Optional(t.String())", "reference: t.Optional(t.Integer())"));
    const stale = await check();
    expect(stale.code).not.toBe(0);
    expect(stale.output).toContain("business-adapter.ts");
    expect(stale.output).toContain("number");
}, { timeout: 120_000 });
