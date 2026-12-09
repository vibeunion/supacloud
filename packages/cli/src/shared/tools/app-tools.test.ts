import { requireValue } from "../../test-helpers";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executionMode } from "../execution-policy";
import { __internal, registerAppAliases, registerAppTools, type AppToolArguments } from "./app-tools";

type AppCallback = (args: Partial<AppToolArguments>) => Promise<{
    isError: boolean;
    content: Array<{ type: "text"; text: string }>;
}>;

function captureAppCallback(): AppCallback {
    let callback: AppCallback | undefined;
    registerAppTools({
        tool(_name, _description, _schema, registered) {
            callback = registered as AppCallback;
        },
    });
    if (!callback) throw new Error("app tool was not registered");
    return callback;
}

function captureAliasCallbacks(): Record<string, AppCallback> {
    const callbacks: Record<string, AppCallback> = {};
    registerAppAliases({
        tool(name, _description, _schema, registered) {
            callbacks[name] = registered as AppCallback;
        },
    });
    return callbacks;
}

const FIXTURE_TSCONFIG = `{
  "compilerOptions": {
    "target": "ES2022",
    "module": "ESNext",
    "moduleResolution": "bundler",
    "paths": { "@supacloud/app": ["./src/runtime.ts"], "elysia": ["./src/elysia.ts"] },
    "experimentalDecorators": true,
    "strict": true
  }
}
`;

/** Local noop stand-in for @supacloud/app: AST analysis matches by decorator name only. */
const RUNTIME_SOURCE = `export class InjectionToken<T = unknown> {
  readonly name: string;
  constructor(name: string) { this.name = name; }
}
export function Injectable(_options: Record<string, unknown> = {}): ClassDecorator { return () => {}; }
export function Inject(_token: unknown): ParameterDecorator { return () => {}; }
export function Module(_options: Record<string, unknown>): ClassDecorator { return () => {}; }
export function Command(_options: Record<string, unknown>): ClassDecorator { return () => {}; }
export function Job(_options: Record<string, unknown>): ClassDecorator { return () => {}; }
export function Query(_options: Record<string, unknown>): ClassDecorator { return () => {}; }
export function Controller(_path: string): ClassDecorator { return () => {}; }
export function Body(): ParameterDecorator { return () => {}; }
export function Get(_path: string, _options?: Record<string, unknown>): MethodDecorator { return () => {}; }
export function Post(_path: string, _options?: Record<string, unknown>): MethodDecorator { return () => {}; }
`;

const FIXTURE_FILES: Record<string, string> = {
    "tsconfig.json": FIXTURE_TSCONFIG,
    "package.json": `{
  "name": "fixture",
  "dependencies": { "@supacloud/app": "0.0.0", "@supacloud/elysia": "0.0.0", "elysia": "1.4.30" },
  "devDependencies": { "bun-types": "1.3.0" },
  "optionalDependencies": { "sharp": "0.34.0" },
  "peerDependencies": { "react": "19.0.0" }
}
`,
    "src/runtime.ts": RUNTIME_SOURCE,
    "src/effect.ts": `export type Effect<A, E, R> = { readonly _effect: A; readonly _error?: E; readonly _requirements?: R };\n`,
    "src/elysia.ts": `export const t = {
  Object: (_shape: Record<string, unknown>) => ({ type: "object" }),
  String: (_options?: Record<string, unknown>) => ({ type: "string" }),
  Integer: (_options?: Record<string, unknown>) => ({ type: "integer" }),
};
`,
    "src/features/shared/tokens.ts": `import { InjectionToken } from "../../runtime";

export const DB_CLIENT = new InjectionToken("supacloud.db-client");
export const AUDIT_SERVICE = new InjectionToken("supacloud.audit-service");
`,

    "src/features/audit/audit.service.ts": `import { Injectable } from "../../runtime";

@Injectable()
export class AuditService {
  record(event: string): string {
    return event;
  }
}
`,

    "src/features/audit/audit.module.ts": `import { Module } from "../../runtime";
import { AUDIT_SERVICE } from "../shared/tokens";
import { AuditService } from "./audit.service";

@Module({
  name: "audit",
  providers: [{ provide: AUDIT_SERVICE, useClass: AuditService }],
  exports: [AUDIT_SERVICE],
})
export class AuditModule {}
`,

    "src/features/case/case.service.ts": `import { Inject, Injectable } from "../../runtime";
import { AUDIT_SERVICE, DB_CLIENT } from "../shared/tokens";

@Injectable()
export class CaseService {
  constructor(
    @Inject(AUDIT_SERVICE) readonly audit: unknown,
    @Inject(DB_CLIENT) readonly db: unknown,
  ) {}
}
`,

    "src/features/case/accept-case.command.ts": `import { Command, Inject, Injectable } from "../../runtime";
import { CaseService } from "./case.service";

@Injectable()
@Command({
  name: "case.accept",
  permission: "case.accept",
  transaction: "required",
  audit: "case.accepted",
  idempotency: "required",
})
export class AcceptCaseCommand {
  constructor(@Inject(CaseService) readonly cases: unknown) {}
}
`,

    "src/features/case/contracts.ts": `export const AcceptCaseBody = { type: "object" } as const;
export const AcceptCaseParams = { type: "object" } as const;
export const AcceptCaseQuery = { type: "object" } as const;
export const DetailParams = {
  type: "object", properties: { caseId: { type: "string" } }, required: ["caseId"],
} as const;
export const CaseResponse = {
  type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"],
} as const;
`,

    "src/features/case/case.controller.ts": `import type { Effect } from "../../effect";
import { Body, Controller, Get, Inject, Post } from "../../runtime";
import { CaseService } from "./case.service";
import { AcceptCaseCommand } from "./accept-case.command";
import { AcceptCaseBody, AcceptCaseParams, AcceptCaseQuery, DetailParams, CaseResponse } from "./contracts";

@Controller("/cases")
export class CaseController {
  constructor(@Inject(CaseService) readonly cases: unknown) {}

  @Get("/:caseId", { params: DetailParams, response: CaseResponse, effect: { required: true, dependencies: [], errors: [], retry: "none" } })
  detail(): Effect<{ ok: boolean }, never, never> {
    return { _effect: { ok: true } };
  }

  @Post("/accept", {
    command: AcceptCaseCommand,
    body: AcceptCaseBody,
    params: AcceptCaseParams,
    query: AcceptCaseQuery,
    response: CaseResponse,
    effect: { required: true, dependencies: [], errors: [], retry: "none" },
  })
  accept(@Body() _body: unknown): Effect<{ ok: boolean }, never, never> {
    return { _effect: { ok: true } };
  }
}
`,

    "src/features/case/rebuild.job.ts": `import { Injectable, Job } from "../../runtime";

@Injectable()
@Job({ name: "case.rebuild", mode: "task", idempotency: "required", timeoutSec: 30, maxAttempts: 2 })
export class RebuildJob {}
`,

    "src/features/case/case.module.ts": `import { Module } from "../../runtime";
import { AuditModule } from "../audit/audit.module";
import { CaseService } from "./case.service";
import { AcceptCaseCommand } from "./accept-case.command";
import { CaseController } from "./case.controller";
import { RebuildJob } from "./rebuild.job";

@Module({
  name: "case",
  imports: [AuditModule],
  providers: [CaseService, AcceptCaseCommand, RebuildJob],
  controllers: [CaseController],
  jobs: [RebuildJob],
})
export class CaseModule {}
`,
};

