import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, symlinkSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { analyzeProject } from "./analyze";
import {
  materializeProjectAspects,
  renderAspectDiffPreview,
  verifyAspectDivorceEquivalence,
} from "./aspect-diff";
import { compileProject } from "./compile";
import { lowerFabricsConfig } from "./config";
import { runDeepGovernanceChecks } from "./deep-governance";
import { resolveDefaultAspects } from "./default-aspects";
import { checkGovernanceRatchet } from "./governance-ratchet";
import { formatAspectInspectionText, inspectApplicationAspects } from "./inspect";
import { SupaCloudLanguageServer } from "./lsp";
import { validateGraph } from "./validate";
import { verifySelfContainedZeroEvalBundle } from "./zero-eval-bundle";

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function linkWorkspacePackages(projectDir: string): void {
  mkdirSync(join(projectDir, "node_modules/@supacloud"), { recursive: true });
  symlinkSync(join(import.meta.dir, "../../app"), join(projectDir, "node_modules/@supacloud/app"));
  symlinkSync(join(import.meta.dir, "../../contracts"), join(projectDir, "node_modules/@supacloud/contracts"));
}

const VALID_CASE_ZMODEL = `
model Case {
  id String @id @default(uuid())
  tenantId String @map("tenant_id")
  ownerMembershipId String @map("owner_membership_id")
  @@map("cases")
  @@meta("supacloud:rebacRoles", "admin=case:read|case:export;viewer=case:read")
  @@meta("supacloud:rebac", "domain=case;owner=ownerMembershipId;grantableByRelations=owner;relations=owner:case:read|case:export,viewer:case:read;rls=select:case:read")
}
`;

const UNREACHABLE_CASE_ZMODEL = `
model Case {
  id String @id @default(uuid())
  tenantId String @map("tenant_id")
  ownerMembershipId String @map("owner_membership_id")
  @@map("cases")
  @@meta("supacloud:rebacRoles", "viewer=case:read")
  @@meta("supacloud:rebac", "domain=case;owner=ownerMembershipId;relations=viewer:case:read|case:delete;rls=select:case:read")
}
`;

