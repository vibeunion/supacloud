import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { archPredicates } from "./architecture-reference-predicates";
import {
  runAspectTestDirectory,
  runDeclarativeAspectTest,
} from "./aspect-snapshot-harness";
import { compileProject } from "./compile";
import { applyDiagnosticFix } from "./fixes";
import { SupaCloudLanguageServer } from "./lsp";
import type { AspectExplorerTreeReport } from "./lsp-aspect-explorer";
import { clearRustAstEngineCache, disposeRustAstWorker } from "./rust-ast-engine";
import {
  compileStructuredTelemetryModule,
  type StructuredLogManifest,
  type StructuredTelemetryRecord,
} from "./structured-telemetry-aot";
import { scanProductionSource } from "./type-safety";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  delete process.env["SUPACLOUD_DISABLE_RUST_AST"];
  clearRustAstEngineCache();
  disposeRustAstWorker();
});

afterAll(async () => {
  for (const dir of tempDirs) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function scaffoldProject(prefix: string): Promise<{ dir: string; srcDir: string; outDir: string }> {
  const dir = await makeTempDir(prefix);
  const srcDir = join(dir, "src");
  const outDir = join(dir, "generated");
  const appPkgDir = resolve(import.meta.dir, "../../app");
  await mkdir(join(dir, "node_modules", "@supacloud"), { recursive: true });
  await symlink(appPkgDir, join(dir, "node_modules", "@supacloud", "app"));
  await mkdir(srcDir, { recursive: true });
  await writeFile(
    join(dir, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "ESNext",
        lib: ["ESNext", "DOM"],
        module: "ESNext",
        moduleResolution: "bundler",
        strict: true,
        experimentalDecorators: true,
        skipLibCheck: true,
      },
      include: ["src/**/*.ts", "generated/**/*.ts"],
    }),
  );
  return { dir, srcDir, outDir };
}

