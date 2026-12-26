import { beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { checkProject, compileProject } from "./compile";
import { renderApplication } from "./generate";
import { relativeImportPath } from "./util";
import type { ContractManifest } from "./contract-manifest";
import { BAD_PROJECT_FILES } from "./fixtures/bad-project";
import { GOOD_PROJECT_FILES } from "./fixtures/good-project";
import { requireValue, writeFixtureProject } from "./fixtures/helpers";
import { FIXTURE_TSCONFIG, RUNTIME_SOURCE } from "./fixtures/runtime-source";
import { scanGeneratedArtifacts } from "./type-safety";
import type { ApplicationGraph, CommandNode, CompileResult, CompiledExecutionManifest } from "./types";
import * as ts from "./typescript";

let rootDir: string;
let outDir: string;
let result: CompileResult;
let applicationCode: string;

beforeAll(async () => {
  rootDir = await mkdtemp(join(tmpdir(), "supacloud-compiler-gen-"));
  await writeFixtureProject(rootDir, GOOD_PROJECT_FILES);
  outDir = join(rootDir, "generated");
  result = await compileProject({ rootDir, outDir });
  applicationCode = await readFile(join(outDir, "application.ts"), "utf8");
}, 30_000);

describe("compileProject：总体结果", () => {
  test("无诊断，写出 application.ts 与 contract manifests", () => {
    expect(result.diagnostics.filter((d) => d.errorCode !== "SC9001")).toEqual([]);
    expect(result.written).toEqual([
      join(outDir, "application.ts"),
      join(outDir, "app.manifest.json"),
      join(outDir, "contracts.manifest.json"),
    ]);
  });

  test("严格生成产物不包含 any", async () => {
    expect((await scanGeneratedArtifacts({ "application.ts": applicationCode }))).toEqual([]);
  });

  test("app.manifest.json 是 graph 的 JSON 序列化", async () => {
    const manifest = JSON.parse(
      await readFile(join(outDir, "app.manifest.json"), "utf8"),
    );
    expect(manifest.version).toBe(1);
    expect(manifest.semantic).toMatchObject({ version: 1, policyVersion: "semantic-governance-v1" });
    expect(manifest.semantic.hash).toMatch(/^[a-f0-9]{64}$/);
    expect(manifest.executionPlan.semantic).toEqual(manifest.semantic);
    expect(manifest.externalTokens).toEqual(["DB_CLIENT", "REQUEST_CONTEXT"]);
    expect(manifest.modules.map((m: { name: string }) => m.name).sort()).toEqual([
      "audit",
      "case",
      "health",
    ]);
    expect(manifest.commandGovernance.defaults).toEqual({
      authorization: "required", audit: "required", idempotency: "required", transaction: "required",
    });
    expect(manifest.commandGovernance.commands).toContainEqual(expect.objectContaining({
      module: "case", name: "case.accept", permission: "case.accept", idempotency: "required",
    }));
    expect(manifest.executionPlan).toMatchObject({
      version: 1,
      compiler: "@supacloud/compiler",
      host: { adapter: "bun-native", api: "1.5", reflection: false, proxy: false },
      di: { runtime: "angular-compatible", generation: "static" },
    });
    const plan = manifest.executionPlan as CompiledExecutionManifest;
    const casePlan = requireValue(plan.modules.find((module) => module.name === "case"));
    expect(casePlan.commands).toEqual([expect.objectContaining({
      name: "case.accept",
      executor: "commandExecutor",
      requiredCapabilities: { permission: true, audit: true, idempotency: true, transaction: true },
    })]);
    expect(casePlan.providerEdges).toContainEqual({ from: "CASE_REPOSITORY", to: "DB_CLIENT", relation: "external" });
    expect(casePlan.providerEdges).toContainEqual({ from: "CaseService", to: "CASE_REPOSITORY", relation: "local" });
    expect(casePlan.routes[0]).toMatchObject({
      path: "/cases/:caseId/accept",
      executor: "command",
      command: "case.accept",
      stages: ["commandExecutor", "authorize", "idempotency", "transaction", "handler", "audit"],
    });
  });

  test("fallback commands retain command-level required capabilities", () => {
    const fallbackCommand: CommandNode = {
      className: "SaveCase",
      name: "case.save",
      permission: "case.save",
      transaction: "required",
      idempotency: "required",
      audit: "case.saved",
      branchesFallback: "command",
      branches: [{
        when: 'kind === "external"',
        rpc: "save_external",
        transaction: "none",
        idempotency: "required",
        audit: "case.external.saved",
        boundary: "external",
      }],
    };
    const module = result.graph.modules[0]!;
    const rendered = renderApplication({
      ...result.graph,
      modules: [{ ...module, commands: [fallbackCommand] }],
    }, { rootDir, outDir: join(rootDir, "fallback-generated") });
    const command = rendered.executionPlan.modules[0]?.commands[0];
    expect(command?.requiredCapabilities).toEqual({
      permission: true, audit: true, idempotency: true, transaction: true,
    });
  });

  test("contracts.manifest.json 汇总 command/query/route/RPC/权限和 evidence", async () => {
    const manifest = JSON.parse(
      await readFile(join(outDir, "contracts.manifest.json"), "utf8"),
    ) as ContractManifest;
    expect(manifest.commands).toEqual([{
      name: "case.accept",
      className: "AcceptCaseCommand",
      module: "case",
      permission: "case.accept",
      transaction: "required",
      idempotency: "required",
      auditEvent: "case.accepted",
    }]);
    expect(manifest.queries).toEqual([]);
    expect(manifest.routes[0]).toMatchObject({
      path: "/cases/:caseId/accept",
      command: "AcceptCaseCommand",
      permission: "case.accept",
    });
    expect(manifest.permissions).toEqual(["case.accept"]);
    expect(manifest.rpc).toEqual([]);
    expect(manifest.events).toEqual([{ name: "case.accepted", source: "command.audit", command: "case.accept" }]);
    expect(manifest.fixtures).toEqual([]);
    expect(manifest.artifacts).toMatchObject({
      client: false,
      openapi: false,
      permissions: false,
      sdk: "generated-client",
      openapiDocument: "generated",
      permissionManifest: "generated",
    });
  });
});

describe("generate：application.ts 关键内容", () => {
  test("generated typed providers, factories and runtime descriptors pass a consumer typecheck", async () => {
    const root = await mkdtemp(join(tmpdir(), "supacloud-typed-consumer-"));
    try {
      const graph: ApplicationGraph = {
        externalTokens: ["DB"],
        modules: [{
          name: "typed", className: "TypedModule", file: "source.ts", line: 1,
          imports: [], exports: [], commands: [], queries: [],
          providers: [
            {
              token: "CompiledApplicationModule", kind: "class", tokenKind: "class", useClass: "CompiledApplicationModule",
              importPath: "source", scope: "application", deps: [],
              exported: false, file: "source.ts", line: 1,
            },
            {
              token: "Service", kind: "class", tokenKind: "class", useClass: "Service",
              importPath: "source", scope: "application", deps: ["DB"],
              exported: false, file: "source.ts", line: 1,
            },
            {
              token: "LABEL", kind: "factory", tokenKind: "injection-token", useFactoryName: "makeLabel",
              importPath: "source", scope: "application", deps: ["DB"],
              exported: false, file: "source.ts", line: 1,
            },
          ],
          controllers: [{
            className: "HttpController", path: "/", scope: "request",
            deps: ["Service", "LABEL"], importPath: "source", file: "source.ts",
            routes: [{ method: "GET", path: "/", handler: "hello" }],
          }],
        }],
      };
      const rendered = renderApplication(graph, { rootDir: root, outDir: join(root, "generated") });
      const unscoped = renderApplication({
        ...graph, modules: graph.modules.map((module) => ({ ...module, controllers: [] })),
      }, { rootDir: root, outDir: join(root, "generated") });
      await writeFixtureProject(root, {
        "source.ts": `
export interface Db { save(value: string): string }
export class CompiledApplicationModule { readonly tag = "reserved"; }
export class Service { constructor(readonly db: Db) {} }
export function makeLabel(db: Db): string { return db.save("label"); }
export class HttpController {
  constructor(readonly service: Service, readonly label: string) {}
  hello(): string { return this.label; }
}
`,
        "generated/application.ts": rendered.applicationCode,
        "generated/unscoped.ts": unscoped.applicationCode,
        "consumer.ts": `
import { createCompiledModules } from "./generated/application";
import { createCompiledModules as createUnscopedModules } from "./generated/unscoped";
interface RuntimeModule {
  controllers: Array<{
    scope: "application" | "request" | "job";
    routes: Array<{ method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD" | "OPTIONS" }>;
  }>;
}
const modules: RuntimeModule[] = createCompiledModules();
void modules;
const typed = createCompiledModules().find((module) => module.name === "typed")!;
const moduleName: "typed" = typed.name;
const services = typed.createServices({ db: { save: (value: string) => value } }, {});
const reserved: "reserved" = services.compiledApplicationModule.tag;
const label: string = services.label;
const saved: string = services.service.db.save(label);
// @ts-expect-error Generated service values must not decay to unknown or any.
const invalidLabel: number = services.label;
// @ts-expect-error Constructor-injected service methods retain their input contract.
services.service.db.save(123);
// @ts-expect-error Module names remain literal discriminants.
const invalidName: "other" = typed.name;
for (const module of createUnscopedModules()) {
  const services = module.createServices({}, {});
  if (module.createRequestScope) void module.createRequestScope(services, {});
  if (module.destroyRequestScope) void module.destroyRequestScope({});
  if (module.createJobScope) void module.createJobScope(services, {});
  if (module.destroyJobScope) void module.destroyJobScope({});
  void module.aspects;
  void module.aspectPipeline;
}
`,
      });
      await using program = (await ts.createProgram([join(root, "consumer.ts")], {
        noEmit: true, strict: true, skipLibCheck: true,
        noPropertyAccessFromIndexSignature: true,
        target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler, types: [],
      }));
      const diagnostics = (await ts.getPreEmitDiagnostics(program)).map((diagnostic) => {
        const position = diagnostic.file && diagnostic.start !== undefined
          ? diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start) : undefined;
        return `${diagnostic.file?.fileName}:${position ? position.line + 1 : "?"}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")}`;
      });
      expect(diagnostics).toEqual([]);
      expect(rendered.applicationCode).toContain('readCompiledDependency(deps, "db", "DB", false) as Parameters<typeof makeLabel>[0]');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("头注释与本地接口定义（不 import 外部包）", () => {
    expect(applicationCode).toStartWith(
      "// GENERATED BY @supacloud/compiler — do not edit",
    );
    expect(applicationCode).toContain("export interface CompiledModule {");
    expect(applicationCode).toContain("export interface CompiledController {");
    expect(applicationCode).toContain("export interface CompiledRoute {");
    expect(applicationCode).toContain('permission: "case.accept"');
    expect(applicationCode).toContain("codeFromError?: boolean;");
    expect(applicationCode).toContain("messageFromError?: boolean;");
    expect(applicationCode).toContain("statusFromError?: boolean;");
    expect(applicationCode).toContain("export interface CompiledCommand {");
    expect(applicationCode).toContain("registerRoutes(register)");
    expect(applicationCode).toContain('register(this.controllers[0]!, this.controllers[0]!.routes[0]!, "/cases/:caseId/accept")');
    expect(applicationCode).not.toContain("@supacloud/app");
    expect(applicationCode).not.toContain("@supacloud/elysia");
  });

  test("业务类以相对路径 import，默认 bun-native 下静态覆盖 schema 省略运行时导入", () => {
    expect(applicationCode).toContain(
      'import { AuditService } from "../src/features/audit/audit.service";',
    );
    expect(applicationCode).toContain(
      'import { createLogger } from "../src/features/audit/logger";',
    );
    expect(applicationCode).toContain(
      'import { CaseRepository } from "../src/features/case/case.repository";',
    );
    expect(applicationCode).not.toContain(
      'import { AcceptParams, AcceptResult, CreateCaseBody } from "../src/features/case/contracts";',
    );
    expect(applicationCode).toContain("__aotValidate_CreateCaseBody");
    expect(applicationCode).toContain("__aotDecodeParams_AcceptParams");
    expect(applicationCode).toContain("__aotSerialize_AcceptResult");
  });

  test("模块按 imports 拓扑序出现在 createCompiledModules", () => {
    const auditIndex = applicationCode.indexOf('name: "audit"');
    const caseIndex = applicationCode.indexOf('name: "case"');
    const healthIndex = applicationCode.indexOf('name: "health"');
    expect(auditIndex).toBeGreaterThan(-1);
    expect(auditIndex).toBeLessThan(caseIndex);
    expect(caseIndex).toBeLessThan(healthIndex);
  });

  test("application scope emits explicit lifecycle controls for owned instances", () => {
    const graph: ApplicationGraph = {
      externalTokens: [],
      modules: [{
        name: "lifecycle", className: "LifecycleModule", file: "source.ts", line: 1,
        imports: [], exports: [], commands: [], queries: [],
        providers: [{
          token: "LifecycleService", tokenKind: "class", kind: "class", useClass: "LifecycleService",
          importPath: "source", scope: "application", deps: [], hasOnInit: true, hasOnDestroy: true,
          exported: false, file: "source.ts", line: 1,
        }],
        controllers: [],
      }],
    };
    const rendered = renderApplication(graph, { rootDir, outDir: join(rootDir, "lifecycle-generated") });
    expect(rendered.applicationCode).toContain("initializeLifecycleServices");
    expect(rendered.applicationCode).toContain("destroyLifecycleServices");
    expect(rendered.applicationCode).toContain("initializeServices: initializeLifecycleServices");
    expect(rendered.applicationCode).toContain("destroyServices: destroyLifecycleServices");
    expect(rendered.applicationCode).toContain('[{"key":"lifecycleService"}]');
  });

  test("generated lifecycle controls await hooks and preserve ownership", async () => {
    const root = await mkdtemp(join(tmpdir(), "supacloud-compiler-lifecycle-"));
    try {
      const graph: ApplicationGraph = {
        externalTokens: [],
        modules: [{
          name: "lifecycle", className: "LifecycleModule", file: "source.ts", line: 1,
          imports: [], exports: [], commands: [], queries: [],
          providers: [{
            token: "LifecycleService", tokenKind: "class", kind: "class", useClass: "LifecycleService",
            importPath: "source", scope: "application", deps: [], hasOnInit: true, hasOnDestroy: true,
            exported: false, file: "source.ts", line: 1,
          }],
          controllers: [{
            className: "LifecycleController", path: "/", scope: "application",
            deps: ["LifecycleService"], importPath: "source", file: "source.ts",
            routes: [{ method: "GET", path: "/", handler: "status" }],
          }],
        }],
      };
      const rendered = renderApplication(graph, { rootDir: root, outDir: join(root, "generated") });
      await writeFixtureProject(root, {
        "source.ts": `
export class LifecycleService {
  onInit() { (globalThis as { events?: string[] }).events?.push("init"); }
  onDestroy() { (globalThis as { events?: string[] }).events?.push("destroy"); }
}
export class LifecycleController {
  constructor(readonly service: LifecycleService) {}
  status() { return this.service; }
}
`,
        "generated/application.ts": rendered.applicationCode,
      });
      await using program = (await ts.createProgram([join(root, "generated/application.ts")], {
        noEmit: true, strict: true, skipLibCheck: true,
        noPropertyAccessFromIndexSignature: true,
        target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler, types: [],
      }));
      expect((await ts.getPreEmitDiagnostics(program)).map((diagnostic) =>
        ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"))).toEqual([]);
      const sourceFile = program.getSourceFile(join(root, "generated/application.ts"));
      if (!sourceFile) throw new Error("Generated application source is missing");
      const checker = program.getTypeChecker();
      const hits = { instance: 0, init: 0, teardown: 0, handlerCall: 0, devirtualizedCall: 0 };
      const assertNotAny = async (node: ts.Node) => {
        expect((await checker.getTypeAtLocation(node)).flags & ts.TypeFlags.Any).toBe(0);
      };
      const visit = async (node: ts.Node): Promise<void> => {
        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
          const name = node.name.text;
          if (name === "instance" || name === "init" || name === "teardown") {
            hits[name]++;
            (await assertNotAny(node.name));
            if (node.initializer) (await assertNotAny(node.initializer));
          }
        }
        if (ts.isCallExpression(node) &&
          ts.isPropertyAccessExpression(node.expression) &&
          ts.isIdentifier(node.expression.expression) &&
          node.expression.name.text === "call" &&
          node.expression.expression.text === "handler") {
          hits.handlerCall++;
          (await assertNotAny(node.expression.expression));
          (await assertNotAny(node));
        }
        if (ts.isCallExpression(node) &&
          ts.isPropertyAccessExpression(node.expression) &&
          node.expression.name.text === "status" &&
          ts.isParenthesizedExpression(node.expression.expression)) {
          hits.devirtualizedCall++;
          (await assertNotAny(node.expression.expression));
          (await assertNotAny(node));
        }
        (await ts.forEachChildAsync(node, visit));
      };
      (await visit(sourceFile));
      expect(hits).toEqual({ instance: 3, init: 1, teardown: 1, handlerCall: 2, devirtualizedCall: 2 });
      const generated = await import(pathToFileURL(join(root, "generated/application.ts")).href);
      const [module] = generated.createCompiledModules() as Array<{
        createServices: (deps: Record<string, unknown>, imported: Record<string, Record<string, unknown>>) => Record<string, unknown>;
        initializeServices?: (services: Record<string, unknown>) => Promise<void>;
        destroyServices?: (services: Record<string, unknown>) => Promise<void>;
      }>;
      if (!module?.initializeServices || !module.destroyServices) throw new Error("Generated lifecycle controls are missing");
      (globalThis as { events?: string[] }).events = [];
      const services = module.createServices({}, {});
      await module.initializeServices(services);
      await module.destroyServices(services);
      expect((globalThis as { events?: string[] }).events).toEqual(["init", "destroy"]);
      delete (globalThis as { events?: string[] }).events;
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("application 工厂：value/factory/class/existing 实例化与依赖解析", () => {
    expect(applicationCode).toContain('const auditConfig = { level: "info" };');
    expect(applicationCode).toContain("const logger = createLogger(auditConfig);");
    expect(applicationCode).toContain(
      "const auditService = new AuditService(auditConfig, logger);",
    );
    expect(applicationCode).toContain(
      'const caseRepository = new CaseRepository(readCompiledDependency(deps, "dbClient", "DB_CLIENT", false) as ConstructorParameters<typeof CaseRepository>[0]);',
    );
    expect(applicationCode).toContain(
      'const caseService = new CaseService(caseRepository, readCompiledDependency(imported["audit"], "auditService", "AUDIT_SERVICE", false) as ConstructorParameters<typeof CaseService>[1]);',
    );
    expect(applicationCode).toContain(
      "const acceptCaseCommand = new AcceptCaseCommand(caseService);",
    );
  });

  test("property-level inject() is rejected for compile-time DI", () => {
    expect(() => renderApplication({
      modules: [{
        name: "functional",
        className: "FunctionalModule",
        file: "src/functional.module.ts",
        line: 1,
        imports: [],
        providers: [{
          token: "CONFIG",
          tokenKind: "injection-token",
          kind: "value",
          useValueExpr: '{ mode: "strict" }',
          scope: "application",
          deps: [],
          exported: false,
          file: "src/functional.module.ts",
          line: 1,
        }, {
          token: "FunctionalService",
          tokenKind: "class",
          kind: "class",
          useClass: "FunctionalService",
          scope: "application",
          deps: ["CONFIG"],
          functionalInjects: [{
            token: "CONFIG",
            expression: "CONFIG",
            importPath: "src/functional.module",
          }],
          exported: false,
          file: "src/functional.module.ts",
          line: 1,
          importPath: "src/functional.service",
        }],
        controllers: [],
        commands: [],
        queries: [],
        exports: [],
      }],
      externalTokens: [],
    }, {
      rootDir: "/app",
      outDir: "/app/generated",
    })).toThrow("SC2012");
  });

  test("request 工厂：REQUEST_CONTEXT 传 ctx，其余从 services 解析", () => {
    expect(applicationCode).toContain("createCaseRequestScope");
    expect(applicationCode).toContain(
      'const caseController = new CaseController(readCompiledDependency(services, "caseRepository", "CASE_REPOSITORY", false) as ConstructorParameters<typeof CaseController>[0], readCompiledDependency(imported["audit"], "auditService", "AUDIT_SERVICE", false) as ConstructorParameters<typeof CaseController>[1], ctx as ConstructorParameters<typeof CaseController>[2]);',
    );
  });

  test("controller 描述静态给出，默认 bun-native 注入静态 validators/decoders/serializers", () => {
    expect(applicationCode).toContain('serviceKey: "caseController"');
    expect(applicationCode).toContain('path: "/cases"');
    expect(applicationCode).toContain(
      'handler: "accept", effect: {"required":true,"retry":"none","dependencies":[],"errors":[]}, idempotency: "required", permission: "case.accept", auth: "permission", command: "AcceptCaseCommand"',
    );
    expect(applicationCode).toContain('validators: { body: __aotValidate_CreateCaseBody');
    expect(applicationCode).toContain('decoders: { params: __aotDecodeParams_AcceptParams }');
    expect(applicationCode).toContain('serializers: { response: __aotSerialize_AcceptResult }');
  });

  test("生成静态 aspect import 与固定调用列表", () => {
    const rendered = renderApplication({
      modules: [{
        name: "aspect",
        className: "AspectModule",
        file: "src/aspect.module.ts",
        line: 1,
        imports: [],
        providers: [],
        controllers: [{
          className: "AspectController",
          path: "/aspect",
          scope: "application",
          deps: [],
          routes: [{
            method: "GET",
            path: "/",
            handler: "get",
            aspects: [{
              name: "routeAspect",
              expression: "routeAspect",
              importPath: "src/aspects",
            }],
          }],
          file: "src/aspect.controller.ts",
          importPath: "src/aspect.controller",
        }],
        commands: [{
          className: "AspectCommand",
          name: "aspect.run",
          permission: "aspect.run",
          transaction: "none",
          idempotency: "none",
          tenantScope: "required",
          aspects: [{
            name: "commandAspect",
            expression: "commandAspect",
            importPath: "src/aspects",
          }],
        }],
        jobs: [{
          className: "RebuildJob",
          name: "aspect.rebuild",
          serviceKey: "rebuildJob",
          scope: "job",
        }],
        queries: [],
        aspects: [{
          name: "moduleAspect",
          expression: "moduleAspect",
          importPath: "src/aspects",
        }],
        exports: [],
      }],
      externalTokens: [],
    }, { rootDir: "/app", outDir: "/app/generated" });

    expect(rendered.applicationCode).toContain(
      'import { commandAspect, moduleAspect, routeAspect } from "../src/aspects";',
    );
    expect(rendered.applicationCode).toContain("aspects: [routeAspect]");
    expect(rendered.applicationCode).toContain("aspects: [commandAspect]");
    expect(rendered.applicationCode).toContain('tenantScope: "required"');
    expect(rendered.applicationCode).toContain("aspects: [moduleAspect]");
    expect(rendered.applicationCode).toContain("strict && !(result instanceof Response)");
    expect(rendered.applicationCode).toContain(
      'jobs: [{ className: "RebuildJob", name: "aspect.rebuild", serviceKey: "rebuildJob", scope: "job", }]',
    );
    expect(rendered.applicationCode).not.toContain("Reflect.get");
    expect(rendered.applicationCode).not.toContain("Proxy");
  });

  test("生成 Job schema imports 与执行 policy descriptor", () => {
    const rendered = renderApplication({
      modules: [{
        name: "jobs",
        className: "JobsModule",
        file: "src/jobs.module.ts",
        line: 1,
        imports: [],
        providers: [],
        controllers: [],
        commands: [],
        queries: [],
        jobs: [{
          className: "AcceptJob",
          name: "case.accept",
          serviceKey: "acceptJob",
          scope: "job",
          input: "JobInput",
          output: "JobOutput",
          schemaImports: {
            JobInput: "src/contracts",
            JobOutput: "src/contracts",
          },
          mode: "workflow",
          timeoutSec: 120,
          maxAttempts: 7,
          idempotency: "required",
          tenantScope: "required",
        }],
        exports: [],
      }],
      externalTokens: [],
    }, { rootDir: "/app", outDir: "/app/generated" });

    expect(rendered.applicationCode).toContain(
      'import { JobInput, JobOutput } from "../src/contracts";',
    );
    expect(rendered.applicationCode).toContain(
      'jobs: [{ className: "AcceptJob", name: "case.accept", serviceKey: "acceptJob", scope: "job", input: JobInput, output: JobOutput, mode: "workflow", timeoutSec: 120, maxAttempts: 7, idempotency: "required", tenantScope: "required", }]',
    );
  });

  test("scope factory 在 provider 构造失败时回滚已创建实例", async () => {
    const fixtureRoot = await mkdtemp(join(tmpdir(), "supacloud-job-rollback-"));
    await writeFixtureProject(fixtureRoot, {
      "tsconfig.json": FIXTURE_TSCONFIG,
      "src/runtime.ts": RUNTIME_SOURCE,
      "src/jobs.module.ts": `
        import { Injectable, Job, Module } from "./runtime";

        @Injectable({ scope: "job" })
        export class CreatedBeforeFailure {
          onDestroy() {
            const count: unknown = Reflect.get(globalThis, "__supacloudRollbackCount");
            Reflect.set(globalThis, "__supacloudRollbackCount", (typeof count === "number" ? count : 0) + 1);
          }
        }

        @Injectable({ scope: "job" })
        export class FailingProvider {
          constructor() { throw new Error("factory failure"); }
        }

        @Job({ name: "jobs.rollback" })
        export class RollbackJob {
          constructor(_created: CreatedBeforeFailure, _failing: FailingProvider) {}
          run(input: string) { return input; }
        }

        @Module({
          name: "jobs",
          providers: [CreatedBeforeFailure, FailingProvider],
          jobs: [RollbackJob],
        })
        export class JobsModule {}
      `,
    });
    const output = join(fixtureRoot, "generated");
    const result = await compileProject({ rootDir: fixtureRoot, outDir: output });
    expect(result.diagnostics).toEqual([]);
    const generated = await import(pathToFileURL(join(output, "application.ts")).href);
    const compiled = generated.createCompiledModules()[0];
    (globalThis as Record<string, unknown>).__supacloudRollbackCount = 0;
    await expect(compiled.createJobScope({}, {})).rejects.toThrow("factory failure");
    expect((globalThis as Record<string, unknown>).__supacloudRollbackCount).toBe(1);
    delete (globalThis as Record<string, unknown>).__supacloudRollbackCount;
  });
});

describe("generate：application.ts 可被 bun 直接执行", () => {
  type RuntimeServices = {
    auditConfig: { level: string };
    logger: { level: string };
    auditService: { config: unknown; logger: unknown };
    caseRepository: { db: unknown };
    caseService: { repository: unknown; audit: unknown };
    acceptCaseCommand: { caseService: unknown };
    healthService: { status: () => string };
    caseController: { ctx: unknown; repository: unknown; audit: unknown };
  };
  type RuntimeModule = {
    name: string;
    commands: Array<{ className: string; name: string; permission: string }>;
    controllers: Array<{
      path: string;
      serviceKey: string;
      scope: string;
      routes: Array<{
        body?: unknown;
        params?: unknown;
        response?: unknown;
        validators?: { body?: unknown; params?: unknown; query?: unknown; response?: unknown };
        decoders?: { params?: unknown; query?: unknown };
        serializers?: { response?: unknown };
      }>;
    }>;
    createServices: (deps: Record<string, unknown>, imported: Record<string, Partial<RuntimeServices>>) => RuntimeServices;
    createRequestScope?: (
      services: RuntimeServices,
      ctx: unknown,
      imported?: Record<string, Partial<RuntimeServices>>,
    ) => Promise<RuntimeServices>;
    destroyRequestScope?: (scope: RuntimeServices) => Promise<void>;
  };
  let compiled: {
    createCompiledModules: () => RuntimeModule[];
  };

  beforeAll(async () => {
    const url = pathToFileURL(join(outDir, "application.ts")).href;
    compiled = await import(url);
  });

  test("createCompiledModules 返回拓扑序模块描述", () => {
    const modules = compiled.createCompiledModules();
    expect(modules.map((m: { name: string }) => m.name)).toEqual([
      "audit",
      "case",
      "health",
    ]);
    expect(requireValue(modules[0]).controllers).toEqual([]);
    expect(requireValue(modules[1]).commands[0]).toMatchObject({
      className: "AcceptCaseCommand",
      name: "case.accept",
      permission: "case.accept",
    });
    expect(typeof requireValue(modules[1]).createRequestScope).toBe("function");
    expect(typeof requireValue(modules[1]).destroyRequestScope).toBe("function");
    expect(requireValue(modules[2]).createRequestScope).toBeUndefined();
  });

  test("services 实例化与跨模块依赖注入", () => {
    const modules = compiled.createCompiledModules();
    const deps = { dbClient: { kind: "fake-db" } };

    const auditServices = requireValue(modules[0]).createServices(deps, {});
    expect(auditServices.auditConfig).toEqual({ level: "info" });
    expect(auditServices.logger).toEqual({ level: "info" });
    expect(auditServices.auditService.config).toEqual({ level: "info" });
    expect(auditServices.auditService.logger).toBe(auditServices.logger);

    const caseServices = requireValue(modules[1]).createServices(deps, { audit: auditServices });
    expect(caseServices.caseRepository.db).toBe(deps.dbClient);
    expect(caseServices.caseService.repository).toBe(caseServices.caseRepository);
    expect(caseServices.caseService.audit).toBe(auditServices.auditService);
    expect(caseServices.acceptCaseCommand.caseService).toBe(caseServices.caseService);

    const healthServices = requireValue(modules[2]).createServices(deps, {});
    expect(healthServices.healthService.status()).toBe("ok");
  });

  test("request scope：ctx 注入且两次调用相互隔离", async () => {
    const modules = compiled.createCompiledModules();
    const deps = { dbClient: {} };
    const caseModule = requireValue(modules[1]);
    const services = caseModule.createServices(deps, {
      audit: requireValue(modules[0]).createServices(deps, {}),
    });

    const ctx1 = { requestId: "r1" };
    const ctx2 = { requestId: "r2" };
    const imported = { audit: requireValue(modules[0]).createServices(deps, {}) };
    const createRequestScope = caseModule.createRequestScope;
    if (!createRequestScope) throw new Error("request scope factory is missing");
    const scope1 = await createRequestScope(services, ctx1, imported);
    const scope2 = await createRequestScope(services, ctx2, imported);

    expect(scope1.caseController.ctx).toBe(ctx1);
    expect(scope1.caseController.repository).toBe(services.caseRepository);
    expect(scope1.caseController.audit).toBe(imported.audit.auditService);
    expect(scope2.caseController.ctx).toBe(ctx2);
    expect(scope2.caseController).not.toBe(scope1.caseController);
  });

  test("默认 bun-native 生成静态 AOT 路由守卫，且显式 hostTarget: elysia 保留运行时 schema 引用", async () => {
    const contracts = await import(
      pathToFileURL(join(rootDir, "src/features/case/contracts.ts")).href
    );
    const modules = compiled.createCompiledModules();
    const controller = requireValue(requireValue(modules[1]).controllers[0]);
    expect(controller.path).toBe("/cases");
    expect(controller.serviceKey).toBe("caseController");
    expect(controller.scope).toBe("request");
    expect(controller.routes).toHaveLength(1);
    const route = requireValue(controller.routes[0]);
    expect(route.body).toBeUndefined();
    expect(route.params).toBeUndefined();
    expect(typeof route.validators?.body).toBe("function");
    expect(typeof route.decoders?.params).toBe("function");
    expect(typeof route.serializers?.response).toBe("function");

    const elysiaOut = join(rootDir, "generated-elysia-compat");
    const elysiaRes = await compileProject({
      rootDir: join(rootDir, "src"),
      outDir: elysiaOut,
      hostTarget: "elysia",
    });
    expect(elysiaRes.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    const elysiaManifest = JSON.parse(await readFile(join(elysiaOut, "app.manifest.json"), "utf8")) as {
      executionPlan: { host: { adapter: string } };
    };
    expect(elysiaManifest.executionPlan.host.adapter).toBe("elysia");
    const elysiaCompiled = await import(pathToFileURL(join(elysiaOut, "application.ts")).href) as typeof compiled;
    const elysiaRoute = requireValue(requireValue(requireValue(elysiaCompiled.createCompiledModules()[1]).controllers[0]).routes[0]);
    expect(elysiaRoute.body).toBe(contracts.CreateCaseBody);
    expect(elysiaRoute.params).toBe(contracts.AcceptParams);
    expect(elysiaRoute.response).toBe(contracts.AcceptResult);
    await rm(elysiaOut, { recursive: true, force: true });
  });

  test("checkProject reports matching artifacts and detects drift", async () => {
    // 1. Freshly generated artifacts match.
    const check1 = await checkProject({ rootDir, outDir });
    expect(check1.upToDate).toBe(true);
    expect(check1.mismatches).toHaveLength(0);

    // 2. Tampering with a file must be detected.
    const manifestPath = join(outDir, "app.manifest.json");
    const originalContent = await readFile(manifestPath, "utf8");
    await writeFile(manifestPath, '{"tampered": true}\n', "utf8");

    try {
      const check2 = await checkProject({ rootDir, outDir });
      expect(check2.upToDate).toBe(false);
      expect(check2.mismatches.some((m) => m.includes("app.manifest.json"))).toBe(true);
    } finally {
      await writeFile(manifestPath, originalContent, "utf8");
    }
  });

  test("compilation preserves working artifacts when invalid DI blocks diagnostic emission", async () => {
    const badRoot = await mkdtemp(join(tmpdir(), "supacloud-compiler-error-"));
    const badOut = join(badRoot, "generated");
    await writeFixtureProject(badRoot, GOOD_PROJECT_FILES);
    const first = await compileProject({ rootDir: badRoot, outDir: badOut });
    expect(first.diagnostics.filter((d) => d.errorCode !== "SC9001")).toEqual([]);
    const original = await readFile(join(badOut, "application.ts"), "utf8");

    await writeFixtureProject(badRoot, BAD_PROJECT_FILES);
    const failed = await compileProject({ rootDir: badRoot, outDir: badOut });
    expect(failed.diagnostics.some((diagnostic) => diagnostic.severity === "error")).toBe(true);
    expect(failed.written).toEqual([]);
    expect(await readFile(join(badOut, "application.ts"), "utf8")).toBe(original);
    const diagnosticOutput = await compileProject({ rootDir: badRoot, outDir: badOut, writeOnError: true });
    expect(diagnosticOutput.written).toEqual([]);
    expect(await readFile(join(badOut, "application.ts"), "utf8")).toBe(original);
  });
});

describe("generate：client.ts 与 permissions.ts 端到端代码生成", () => {
  test("compileProject 带 generateClient 和 generatePermissions 生成 client.ts 与 permissions.ts", async () => {
    const fullOut = join(rootDir, "generated-full");
    const fullResult = await compileProject({
      rootDir,
      outDir: fullOut,
      generateClient: true,
      generatePermissions: true,
    });
    expect(fullResult.diagnostics.filter((d) => d.errorCode !== "SC9001")).toEqual([]);
    expect(fullResult.written).toContain(join(fullOut, "client.ts"));
    expect(fullResult.written).toContain(join(fullOut, "permissions.ts"));
    expect(fullResult.written).toContain(join(fullOut, "permissions.manifest.json"));

    const clientCode = await readFile(join(fullOut, "client.ts"), "utf8");
    expect(clientCode).toContain("export function createApiClient");
    expect(clientCode).toContain("export const API_ROUTES =");
    expect(clientCode).toContain("case: {");
    expect(clientCode).toContain("accept: makeRoute<");

    const permissionsCode = await readFile(join(fullOut, "permissions.ts"), "utf8");
    expect(permissionsCode).toContain("export const AppPermissions =");
    expect(permissionsCode).toContain('CaseAccept: "case.accept"');
    expect(permissionsCode).toContain("export const RoutePermissions:");
    expect(permissionsCode).toContain("export function hasPermission");

    const manifestJson = JSON.parse(await readFile(join(fullOut, "permissions.manifest.json"), "utf8")) as {
      version: string;
      digest: string;
      permissions: string[];
      route_permissions: Array<{ permission: string }>;
    };
    expect(manifestJson.permissions).toEqual(["case.accept"]);
    expect(manifestJson.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(manifestJson.route_permissions.some((entry) => entry.permission === "case.accept")).toBe(true);

    const clientModule = await import(pathToFileURL(join(fullOut, "client.ts")).href);
    expect(Array.isArray(clientModule.API_ROUTES)).toBe(true);
    expect(clientModule.API_ROUTES[0]).toMatchObject({
      method: "POST",
      path: "/cases/:caseId/accept",
      controller: "CaseController",
      handler: "accept",
      idempotency: "required",
    });

    const permissionsModule = await import(pathToFileURL(join(fullOut, "permissions.ts")).href);
    expect(permissionsModule.AppPermissions.CaseAccept).toBe("case.accept");
    expect(permissionsModule.hasPermission(["case.accept"], "case.accept")).toBe(true);
    expect(permissionsModule.hasPermission(["*"], "case.accept")).toBe(true);
    expect(permissionsModule.hasPermission(["case.*"], "case.accept")).toBe(true);
    expect(permissionsModule.hasPermission(["case:*"], "case.accept")).toBe(true);
    expect(permissionsModule.hasPermission(["other"], "case.accept")).toBe(false);
    expect(permissionsModule.hasPermission(["case.manage"], "case.read")).toBe(false);
    expect(permissionsModule.hasPermission(["case.manage"], "case.read", { "case.manage": ["case.read"] })).toBe(true);
    expect(permissionsModule.ProtectedRoutePermissions).toHaveLength(1);
    expect(permissionsModule.ProtectedRoutePermissions[0]).toMatchObject({
      path: "/cases/:caseId/accept",
      permission: "case.accept",
      auth: "permission",
    });
    expect(permissionsModule.PERMISSION_MANIFEST.version).toBe("1");
    expect(permissionsModule.PERMISSION_MANIFEST.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(permissionsModule.PERMISSION_MANIFEST.permissions).toEqual(Object.values(permissionsModule.AppPermissions).sort());

    const applicationCode = await readFile(join(fullOut, "application.ts"), "utf8");
    expect(applicationCode).toContain('permission: "case.accept"');
    const applicationModule = await import(pathToFileURL(join(fullOut, "application.ts")).href);
    const modules = applicationModule.createCompiledModules();
    const route = modules.flatMap((module: { controllers: Array<{ routes: Array<{ path: string; handler: string; permission?: string }> }> }) =>
      module.controllers.flatMap((controller) => controller.routes))
      .find((candidate: { path: string; handler: string }) => candidate.path === "/:caseId/accept" && candidate.handler === "accept");
    expect(route?.permission).toBe("case.accept");
    const manifest = JSON.parse(await readFile(join(fullOut, "app.manifest.json"), "utf8"));
    const caseModule = manifest.executionPlan.modules.find((module: { name: string }) => module.name === "case");
    expect(caseModule.routes[0].permission).toBe("case.accept");
    expect(caseModule.routes[0].auth).toBe("permission");
  });

  test("renderApplication outputs guards and resolvers in controller routes", () => {
    const rendered = renderApplication(
      {
        modules: [
          {
            name: "admin",
            className: "AdminModule",
            file: "src/admin.module.ts",
            line: 1,
            imports: [],
            providers: [],
            controllers: [
              {
                className: "AdminController",
                path: "/admin",
                scope: "request",
                deps: [],
                routes: [
                  {
                    method: "GET",
                    path: "/dashboard",
                    handler: "dashboard",
                    guards: ["authGuard", "roleGuard"],
                    resolvers: { stats: "statsResolver" },
                  },
                ],
                file: "src/admin.controller.ts",
                importPath: "./admin.controller",
              },
            ],
            commands: [],
            queries: [],
            exports: [],
          },
        ],
        externalTokens: [],
      },
      { rootDir: "/app", outDir: "/app/gen", generateClient: true },
    );

    expect(rendered.applicationCode).toContain('guards: ["authGuard","roleGuard"]');
    expect(rendered.applicationCode).toContain('resolvers: {"stats":"statsResolver"}');
    expect(rendered.clientCode).toContain('"guards": [\n      "authGuard",\n      "roleGuard"\n    ]');
  });

  test("compileProject auto-discovers standalone controllers and commands into root module", async () => {
    const standaloneDir = await mkdtemp(join(tmpdir(), "supacloud-standalone-"));
    await writeFixtureProject(standaloneDir, {
      "tsconfig.json": GOOD_PROJECT_FILES["tsconfig.json"],
      "src/runtime.ts": RUNTIME_SOURCE,
      "src/standalone.controller.ts": `
        import { Controller, Get, UseGuards } from "./runtime";

        @UseGuards("authGuard")
        @Controller({ path: "/standalone", standalone: true })
        export class StandaloneController {
          @Get("/ping")
          ping() { return "pong"; }
        }
      `,
      "src/standalone.command.ts": `
        import { Command } from "./runtime";

        @Command({ name: "standalone.run", permission: "standalone.run", standalone: true })
        export class StandaloneCommand {}
      `,
    });

    const out = join(standaloneDir, "gen");
    const res = await compileProject({ rootDir: standaloneDir, outDir: out, generateClient: true,
      requireRouteContracts: false,
      commandCapabilities: { requirePersistentAdapters: false, permission: true, audit: true, idempotency: true, transaction: true } });
    expect(res.diagnostics).toEqual([]);
    const rootMod = res.graph.modules.find((m) => m.name === "root");
    expect(rootMod).toBeDefined();
    expect(rootMod?.controllers.map((c) => c.className)).toContain("StandaloneController");
    expect(rootMod?.commands.map((c) => c.className)).toContain("StandaloneCommand");

    const appCode = await readFile(join(out, "application.ts"), "utf8");
    expect(appCode).toContain('path: "/standalone"');
    expect(appCode).toContain('guards: ["authGuard"]');
  });

  test("renderApplication generates initializeApplication and redirectTo/pathMatch", async () => {
    const rendered = renderApplication(
      {
        modules: [
          {
            name: "routes",
            className: "RoutesModule",
            file: "src/routes.module.ts",
            line: 1,
            imports: [],
            providers: [],
            controllers: [
              {
                className: "RedirectController",
                path: "/redirect",
                scope: "request",
                deps: [],
                routes: [
                  {
                    method: "GET",
                    path: "/",
                    handler: "index",
                    redirectTo: "/redirect/target",
                    pathMatch: "full",
                  },
                ],
                file: "src/redirect.controller.ts",
                importPath: "./redirect.controller",
              },
            ],
            commands: [],
            queries: [],
            exports: [],
          },
        ],
        externalTokens: [],
      },
      { rootDir: "/app", outDir: "/app/gen", generateClient: true },
    );

    expect(rendered.applicationCode).toContain("export async function initializeApplication(");
    expect(rendered.applicationCode).toContain('redirectTo: "/redirect/target"');
    expect(rendered.applicationCode).toContain('pathMatch: "full"');
    expect(rendered.clientCode).toContain("export type HttpInterceptorFn");
    expect(rendered.clientCode).toContain("interceptors?: HttpInterceptorFn[];");
  });

  test("renderApplication generates destroyApplication and executes teardown in reverse order", async () => {
    const rendered = renderApplication(
      {
        modules: [
          {
            name: "items",
            className: "ItemsModule",
            file: "src/items.module.ts",
            line: 1,
            imports: [],
            providers: [],
            controllers: [
              {
                className: "ItemsController",
                path: "/items",
                scope: "request",
                deps: [],
                routes: [
                  {
                    method: "GET",
                    path: "/:id",
                    handler: "getItem",
                    canMatch: ["matchGuard"],
                    paramTransforms: { id: "number" },
                    queryTransforms: { page: "number" },
                    queryDefaults: { page: 1 },
                  },
                ],
                file: "src/items.controller.ts",
                importPath: "./items.controller",
              },
            ],
            commands: [],
            queries: [],
            exports: [],
          },
        ],
        externalTokens: [],
      },
      { rootDir: "/app", outDir: "/app/gen", generateClient: true },
    );

    expect(rendered.applicationCode).toContain("export async function destroyApplication(");
    expect(rendered.applicationCode).toContain('canMatch: ["matchGuard"]');
    expect(rendered.applicationCode).toContain('paramTransforms: {"id":"number"}');
    expect(rendered.applicationCode).toContain('queryTransforms: {"page":"number"}');
    expect(rendered.applicationCode).toContain('queryDefaults: {"page":1}');
    expect(rendered.clientCode).toContain('"canMatch": [');
    expect(rendered.clientCode).toContain('"matchGuard"');

    // Evaluate destroyApplication execution using compiled artifacts from beforeAll
    const teardownOrder: string[] = [];
    const mockServices = {
      firstService: {
        onDestroy() {
          teardownOrder.push("firstService");
        },
      },
      secondService: {
        onDestroy() {
          teardownOrder.push("secondService");
        },
      },
      destroyRef: {
        _teardowns: [
          () => {
            teardownOrder.push("destroyRef-first");
          },
          () => {
            teardownOrder.push("destroyRef-second");
          },
        ],
      },
    };

    const compiledMod = await import(pathToFileURL(join(outDir, "application.ts")).href);
    await compiledMod.destroyApplication(mockServices);

    // destroyRef teardowns in reverse, then services in reverse
    expect(teardownOrder).toEqual([
      "destroyRef-second",
      "destroyRef-first",
      "secondService",
      "firstService",
    ]);
  });

  test("renderApplication and renderClient generate route title and static data metadata", () => {
    const rendered = renderApplication(
      {
        modules: [
          {
            name: "meta",
            className: "MetaModule",
            file: "src/meta.module.ts",
            line: 1,
            imports: [],
            providers: [],
            controllers: [
              {
                className: "MetaController",
                path: "/meta",
                scope: "request",
                deps: [],
                routes: [
                  {
                    method: "GET",
                    path: "/info",
                    handler: "getInfo",
                    title: "System Information",
                    data: { tier: "enterprise", public: false, httpPolicies: [{ name: "auth", options: { role: "reader" } }] },
                  },
                ],
                file: "src/meta.controller.ts",
                importPath: "./meta.controller",
              },
            ],
            commands: [],
            queries: [],
            exports: [],
          },
        ],
        externalTokens: [],
      },
      { rootDir: "/app", outDir: "/app/gen", generateClient: true },
    );

    expect(rendered.applicationCode).toContain('title: "System Information"');
    expect(rendered.applicationCode).toContain('data: {"tier":"enterprise","public":false,"httpPolicies":[{"name":"auth","options":{"role":"reader"}}]}');
    expect(rendered.clientCode).toContain('"title": "System Information"');
    expect(rendered.clientCode).toContain('"tier": "enterprise"');
    expect(rendered.clientCode).toContain('"httpPolicies"');
  });

  test("renderApplication preserves route contract classification in the compiled descriptor", () => {
    const rendered = renderApplication({
      modules: [{
        name: "contracts", className: "ContractsModule", file: "src/contracts.module.ts", line: 1,
        imports: [], providers: [], commands: [], queries: [], exports: [],
        controllers: [{
          className: "ContractsController", path: "/contracts", scope: "application", deps: [],
          file: "src/contracts.controller.ts", importPath: "./contracts.controller",
          routes: [{
            method: "POST", path: "/items", handler: "create",
            contract: { body: "domain", response: "native-json", evidence: "items.test.ts" },
            schemaKinds: { body: "declared", response: "declared" },
            nativeResponse: true,
          }],
        }],
      }],
      externalTokens: [],
    }, { rootDir: "/app", outDir: "/app/generated" });

    expect(rendered.applicationCode).toContain(
      'contract: {"body":"domain","response":"native-json","evidence":"items.test.ts"}',
    );
    expect(rendered.applicationCode).toContain('schemaKinds: {"body":"declared","response":"declared"}');
    expect(rendered.applicationCode).toContain("nativeResponse: true");
  });

  test("renderApplication attaches static route validator registry guards when configured", () => {
    const rendered = renderApplication({
      modules: [{
        name: "validated", className: "ValidatedModule", file: "src/validated.module.ts", line: 1,
        imports: [], providers: [], commands: [], queries: [], exports: [],
        controllers: [{
          className: "ValidatedController", path: "/validated", scope: "application", deps: [],
          file: "src/validated.controller.ts", importPath: "./validated.controller",
          schemaImports: { Body: "src/schemas", Query: "src/schemas", Result: "src/schemas" },
          routes: [{
            method: "POST", path: "/items", handler: "create",
            body: "Body", query: "Query", response: "Result",
          }],
        }],
      }],
      externalTokens: [],
    }, {
      rootDir: "/app",
      outDir: "/app/generated",
      staticRouteValidators: { importPath: "src/validators.aot", exportName: "STATIC_VALIDATORS" },
    });

    expect(rendered.applicationCode).toContain(
      'import { STATIC_VALIDATORS } from "../src/validators.aot";',
    );
    expect(rendered.applicationCode).toContain(
      'validators: { ...(STATIC_VALIDATORS["Body"] ? { body: STATIC_VALIDATORS["Body"] } : {}), ...(STATIC_VALIDATORS["Query"] ? { query: STATIC_VALIDATORS["Query"] } : {}), ...(STATIC_VALIDATORS["Result"] ? { response: STATIC_VALIDATORS["Result"] } : {}) }',
    );

    const withoutRegistry = renderApplication({
      modules: [{
        name: "validated", className: "ValidatedModule", file: "src/validated.module.ts", line: 1,
        imports: [], providers: [], commands: [], queries: [], exports: [],
        controllers: [{
          className: "ValidatedController", path: "/validated", scope: "application", deps: [],
          file: "src/validated.controller.ts", importPath: "./validated.controller",
          routes: [{ method: "GET", path: "/items", handler: "list" }],
        }],
      }],
      externalTokens: [],
    }, { rootDir: "/app", outDir: "/app/generated" });
    expect(withoutRegistry.applicationCode).not.toContain("validators:");
  });

  test("renderApplication and renderClient emit canDeactivate guards and tree-shakable token factory", () => {
    const rendered = renderApplication(
      {
        modules: [
          {
            name: "guardModule",
            className: "GuardModule",
            file: "src/guard.module.ts",
            line: 1,
            imports: [],
            providers: [
              {
                token: "API_URL",
                tokenKind: "injection-token",
                kind: "factory",
                scope: "application",
                deps: [],
                importPath: "./tokens",
                exported: true,
                file: "src/tokens.ts",
                line: 1,
              },
            ],
            controllers: [
              {
                className: "GuardController",
                path: "/guarded",
                scope: "request",
                deps: [],
                routes: [
                  {
                    method: "POST",
                    path: "/step",
                    handler: "submitStep",
                    canDeactivate: ["UnsavedGuard"],
                  },
                ],
                file: "src/guard.controller.ts",
                importPath: "./guard.controller",
              },
            ],
            commands: [],
            queries: [],
            exports: [],
          },
        ],
        externalTokens: [],
      },
      { rootDir: "/app", outDir: "/app/gen", generateClient: true },
    );

    expect(rendered.applicationCode).toContain('canDeactivate: ["UnsavedGuard"]');
    expect(rendered.applicationCode).toContain("const apiUrl = resolveFactoryValue(API_URL);");
    expect(rendered.clientCode).toContain('"canDeactivate": [\n      "UnsavedGuard"\n    ]');
  });

  test("renderClient generates typed route parameter signatures and buildRouteUrl helper", () => {
    const rendered = renderApplication(
      {
        modules: [
          {
            name: "RouteModule",
            className: "RouteModule",
            file: "src/route.module.ts",
            line: 1,
            imports: [],
            providers: [],
            controllers: [
              {
                className: "UsersController",
                path: "/orgs/:orgId/users",
                scope: "request",
                deps: [],
                routes: [
                  {
                    method: "GET",
                    path: "/:userId",
                    handler: "getUser",
                    pathParams: ["orgId", "userId"],
                  },
                  {
                    method: "GET",
                    path: "/",
                    handler: "listUsers",
                    pathParams: ["orgId"],
                  },
                ],
                file: "src/users.controller.ts",
                importPath: "./users.controller",
              },
            ],
            commands: [],
            queries: [],
            exports: [],
          },
        ],
        externalTokens: [],
      },
      { rootDir: "/app", outDir: "/app/gen", generateClient: true },
    );

    expect(rendered.clientCode).toContain("params: { orgId: string | number; userId: string | number }");
    expect(rendered.clientCode).toContain("params: { orgId: string | number }");
    expect(rendered.clientCode).toContain("export function buildRouteUrl(");
    expect(rendered.clientCode).toContain("export type AppRoutePath = typeof API_ROUTES[number]['path'];");
    expect(rendered.clientCode).toContain("buildRouteUrl,");
    expect(rendered.clientCode).toContain("routes: API_ROUTES,");
  });

  test("renderClient does not assert unvalidated network responses to application types", () => {
    const rendered = renderApplication(
      {
        modules: [{
          name: "api",
          className: "ApiModule",
          file: "src/api.module.ts",
          line: 1,
          imports: [],
          providers: [],
          controllers: [{
            className: "ApiController",
            path: "/api",
            scope: "request",
            deps: [],
            routes: [{ method: "GET", path: "/value", handler: "value" }],
            file: "src/api.controller.ts",
            importPath: "./api.controller",
          }],
          commands: [],
          queries: [],
          exports: [],
        }],
        externalTokens: [],
      },
      { rootDir: "/app", outDir: "/app/gen", generateClient: true },
    );

    expect(rendered.clientCode).toContain("export type ResponseDecoder<T> = (value: unknown) => T;");
    expect(rendered.clientCode).toContain("): Promise<unknown>;");
    expect(rendered.clientCode).toContain("const responseText = await bodyResponse.text();");
    expect(rendered.clientCode).toContain("value = JSON.parse(responseText);");
    expect(rendered.clientCode).toContain("return decode ? decode(value) : value;");
    expect(rendered.clientCode).not.toContain("response.json() as Promise<T>");
    expect(rendered.clientCode).not.toContain("response.text() as Promise<T>");
  });

  test("treeShakeUnusedProviders prunes unreferenced root providers from compiled modules", () => {
    const graph: ApplicationGraph = {
      modules: [
        {
          name: "TestModule",
          className: "TestModule",
          file: "src/test.module.ts",
          line: 1,
          imports: [],
          providers: [
            {
              token: "UsedService",
              tokenKind: "class",
              kind: "class",
              scope: "application",
              providedIn: "root",
              deps: [],
              exported: false,
              file: "src/used.service.ts",
              line: 5,
            },
            {
              token: "DeadService",
              tokenKind: "class",
              kind: "class",
              scope: "application",
              providedIn: "root",
              deps: [],
              exported: false,
              file: "src/dead.service.ts",
              line: 10,
            },
          ],
          controllers: [
            {
              className: "TestController",
              path: "/test",
              scope: "request",
              deps: ["UsedService"],
              routes: [],
              file: "src/test.controller.ts",
              importPath: "./test.controller",
            },
          ],
          commands: [],
          queries: [],
          exports: [],
        },
      ],
      externalTokens: [],
    };

    const withoutTreeShaking = renderApplication(graph, {
      rootDir: "/app",
      outDir: "/app/gen",
      treeShakeUnusedProviders: false,
    });
    expect(withoutTreeShaking.applicationCode).toContain("DeadService");

    const withTreeShaking = renderApplication(graph, {
      rootDir: "/app",
      outDir: "/app/gen",
      treeShakeUnusedProviders: true,
    });
    expect(withTreeShaking.applicationCode).toContain("UsedService");
    expect(withTreeShaking.applicationCode).not.toContain("DeadService");
  });

  test("renderApplication generates typed route invoker with parameter and query coercion", () => {
    const graph: ApplicationGraph = {
      modules: [
        {
          name: "users",
          className: "UsersModule",
          file: "src/users.module.ts",
          line: 1,
          imports: [],
          providers: [],
          controllers: [
            {
              className: "UsersController",
              path: "/users",
              scope: "request",
              deps: [],
              routes: [
                {
                  method: "GET",
                  path: "/:id",
                  handler: "getUser",
                  pathParams: ["id"],
                  paramBindings: ["id"],
                  paramTransforms: { id: "number" },
                  queryBindings: ["limit"],
                  queryTransforms: { limit: "number" },
                  queryDefaults: { limit: 20 },
                  handlerParams: [
                    { name: "id", kind: "param", bindingName: "id", transform: "number" },
                    { name: "limit", kind: "query", bindingName: "limit", transform: "number", default: 20 },
                    { name: "body", kind: "body" },
                  ],
                },
              ],
              file: "src/users.controller.ts",
              importPath: "./users.controller",
            },
          ],
          commands: [],
          queries: [],
          exports: [],
        },
      ],
      externalTokens: [],
    };

    const rendered = renderApplication(graph, {
      rootDir: "/app",
      outDir: "/app/gen",
    });
    expect(rendered.applicationCode).toContain("invoker: (ctrl: unknown, req:");
    expect(rendered.applicationCode).toContain('const handler = ctrl["getUser"];');
    expect(rendered.applicationCode).toContain("handler.call(ctrl,");
    expect(rendered.applicationCode).toContain('Number(req.params?.["id"])');
    expect(rendered.applicationCode).toContain('Number(req.query?.["limit"])');
    expect(rendered.applicationCode).toContain(": 20");
  });

  test("renderApplication emits static request-scope destruction plans", () => {
    const rendered = renderApplication(
      {
        modules: [
          {
            name: "scoped",
            className: "ScopedModule",
            file: "src/scoped.module.ts",
            line: 1,
            imports: [],
            providers: [
              {
                token: "REQUEST_RESOURCE",
                tokenKind: "injection-token",
                kind: "class",
                useClass: "RequestResource",
                scope: "request",
                deps: [],
                hasOnDestroy: true,
                exported: false,
                file: "src/request-resource.ts",
                line: 1,
                importPath: "./request-resource",
              },
            ],
            controllers: [
              {
                className: "ScopedController",
                path: "/scoped",
                scope: "request",
                deps: [],
                hasOnDestroy: true,
                routes: [],
                file: "src/scoped.controller.ts",
                importPath: "./scoped.controller",
              },
            ],
            commands: [],
            queries: [],
            exports: [],
          },
        ],
        externalTokens: [],
      },
      { rootDir: "/app", outDir: "/app/generated" },
    );

    expect(rendered.applicationCode).toContain(
      "async function destroyScopedRequestScope(scope: Record<string, unknown>): Promise<void>",
    );
    expect(rendered.applicationCode).toContain(
      'await destroyScopeInstances(scope, [{"key":"requestResource"},{"key":"scopedController"}]);',
    );
  });

  test("relativeImportPath handles Windows and POSIX paths", () => {
    expect(
      relativeImportPath(
        "D:\\a\\supacloud\\supacloud\\packages\\standalone\\test\\fixtures\\starter\\generated",
        "D:\\a\\supacloud\\supacloud\\packages\\standalone\\test\\fixtures\\starter\\src\\review\\review.service.ts",
      ),
    ).toBe("../src/review/review.service");

    expect(
      relativeImportPath(
        "c:\\project\\generated",
        "C:\\project\\src\\service.ts",
      ),
    ).toBe("../src/service");

    expect(relativeImportPath("/project/generated", "/project/src/service.ts"))
      .toBe("../src/service");
    expect(relativeImportPath("/project/src", "/project/src/service.ts"))
      .toBe("./service");
  });
});

// I have nothing but my burger and I want nothing more
test("direct parameter invokers typecheck and preserve positional bindings and this", async () => {
  const root = await mkdtemp(join(tmpdir(), "supacloud-direct-invoker-"));
  try {
    const graph: ApplicationGraph = { externalTokens: [], modules: [{
      name: "direct", className: "DirectModule", file: "source.ts", line: 1,
      imports: [], exports: [], providers: [], commands: [], queries: [],
      controllers: [{ className: "DirectController", path: "/", scope: "application", deps: [],
        importPath: "source", file: "source.ts", routes: [{
          method: "POST", path: "/:id", handler: "read", pathParams: ["id"], paramBindings: ["id"],
          handlerParams: [{ name: "id", kind: "param" }, { name: "body", kind: "body" }],
        }],
      }],
    }] };
    const rendered = renderApplication(graph, { rootDir: root, outDir: join(root, "generated") });
    await writeFixtureProject(root, {
      "source.ts": `export class DirectController {
        prefix = "item:";
        read(id: unknown, body: unknown) { return { id: this.prefix + id, body }; }
      }`,
      "generated/application.ts": rendered.applicationCode,
    });
    await using program = (await ts.createProgram([join(root, "generated/application.ts")], {
      noEmit: true, strict: true, skipLibCheck: true, noPropertyAccessFromIndexSignature: true,
      target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler, types: [],
    }));
    expect((await ts.getPreEmitDiagnostics(program)).map((diagnostic) =>
      ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"))).toEqual([]);
    const generated: { createCompiledModules(): Array<{
      createServices(deps: Record<string, unknown>, imported: Record<string, Record<string, unknown>>): Record<string, unknown>;
      controllers: Array<{ serviceKey: string; routes: Array<{
        directInvoker(controller: unknown, context: unknown): unknown;
        directInvokerFast(controller: Record<string, unknown>, handler: (...args: unknown[]) => unknown, context: unknown): unknown;
      }> }>;
    }> } = await import(pathToFileURL(join(root, "generated/application.ts")).href);
    const module = requireValue(generated.createCompiledModules()[0]);
    const descriptor = requireValue(module.controllers[0]);
    const route = requireValue(descriptor.routes[0]);
    const controller = module.createServices({}, {})[descriptor.serviceKey] as Record<string, unknown>;
    const handler = controller["read"];
    if (typeof handler !== "function") throw new Error("Missing generated controller handler");
    const context = { params: { id: "42" }, body: { value: 0 } };
    const expected = { id: "item:42", body: { value: 0 } };
    expect(route.directInvoker(controller, context)).toEqual(expected);
    expect(route.directInvokerFast(controller, handler as (...args: unknown[]) => unknown, context)).toEqual(expected);
  } finally { await rm(root, { recursive: true, force: true }); }
});
