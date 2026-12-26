import { describe, expect, test } from "bun:test";
import { appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkProject } from "./compile";
import { createDependencyGraphCache, createIncrementalCompiler, ModuleDependencyGraph } from "./incremental";
import { GOOD_PROJECT_FILES } from "./fixtures/good-project";
import { writeFixtureProject } from "./fixtures/helpers";
import type { CompileOptions, ModuleNode } from "./types";

const RELAXED_CAPABILITIES: NonNullable<CompileOptions["commandCapabilities"]> = {
  requirePersistentAdapters: false,
  permission: true,
  audit: true,
  idempotency: true,
  transaction: true,
};

describe("createIncrementalCompiler", () => {
  test("相同输入命中缓存，单文件修改计算受影响模块", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "supacloud-compiler-incremental-"));
    await writeFixtureProject(rootDir, GOOD_PROJECT_FILES);
    const outDir = join(rootDir, "generated");
    const compiler = createIncrementalCompiler();

    const first = await compiler.compile({ rootDir, outDir });
    expect(first.stats.cacheHit).toBe(false);
    expect(first.stats.affectedModules).toEqual(["audit", "case", "health"]);

    const second = await compiler.compile({ rootDir, outDir });
    expect(second.stats.cacheHit).toBe(true);
    expect(second.stats.changedFiles).toEqual([]);
    expect(second.stats.affectedModules).toEqual([]);

    await appendFile(join(rootDir, "src/features/health/health.module.ts"), "\n", "utf8");
    const third = await compiler.compile({ rootDir, outDir });
    expect(third.stats.cacheHit).toBe(false);
    expect(third.stats.changedFiles).toContain("src/features/health/health.module.ts");
    expect(third.stats.affectedModules).toEqual(["health"]);
    expect(third.stats.reusedModules).toContain("audit");
    expect(third.stats.reusedModules).toContain("case");
    expect(third.stats.reanalyzedModules).toEqual(["health"]);

    await writeFile(join(rootDir, "src/plain.ts"), "export const value = 1;\n", "utf8");
    const fourth = await compiler.compile({ rootDir, outDir }, ["src/plain.ts"]);
    expect(fourth.stats.cacheHit).toBe(false);
    expect(fourth.stats.changedFiles).toEqual(["src/plain.ts"]);
    expect(fourth.stats.reanalyzedModules).toEqual([]);
    expect(fourth.written).toEqual([]);
  });

  test("生成 OpenAPI 选项变化不会复用旧缓存", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "supacloud-compiler-openapi-cache-"));
    await writeFixtureProject(rootDir, GOOD_PROJECT_FILES);
    const outDir = join(rootDir, "generated");
    const compiler = createIncrementalCompiler();
    const first = await compiler.compile({ rootDir, outDir, generateOpenApi: false });
    expect(first.stats.cacheHit).toBe(false);
    expect(first.written).not.toContain(join(outDir, "openapi.ts"));

    const second = await compiler.compile({ rootDir, outDir, generateOpenApi: true });
    expect(second.stats.cacheHit).toBe(false);
    expect(second.written).toContain(join(outDir, "openapi.ts"));
  });

  test("模块依赖图增量缓存：单模块修改仅重解析受影响模块并复用未受影响模块节点", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "supacloud-compiler-cache-"));
    await writeFixtureProject(rootDir, GOOD_PROJECT_FILES);
    const outDir = join(rootDir, "generated");
    const cache = createDependencyGraphCache();
    const compiler = createIncrementalCompiler();

    const first = await compiler.compile({ rootDir, outDir, cache });
    expect(first.stats.reusedModules).toEqual([]);
    expect(first.stats.reanalyzedModules).toEqual(["audit", "case", "health"]);
    expect(cache.modules.has("audit")).toBe(true);
    expect(cache.modules.has("case")).toBe(true);
    expect(cache.modules.has("health")).toBe(true);

    const auditEntryBefore = cache.modules.get("audit");

    // 修改 health 模块文件
    await appendFile(join(rootDir, "src/features/health/health.module.ts"), "\n// health ping\n", "utf8");
    const second = await compiler.compile({ rootDir, outDir, cache });
    expect(second.stats.reanalyzedModules).toEqual(["health"]);
    expect(second.stats.reusedModules).toContain("audit");
    expect(second.stats.reusedModules).toContain("case");
    // audit 模块对象从缓存原样复用，未重新扫描
    expect(cache.modules.get("audit")?.module).toBe(auditEntryBefore?.module);
  });

  test("ModuleDependencyGraph tracks forward imports, reverse dependents, and computes affected closures", () => {
    const modules: ModuleNode[] = [
      {
        name: "core",
        className: "CoreModule",
        file: "src/core/core.module.ts",
        line: 1,
        imports: [],
        providers: [{ token: "CoreService", tokenKind: "class", kind: "class", scope: "application", deps: [], file: "src/core/core.service.ts", line: 1, exported: true }],
        controllers: [],
        commands: [],
        queries: [],
        exports: ["CoreService"],
      },
      {
        name: "auth",
        className: "AuthModule",
        file: "src/auth/auth.module.ts",
        line: 1,
        imports: ["core"],
        providers: [{ token: "AuthService", tokenKind: "class", kind: "class", scope: "application", deps: ["CoreService"], file: "src/auth/auth.service.ts", line: 1, exported: true }],
        controllers: [],
        commands: [],
        queries: [],
        exports: ["AuthService"],
      },
      {
        name: "dashboard",
        className: "DashboardModule",
        file: "src/dashboard/dashboard.module.ts",
        line: 1,
        imports: ["auth"],
        providers: [],
        controllers: [],
        commands: [],
        queries: [],
        exports: [],
      },
    ];

    const graph = new ModuleDependencyGraph(modules);
    expect(graph.getDirectImports("auth")).toEqual(["core"]);
    expect(graph.getDirectImports("dashboard")).toEqual(["auth"]);
    expect(graph.getDirectDependents("core")).toEqual(["auth"]);
    expect(graph.getDirectDependents("auth")).toEqual(["dashboard"]);

    // Modifying core file affects core, auth (depends on core), and dashboard (depends on auth)
    const affectedByCore = graph.getAffectedModules(["src/core/core.service.ts"]);
    expect(affectedByCore).toContain("core");
    expect(affectedByCore).toContain("auth");
    expect(affectedByCore).toContain("dashboard");

    // Modifying dashboard only affects dashboard
    const affectedByDashboard = graph.getAffectedModules(["src/dashboard/dashboard.module.ts"]);
    expect(affectedByDashboard).toEqual(["dashboard"]);
  });

  test("依赖拓扑传递缓存失效：修改底层依赖模块使上层消费者重析，而独立模块保持缓存命中", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "supacloud-compiler-dep-transitive-"));
    await writeFixtureProject(rootDir, GOOD_PROJECT_FILES);
    const outDir = join(rootDir, "generated");
    const cache = createDependencyGraphCache();
    const compiler = createIncrementalCompiler();

    // 首次全量编译
    const first = await compiler.compile({ rootDir, outDir, cache });
    expect(first.stats.reanalyzedModules).toEqual(["audit", "case", "health"]);

    // 修改 audit 模块（case 模块依赖 audit 模块，而 health 独立）
    await appendFile(join(rootDir, "src/features/audit/audit.service.ts"), "\n// update audit\n", "utf8");
    const second = await compiler.compile({ rootDir, outDir, cache });

    expect(second.stats.reanalyzedModules).toContain("audit");
    expect(second.stats.reanalyzedModules).toContain("case");
    expect(second.stats.reusedModules).toContain("health");
  });

  test("修改共享 token 文件会使引用它的模块重新分析", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "supacloud-compiler-shared-token-"));
    await writeFixtureProject(rootDir, GOOD_PROJECT_FILES);
    const outDir = join(rootDir, "generated");
    const cache = createDependencyGraphCache();
    const compiler = createIncrementalCompiler();

    await compiler.compile({ rootDir, outDir, cache });
    await appendFile(join(rootDir, "src/features/shared/tokens.ts"), "\n// token update\n", "utf8");

    const result = await compiler.compile({ rootDir, outDir, cache });
    expect(result.stats.changedFiles).toContain("src/features/shared/tokens.ts");
    expect(result.stats.reanalyzedModules).toContain("audit");
    expect(result.stats.reanalyzedModules).toContain("case");
    expect(result.stats.reusedModules).toContain("health");
  });

  test("删除源文件会从快照中移除，且不会把项目外路径纳入快照", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "supacloud-compiler-delete-"));
    await writeFixtureProject(rootDir, GOOD_PROJECT_FILES);
    const outDir = join(rootDir, "generated");
    const compiler = createIncrementalCompiler();
    const extraFile = join(rootDir, "src/removed.ts");
    await writeFile(extraFile, "export const removed = true;\n", "utf8");

    await compiler.compile({ rootDir, outDir });
    await rm(extraFile);
    const result = await compiler.compile({ rootDir, outDir }, ["src/removed.ts", join(rootDir, "..", "outside.ts")]);

    expect(result.stats.changedFiles).toContain("src/removed.ts");
    expect(result.stats.changedFiles).not.toContain("../outside.ts");
  });

  test("Roslyn 契约级短路：修改方法体内部业务计算逻辑复用全部生成阶段，且不削弱任何安全门禁", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "supacloud-compiler-roslyn-body-"));
    await writeFixtureProject(rootDir, GOOD_PROJECT_FILES);
    const outDir = join(rootDir, "generated");
    const compiler = createIncrementalCompiler();
    const compileOpts: CompileOptions = {
      rootDir,
      outDir,
      generateClient: true,
      generateOpenApi: true,
      generatePermissions: true,
      generateValidators: true,
      commandCapabilities: RELAXED_CAPABILITIES,
    };

    const first = await compiler.compile(compileOpts);
    expect(first.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(first.stats.regeneratedStages).toEqual(["validators", "permissions", "public-contracts", "application-di"]);
    expect(first.stats.reusedStages).toEqual([]);

    // 仅修改方法体内部业务计算逻辑（签名、契约、权限、DI 构造依赖均不变）
    await writeFile(
      join(rootDir, "src/features/case/case.controller.ts"),
      `import { Controller, Inject, Post, REQUEST_CONTEXT } from "../../runtime";
import type { Effect } from "../../effect";
import { AUDIT_SERVICE, CASE_REPOSITORY } from "../shared/tokens";
import { AcceptCaseCommand } from "./accept-case.command";
import { AcceptParams, AcceptResult, CreateCaseBody } from "./contracts";

@Controller("/cases")
export class CaseController {
  constructor(
    @Inject(CASE_REPOSITORY) readonly repository: unknown,
    @Inject(AUDIT_SERVICE) readonly audit: unknown,
    @Inject(REQUEST_CONTEXT) readonly ctx: unknown,
  ) {}

  @Post("/:caseId/accept", {
    body: CreateCaseBody,
    params: AcceptParams,
    responses: { 200: AcceptResult },
    command: AcceptCaseCommand,
    effect: { required: true, dependencies: [], errors: [], retry: "none" },
  })
  accept(): Effect<{ ok: boolean }, never, never> {
    const score = [1, 2, 3].reduce((acc, item) => acc + item, 0);
    return { _effect: { ok: score === 6 } };
  }
}
`,
      "utf8",
    );

    const second = await compiler.compile(compileOpts, ["src/features/case/case.controller.ts"]);
    expect(second.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(second.stats.reanalyzedModules).toEqual(["case"]);
    expect(second.stats.reusedModules).toEqual(["audit", "health"]);
    expect(second.stats.reusedStages).toEqual(["validators", "permissions", "public-contracts", "application-di"]);
    expect(second.stats.regeneratedStages).toEqual([]);
    expect(second.stats.semanticHash).toBe(first.stats.semanticHash);
    expect(second.stats.contractStageHash).toBe(first.stats.contractStageHash);
    expect(second.written).toEqual([]);

    // 与无缓存全量冷校验 100% 字节级一致
    const coldCheck = await checkProject(compileOpts);
    expect(coldCheck.upToDate).toBe(true);
    expect(coldCheck.mismatches).toEqual([]);

    // 安全门禁 1：方法体内违规绕过 Command executor 直接实例化调用必须被捕获
    await writeFile(
      join(rootDir, "src/features/case/accept-case.command.ts"),
      `import { Command, Inject, Injectable } from "../../runtime";
import { CASE_SERVICE } from "../shared/tokens";

@Injectable()
@Command({
  name: "case.accept",
  permission: "case.accept",
  transaction: "required",
  audit: "case.accepted",
  idempotency: "required",
})
export class AcceptCaseCommand {
  constructor(@Inject(CASE_SERVICE) readonly caseService: unknown) {}

  execute(): { ok: boolean } {
    return { ok: true };
  }
}
`,
      "utf8",
    );
    await writeFile(
      join(rootDir, "src/features/case/case.service.ts"),
      `import { Inject, Injectable } from "../../runtime";
import { AUDIT_SERVICE, CASE_REPOSITORY } from "../shared/tokens";
import { AcceptCaseCommand } from "./accept-case.command";

@Injectable()
export class CaseService {
  constructor(
    @Inject(CASE_REPOSITORY) readonly repository: unknown,
    @Inject(AUDIT_SERVICE) readonly audit: unknown,
  ) {}

  bypass(): { ok: boolean } {
    return new AcceptCaseCommand(this).execute();
  }
}
`,
      "utf8",
    );
    const bypassRes = await compiler.compile(compileOpts, [
      "src/features/case/accept-case.command.ts",
      "src/features/case/case.service.ts",
    ]);
    expect(bypassRes.diagnostics.some((d) => d.code === "command-executor-bypass")).toBe(true);

    // 安全门禁 2：方法体内引入显式 any 必须被严格类型扫描捕获
    await writeFile(join(rootDir, "src/features/case/accept-case.command.ts"), GOOD_PROJECT_FILES["src/features/case/accept-case.command.ts"]!, "utf8");
    await writeFile(join(rootDir, "src/features/case/case.service.ts"), GOOD_PROJECT_FILES["src/features/case/case.service.ts"]!, "utf8");
    await writeFile(
      join(rootDir, "src/features/health/health.module.ts"),
      `import { Injectable, defineModule } from "../../runtime";

@Injectable()
export class HealthService {
  status(): string {
    const leaked: any = "ok";
    return String(leaked);
  }
}

export const HealthModule = defineModule({
  name: "health",
  providers: [HealthService],
  exports: [HealthService],
});
`,
      "utf8",
    );
    const anyRes = await compiler.compile(compileOpts, [
      "src/features/case/accept-case.command.ts",
      "src/features/case/case.service.ts",
      "src/features/health/health.module.ts",
    ]);
    expect(anyRes.diagnostics.some((d) => d.code === "source-any")).toBe(true);
  });

  test("Roslyn 契约级短路：原地修改响应 Schema 字段重生成校验器、SDK 与 OpenAPI，复用权限清单", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "supacloud-compiler-roslyn-schema-"));
    await writeFixtureProject(rootDir, GOOD_PROJECT_FILES);
    const outDir = join(rootDir, "generated");
    const compiler = createIncrementalCompiler();
    const compileOpts: CompileOptions = {
      rootDir,
      outDir,
      generateClient: true,
      generateOpenApi: true,
      generatePermissions: true,
      generateValidators: true,
      commandCapabilities: RELAXED_CAPABILITIES,
    };

    const first = await compiler.compile(compileOpts);
    expect(first.diagnostics.filter((d) => d.severity === "error")).toEqual([]);

    // 原地修改 AcceptResult 字段（标识符名称保持 AcceptResult 不变）
    await writeFile(
      join(rootDir, "src/features/case/contracts.ts"),
      `export const CreateCaseBody = {
  type: "object",
  properties: { title: { type: "string" } },
} as const;
export const AcceptParams = {
  type: "object",
  properties: { caseId: { type: "string" } },
} as const;
export const AcceptResult = {
  type: "object",
  properties: { ok: { type: "boolean" }, receiptId: { type: "string" } },
  required: ["ok", "receiptId"],
} as const;
`,
      "utf8",
    );
    await writeFile(
      join(rootDir, "src/features/case/case.controller.ts"),
      `import { Controller, Inject, Post, REQUEST_CONTEXT } from "../../runtime";
import type { Effect } from "../../effect";
import { AUDIT_SERVICE, CASE_REPOSITORY } from "../shared/tokens";
import { AcceptCaseCommand } from "./accept-case.command";
import { AcceptParams, AcceptResult, CreateCaseBody } from "./contracts";

@Controller("/cases")
export class CaseController {
  constructor(
    @Inject(CASE_REPOSITORY) readonly repository: unknown,
    @Inject(AUDIT_SERVICE) readonly audit: unknown,
    @Inject(REQUEST_CONTEXT) readonly ctx: unknown,
  ) {}

  @Post("/:caseId/accept", {
    body: CreateCaseBody,
    params: AcceptParams,
    responses: { 200: AcceptResult },
    command: AcceptCaseCommand,
    effect: { required: true, dependencies: [], errors: [], retry: "none" },
  })
  accept(): Effect<{ ok: boolean; receiptId: string }, never, never> {
    return { _effect: { ok: true, receiptId: "rcpt_1" } };
  }
}
`,
      "utf8",
    );

    const second = await compiler.compile(compileOpts, [
      "src/features/case/contracts.ts",
      "src/features/case/case.controller.ts",
    ]);
    expect(second.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(second.stats.affectedModules).toEqual(["case"]);
    expect(second.stats.reanalyzedModules).toEqual(["case"]);
    expect(second.stats.contractStageHash).not.toBe(first.stats.contractStageHash);
    expect(second.stats.semanticHash).not.toBe(first.stats.semanticHash);
    expect(second.stats.reusedStages).toEqual(["permissions"]);
    expect(second.stats.regeneratedStages).toEqual(["validators", "public-contracts", "application-di"]);

    expect(second.written).toContain(join(outDir, "validators.ts"));
    expect(second.written).toContain(join(outDir, "client.ts"));
    expect(second.written).toContain(join(outDir, "application.ts"));
    expect(second.written).not.toContain(join(outDir, "permissions.ts"));
    expect(second.written).not.toContain(join(outDir, "permissions.manifest.json"));

    const clientCode = await readFile(join(outDir, "client.ts"), "utf8");
    const validatorsCode = await readFile(join(outDir, "validators.ts"), "utf8");
    expect(clientCode).toContain("receiptId");
    expect(validatorsCode).toContain("receiptId");

    const coldCheck = await checkProject(compileOpts);
    expect(coldCheck.upToDate).toBe(true);
  });

  test("Roslyn 契约级短路：修改构造器 DI 依赖仅重生成 application-di，复用校验器、SDK、OpenAPI 与权限", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "supacloud-compiler-roslyn-di-"));
    await writeFixtureProject(rootDir, GOOD_PROJECT_FILES);
    const outDir = join(rootDir, "generated");
    const compiler = createIncrementalCompiler();
    const compileOpts: CompileOptions = {
      rootDir,
      outDir,
      generateClient: true,
      generateOpenApi: true,
      generatePermissions: true,
      generateValidators: true,
      commandCapabilities: RELAXED_CAPABILITIES,
    };

    const first = await compiler.compile(compileOpts);
    expect(first.diagnostics.filter((d) => d.severity === "error")).toEqual([]);

    // 修改 CaseController 构造器依赖（移除 AUDIT_SERVICE 注入，契约与权限完全不变）
    await writeFile(
      join(rootDir, "src/features/case/case.controller.ts"),
      `import { Controller, Inject, Post, REQUEST_CONTEXT } from "../../runtime";
import type { Effect } from "../../effect";
import { CASE_REPOSITORY } from "../shared/tokens";
import { AcceptCaseCommand } from "./accept-case.command";
import { AcceptParams, AcceptResult, CreateCaseBody } from "./contracts";

@Controller("/cases")
export class CaseController {
  constructor(
    @Inject(CASE_REPOSITORY) readonly repository: unknown,
    @Inject(REQUEST_CONTEXT) readonly ctx: unknown,
  ) {}

  @Post("/:caseId/accept", {
    body: CreateCaseBody,
    params: AcceptParams,
    responses: { 200: AcceptResult },
    command: AcceptCaseCommand,
    effect: { required: true, dependencies: [], errors: [], retry: "none" },
  })
  accept(): Effect<{ ok: boolean }, never, never> {
    return { _effect: { ok: true } };
  }
}
`,
      "utf8",
    );

    const second = await compiler.compile(compileOpts, ["src/features/case/case.controller.ts"]);
    expect(second.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(second.stats.contractStageHash).toBe(first.stats.contractStageHash);
    expect(second.stats.semanticHash).not.toBe(first.stats.semanticHash);
    expect(second.stats.reusedStages).toEqual(["validators", "permissions", "public-contracts"]);
    expect(second.stats.regeneratedStages).toEqual(["application-di"]);

    expect(second.written).toContain(join(outDir, "application.ts"));
    expect(second.written).toContain(join(outDir, "app.manifest.json"));
    expect(second.written).not.toContain(join(outDir, "validators.ts"));
    expect(second.written).not.toContain(join(outDir, "client.ts"));
    expect(second.written).not.toContain(join(outDir, "openapi.ts"));
    expect(second.written).not.toContain(join(outDir, "permissions.ts"));
    expect(second.written).not.toContain(join(outDir, "contracts.manifest.json"));

    const coldCheck = await checkProject(compileOpts);
    expect(coldCheck.upToDate).toBe(true);
  });

  test("Roslyn 契约级短路：修改权限声明重生成权限清单、公共契约元数据与执行计划，复用 AOT 校验器", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "supacloud-compiler-roslyn-perm-"));
    await writeFixtureProject(rootDir, GOOD_PROJECT_FILES);
    const outDir = join(rootDir, "generated");
    const compiler = createIncrementalCompiler();
    const compileOpts: CompileOptions = {
      rootDir,
      outDir,
      generateClient: true,
      generateOpenApi: true,
      generatePermissions: true,
      generateValidators: true,
      commandCapabilities: RELAXED_CAPABILITIES,
    };

    const first = await compiler.compile(compileOpts);
    expect(first.diagnostics.filter((d) => d.severity === "error")).toEqual([]);

    await writeFile(
      join(rootDir, "src/features/case/accept-case.command.ts"),
      `import { Command, Inject, Injectable } from "../../runtime";
import { CASE_SERVICE } from "../shared/tokens";

@Injectable()
@Command({
  name: "case.accept",
  permission: "case.approve",
  transaction: "required",
  audit: "case.accepted",
  idempotency: "required",
})
export class AcceptCaseCommand {
  constructor(@Inject(CASE_SERVICE) readonly caseService: unknown) {}
}
`,
      "utf8",
    );

    const second = await compiler.compile(compileOpts, ["src/features/case/accept-case.command.ts"]);
    expect(second.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(second.stats.reusedStages).toEqual(["validators"]);
    expect(second.stats.regeneratedStages).toEqual(["permissions", "public-contracts", "application-di"]);
    expect(second.written).not.toContain(join(outDir, "validators.ts"));
    expect(second.written).toContain(join(outDir, "permissions.ts"));
    expect(second.written).toContain(join(outDir, "permissions.manifest.json"));
    expect(second.written).toContain(join(outDir, "application.ts"));

    const permCode = await readFile(join(outDir, "permissions.ts"), "utf8");
    expect(permCode).toContain("case.approve");

    const coldCheck = await checkProject(compileOpts);
    expect(coldCheck.upToDate).toBe(true);
  });

  test("Roslyn 契约级短路：修改 ZModel RLS 策略触发 zmodel-catalog 重算，无关 TS 变更复用 ZModel Catalog", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "supacloud-compiler-roslyn-zmodel-"));
    await writeFixtureProject(rootDir, GOOD_PROJECT_FILES);
    const zmodelPath = join(rootDir, "schema.zmodel");
    await writeFile(
      zmodelPath,
      `datasource db {
  provider = "postgresql"
  url      = env("DATABASE_URL")
}

model CaseItem {
  id       String @id @default(uuid())
  tenantId String @map("tenant_id")
  title    String

  @@index([tenantId])
  @@allow("read", tenantId == auth().tenantId)
  @@map("case_items")
}
`,
      "utf8",
    );
    const outDir = join(rootDir, "generated");
    const compiler = createIncrementalCompiler();
    const compileOpts: CompileOptions = {
      rootDir,
      outDir,
      zmodel: "schema.zmodel",
      generateRlsMatrixTests: true,
      generatePermissions: true,
      commandCapabilities: RELAXED_CAPABILITIES,
    };

    const first = await compiler.compile(compileOpts);
    expect(first.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(first.stats.regeneratedStages).toContain("zmodel-catalog");
    expect(first.written).toContain(join(outDir, "rls-matrix.ts"));
    expect(await readFile(join(outDir, "rls-matrix.ts"), "utf8")).toContain("allowAnonRead: false");

    // 修改无关 TS 方法体，ZModel Catalog 及其派生产物全部复用
    await appendFile(join(rootDir, "src/features/health/health.module.ts"), "\n// noop comment\n", "utf8");
    const second = await compiler.compile(compileOpts, ["src/features/health/health.module.ts"]);
    expect(second.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(second.stats.reusedStages).toContain("zmodel-catalog");
    expect(second.written).not.toContain(join(outDir, "rls-matrix.ts"));
    expect(second.written).not.toContain(join(outDir, "models.schema.ts"));

    // 修改 ZModel RLS 策略（开放匿名读取），触发 zmodel-catalog 重新编译与 rls-matrix 更新
    await writeFile(
      zmodelPath,
      `datasource db {
  provider = "postgresql"
  url      = env("DATABASE_URL")
}

model CaseItem {
  id       String @id @default(uuid())
  tenantId String @map("tenant_id")
  title    String

  @@index([tenantId])
  @@allow("read", true)
  @@map("case_items")
}
`,
      "utf8",
    );
    const third = await compiler.compile(compileOpts, ["schema.zmodel"]);
    expect(third.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(third.stats.changedFiles).toContain("schema.zmodel");
    expect(third.stats.regeneratedStages).toContain("zmodel-catalog");
    expect(third.written).toContain(join(outDir, "rls-matrix.ts"));
    expect(await readFile(join(outDir, "rls-matrix.ts"), "utf8")).toContain("allowAnonRead: true");

    const coldCheck = await checkProject(compileOpts);
    expect(coldCheck.upToDate).toBe(true);
  });

  test("Roslyn 契约级短路：rootDir 为 src 子目录时，外部 databaseGovernance 新增 SQL 迁移精准失效离线治理缓存", async () => {
    const projectRoot = await mkdtemp(join(tmpdir(), "supacloud-compiler-roslyn-dbgov-"));
    const { databaseSources } = await import("@supacloud/db/source-contracts");
    await writeFixtureProject(projectRoot, {
      ...GOOD_PROJECT_FILES,
      "database.sources.json": JSON.stringify({
        version: 1,
        schema: ["db/schema.ts"],
        functions: "db/functions",
        migrations: "migrations",
        contracts: "db/contracts",
        audit: "output/database-audit",
        consumers: ["src"],
        auditConsumers: [],
        role: "authenticated",
      }),
      "db/schema.ts": "export const items = 'fixture structure';\n",
      "db/modules.mjs": `export default ${JSON.stringify({
        name: "items",
        tables: ["public.items"],
        policies: [],
        functions: [],
        triggers: [],
        grants: [],
      })};\n`,
      "migrations/001.sql": "SELECT 1;\n",
      "db/functions/.keep": "",
    });
    expect((await databaseSources(projectRoot, "generate")).ok).toBe(true);

    const compileOpts: CompileOptions = {
      rootDir: join(projectRoot, "src"),
      outDir: join(projectRoot, "generated"),
      strict: false,
      databaseGovernance: {
        mode: "check",
        projectRoot,
        moduleFile: "db/modules.mjs",
      },
    };
    const compiler = createIncrementalCompiler();
    const first = await compiler.compile(compileOpts);
    expect(first.diagnostics.filter((d) => d.severity === "error")).toEqual([]);

    const hit = await compiler.compile(compileOpts, []);
    expect(hit.stats.cacheHit).toBe(true);

    const addedMigration = join(projectRoot, "migrations/002.sql");
    await writeFile(addedMigration, "SELECT 2;\n", "utf8");
    const afterSql = await compiler.compile(compileOpts, [addedMigration]);
    expect(afterSql.stats.cacheHit).toBe(false);
    expect(afterSql.stats.changedFiles).toContain("../migrations/002.sql");
    expect(afterSql.diagnostics.some((d) => d.code === "database-source-contract")).toBe(true);
  });
});