describe("Metalama Ecosystem & Roslyn NetAnalyzers Wave 4 — Final Non-Invasive Convergence", () => {
  test("Feature 1 (Metalama 2024.2/2025.1 ReferencePredicate & ReferenceKinds): boolean algebra (and/or/not), type-vs-value ReferenceKinds, and intra-module @Internal allowBoundaries / allowReferenceKinds", async () => {
    const { srcDir, outDir } = await scaffoldProject("sc-wave4-arch-pred-");
    await mkdir(join(srcDir, "vault"), { recursive: true });
    await mkdir(join(srcDir, "finance"), { recursive: true });

    await writeFile(
      join(srcDir, "vault", "vault.types.ts"),
      `export interface VaultReceipt { readonly receiptId: string; }\nexport const VAULT_RUNTIME_CONST = "v1";\n`,
    );

    await writeFile(
      join(srcDir, "vault", "vault.module.ts"),
      `
import { Command, Controller, Get, Injectable, Internal, Module } from "@supacloud/app";

@Internal({
  reason: "Settlement kernel may only be DI-injected into Command or Job boundaries, never Controllers or direct new",
  allowModules: ["finance"],
  allowBoundaries: ["command", "job"],
  allowReferenceKinds: ["di-inject"],
})
@Injectable()
export class SettlementKernel {
  settle(): string {
    return "ok";
  }
}

@Injectable()
@Command({
  name: "vault.reconcile",
  permission: "vault:reconcile",
  transaction: "none",
  idempotency: "required",
})
export class ReconcileVaultCommand {
  constructor(private readonly kernel: SettlementKernel) {}
  async execute() {
    return { status: this.kernel.settle() };
  }
}

@Controller({ path: "/vault" })
export class VaultController {
  // Intra-module controller injecting a command/job-only @Internal provider -> SC4257!
  constructor(private readonly kernel: SettlementKernel) {}

  @Get("/bypass", { auth: "public" })
  bypass() {
    // Direct new instantiation bypassing governed DI -> SC4257!
    const rogue = new SettlementKernel();
    return { a: this.kernel.settle(), b: rogue.settle() };
  }
}

@Module({
  name: "vault",
  tags: ["domain:vault"],
  controllers: [VaultController],
  providers: [SettlementKernel, ReconcileVaultCommand],
  exports: [SettlementKernel],
})
export class VaultModule {}
`,
    );

    await writeFile(
      join(srcDir, "finance", "finance.dto.ts"),
      `import type { VaultReceipt } from "../vault/vault.types";\nexport type FinanceReceipt = VaultReceipt;\n`,
    );

    await writeFile(
      join(srcDir, "finance", "finance.module.ts"),
      `
import { Command, Controller, Get, Injectable, Module } from "@supacloud/app";
import { SettlementKernel, VaultModule } from "../vault/vault.module";
import { VAULT_RUNTIME_CONST } from "../vault/vault.types";

@Injectable()
@Command({
  name: "finance.settle",
  permission: "finance:settle",
  transaction: "none",
  idempotency: "required",
})
export class FinanceSettleCommand {
  constructor(private readonly kernel: SettlementKernel) {}
  async execute() {
    return { status: this.kernel.settle() };
  }
}

@Controller({ path: "/finance" })
export class FinanceController {
  constructor(private readonly kernel: SettlementKernel) {}

  @Get("/info", { auth: "public" })
  info() {
    return { v: VAULT_RUNTIME_CONST, s: this.kernel.settle() };
  }
}

@Module({
  name: "finance",
  tags: ["domain:finance"],
  imports: [VaultModule],
  controllers: [FinanceController],
  providers: [FinanceSettleCommand],
})
export class FinanceModule {}
`,
    );

    const compiled = await compileProject({
      rootDir: srcDir,
      outDir,
      requireRouteContracts: false,
      detectOrphanModules: false,
      commandCapabilities: {
        requirePersistentAdapters: false,
        permission: true,
        audit: true,
        idempotency: true,
        transaction: true,
      },
      architectureRules: [
        {
          id: "vault-types-type-import-only",
          kind: "can-only-be-used-from",
          targetImportPattern: "vault\\.types",
          allowedReferenceKinds: ["type-import"],
        },
        {
          id: "kernel-finance-non-controller",
          kind: "can-only-be-used-from",
          targetTokens: ["SettlementKernel"],
          allowIntraModule: false,
          whereCaller: archPredicates.and(
            archPredicates.or(
              archPredicates.fromModules("vault"),
              archPredicates.fromTags("domain:finance"),
            ),
            archPredicates.not(archPredicates.fromBoundaries("controller")),
            archPredicates.withReferenceKinds("di-inject"),
          ),
        },
        {
          id: "forbid-direct-new-kernel",
          kind: "cannot-be-used-from",
          targetTokens: ["SettlementKernel"],
          checkIntraModule: true,
          referenceKinds: ["new-instantiation"],
        },
      ],
    });

    // 1. SC4257: VaultController & FinanceController injecting command/job-only SettlementKernel + direct `new SettlementKernel()`
    const sc4257 = compiled.diagnostics.filter((d) => d.errorCode === "SC4257");
    expect(sc4257.some((d) => d.message.includes('Controller "VaultController" (controller) in module "vault"'))).toBe(true);
    expect(sc4257.some((d) => d.message.includes('Controller "FinanceController" (controller) in module "finance"'))).toBe(true);
    expect(sc4257.some((d) => d.message.includes('directly instantiates "new SettlementKernel(...)"'))).toBe(true);
    // Authorized Commands (`ReconcileVaultCommand`, `FinanceSettleCommand`) have ZERO SC4257 violations!
    expect(sc4257.some((d) => d.message.includes("ReconcileVaultCommand"))).toBe(false);
    expect(sc4257.some((d) => d.message.includes("FinanceSettleCommand"))).toBe(false);

    // 2. SC4240: `import type` in finance.dto.ts is permitted, while `import { VAULT_RUNTIME_CONST }` value-import in finance.module.ts is blocked!
    const sc4240 = compiled.diagnostics.filter((d) => d.errorCode === "SC4240");
    expect(sc4240.some((d) => d.file?.includes("finance.dto.ts"))).toBe(false);
    expect(sc4240.some((d) => d.message.includes("value-import") && d.message.includes("vault.types"))).toBe(true);
    // Boolean algebra `and(or(...), not(fromBoundaries("controller")), withReferenceKinds("di-inject"))` caught Controllers & new-instantiation, spared Commands!
    expect(sc4240.some((d) => d.message.includes("FinanceController") && d.message.includes("SettlementKernel"))).toBe(true);
    expect(sc4240.some((d) => d.message.includes("FinanceSettleCommand"))).toBe(false);

    // 3. SC4251: `cannot-be-used-from` with `referenceKinds: ["new-instantiation"]` caught `new SettlementKernel()`
    const sc4251 = compiled.diagnostics.filter((d) => d.errorCode === "SC4251");
    expect(sc4251).toHaveLength(1);
    expect(sc4251[0]?.message).toContain('referenceKind: "new-instantiation"');
  });

  test("Feature 2a (.NET Compliance.Redaction SC6022): cross-checks structured logger payloads against ZModel @pii/@password & JSDoc @secret, with redact_log_pii_field QuickFix", async () => {
    const { dir, srcDir } = await scaffoldProject("sc-wave4-log-pii-");
    await writeFile(
      join(dir, "schema.zmodel"),
      `
model CustomerAccount {
  id String @id @default(uuid())
  customerEmail String @pii
  /// @pii.mask("phone")
  contactMobile String
  passwordHash String @password
}
`,
    );

    const svcFile = join(srcDir, "customer-audit.service.ts");
    await writeFile(
      svcFile,
      `
import { Injectable } from "@supacloud/app";

export interface AuditLogger {
  info(msg: string, meta?: Record<string, unknown>): void;
  warn(msg: string, meta?: Record<string, unknown>): void;
}

export interface CustomerAccount {
  readonly id: string;
  readonly customerEmail: string;
  readonly contactMobile: string;
  readonly passwordHash: string;
}

function maskEmail(v: string): string {
  return v.replace(/^[^@]+/, "***");
}

@Injectable()
export class CustomerAuditService {
  constructor(private readonly logger: AuditLogger) {}

  logAccess(account: CustomerAccount, apiSecret: string): void {
    // Clean calls: non-sensitive id + redacted email
    this.logger.info("Customer accessed", { id: account.id, customerEmail: maskEmail(account.customerEmail) });

    // Violation 1 & 2: ZModel @pii field + intrinsic credential shorthand -> both offer redact_log_pii_field QuickFix
    this.logger.info("Sensitive fields leaked", {
      contactMobile: account.contactMobile,
      apiSecret,
    });

    // Violation 3: Logging whole record containing @pii / @password fields
    this.logger.warn("Full customer dump", { account });
  }
}
`,
    );

    const diags = await scanProductionSource({ rootDir: dir, include: ["src/**/*.ts"], strict: true });
    const sc6022 = diags.filter((d) => d.errorCode === "SC6022");
    expect(sc6022).toHaveLength(3);
    expect(sc6022.some((d) => d.message.includes('"contactMobile"'))).toBe(true);
    expect(sc6022.some((d) => d.message.includes('"apiSecret"'))).toBe(true);
    expect(sc6022.some((d) => d.message.includes('record "account"') || d.message.includes('object "account"'))).toBe(true);

    // Apply redact_log_pii_field QuickFixes bottom-up on the two scalar properties
    const fixable = sc6022
      .filter((d) => d.fix?.type === "redact_log_pii_field")
      .sort((a, b) => (b.line ?? 0) - (a.line ?? 0));
    expect(fixable).toHaveLength(2);
    for (const item of fixable) {
      const applied = await applyDiagnosticFix(item.fix!, { rootDir: dir, dryRun: false });
      expect(applied.changed).toBe(true);
    }

    const updatedText = await readFile(svcFile, "utf8");
    expect(updatedText).toContain('contactMobile: "[REDACTED]"');
    expect(updatedText).toContain('apiSecret: "[REDACTED]"');

    const postFixDiags = await scanProductionSource({ rootDir: dir, include: ["src/**/*.ts"], strict: true });
    const remainingSc6022 = postFixDiags.filter((d) => d.errorCode === "SC6022");
    expect(remainingSc6022).toHaveLength(1);
    expect(remainingSc6022[0]?.message).toContain('"account"');
  });

  test("Feature 2b (.logdef [LogProperties] Rust + JS Parity): statically flattens nested DTOs, masks @pii leaves, omits @deny fields, and enforces 4263 LOGGEN035", async () => {
    const manifest: StructuredLogManifest = {
      namespace: "checkout",
      events: [
        {
          name: "orderSettled",
          eventId: 4101,
          level: "info",
          message: "Order {orderId:uuid} settled",
          logProperties: {
            customer: {
              transitive: true,
              fields: {
                id: "uuid",
                email: "email",
                passwordHash: { type: "string", deny: true },
                contact: {
                  fields: {
                    phone: "phone",
                    ssn: { type: "string", pii: "secret" },
                  },
                },
              },
            },
          },
        },
      ],
    };

    delete process.env["SUPACLOUD_DISABLE_RUST_AST"];
    const rustCompiled = compileStructuredTelemetryModule(manifest);
    expect(rustCompiled.diagnostics).toEqual([]);

    process.env["SUPACLOUD_DISABLE_RUST_AST"] = "1";
    const jsCompiled = compileStructuredTelemetryModule(manifest);
    expect(jsCompiled.diagnostics).toEqual([]);

    // Virtual TypeScript exposes typed `customer` input accepting optional `passwordHash?: unknown`
    expect(rustCompiled.virtualTypeScript).toContain("readonly customer:");
    expect(rustCompiled.virtualTypeScript).toContain("readonly passwordHash?: unknown");
    expect(jsCompiled.virtualTypeScript).toContain("readonly passwordHash?: unknown");

    // Execute both Rust-emitted and JS-emitted modules dynamically via data: URL (zero eval) and verify identical flattened/masked output!
    for (const artifact of [rustCompiled, jsCompiled]) {
      const modUrl = `data:text/javascript;base64,${Buffer.from(artifact.runtimeJavaScript, "utf8").toString("base64")}`;
      const mod = (await import(modUrl)) as {
        logOrderSettled: (
          sink: { emit: (r: StructuredTelemetryRecord<Record<string, unknown>>) => void },
          fields: unknown,
        ) => void;
      };
      const records: Array<StructuredTelemetryRecord<Record<string, unknown>>> = [];
      mod.logOrderSettled(
        { emit: (r) => records.push(r) },
        {
          orderId: "ord_77",
          customer: {
            id: "cust_1",
            email: "alice@supacloud.dev",
            passwordHash: "argon2id$topsecret",
            contact: {
              phone: "13812345699",
              ssn: "123-45-6789",
            },
          },
        },
      );
      expect(records).toHaveLength(1);
      expect(records[0]?.message).toBe("Order ord_77 settled");
      expect(records[0]?.fields).toEqual({
        orderId: "ord_77",
        "customer.contact.phone": "138****99",
        "customer.contact.ssn": "[REDACTED]",
        "customer.email": "a***@supacloud.dev",
        "customer.id": "cust_1",
      });
      expect(Object.hasOwn(records[0]!.fields, "customer.passwordHash")).toBe(false);
    }

    // LOGGEN035 (`4263`): interpolating a `[LogProperties]` complex object directly in `message` is rejected in both Rust and JS!
    const invalidLogdef: StructuredLogManifest = {
      namespace: "checkout",
      events: [
        {
          name: "badComplexTemplate",
          eventId: 4102,
          message: "Order settled for {customer}",
          logProperties: {
            customer: { fields: { id: "uuid" } },
          },
        },
      ],
    };
    delete process.env["SUPACLOUD_DISABLE_RUST_AST"];
    const rustBad = compileStructuredTelemetryModule(invalidLogdef);
    process.env["SUPACLOUD_DISABLE_RUST_AST"] = "1";
    const jsBad = compileStructuredTelemetryModule(invalidLogdef);
    expect(rustBad.diagnostics.map((d) => d.code)).toEqual([4263]);
    expect(jsBad.diagnostics.map((d) => d.code)).toEqual([4263]);
    expect(rustBad.diagnostics[0]?.messageText).toContain("LOGGEN035");
  });

  test("Feature 3 (Metalama.Testing.AspectTesting 2026.1/2027.0): declarative .aspect-test.ts directory runner verifies inline // @expect-diagnostic, .snap, and .fixed.ts QuickFix output", async () => {
    const suiteDir = await makeTempDir("sc-wave4-aspect-suite-");
    const fixtureFile = join(suiteDir, "token-security.aspect-test.ts");
    await writeFile(
      fixtureFile,
      [
        '// @supacloud-test-target: tokens',
        'import { Controller, Get, Module } from "@supacloud/app";',
        "",
        '@Controller({ path: "/tokens" })',
        "export class TokensController {",
        '  @Get("/nonce", { auth: "public" })',
        "  issueNonce() {",
        '    // @expect-diagnostic SC6024: "Math.random()"',
        "    const nonce = Math.random().toString(36).slice(2, 10);",
        "    return { nonce };",
        "  }",
        "}",
        "",
        '@Module({ name: "tokens", controllers: [TokensController] })',
        "export class TokensModule {}",
        "",
      ].join("\n"),
      "utf8",
    );

    // 1. First run with updateSnapshots: true writes .aspect-test.snap and .aspect-test.fixed.ts
    const updatedReport = await runAspectTestDirectory({
      dir: suiteDir,
      updateSnapshots: true,
    });
    expect(updatedReport.total).toBe(1);
    expect(updatedReport.passed).toBe(1);
    expect(updatedReport.failed).toBe(0);

    const firstRes = updatedReport.results[0]!;
    expect(firstRes.matchedExpectations).toHaveLength(1);
    expect(firstRes.appliedFixCount).toBe(1);
    expect(firstRes.snapshotUpdated).toBe(true);
    expect(firstRes.fixedUpdated).toBe(true);

    const fixedDisk = await readFile(join(suiteDir, "token-security.aspect-test.fixed.ts"), "utf8");
    expect(fixedDisk).toContain("const nonce = crypto.randomUUID();");
    expect(fixedDisk).not.toContain("Math.random()");

    // 2. Second run with updateSnapshots: false verifies exact golden parity
    const verifyReport = await runAspectTestDirectory({
      dir: suiteDir,
      updateSnapshots: false,
    });
    expect(verifyReport.passed).toBe(1);
    expect(verifyReport.results[0]?.snapshotMatches).toBe(true);
    expect(verifyReport.results[0]?.fixedMatches).toBe(true);

    // 3. Tampering with .aspect-test.fixed.ts causes golden verification failure
    await writeFile(join(suiteDir, "token-security.aspect-test.fixed.ts"), "// drifted\n", "utf8");
    const driftedRes = await runDeclarativeAspectTest({
      fixturePath: fixtureFile,
      updateSnapshots: false,
    });
    expect(driftedRes.passed).toBe(false);
    expect(driftedRes.fixedMatches).toBe(false);
  });

  test("Feature 4 (LSP Aspect Explorer & .mlsym Inbound Navigation): inbound CodeLens, implicit fabric woven references, and supacloud.aspectExplorer tree command", async () => {
    const { srcDir } = await scaffoldProject("sc-wave4-lsp-explorer-");
    const aspectsPath = join(srcDir, "aspects.ts");
    const ordersPath = join(srcDir, "orders.module.ts");

    const aspectsText = [
      'import { defineStaticAspect } from "@supacloud/app";',
      "",
      "export const tenantAuditAspect = defineStaticAspect({",
      '  name: "tenantAuditAspect",',
      '  role: "telemetry",',
      '  effectKind: "observer",',
      "  apply: async (_ctx, next) => await next(),",
      "});",
      "",
    ].join("\n");

    const ordersText = [
      'import { Command, Controller, defineModuleFabric, Get, Injectable, Module } from "@supacloud/app";',
      "",
      "@Injectable()",
      "@Command({",
      '  name: "orders.place",',
      '  permission: "orders:place",',
      '  transaction: "none",',
      '  idempotency: "required",',
      "})",
      "export class PlaceOrderCommand {",
      "  async execute() {",
      "    return { ok: true };",
      "  }",
      "}",
      "",
      '@Controller({ path: "/orders" })',
      "export class OrdersController {",
      '  @Get("/list", { auth: "public" })',
      "  listOrders() {",
      "    return { items: [] };",
      "  }",
      "}",
      "",
      "@Module({",
      '  name: "orders",',
      '  tags: ["domain:commerce"],',
      "  controllers: [OrdersController],",
      "  providers: [PlaceOrderCommand],",
      "  fabric: defineModuleFabric({",
      "    weave: [",
      '      { target: "route", aspect: { name: "tenantAuditAspect", from: "./aspects" } },',
      '      { target: "command", aspect: { name: "tenantAuditAspect", from: "./aspects" } },',
      "    ],",
      "  }),",
      "})",
      "export class OrdersModule {}",
      "",
    ].join("\n");

    await writeFile(aspectsPath, aspectsText, "utf8");
    await writeFile(ordersPath, ordersText, "utf8");

    const server = new SupaCloudLanguageServer({ rootDir: srcDir });
    try {
      const initRes = await server.handleMessage({
        id: 1,
        method: "initialize",
        params: { rootUri: pathToFileURL(srcDir).toString() },
      });
      const commands = (
        (initRes?.result as { capabilities: { executeCommandProvider: { commands: string[] } } }).capabilities
          .executeCommandProvider.commands
      );
      expect(commands).toContain("supacloud.aspectExplorer");

      const aspectsUri = pathToFileURL(aspectsPath).toString();
      const ordersUri = pathToFileURL(ordersPath).toString();
      await server.handleMessage({
        method: "textDocument/didOpen",
        params: { textDocument: { uri: aspectsUri, text: aspectsText } },
      });

      // 1. Inbound CodeLens on `export const tenantAuditAspect = defineStaticAspect(...)`
      const lensRes = await server.handleMessage({
        id: 2,
        method: "textDocument/codeLens",
        params: { textDocument: { uri: aspectsUri } },
      });
      const lenses = (lensRes?.result ?? []) as Array<{
        range: { start: { line: number } };
        command: { title: string; command: string; arguments: unknown[] };
      }>;
      const explorerLens = lenses.find((l) => l.command.command === "supacloud.aspectExplorer");
      expect(explorerLens).toBeDefined();
      expect(explorerLens?.range.start.line).toBe(2);
      expect(explorerLens?.command.title).toBe("Aspect Explorer: Woven on 2 target(s) (1 module(s))");

      // 2. textDocument/references on `tenantAuditAspect` includes implicitly woven route handler `listOrders` & `PlaceOrderCommand`
      const refsRes = await server.handleMessage({
        id: 3,
        method: "textDocument/references",
        params: {
          textDocument: { uri: aspectsUri },
          position: { line: 2, character: 16 },
        },
      });
      const refs = (refsRes?.result ?? []) as Array<{
        uri: string;
        range: { start: { line: number; character: number } };
      }>;
      const orderRefs = refs.filter((r) => r.uri === ordersUri);
      const orderLines = orderRefs.map((r) => r.range.start.line);
      // PlaceOrderCommand class/decorator line (9 or 3) AND listOrders method line (18) are jumped to even though tenantAuditAspect is never written on those classes!
      expect(orderLines).toContain(18);
      expect(orderLines.some((l) => l === 3 || l === 9)).toBe(true);

      // 3. workspace/executeCommand `supacloud.aspectExplorer` returns hierarchical Aspect -> Module -> Target tree
      const treeRes = await server.handleMessage({
        id: 4,
        method: "workspace/executeCommand",
        params: {
          command: "supacloud.aspectExplorer",
          arguments: [{ aspect: "tenantAuditAspect", uri: aspectsUri }],
        },
      });
      const tree = treeRes?.result as AspectExplorerTreeReport;
      expect(tree.schema).toBe("supacloud.lsp.aspect-explorer.v1");
      expect(tree.totalAspects).toBe(1);
      expect(tree.totalWovenBindings).toBe(2);
      expect(tree.aspects[0]?.aspect).toBe("tenantAuditAspect");
      expect(tree.aspects[0]?.totalModules).toBe(1);
      expect(tree.aspects[0]?.modules[0]?.module).toBe("orders");
      expect(tree.aspects[0]?.modules[0]?.targets.map((t) => t.kind).sort()).toEqual(["command", "route"]);
      expect(tree.aspects[0]?.modules[0]?.targets.every((t) => t.declaredBy === "moduleFabric")).toBe(true);
    } finally {
      await server.dispose();
    }
  });

  test("Feature 5 (Roslyn CA2200/CA1031 SC6023 & CA5394 SC6024): detects causeless error re-wrapping, empty catch, and Math.random() in governed scopes with deterministic QuickFixes", async () => {
    const { dir, srcDir } = await scaffoldProject("sc-wave4-roslyn-reliability-");
    const targetFile = join(srcDir, "payment-gateway.service.ts");
    await writeFile(
      targetFile,
      `
import { Controller, defineStaticAspect, Get, Injectable } from "@supacloud/app";

// Ungoverned top-level helper outside @Controller/@Command/@Job/@Injectable/Aspect is NOT flagged
export function localDevMockSeed(): number {
  return Math.random();
}

export class GatewayDomainError extends Error {
  constructor(message: string, options?: { readonly code?: string; readonly cause?: unknown }) {
    super(message, options);
  }
}

export const traceIdAspect = defineStaticAspect({
  name: "traceIdAspect",
  apply: async (_ctx, next) => {
    const traceToken = Math.random().toString(16).slice(2);
    void traceToken;
    return await next();
  },
});

@Injectable()
export class PaymentGatewayService {
  async charge(endpoint: string, options?: { readonly signal?: AbortSignal }): Promise<number> {
    try {
      const res = await fetch(endpoint, { ...(options?.signal ? { signal: options.signal } : {}) });
      return res.status;
    } catch (err) {
      throw new Error("Payment upstream failed");
    }
  }

  async settleWithCode(endpoint: string, options?: { readonly signal?: AbortSignal }): Promise<number> {
    try {
      const res = await fetch(endpoint, { ...(options?.signal ? { signal: options.signal } : {}) });
      return res.status;
    } catch (causeErr) {
      throw new GatewayDomainError("Settlement rejected", { code: "SETTLE_ERR" });
    }
  }
}

@Controller({ path: "/payments" })
export class PaymentsController {
  @Get("/sample", { auth: "public" })
  sample() {
    const jitter = Math.random();
    return { jitter };
  }
}
`,
    );

    const initialDiags = await scanProductionSource({ rootDir: dir, include: ["src/**/*.ts"], strict: true });
    const sc6023 = initialDiags.filter((d) => d.errorCode === "SC6023");
    const sc6024 = initialDiags.filter((d) => d.errorCode === "SC6024");

    expect(sc6023).toHaveLength(2);
    expect(sc6024).toHaveLength(2);

    // Apply all 4 QuickFixes bottom-up by line number
    const allFixes = [...sc6023, ...sc6024].sort((a, b) => (b.line ?? 0) - (a.line ?? 0));
    for (const d of allFixes) {
      expect(d.fix).toBeDefined();
      const applied = await applyDiagnosticFix(d.fix!, { rootDir: dir, dryRun: false });
      expect(applied.changed).toBe(true);
    }

    const fixedSource = await readFile(targetFile, "utf8");
    expect(fixedSource).toContain("const traceToken = crypto.randomUUID();");
    expect(fixedSource).toContain('throw new Error("Payment upstream failed", { cause: err });');
    expect(fixedSource).toContain('throw new GatewayDomainError("Settlement rejected", { code: "SETTLE_ERR", cause: causeErr });');
    expect(fixedSource).toContain("const jitter = (crypto.getRandomValues(new Uint32Array(1))[0]! / 4294967296);");
    // Ungoverned localDevMockSeed remained untouched
    expect(fixedSource).toContain("return Math.random();");

    const recheckDiags = await scanProductionSource({ rootDir: dir, include: ["src/**/*.ts"], strict: true });
    expect(recheckDiags.filter((d) => d.errorCode === "SC6023" || d.errorCode === "SC6024")).toEqual([]);

    // Also verify empty catch {} block detection on governed classes
    const emptyCatchFile = join(srcDir, "swallowed.service.ts");
    await writeFile(
      emptyCatchFile,
      `
import { Injectable } from "@supacloud/app";

@Injectable()
export class SwallowedService {
  run(fn: () => void): void {
    try {
      fn();
    } catch {}
  }
}
`,
    );
    const emptyCatchDiags = await scanProductionSource({
      rootDir: dir,
      include: ["src/swallowed.service.ts"],
      strict: true,
    });
    expect(emptyCatchDiags.filter((d) => d.errorCode === "SC6023")).toHaveLength(1);
  });
});