async function writeFixtureProject(root: string): Promise<void> {
    const { mkdir, writeFile } = await import("node:fs/promises");
    const { dirname } = await import("node:path");
    for (const [relativePath, content] of Object.entries(FIXTURE_FILES)) {
        const absolute = join(root, relativePath);
        await mkdir(dirname(absolute), { recursive: true });
        await writeFile(absolute, content, "utf8");
    }
}

function runGit(root: string, args: string[]): void {
    const result = Bun.spawnSync(["git", "-C", root, ...args], { stdout: "pipe", stderr: "pipe" });
    if (result.exitCode !== 0) {
        throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString()}`);
    }
}

describe("app tools", () => {
    let root: string;
    const app = captureAppCallback();

    beforeAll(async () => {
        root = mkdtempSync(join(tmpdir(), "supacloud-app-tools-"));
        const { mkdir, writeFile } = await import("node:fs/promises");
        const { dirname } = await import("node:path");
        for (const [relativePath, content] of Object.entries(FIXTURE_FILES)) {
            const absolute = join(root, relativePath);
            await mkdir(dirname(absolute), { recursive: true });
            await writeFile(absolute, content, "utf8");
        }
    });

    afterAll(() => {
        rmSync(root, { recursive: true, force: true });
    });

    test("generate scaffolds module/command/query/controller files", async () => {
        const moduleResult = await app({ action: "generate", kind: "module", name: "billing", root });
        expect(moduleResult.isError).toBe(false);
        const moduleFile = join(root, "src/features/billing/billing.module.ts");
        expect(existsSync(moduleFile)).toBe(true);
        const moduleSource = readFileSync(moduleFile, "utf8");
        expect(moduleSource).toContain('from "@supacloud/app"');
        expect(moduleSource).toContain('name: "billing"');
        expect(moduleSource).toContain("export class BillingModule");

        const commandResult = await app({
            action: "generate", kind: "command", module: "billing", name: "issue-invoice", root,
        });
        expect(commandResult.isError).toBe(false);
        const commandFile = join(root, "src/features/billing/commands/issue-invoice.command.ts");
        const commandSource = readFileSync(commandFile, "utf8");
        expect(commandSource).toContain("@Command({");
        expect(commandSource).toContain('name: "billing.issueInvoice"');
        expect(commandSource).toContain('transaction: "required"');
        expect(commandSource).toContain('audit: "billing.issueInvoice.completed"');
        expect(commandSource).toContain('idempotency: "required"');
        expect(commandSource).toContain("Implement IssueInvoiceCommand.execute before exposing this command");
        expect(commandSource).toContain("export class IssueInvoiceCommand");

        const queryResult = await app({
            action: "generate", kind: "query", module: "billing", name: "list-invoices", root,
        });
        expect(queryResult.isError).toBe(false);
        expect(readFileSync(join(root, "src/features/billing/queries/list-invoices.query.ts"), "utf8"))
            .toContain("export class ListInvoicesQuery");

        const controllerResult = await app({ action: "generate", kind: "controller", module: "billing", root });
        expect(controllerResult.isError).toBe(false);
        expect(readFileSync(join(root, "src/features/billing/billing.controller.ts"), "utf8"))
            .toContain('@Controller("/billing")');

        const jobResult = await app({ action: "generate", kind: "job", module: "billing", name: "sync-orders", root });
        expect(jobResult.isError).toBe(false);
        const jobSource = readFileSync(join(root, "src/features/billing/jobs/sync-orders.job.ts"), "utf8");
        expect(jobSource).toContain("@Job({");
        expect(jobSource).toContain('name: "billing.syncOrders"');
        expect(jobSource).toContain('mode: "task"');
        expect(jobSource).toContain("export class SyncOrdersJob");
        expect(jobSource).toContain("Implement SyncOrdersJob.run");

        const contractResult = await app({ action: "generate", kind: "contract", module: "billing", name: "issue-invoice", root });
        expect(contractResult.isError).toBe(false);
        const contractSource = readFileSync(join(root, "src/features/billing/contracts/issue-invoice.contract.ts"), "utf8");
        expect(contractSource).toContain("IssueInvoiceBody");
        expect(contractSource).toContain("IssueInvoiceResponse");
        expect(contractSource).toContain('from "elysia"');
        expect(contractResult.content[0].text).toContain("import { IssueInvoiceBody, IssueInvoiceResponse }");
        expect(contractResult.content[0].text).toContain("responses: { 200: IssueInvoiceResponse }");
    });

    test("init creates an isolated, ready-to-run project template", async () => {
        const initRoot = mkdtempSync(join(tmpdir(), "supacloud-init-"));
        try {
            const result = await app({ action: "init", root: initRoot, name: "orders" });
            expect(result.isError).toBe(false);
            const manifest = readFileSync(join(initRoot, "package.json"), "utf8");
            expect(manifest).toContain('"@supabase/supabase-js"');
            expect(manifest).toContain('"@supacloud/app"');
            expect(manifest).toContain('"effect"');
            expect(manifest).toContain('"@supacloud/compiler"');
            expect(readFileSync(join(initRoot, "src/app.module.ts"), "utf8")).toContain("HealthModule");
            expect(readFileSync(join(initRoot, "src/features/health/health.ts"), "utf8")).toContain("Effect");
        } finally {
            rmSync(initRoot, { recursive: true, force: true });
        }
    });

    test("init --template client creates a supabase-js-only directory", async () => {
        const initRoot = mkdtempSync(join(tmpdir(), "supacloud-init-client-"));
        try {
            const result = await app({ action: "init", root: initRoot, name: "orders-client", template: "client" });
            expect(result.isError).toBe(false);
            const manifest = readFileSync(join(initRoot, "package.json"), "utf8");
            expect(manifest).toContain('"@supabase/supabase-js"');
            expect(manifest).not.toContain('"@supacloud/app"');
            expect(manifest).not.toContain('"effect"');
            expect(readFileSync(join(initRoot, "src/client.ts"), "utf8")).toContain('from "@supabase/supabase-js"');
            expect(readFileSync(join(initRoot, ".env.example"), "utf8")).toContain("SUPABASE_URL=");
        } finally {
            rmSync(initRoot, { recursive: true, force: true });
        }
    });

    test("init --format json returns a machine-readable project handoff", async () => {
        const root = mkdtempSync(join(tmpdir(), "supacloud-init-json-"));
        try {
            const result = await app({ action: "init", root, name: "orders", format: "json" });
            expect(result.isError).toBe(false);
            expect(JSON.parse(result.content[0]!.text)).toMatchObject({
                version: 1,
                ok: true,
                root,
                name: "orders",
                template: "minimal",
                files: expect.arrayContaining([
                    "src/app.module.ts",
                    "src/features/health/health.ts",
                    "src/features/health/health.test.ts",
                    "AGENTS.md",
                ]),
                next: ["bun install", "bun run check", "bun run dev"],
            });
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    test("generate refuses to overwrite without --force and rejects duplicate controllers", async () => {
        const moduleFile = join(root, "src/features/billing/billing.module.ts");
        await expect(app({ action: "generate", kind: "module", name: "billing", root }))
            .rejects.toThrow("already exists");

        const forced = await app({ action: "generate", kind: "module", name: "billing", root, force: true });
        expect(forced.isError).toBe(false);
        expect(requireValue(forced.content[0]).text).toContain("overwritten");
        expect(existsSync(moduleFile)).toBe(true);

        // Fixture already has case.controller.ts -> prompts manual merge, --force does not overwrite
        await expect(app({ action: "generate", kind: "controller", module: "case", root }))
            .rejects.toThrow("手工合并");
        await expect(app({ action: "generate", kind: "controller", module: "case", root, force: true }))
            .rejects.toThrow("手工合并");
    });

    test("check reports missing generated files without writing them", async () => {
        const result = await app({ action: "check", root });
        expect(result.isError).toBe(true);
        expect(requireValue(result.content[0]).text).toContain("generated artifact mismatch");
        expect(requireValue(result.content[0]).text).toContain("no files written");
        expect(existsSync(join(root, "generated"))).toBe(false);
        const json = await app({ action: "check", root, format: "json" });
        expect(JSON.parse(json.content[0].text).next)
            .toEqual(["supacloud app compile", "supacloud app check --format json"]);
    });

    test("compile writes application.ts and app.manifest.json", async () => {
        const result = await app({ action: "compile", root });
        expect(result.isError, result.content.map((chunk) => chunk.text).join("\n")).toBe(false);
        expect(existsSync(join(root, "generated", "application.ts"))).toBe(true);
        expect(existsSync(join(root, "generated", "app.manifest.json"))).toBe(true);
        expect(existsSync(join(root, "generated", "graphql.ts"))).toBe(false);
        expect((await app({ action: "check", root })).isError).toBe(false);
        const clean = await app({ action: "check", root, format: "json" });
        expect(JSON.parse(clean.content[0].text).next)
            .toEqual(["supacloud app verify-plan --target <module>"]);
    });

    test("client schema boundaries reject runtime imports without replacing valid artifacts", async () => {
        const isolatedRoot = mkdtempSync(join(tmpdir(), "supacloud-app-client-boundary-"));
        try {
            const { mkdir, writeFile } = await import("node:fs/promises");
            const { dirname } = await import("node:path");
            for (const [relativePath, content] of Object.entries(FIXTURE_FILES)) {
                const absolute = join(isolatedRoot, relativePath);
                await mkdir(dirname(absolute), { recursive: true });
                await writeFile(absolute, content, "utf8");
            }
            // Exercise the installed compiler through the CLI's strict client-generation defaults.
            const compiled = await app({ action: "compile", root: isolatedRoot });
            expect(compiled.isError, compiled.content.map((chunk) => chunk.text).join("\n")).toBe(false);
            const client = readFileSync(join(isolatedRoot, "generated/client.ts"), "utf8");
            expect(client).toContain("features/case/contracts");
            expect(client).not.toContain("features/case/case.controller");
            const previous = ["application.ts", "app.manifest.json", "client.ts", "openapi.ts", "contracts.manifest.json"]
                .map((name) => {
                    const path = join(isolatedRoot, "generated", name);
                    return { path, bytes: readFileSync(path) };
                });
            const controllerPath = join(isolatedRoot, "src/features/case/case.controller.ts");
            const validController = readFileSync(controllerPath, "utf8");
            const contracts = readFileSync(join(isolatedRoot, "src/features/case/contracts.ts"), "utf8");
            const unsafeController = validController.replace(
                'import { AcceptCaseBody, AcceptCaseParams, AcceptCaseQuery, DetailParams, CaseResponse } from "./contracts";',
                contracts,
            );
            expect(unsafeController).not.toBe(validController);
            writeFileSync(controllerPath, unsafeController);
            for (const action of ["check", "compile"] as const) {
                const result = await app({ action, root: isolatedRoot });
                expect(result.isError).toBe(true);
                expect(result.content.map((chunk) => chunk.text).join("\n"))
                    .toContain("client-schema-runtime-import");
                for (const { path, bytes } of previous) expect(readFileSync(path)).toEqual(bytes);
                expect(readFileSync(controllerPath, "utf8")).toBe(unsafeController);
            }
            writeFileSync(controllerPath, validController);
            const recovered = await app({ action: "check", root: isolatedRoot });
            expect(recovered.isError, recovered.content.map((chunk) => chunk.text).join("\n")).toBe(false);
        } finally {
            rmSync(isolatedRoot, { recursive: true, force: true });
        }
    }, 30_000);

    test("default governance rejects missing idempotency without creating or replacing artifacts", async () => {
        const isolatedRoot = mkdtempSync(join(tmpdir(), "supacloud-app-governance-"));
        try {
            const { mkdir, writeFile } = await import("node:fs/promises");
            const { dirname } = await import("node:path");
            for (const [relativePath, content] of Object.entries(FIXTURE_FILES)) {
                const absolute = join(isolatedRoot, relativePath);
                await mkdir(dirname(absolute), { recursive: true });
                await writeFile(absolute, content, "utf8");
            }
            // Exercise the installed compiler's defaults, not a capability override.
            const commandPath = join(isolatedRoot, "src/features/case/accept-case.command.ts");
            const complete = readFileSync(commandPath, "utf8");
            const incomplete = complete.replace('  idempotency: "required",\n', "");
            expect(incomplete).not.toBe(complete);
            const artifacts = ["application.ts", "app.manifest.json"]
                .map((name) => join(isolatedRoot, "generated", name));
            writeFileSync(commandPath, incomplete);
            for (const action of ["check", "compile"] as const) {
                const result = await app({ action, root: isolatedRoot });
                expect(result.isError).toBe(true);
                expect(result.content.map((chunk) => chunk.text).join("\n"))
                    .toContain("command-persistence-required");
                for (const path of artifacts) expect(existsSync(path)).toBe(false);
            }

            writeFileSync(commandPath, complete);
            const compiled = await app({ action: "compile", root: isolatedRoot });
            expect(compiled.isError, compiled.content.map((chunk) => chunk.text).join("\n")).toBe(false);
            const previous = artifacts.map((path) => ({ path, bytes: readFileSync(path) }));
            writeFileSync(commandPath, incomplete);
            for (const action of ["check", "compile"] as const) {
                const result = await app({ action, root: isolatedRoot });
                expect(result.isError).toBe(true);
                expect(result.content.map((chunk) => chunk.text).join("\n"))
                    .toContain("command-persistence-required");
                for (const { path, bytes } of previous) expect(readFileSync(path)).toEqual(bytes);
            }
        } finally {
            rmSync(isolatedRoot, { recursive: true, force: true });
        }
    }, 30_000);

    test("check honors governance capabilities and rejects artifact drift without writing", async () => {
        const configPath = join(root, "supacloud.config.mjs");
        writeFileSync(configPath, 'export default { root: "src", commandCapabilities: { transaction: false } };\n');
        const artifactPath = join(root, "generated/application.ts");
        const original = readFileSync(artifactPath, "utf8");
        try {
            const result = await app({ action: "check", root });
            expect(result.isError).toBe(true);
            expect(requireValue(result.content[0]).text).toContain("command-transaction-unsupported");
            expect(readFileSync(artifactPath, "utf8")).toBe(original);
            const compiled = await app({ action: "compile", root });
            expect(compiled.isError).toBe(true);
            expect(readFileSync(artifactPath, "utf8")).toBe(original);
        } finally {
            rmSync(configPath);
        }
        writeFileSync(artifactPath, original + "\n// drift\n");
        expect((await app({ action: "check", root })).isError).toBe(true);
        writeFileSync(artifactPath, original);
    });
    test("context returns project graph and module neighborhood as structured AI context", async () => {
        const project = await app({ action: "context", root, format: "json" });
        expect(project.isError).toBe(false);
        const pack = JSON.parse(project.content[0].text);
        expect(pack.version).toBe(1);
        expect(pack.root).toBe(root);
        expect(pack.modules.map((module: { name: string }) => module.name))
            .toEqual(expect.arrayContaining(["audit", "case"]));
        expect(pack.externalTokens).toContain("DB_CLIENT");
        expect(pack.allowedDependencies.dependencies).toEqual(expect.arrayContaining(["@supacloud/app", "@supacloud/elysia"]));
        expect(pack.allowedDependencies.devDependencies).toEqual(["bun-types"]);
        expect(pack.allowedDependencies.optionalDependencies).toEqual(["sharp"]);
        expect(pack.allowedDependencies.peerDependencies).toEqual(["react"]);
        expect(pack.commands.doctor).toContain("app doctor");
        expect(pack.commands.fix).toBe("supacloud app fix --fix <fix.json>");
        expect(pack.defaults.readTransport).toBe("postrust-supabase-js");
        expect(pack.defaults.writeTransport).toEqual({
            ordinaryCrud: "postrust-supabase-js",
            compilerLane: "model-command",
            governedSql: "governed-sql",
            legacyRpc: "legacy-rpc",
        });
        expect(pack.defaults.writeTransport).not.toBe("command-rpc");
        expect(pack.semantic.hash).toMatch(/^[a-f0-9]{64}$/);
        expect(pack.semantic.sourceHash).toMatch(/^[a-f0-9]{64}$/);

        const module = await app({ action: "context", root, target: "case", format: "json" });
        const modulePack = JSON.parse(module.content[0].text);
        expect(modulePack.subject).toBe("case");
        expect(modulePack.conventions.writeTransport).toEqual(pack.defaults.writeTransport);
        expect(modulePack.conventions.readTransport).toBe("postrust-supabase-js");
        expect(modulePack.modules.map((entry: { name: string }) => entry.name))
            .toEqual(expect.arrayContaining(["case", "audit"]));
        expect(modulePack.relatedModules.imports).toEqual(expect.arrayContaining(["audit"]));
        expect(modulePack.task.schema).toBe("supacloud.vibecoding-task.v1");
        expect(modulePack.task.ownedFiles).toEqual(expect.arrayContaining([
            "src/features/case/case.service.ts",
            "src/features/case/case.controller.ts",
        ]));
        expect(modulePack.task.requiredInputs).toEqual(expect.arrayContaining([
            "case.accept: persistent transaction adapter",
        ]));
        expect(modulePack.task.verification.tests).toEqual([]);
        expect(modulePack.task.verification.commands).toEqual([
            ["git", "diff", "--check"],
        ]);
        expect(modulePack.task.allowedCommands).toContain("supacloud app verify --changed");
        for (const target of ["CaseModule", "CaseService", "case.accept", "case.rebuild"]) {
            const result = await app({ action: "context", root, target, format: "json" });
            expect(result.isError).toBe(false);
            expect(JSON.parse(result.content[0].text)).toEqual(modulePack);
        }
    }, 30_000);

    test("lens returns separate source and semantic identities without writing", async () => {
        const result = await app({ action: "lens", root, format: "json" });
        expect(result.isError).toBe(false);
        const lens = JSON.parse(result.content[0].text);
        expect(lens.readOnly).toBe(true);
        expect(lens.snapshot.schema).toBe("supacloud.semantic.v1");
        expect(lens.snapshot.semanticHash).toMatch(/^[a-f0-9]{64}$/);
        expect(lens.snapshot.sourceHash).toMatch(/^[a-f0-9]{64}$/);
        expect(lens.nodes.some((node: { kind: string }) => node.kind === "command")).toBe(true);
        expect(lens.nodes.every((node: { value?: unknown }) => node.value === undefined)).toBe(true);
        const scoped = await app({ action: "lens", root, target: "case", format: "json" });
        expect(JSON.parse(scoped.content[0].text).subject).toBe("case");
        const detailed = await app({ action: "lens", root, format: "json", detail: true });
        expect(JSON.parse(detailed.content[0].text).nodes.some((node: { value?: unknown }) => node.value !== undefined)).toBe(true);
    }, 30_000);

    test("doctor reports actionable checks and passes after a clean compile", async () => {
        await app({ action: "compile", root });
        const result = await app({ action: "doctor", root, format: "json" });
        expect(result.isError).toBe(false);
        const doctor = JSON.parse(result.content[0].text);
        expect(doctor.ok).toBe(true);
        expect(doctor.autoFixable).toBe(0);
        expect(doctor.inputRequired).toBe(0);
        expect(doctor.manualFixes).toBe(0);
        expect(doctor.fixPlan).toEqual([]);
        expect(doctor.next).toEqual(["supacloud app compile", "supacloud app verify-plan --target <module>"]);
        expect(doctor.checks.find((check: { name: string }) => check.name === "modules")).toMatchObject({ ok: true, layer: "source" });
        expect(doctor.checks.find((check: { name: string }) => check.name === "generated-artifacts")).toMatchObject({ ok: true, layer: "artifact" });
        expect(doctor.unwiredContracts.some((entry: { file: string }) => entry.file.includes("issue-invoice.contract.ts"))).toBe(true);

        const text = await app({ action: "doctor", root });
        expect(text.isError).toBe(false);
        expect(text.content[0].text).toContain("OK source modules:");
        expect(text.content[0].text).toContain("OK artifact generated-artifacts:");
        expect(text.content[0].text).toContain("No blocking issues");
        expect(text.content[0].text).toContain("unwired contract file(s)");
    });

    test("doctor labels failed source, artifact and runtime checks", async () => {
        const isolatedRoot = mkdtempSync(join(tmpdir(), "supacloud-doctor-layers-"));
        try {
            const { mkdir, writeFile } = await import("node:fs/promises");
            const { dirname } = await import("node:path");
            for (const [relativePath, content] of Object.entries(FIXTURE_FILES)) {
                const absolute = join(isolatedRoot, relativePath);
                await mkdir(dirname(absolute), { recursive: true });
                await writeFile(absolute, content, "utf8");
            }
            writeFileSync(join(isolatedRoot, "database.sources.json"), "{}");
            await mkdir(join(isolatedRoot, "node_modules/@supacloud/db"), { recursive: true });
            writeFileSync(join(isolatedRoot, "node_modules/@supacloud/db/package.json"), JSON.stringify({
                name: "@supacloud/db", type: "module",
            }));
            const result = await app({ action: "doctor", root: isolatedRoot, format: "json" });
            expect(result.isError).toBe(true);
            const doctor = JSON.parse(result.content[0].text);
            expect(doctor.checks).toEqual(expect.arrayContaining([
                expect.objectContaining({ name: "project-root", ok: true, layer: "source" }),
                expect.objectContaining({ name: "tsconfig", ok: true, layer: "source" }),
                expect.objectContaining({ name: "modules", ok: true, layer: "source" }),
                expect.objectContaining({
                    name: "generated-artifacts",
                    ok: false,
                    layer: "artifact",
                    detail: "generated artifacts are missing or stale",
                }),
                expect.objectContaining({ name: "database-source-contracts", ok: false, layer: "runtime" }),
            ]));
            const text = await app({ action: "doctor", root: isolatedRoot });
            expect(text.isError).toBe(true);
            expect(text.content[0].text).toContain("FAIL artifact generated-artifacts: generated artifacts are missing or stale");
            expect(text.content[0].text).toContain("FAIL runtime database-source-contracts:");
            expect(text.content[0].text).toContain("OK source modules:");
        } finally {
            rmSync(isolatedRoot, { recursive: true, force: true });
        }
    }, 30_000);

    test("context rejects unknown and ambiguous targets without losing module lookup", async () => {
        expect(await app({ action: "context", root, target: "not-a-symbol", format: "json" }).catch((error: unknown) => error))
            .toMatchObject({ message: expect.stringContaining('No context target named "not-a-symbol"') });
        const isolatedRoot = mkdtempSync(join(tmpdir(), "supacloud-context-owners-"));
        try {
            const { mkdir, writeFile } = await import("node:fs/promises");
            const { dirname } = await import("node:path");
            for (const [relativePath, content] of Object.entries(FIXTURE_FILES)) {
                const absolute = join(isolatedRoot, relativePath);
                await mkdir(dirname(absolute), { recursive: true });
                await writeFile(absolute, relativePath.startsWith("src/features/audit/")
                    ? content.replaceAll("AuditService", "CaseService") : content, "utf8");
            }
            expect(await app({ action: "context", root: isolatedRoot, target: "CaseService", format: "json" }).catch((error: unknown) => error))
                .toMatchObject({ message: expect.stringContaining("Select a module name: audit, case") });
            const result = await app({ action: "context", root: isolatedRoot, target: "case", format: "json" });
            expect(JSON.parse(result.content[0].text).subject).toBe("case");
            expect(existsSync(join(isolatedRoot, "generated"))).toBe(false);
        } finally {
            rmSync(isolatedRoot, { recursive: true, force: true });
        }
    });

    test("app and top-level tool schemas expose changed-scope verification", () => {
        let appSchema: unknown;
        registerAppTools({
            tool(_name, _description, schema) {
                appSchema = schema;
            },
        });
        expect(JSON.stringify(appSchema)).toContain('"verify"');
        expect(JSON.stringify(appSchema)).toContain('"changed"');

        const aliases = captureAliasCallbacks();
        expect(aliases.verify).toBeDefined();
    });

    test("verify refuses an implicit full-suite fallback", async () => {
        await expect(app({ action: "verify", root })).rejects.toThrow(
            "app verify requires --changed",
        );
    });

    test("verify --changed selects owned modules and only their focused tests", async () => {
        const isolatedRoot = mkdtempSync(join(tmpdir(), "supacloud-verify-git-"));
        try {
            await writeFixtureProject(isolatedRoot);
            const testFile = join(isolatedRoot, "src/features/case/case.test.ts");
            writeFileSync(testFile, `import { expect, test } from "bun:test";
test("case fixture", () => expect(true).toBe(true));
`);
            const compiled = await app({ action: "compile", root: isolatedRoot });
            expect(compiled.isError, compiled.content.map((chunk) => chunk.text).join("\n")).toBe(false);

            runGit(isolatedRoot, ["init", "--quiet"]);
            runGit(isolatedRoot, ["config", "user.email", "test@example.com"]);
            runGit(isolatedRoot, ["config", "user.name", "Supacloud Test"]);
            runGit(isolatedRoot, ["add", "."]);
            runGit(isolatedRoot, ["commit", "--quiet", "-m", "fixture"]);

            const caseService = join(isolatedRoot, "src/features/case/case.service.ts");
            writeFileSync(caseService, `${readFileSync(caseService, "utf8")}\n// focused change\n`);
            const result = await app({ action: "verify", root: isolatedRoot, changed: true, format: "json" });
            expect(result.isError, result.content.map((chunk) => chunk.text).join("\n")).toBe(false);
            const payload = JSON.parse(result.content[0].text);
            expect(payload.ok).toBe(true);
            expect(payload.affectedModules).toEqual(["case"]);
            expect(payload.changed).toEqual(["src/features/case/case.service.ts"]);
            expect(payload.checks.focusedTests.executed).toBe(true);
            expect(payload.tests).toEqual(["src/features/case/case.test.ts"]);

            runGit(isolatedRoot, ["add", "."]);
            runGit(isolatedRoot, ["commit", "--quiet", "-m", "case change"]);
            const auditService = join(isolatedRoot, "src/features/audit/audit.service.ts");
            writeFileSync(auditService, `${readFileSync(auditService, "utf8")}\n// unrelated module change\n`);
            const unrelated = await app({ action: "verify", root: isolatedRoot, changed: true, format: "json" });
            const unrelatedPayload = JSON.parse(unrelated.content[0].text);
            expect(unrelatedPayload.affectedModules).toEqual(["audit"]);
            expect(unrelatedPayload.tests).toEqual([]);
        } finally {
            rmSync(isolatedRoot, { recursive: true, force: true });
        }
    }, 60_000);

    test("verify reports compiler failure without executing focused tests", async () => {
        const isolatedRoot = mkdtempSync(join(tmpdir(), "supacloud-verify-failure-"));
        try {
            await writeFixtureProject(isolatedRoot);
            const testFile = join(isolatedRoot, "src/features/case/case.test.ts");
            writeFileSync(testFile, `import { expect, test } from "bun:test";
test("case fixture", () => expect(true).toBe(true));
`);
            const compiled = await app({ action: "compile", root: isolatedRoot });
            expect(compiled.isError).toBe(false);
            runGit(isolatedRoot, ["init", "--quiet"]);
            runGit(isolatedRoot, ["config", "user.email", "test@example.com"]);
            runGit(isolatedRoot, ["config", "user.name", "Supacloud Test"]);
            runGit(isolatedRoot, ["add", "."]);
            runGit(isolatedRoot, ["commit", "--quiet", "-m", "fixture"]);

            const commandFile = join(isolatedRoot, "src/features/case/accept-case.command.ts");
            writeFileSync(commandFile, readFileSync(commandFile, "utf8").replace('  idempotency: "required",\n', ""));
            const result = await app({ action: "verify", root: isolatedRoot, changed: true, format: "json" });
            expect(result.isError).toBe(true);
            const payload = JSON.parse(result.content[0].text);
            expect(payload.checks.compiler.ok).toBe(false);
            expect(payload.checks.focusedTests.executed).toBe(false);
            expect(payload.next).toEqual([
                ["supacloud", "app", "doctor", "--format", "json"],
                ["supacloud", "app", "context", "--format", "json"],
            ]);
        } finally {
            rmSync(isolatedRoot, { recursive: true, force: true });
        }
    }, 60_000);

    test("verify explains when the project is not a readable Git worktree", async () => {
        const isolatedRoot = mkdtempSync(join(tmpdir(), "supacloud-verify-no-git-"));
        try {
            await writeFixtureProject(isolatedRoot);
            await expect(__internal.readChangedProjectFiles(isolatedRoot))
                .rejects.toThrow("requires a Git worktree");
        } finally {
            rmSync(isolatedRoot, { recursive: true, force: true });
        }
    }, 30_000);

    test("doctor separates preview and manual repairs and exports an executable preview payload", async () => {
        const isolatedRoot = mkdtempSync(join(tmpdir(), "supacloud-repair-readiness-"));
        try {
            const { mkdir, writeFile } = await import("node:fs/promises");
            const { dirname } = await import("node:path");
            for (const [relativePath, content] of Object.entries(FIXTURE_FILES)) {
                const absolute = join(isolatedRoot, relativePath);
                await mkdir(dirname(absolute), { recursive: true });
                let source = content;
                if (relativePath.endsWith("case.service.ts")) {
                    source = source.replace("@Injectable()", '@Injectable({ scope: "request" })');
                }
                if (relativePath.endsWith("case.module.ts")) {
                    source = source.replace("imports: [AuditModule]", "imports: []");
                }
                await writeFile(absolute, source, "utf8");
            }
            const result = await app({ action: "doctor", root: isolatedRoot, format: "json" });
            const report = JSON.parse(result.content[0].text);
            expect(report.fixPlan).toEqual(expect.arrayContaining([
                expect.objectContaining({ type: "add_module_import", readiness: "preview" }),
                expect.objectContaining({ type: "change_provider_scope", readiness: "manual" }),
            ]));
            const previewRepair = report.fixPlan.find((entry: { type: string }) => entry.type === "add_module_import");
            const manualRepair = report.fixPlan.find((entry: { type: string }) => entry.type === "change_provider_scope");
            expect(previewRepair.readiness).toBe("preview");
            expect(previewRepair.command).toContain("--from-doctor <doctor.json>");
            expect(manualRepair.readiness).toBe("manual");
            expect(report.autoFixable).toBe(1);
            expect(report.manualFixes).toBe(1);
            expect(report.inputRequired).toBe(0);
            const moduleFile = join(isolatedRoot, "src/features/case/case.module.ts");
            const before = readFileSync(moduleFile, "utf8");
            writeFileSync(join(isolatedRoot, "fix.json"), JSON.stringify(previewRepair.fix));
            const preview = await app({ action: "fix", root: isolatedRoot, fix: "fix.json" });
            expect(preview.isError).toBe(false);
            expect(JSON.parse(preview.content[0].text).preview).toContain("imports: [AuditModule]");
            expect(readFileSync(moduleFile, "utf8")).toBe(before);
            expect(existsSync(join(isolatedRoot, "generated"))).toBe(false);

            writeFileSync(join(isolatedRoot, "doctor.json"), JSON.stringify(report));
            const previewIndex = report.fixPlan.indexOf(previewRepair);
            const fromDoctor = await app({
                action: "fix", root: isolatedRoot, from_doctor: "doctor.json", fix_index: previewIndex,
            });
            const fromDoctorResult = JSON.parse(fromDoctor.content[0].text);
            expect(fromDoctorResult).toMatchObject({ source: "doctor", index: previewIndex, written: false });
            expect(fromDoctorResult.preview).toContain("imports: [AuditModule]");
            expect(readFileSync(moduleFile, "utf8")).toBe(before);

            const manualIndex = report.fixPlan.indexOf(manualRepair);
            await expect(app({
                action: "fix", root: isolatedRoot, from_doctor: "doctor.json", fix_index: manualIndex,
            })).rejects.toThrow("only preview-ready");
            await expect(app({
                action: "fix", root: isolatedRoot, fix: "fix.json", from_doctor: "doctor.json", fix_index: previewIndex,
            })).rejects.toThrow("either --fix or --from-doctor");
        } finally {
            rmSync(isolatedRoot, { recursive: true, force: true });
        }
    });

    test("doctor surfaces fixable diagnostics and app fix previews then applies them", async () => {
        const isolatedRoot = mkdtempSync(join(tmpdir(), "supacloud-app-fix-"));
        try {
            const { mkdir, writeFile } = await import("node:fs/promises");
            const { dirname } = await import("node:path");
            for (const [relativePath, content] of Object.entries(FIXTURE_FILES)) {
                const absolute = join(isolatedRoot, relativePath);
                await mkdir(dirname(absolute), { recursive: true });
                await writeFile(absolute, content, "utf8");
            }
            const commandPath = join(isolatedRoot, "src/features/case/accept-case.command.ts");
            const original = readFileSync(commandPath, "utf8");
            const invalid = original.replace('transaction: "required"', 'transaction: "sometimes"');
            expect(invalid).not.toBe(original);
            writeFileSync(commandPath, invalid);

            const doctor = await app({ action: "doctor", root: isolatedRoot, format: "json" });
            const report = JSON.parse(doctor.content[0].text);
            const diagnostic = report.diagnostics.find((entry: { code: string }) => entry.code === "invalid-command-mode");
            expect(diagnostic).toBeTruthy();
            expect(diagnostic.errorCode).toBe("SC4012");
            expect(diagnostic.fix?.type).toBe("set_command_mode");
            const repair = report.fixPlan.find((entry: { type: string }) => entry.type === "set_command_mode");
            expect(repair.readiness).toBe("input-required");
            expect(repair.fix).toEqual(diagnostic.fix);
            expect(repair.command).not.toContain("--write");
            expect(report.inputRequired).toBeGreaterThan(0);
            expect(report.autoFixable).toBe(report.fixPlan.filter((entry: { readiness: string }) => entry.readiness === "preview").length);

            const text = await app({ action: "doctor", root: isolatedRoot });
            expect(text.content[0].text).toContain("SC4012");
            expect(text.content[0].text).toContain("fixable: set_command_mode");
            expect(text.content[0].text).toContain("hint:");
            expect(text.content[0].text).toContain("require explicit input");
            expect(readFileSync(commandPath, "utf8")).toBe(invalid);

            writeFileSync(join(isolatedRoot, "fix.json"), JSON.stringify({ ...diagnostic.fix, value: "required" }));
            const preview = await app({ action: "fix", root: isolatedRoot, fix: "fix.json" });
            expect(preview.isError).toBe(false);
            expect(JSON.parse(preview.content[0].text).written).toBe(false);
            expect(readFileSync(commandPath, "utf8")).toBe(invalid);

            const applied = await app({ action: "fix", root: isolatedRoot, fix: "fix.json", write: true });
            expect(applied.isError).toBe(false);
            expect(JSON.parse(applied.content[0].text).written).toBe(true);
            expect(readFileSync(commandPath, "utf8")).toContain('transaction: "required"');

            // End-to-end: the fix must clear the diagnostic on re-diagnosis.
            const recheck = await app({ action: "doctor", root: isolatedRoot, format: "json" });
            const recheckReport = JSON.parse(recheck.content[0].text);
            expect(recheckReport.diagnostics.some((entry: { code: string }) => entry.code === "invalid-command-mode")).toBe(false);
            const checked = await app({ action: "check", root: isolatedRoot });
            expect(checked.content[0].text).not.toContain("invalid-command-mode");
        } finally {
            rmSync(isolatedRoot, { recursive: true, force: true });
        }
    });

    test("graph renders the module tree and json format", async () => {
        const textResult = await app({ action: "graph", root });
        expect(textResult.isError).toBe(false);
        const text = requireValue(textResult.content[0]).text;
        expect(text).toContain("└─ case");
        expect(text).toContain("└─ audit");
        expect(text).toContain("provider: CaseService");
        expect(text).toContain("controller: CaseController /cases");
        expect(text).toContain("route: GET /:caseId -> detail");
        expect(text).toContain("command: case.accept (AcceptCaseCommand)");
        expect(text).toContain("job: case.rebuild (RebuildJob)");
        expect(text).toContain("externalTokens: DB_CLIENT");

        const jsonResult = await app({ action: "graph", root, format: "json" });
        const manifest = JSON.parse(requireValue(jsonResult.content[0]).text);
        expect(manifest.version).toBe(1);
        expect(manifest.modules.map((module: { name: string }) => module.name))
            .toEqual(expect.arrayContaining(["audit", "case"]));
    });

    test("explain resolves providers, commands, jobs and external tokens", async () => {
        const provider = await app({ action: "explain", root, target: "CaseService" });
        expect(provider.isError).toBe(false);
        expect(requireValue(provider.content[0]).text).toContain("所属模块: case");
        expect(requireValue(provider.content[0]).text).toContain("scope: application");
        expect(requireValue(provider.content[0]).text).toContain("deps: AUDIT_SERVICE, DB_CLIENT");
        expect(requireValue(provider.content[0]).text).toContain("被依赖: case/AcceptCaseCommand, case/CaseController");

        const command = await app({ action: "explain", root, target: "case.accept" });
        expect(requireValue(command.content[0]).text).toContain("类型: command");
        expect(requireValue(command.content[0]).text).toContain("permission: case.accept");
        expect(requireValue(command.content[0]).text).toContain("transaction: required");
        expect(requireValue(command.content[0]).text).toContain("audit: case.accepted");

        const controller = await app({ action: "explain", root, target: "CaseController" });
        expect(requireValue(controller.content[0]).text).toContain("路由: GET /cases/:caseId -> detail");

        const external = await app({ action: "explain", root, target: "DB_CLIENT" });
        expect(requireValue(external.content[0]).text).toContain("externalToken");

        const job = await app({ action: "explain", root, target: "case.rebuild" });
        expect(job.isError).toBe(false);
        expect(requireValue(job.content[0]).text).toContain("类型: job");
        expect(requireValue(job.content[0]).text).toContain("所属模块: case");
        expect(requireValue(job.content[0]).text).toContain("mode: task");
        expect(requireValue(job.content[0]).text).toContain("timeoutSec: 30");
        expect(requireValue(job.content[0]).text).toContain("maxAttempts: 2");
        expect(requireValue(job.content[0]).text).toContain("idempotency: required");

        const jobByClass = await app({ action: "explain", root, target: "RebuildJob" });
        expect(requireValue(jobByClass.content[0]).text).toContain("类型: job");

        const missing = await app({ action: "explain", root, target: "Nope" });
        expect(missing.isError).toBe(true);
        expect(requireValue(missing.content[0]).text).toContain("未找到对象: Nope");
    });

    test("export-tools writes OpenAI and MCP definitions from command governance metadata", async () => {
        await app({ action: "compile", root });
        const result = await app({ action: "export-tools", root });
        expect(result.isError).toBe(false);
        expect(requireValue(result.content[0]).text).toContain("case_accept");

        const openai = JSON.parse(readFileSync(join(root, "generated/tool-definitions.openai.json"), "utf8"));
        expect(openai).toHaveLength(1);
        expect(requireValue(openai[0]).function.name).toBe("case_accept");
        expect(requireValue(openai[0]).function.description).toContain("permission case.accept");
        expect(requireValue(openai[0]).function.description).toContain("HTTP POST /cases/accept");
        expect(requireValue(openai[0]).function.parameters.properties).toEqual(expect.objectContaining({
            body: expect.any(Object),
            params: expect.any(Object),
            query: expect.any(Object),
        }));

        const mcp = JSON.parse(readFileSync(join(root, "generated/tool-definitions.mcp.json"), "utf8"));
        expect(requireValue(mcp[0]).annotations).toEqual(expect.objectContaining({
            readOnly: false,
            audited: true,
            permission: "case.accept",
            httpMethod: "POST",
            httpPath: "/cases/accept",
        }));
    });

    test("export-tools json format returns both contracts without writing artifacts", async () => {
        const result = await app({ action: "export-tools", root, format: "json" });
        expect(result.isError).toBe(false);
        const payload = JSON.parse(requireValue(result.content[0]).text);
        expect(requireValue(payload.openai[0]).function.name).toBe("case_accept");
        expect(requireValue(payload.mcp[0]).inputSchema.properties.body.description)
            .toContain("AcceptCaseBody");
    });

    test("graph/explain fail with a clear error when the manifest is missing", async () => {
        const emptyRoot = mkdtempSync(join(tmpdir(), "supacloud-app-tools-empty-"));
        try {
            await expect(app({ action: "graph", root: emptyRoot }))
                .rejects.toThrow("Manifest not found");
            await expect(app({ action: "explain", root: emptyRoot, target: "CaseService" }))
                .rejects.toThrow("app compile");
        } finally {
            rmSync(emptyRoot, { recursive: true, force: true });
        }
    });

    test("top-level aliases delegate generate/check/context/doctor to app actions", async () => {
        const aliases = captureAliasCallbacks();
        expect(Object.keys(aliases)).toEqual(expect.arrayContaining([
            "generate", "verify", "compile", "check", "graph", "explain", "context", "doctor", "fix",
        ]));

        await app({ action: "compile", root });
        const doctor = await aliases.doctor({ root });
        expect(doctor.isError).toBe(false);
        expect(doctor.content[0].text).toContain("No blocking issues");

        const context = await aliases.context({ root, format: "json" });
        const pack = JSON.parse(context.content[0].text);
        expect(pack.version).toBe(1);
        expect(pack.modules.map((module: { name: string }) => module.name))
            .toEqual(expect.arrayContaining(["audit", "case"]));

        const generated = await aliases.generate({ kind: "module", name: "aliased", root });
        expect(generated.isError).toBe(false);
        expect(existsSync(join(root, "src/features/aliased/aliased.module.ts"))).toBe(true);
    });

    test("all app actions are classified as local in the execution policy", () => {
        for (const action of ["generate", "verify", "compile", "check", "graph", "explain", "export-tools", "context", "lens", "doctor", "fix"]) {
            expect(executionMode("app", action, {})).toBe("local");
        }
    });

    test("remote app actions inherit projectRef, applicationId, and applicationEnvironmentId from CLI context", async () => {
        const forwarded: Record<string, unknown>[] = [];
        let callback: AppCallback | undefined;
        registerAppTools({
            tool(_name, _description, _schema, registered) {
                callback = registered as AppCallback;
            },
        }, {
            projectRef: "proj-ctx",
            applicationId: "orders-app",
            applicationEnvironmentId: "staging",
            getApplications: () => async (args) => {
                forwarded.push(args);
                return {
                    isError: false,
                    content: [{ type: "text", text: JSON.stringify({ ok: true }) }],
                };
            },
        });

        const res = await callback!({ action: "status", format: "json" });
        expect(res.isError).not.toBe(true);
        expect(forwarded[0]).toMatchObject({
            action: "get_runtime",
            ref: "proj-ctx",
            id: "orders-app",
            environment_id: "staging",
        });
    });
});