describe("Metalama × ReBAC v1.2 Static Governance", () => {
  test("1. 6-tier optionsStrategy='merge', static DI RESOURCE_AUTHZ_EXPLAIN_PORT, monomorphic unrolling, zero-eval bundle, and live allowed/denied execution", async () => {
    const dir = await makeTempDir("supacloud-metalama-rebac-e2e-");
    linkWorkspacePackages(dir);
    const src = join(dir, "src");
    const out = join(dir, "generated");

    await Bun.write(
      join(src, "cases.module.ts"),
      `import {
  Controller,
  Get,
  Injectable,
  Module,
  Param,
  RESOURCE_AUTHZ_EXPLAIN_PORT,
  defineModuleFabric,
  rebacGuardAspect,
  type AuthzExplainPort,
} from "@supacloud/app";

export const explainPortImpl: AuthzExplainPort = {
  async explainAccess(request) {
    const allowed = request.domainId === "case-allowed" || request.domainId === "*";
    return {
      allowed,
      status: allowed ? 200 : 403,
      denyReason: allowed ? "granted" : "missing_resource_relation",
      permission: request.permission,
      domainType: request.domainType,
      domainId: request.domainId,
      resourceExistsInTenant: true,
      permissions: allowed ? [request.permission] : [],
      activeRoles: ["viewer"],
      matchedRelations: allowed ? ["viewer"] : [],
      requiredRelations: ["viewer"],
      requiredRoles: ["viewer"],
      grantableByRoles: ["admin"],
    };
  },
};

const CaseIdParams = {
  type: "object",
  properties: { caseId: { type: "string" } },
  required: ["caseId"],
} as const;
const CaseResponse = {
  type: "object",
  properties: { id: { type: "string" } },
  required: ["id"],
} as const;
const ExportResponse = {
  type: "object",
  properties: { exported: { type: "boolean" } },
  required: ["exported"],
} as const;
const HealthResponse = {
  type: "object",
  properties: { ok: { type: "boolean" } },
  required: ["ok"],
} as const;

@Controller({
  path: "/cases",
  aspects: [rebacGuardAspect({ resourceParam: "caseId" })],
})
export class CasesController {
  @Get("/:caseId", { permission: "case:read", params: CaseIdParams, responses: { 200: CaseResponse } })
  getCase(@Param("caseId") caseId: string) {
    return { id: caseId };
  }

  @Get("/export/all", {
    permission: "case:read",
    responses: { 200: ExportResponse },
    aspects: [rebacGuardAspect({ permission: "case:export", staticDomainId: "*" })],
  })
  exportAll() {
    return { exported: true };
  }
}

@Controller("/cases-public")
export class CasesHealthController {
  @Get("/health", { auth: "public", responses: { 200: HealthResponse } })
  health() {
    return { ok: true };
  }
}

const casesFabric = defineModuleFabric({
  verify: {
    requireRebacGovernance: true,
  },
  weave: [
    {
      id: "cases-rebac-default",
      target: "route",
      ifEligible: true,
      aspect: {
        name: "rebacGuardAspect",
        from: "@supacloud/app",
        args: [{ domainType: "case", resourceParam: "id" }],
      },
    },
  ],
});

@Module({
  name: "cases",
  controllers: [CasesController, CasesHealthController],
  providers: [{ provide: RESOURCE_AUTHZ_EXPLAIN_PORT, useValue: explainPortImpl }],
  fabric: casesFabric,
})
export class CasesModule {}
`,
    );
    await writeFile(join(dir, "schema.zmodel"), VALID_CASE_ZMODEL, "utf8");
    await writeFile(
      join(dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "bundler",
          strict: true,
          experimentalDecorators: true,
          skipLibCheck: true,
        },
        include: ["src/**/*.ts"],
      }),
      "utf8",
    );

    const result = await compileProject({
      rootDir: src,
      outDir: out,
      zmodel: join(dir, "schema.zmodel"),
      generateClient: false,
      generateOpenApi: false,
    });
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toEqual([]);

    const generatedAppFile = join(out, "application.ts");
    const appCode = await readFile(generatedAppFile, "utf8");
    expect(appCode).toContain("rebacGuardAspect");
    expect(appCode).toContain(".instantiate(resourceAuthzExplainPort)");
    // Monomorphic unrolled fast-path emitted for routes
    expect(appCode).toContain("observe === undefined");
    // Merged args: fabric domainType:"case" + controller resourceParam:"caseId"
    expect(appCode).toContain('"domainType": "case"');
    expect(appCode).toContain('"resourceParam": "caseId"');
    // Route override: permission:"case:export" + staticDomainId:"*"
    expect(appCode).toContain('"permission": "case:export"');
    expect(appCode).toContain('"staticDomainId": "*"');

    // Bundle & verify zero-eval compliance
    const built = await Bun.build({
      entrypoints: [generatedAppFile],
      target: "bun",
      format: "esm",
    });
    expect(built.success).toBe(true);
    const bundledCode = await built.outputs[0]!.text();
    expect(() =>
      verifySelfContainedZeroEvalBundle(bundledCode, {
        label: "metalama-rebac-test",
      }),
    ).not.toThrow();

    // Live runtime execution: allowed (attaches scope.authz) vs denied (AuthzDeniedError 403)
    const mod = (await import(`${pathToFileURL(generatedAppFile).href}?t=${Date.now()}`)) as {
      createCompiledModules: () => Array<{
        name: string;
        createServices: (deps: Record<string, unknown>, imported: Record<string, Record<string, unknown>>) => Record<string, unknown>;
        controllers: Array<{
          routes: Array<{
            method: string;
            path: string;
            handler: string;
            aspectPipeline?: (
              ctx: Record<string, unknown>,
              next: () => Promise<unknown>,
            ) => Promise<unknown>;
            targetMeta?: unknown;
          }>;
        }>;
      }>;
    };
    const casesMod = mod.createCompiledModules().find((m) => m.name === "cases")!;
    const services = casesMod.createServices({}, {});
    const getCaseRoute = casesMod.controllers.flatMap((c) => c.routes).find((r) => r.handler === "getCase")!;
    const exportRoute = casesMod.controllers.flatMap((c) => c.routes).find((r) => r.handler === "exportAll")!;
    const healthRoute = casesMod.controllers.flatMap((c) => c.routes).find((r) => r.handler === "health")!;

    // ifEligible skipped public route
    expect(healthRoute.aspectPipeline).toBeUndefined();

    // Allowed case:read falls back to context.target.permission and sets scope.authz
    const allowedScope: Record<string, unknown> = {};
    const allowedRes = await getCaseRoute.aspectPipeline!(
      {
        kind: "route",
        name: "GET /cases/:caseId",
        input: { params: { caseId: "case-allowed" } },
        services,
        scope: allowedScope,
        target: {
          kind: "route",
          name: "GET /cases/:caseId",
          module: "cases",
          moduleTags: [],
          permission: "case:read",
          idempotency: "none",
          transaction: "none",
          cacheTags: [],
          invalidateTags: [],
        },
      },
      async () => ({ id: "case-allowed" }),
    );
    expect(allowedRes).toEqual({ id: "case-allowed" });
    expect((allowedScope["authz"] as { explanation?: { allowed?: boolean } })?.explanation?.allowed).toBe(true);

    // Denied case throws AuthzDeniedError (status 403)
    await expect(
      getCaseRoute.aspectPipeline!(
        {
          kind: "route",
          name: "GET /cases/:caseId",
          input: { params: { caseId: "case-denied" } },
          services,
          scope: {},
          target: {
            kind: "route",
            name: "GET /cases/:caseId",
            module: "cases",
            moduleTags: [],
            permission: "case:read",
            idempotency: "none",
            transaction: "none",
            cacheTags: [],
            invalidateTags: [],
          },
        },
        async () => ({ id: "case-denied" }),
      ),
    ).rejects.toMatchObject({ status: 403, _tag: "PERMISSION_DENIED" });

    // Collection export with staticDomainId:"*" succeeds without input param
    const exportScope: Record<string, unknown> = {};
    const exportRes = await exportRoute.aspectPipeline!(
      {
        kind: "route",
        name: "GET /cases/export/all",
        input: {},
        services,
        scope: exportScope,
      },
      async () => ({ exported: true }),
    );
    expect(exportRes).toEqual({ exported: true });
    expect((exportScope["authz"] as { explanation?: { domainId?: string } })?.explanation?.domainId).toBe("*");
  });

  test("2. SC4035 rejects rebacGuardAspect on transaction:'required' @Command and auth:'public' routes, while ifEligible skips cleanly", async () => {
    const dir = await makeTempDir("supacloud-metalama-rebac-sc4035-");
    linkWorkspacePackages(dir);
    const src = join(dir, "src");

    await Bun.write(
      join(src, "cases.module.ts"),
      `import {
  Command,
  Controller,
  Get,
  Injectable,
  Module,
  Param,
  RESOURCE_AUTHZ_EXPLAIN_PORT,
  rebacGuardAspect,
} from "@supacloud/app";

@Injectable()
@Command({
  name: "cases.approve",
  permission: "case:export",
  transaction: "required",
  audit: "case.approve",
  idempotency: "required",
  aspects: [rebacGuardAspect({ domainType: "case", permission: "case:export" })],
})
export class ApproveCaseCommand {
  async execute() { return { ok: true }; }
}

@Controller("/cases")
export class CasesController {
  @Get("/public/:caseId", {
    auth: "public",
    aspects: [rebacGuardAspect({ domainType: "case", permission: "case:read", resourceParam: "caseId" })],
  })
  publicCase(@Param("caseId") caseId: string) {
    return { caseId };
  }
}

@Module({
  name: "cases",
  controllers: [CasesController],
  commands: [ApproveCaseCommand],
  providers: [{ provide: RESOURCE_AUTHZ_EXPLAIN_PORT, useValue: { explainAccess: async () => ({}) } }],
})
export class CasesModule {}
`,
    );

    const raw = await analyzeProject(src);
    const woven = await resolveDefaultAspects(raw, undefined, src);
    const sc4035 = woven.diagnostics.filter((d) => d.errorCode === "SC4035");
    expect(sc4035.length).toBe(2);
    expect(sc4035.some((d) => d.message.includes("forbidInsideTransaction"))).toBe(true);
    expect(sc4035.some((d) => d.message.includes("requireAuth"))).toBe(true);
  });

  test("3. SC4040, SC4041, SC4042, and SC4043 validate contracts, resource params, ZModel catalog, and RBAC∩ReBAC invariants", async () => {
    const dir = await makeTempDir("supacloud-metalama-rebac-diags-");
    linkWorkspacePackages(dir);
    const src = join(dir, "src");
    const out = join(dir, "generated");

    await Bun.write(
      join(src, "cases.module.ts"),
      `import {
  Controller,
  Get,
  Module,
  Param,
  RESOURCE_AUTHZ_EXPLAIN_PORT,
  rebacGuardAspect,
} from "@supacloud/app";

const NumericParamsSchema = {
  type: "object",
  properties: {
    caseId: { type: "integer" },
  },
  required: ["caseId"],
} as const;

@Controller("/cases")
export class CasesController {
  @Get("/missing/:caseId", {
    aspects: [rebacGuardAspect({ resourceParam: "caseId" })],
  })
  missingContract(@Param("caseId") caseId: string) {
    return { caseId };
  }

  @Get("/wrong-param/:caseId", {
    permission: "case:read",
    aspects: [rebacGuardAspect({ domainType: "case" })],
  })
  wrongParam(@Param("caseId") caseId: string) {
    return { caseId };
  }

  @Get("/numeric/:caseId", {
    permission: "case:read",
    params: NumericParamsSchema,
    aspects: [rebacGuardAspect({ domainType: "case", resourceParam: "caseId" })],
  })
  numericParam(@Param("caseId") caseId: number) {
    return { caseId };
  }

  @Get("/unknown-perm/:caseId", {
    permission: "case:nonexistent",
    aspects: [rebacGuardAspect({ domainType: "case", resourceParam: "caseId" })],
  })
  unknownPerm(@Param("caseId") caseId: string) {
    return { caseId };
  }

  @Get("/unknown-domain/:caseId", {
    permission: "case:read",
    aspects: [rebacGuardAspect({ domainType: "ghost_domain", resourceParam: "caseId" })],
  })
  unknownDomain(@Param("caseId") caseId: string) {
    return { caseId };
  }
}

@Module({
  name: "cases",
  controllers: [CasesController],
  providers: [{ provide: RESOURCE_AUTHZ_EXPLAIN_PORT, useValue: { explainAccess: async () => ({}) } }],
})
export class CasesModule {}
`,
    );
    await writeFile(join(dir, "schema.zmodel"), UNREACHABLE_CASE_ZMODEL, "utf8");

    const raw = await analyzeProject(src);
    const woven = await resolveDefaultAspects(raw, undefined, src);
    const graphDiags = validateGraph(woven.graph);
    const deepDiags = await runDeepGovernanceChecks({
      graph: woven.graph,
      options: {
        rootDir: src,
        outDir: out,
        zmodel: join(dir, "schema.zmodel"),
      },
    });
    const allDiags = [...graphDiags, ...deepDiags];

    const sc4040 = allDiags.filter((d) => d.errorCode === "SC4040");
    expect(sc4040.some((d) => d.message.includes("domainType"))).toBe(true);
    expect(sc4040.some((d) => d.message.includes("permission"))).toBe(true);

    const sc4041 = allDiags.filter((d) => d.errorCode === "SC4041");
    expect(sc4041.some((d) => d.message.includes('resourceParam "id"'))).toBe(true);
    expect(sc4041.some((d) => d.message.includes('"integer"'))).toBe(true);

    const sc4042 = allDiags.filter((d) => d.errorCode === "SC4042");
    expect(sc4042.some((d) => d.message.includes("case:nonexistent"))).toBe(true);
    expect(sc4042.some((d) => d.message.includes("ghost_domain"))).toBe(true);

    const sc4043 = allDiags.filter((d) => d.errorCode === "SC4043");
    expect(sc4043.length).toBeGreaterThanOrEqual(1);
    expect(sc4043.some((d) => d.message.includes("case:delete"))).toBe(true);
  });

  test("4. fabric.verify.requireRebacGovernance lowers to SC4202/SC4241 (exempting public & command-bound routes) and SC4230 ratchets downgrades", async () => {
    const dir = await makeTempDir("supacloud-metalama-rebac-fabric-");
    linkWorkspacePackages(dir);
    const src = join(dir, "src");
    const out = join(dir, "generated");

    await Bun.write(
      join(src, "cases.module.ts"),
      `import {
  Command,
  Controller,
  Get,
  Injectable,
  Module,
  Param,
  Post,
  defineModuleFabric,
} from "@supacloud/app";

@Injectable()
@Command({
  name: "cases.missingPerm",
  transaction: "required",
  audit: "case.write",
  idempotency: "required",
})
export class MissingPermCommand {
  async execute() { return { ok: true }; }
}

@Injectable()
@Command({
  name: "cases.create",
  permission: "case:export",
  transaction: "required",
  audit: "case.create",
  idempotency: "required",
})
export class CreateCaseCommand {
  async execute() { return { ok: true }; }
}

@Controller("/cases")
export class CasesController {
  @Get("/public")
  pub() { return { ok: true }; }

  @Post("/create", { command: CreateCaseCommand })
  create() { return { ok: true }; }

  @Get("/protected/:caseId", { permission: "case:read" })
  protectedRead(@Param("caseId") caseId: string) {
    return { caseId };
  }
}

const casesFabric = defineModuleFabric({
  verify: {
    requireRebacGovernance: true,
  },
});

@Module({
  name: "cases",
  controllers: [CasesController],
  commands: [MissingPermCommand, CreateCaseCommand],
  fabric: casesFabric,
})
export class CasesModule {}
`,
    );

    const raw = await analyzeProject(src);
    const woven = await resolveDefaultAspects(raw, undefined, src);
    const deepDiags = await runDeepGovernanceChecks({
      graph: woven.graph,
      options: { rootDir: src, outDir: out },
    });

    expect(deepDiags.some((d) => d.errorCode === "SC4202" && d.message.includes("cases.missingPerm"))).toBe(true);
    const sc4241 = deepDiags.filter((d) => d.errorCode === "SC4241");
    expect(sc4241.length).toBe(1);
    expect(sc4241[0]!.message).toContain("/protected/:caseId");

    // Config-level lowering check
    const lowered = lowerFabricsConfig([
      { id: "rebac-gov", verify: { requireRebacGovernance: { routeMethods: ["GET", "POST"] } } },
    ]);
    expect(lowered.architectureRules.some((r) => r.id === "fabric:rebac-gov:rebac-commands")).toBe(true);
    expect(
      lowered.architectureRules.some(
        (r) =>
          r.id === "fabric:rebac-gov:rebac-routes"
          && r.kind === "require-operation-aspects"
          && r.skipPublicRoutes === true
          && r.exemptCommandBoundRoutes === true,
      ),
    ).toBe(true);

    // SC4230 ratchet: config AST downgrade
    const configRatchet = checkGovernanceRatchet({
      baseConfigSource: `export default { fabrics: [{ id: "rebac-gov", verify: { requireRebacGovernance: true } }] };`,
      currentConfigSource: `export default { fabrics: [{ id: "rebac-gov", verify: { requireRebacGovernance: { requireCommandPermission: false } } }] };`,
    });
    expect(configRatchet.diagnostics.some((d) => d.errorCode === "SC4230" && d.message.includes("requireCommandPermission"))).toBe(true);

    // SC4230 ratchet: colocated module.fabric.verify removal
    const strippedGraph = structuredClone(woven.graph);
    const { requireRebacGovernance: _removed, ...restVerify } = strippedGraph.modules[0]!.fabric!.verify!;
    strippedGraph.modules[0]!.fabric = { ...strippedGraph.modules[0]!.fabric!, verify: restVerify };
    const modRatchet = checkGovernanceRatchet({
      baseGraph: woven.graph,
      currentGraph: strippedGraph,
    });
    expect(modRatchet.diagnostics.some((d) => d.errorCode === "SC4230" && d.message.includes("requireRebacGovernance"))).toBe(true);
  });

  test("5. LSP live diagnostics & hover, inspectApplicationAspects, renderAspectDiffPreview, and divorce equivalence", async () => {
    const dir = await makeTempDir("supacloud-metalama-rebac-tooling-");
    linkWorkspacePackages(dir);
    const src = join(dir, "src");

    const moduleFile = join(src, "cases.module.ts");
    const moduleSource = `import {
  Controller,
  Get,
  Module,
  Param,
  RESOURCE_AUTHZ_EXPLAIN_PORT,
  defineModuleFabric,
  rebacGuardAspect,
} from "@supacloud/app";

@Controller({
  path: "/cases",
  aspects: [rebacGuardAspect({ resourceParam: "caseId" })],
})
export class CasesController {
  @Get("/:caseId", { permission: "case:read" })
  getCase(@Param("caseId") caseId: string) {
    return { id: caseId };
  }
}

const casesFabric = defineModuleFabric({
  weave: [
    {
      id: "cases-rebac-default",
      target: "route",
      aspect: {
        name: "rebacGuardAspect",
        from: "@supacloud/app",
        args: [{ domainType: "case", resourceParam: "id" }],
      },
    },
  ],
});

@Module({
  name: "cases",
  controllers: [CasesController],
  providers: [{ provide: RESOURCE_AUTHZ_EXPLAIN_PORT, useValue: { explainAccess: async () => ({}) } }],
  fabric: casesFabric,
})
export class CasesModule {}
`;
    await Bun.write(moduleFile, moduleSource);
    await writeFile(join(dir, "schema.zmodel"), VALID_CASE_ZMODEL, "utf8");
    await writeFile(
      join(dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "bundler",
          strict: true,
          experimentalDecorators: true,
          skipLibCheck: true,
        },
        include: ["src/**/*.ts"],
      }),
      "utf8",
    );
    await writeFile(join(dir, "supacloud.config.ts"), `export default { root: "src", outDir: "generated", zmodel: "schema.zmodel" };\n`, "utf8");

    const rawBefore = await analyzeProject(src);
    const wovenBefore = await resolveDefaultAspects(rawBefore, undefined, src);
    expect(wovenBefore.diagnostics.filter((d) => d.severity === "error")).toEqual([]);

    // inspectApplicationAspects surfaces rebac metadata
    const report = inspectApplicationAspects(wovenBefore.graph);
    const getCaseOp = report.operations.find((o) => o.operation === "GET /cases/:caseId");
    expect(getCaseOp?.rebac).toEqual({
      domainType: "case",
      permission: "case:read",
      resourceParam: "caseId",
      enforcement: "authz-aspect",
    });
    expect(formatAspectInspectionText(report)).toContain("rebac: domain=case permission=case:read param=caseId via=authz-aspect");

    // renderAspectDiffPreview emits // rebac: header
    const diff = renderAspectDiffPreview(wovenBefore.graph);
    const diffEntry = diff.entries.find((e) => e.operation === "GET /cases/:caseId");
    expect(diffEntry?.after).toContain("// rebac: domain=case permission=case:read param=caseId via=authz-aspect");

    // LSP live hover + .zmodel SC4043 diagnostics
    const notifications: Array<{ method: string; params?: unknown }> = [];
    const lsp = new SupaCloudLanguageServer({
      rootDir: src,
      onNotification: (n) => { notifications.push(n); },
    });
    const handlerLine = moduleSource.split("\n").findIndex((l) => l.includes("getCase("));
    const handlerChar = moduleSource.split("\n")[handlerLine]!.indexOf("getCase") + 2;
    const hover = (await lsp.handleMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "textDocument/hover",
      params: {
        textDocument: { uri: pathToFileURL(moduleFile).href },
        position: { line: handlerLine, character: handlerChar },
      },
    })) as { result?: { contents?: { value?: string } } | null };
    expect(hover.result?.contents?.value).toContain("ReBAC:");
    expect(hover.result?.contents?.value).toContain("case:read");
    expect(hover.result?.contents?.value).toContain("caseId");

    // .zmodel live SC4043 diagnostic
    const badZmodelUri = pathToFileURL(join(dir, "bad.zmodel")).href;
    await lsp.handleMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "textDocument/didOpen",
      params: {
        textDocument: { uri: badZmodelUri, languageId: "zmodel", version: 1, text: UNREACHABLE_CASE_ZMODEL },
      },
    });
    const zmodelDiagEvent = notifications.find(
      (n) => n.method === "textDocument/publishDiagnostics" && (n.params as { uri?: string }).uri === badZmodelUri,
    );
    const zmodelDiags = (zmodelDiagEvent?.params as { diagnostics?: Array<{ code?: string; message?: string }> } | undefined)?.diagnostics ?? [];
    expect(zmodelDiags.some((d) => d.code === "SC4043" && (d.message ?? "").includes("case:delete"))).toBe(true);
    await lsp.dispose();

    // divorce materialization & equivalence
    const mat = await materializeProjectAspects({
      rootDir: src,
      projectDir: dir,
      stripConfigPolicies: true,
      dryRun: false,
    });
    expect(mat.operationsMaterialized).toBeGreaterThanOrEqual(1);
    const rawAfter = await analyzeProject(src);
    const wovenAfter = await resolveDefaultAspects(rawAfter, undefined, src);
    expect(wovenAfter.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(verifyAspectDivorceEquivalence(wovenBefore.graph, wovenAfter.graph)).toEqual({
      equivalent: true,
      mismatches: [],
    });
  });
});
