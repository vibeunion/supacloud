import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { ensureTargetPrepared } from "./check_public_api.ts";

const SCRIPT_ROOT = resolve(import.meta.dir, "..");
ensureTargetPrepared({
  packageName: "@supacloud/compiler",
  source: resolve(SCRIPT_ROOT, "packages/compiler/src/index.ts"),
  snapshot: resolve(SCRIPT_ROOT, "packages/compiler/public-api.json"),
});
const { COMPILER_DIAGNOSTIC_CODES } = await import("../packages/compiler/src/validate.ts");
const { TYPE_SAFETY_DIAGNOSTIC_CODES } = await import("../packages/compiler/src/type-safety.ts");

interface DiagnosticEntry {
  code: string;
  names: string[];
  docsUrl: string;
  registry: "compiler" | "type-safety" | "governance";
}

const DOCS_URL_BASE = (COMPILER_DIAGNOSTIC_CODES["circular-dependency"]?.docsUrl ?? "https://supacloud.dev/errors/SC0000").replace(/SC\d{4}$/, "");
const govCode = (code: string) => ({ code, docsUrl: `${DOCS_URL_BASE}${code}` });

const GOVERNANCE_DIAGNOSTIC_CODES: Record<string, { readonly code: string; readonly docsUrl: string }> = {
  "invalid-route-tags": govCode("SC3029"),
  "invalid-route-invalidate-tags": govCode("SC3029"),
  "sql-unknown-column": govCode("SC4103"),
  "sql-param-count-mismatch": govCode("SC4104"),
  "aspect-read-cache-on-write": govCode("SC4105"),
  "aspect-telemetry-order": govCode("SC4106"),
  "effect-error-governance": govCode("SC4107"),
  "arch-forbid-import": govCode("SC4201"),
  "arch-require-command-governance": govCode("SC4202"),
  "arch-forbid-controller-write-sql": govCode("SC4203"),
  "arch-forbid-shared-business-io": govCode("SC4204"),
  "arch-forbid-unowned-src-files": govCode("SC4205"),
  "arch-forbid-client-write-bypass": govCode("SC4206"),
  "arch-forbid-cross-feature-table-write": govCode("SC4207"),
  "arch-forbid-cross-feature-deep-import": govCode("SC4208"),
  "arch-forbid-unguarded-mutation-route": govCode("SC4209"),
  "env-undeclared-variable": govCode("SC4210"),
  "env-missing-required": govCode("SC4211"),
  "env-invalid-enum": govCode("SC4212"),
  "env-invalid-pattern": govCode("SC4212"),
  "env-placeholder-value": govCode("SC4212"),
  "env-secret-in-client": govCode("SC4213"),
  "client-unprotected-table-access": govCode("SC4214"),
  "client-sensitive-column-exposure": govCode("SC4215"),
  "hygiene-file-too-large": govCode("SC4220"),
  "hygiene-method-too-large": govCode("SC4221"),
  "hygiene-dead-command": govCode("SC4222"),
  "ratchet-governance-downgrade": govCode("SC4230"),
  "ratchet-tsconfig-downgrade": govCode("SC4231"),
  "ratchet-historical-migration-edited": govCode("SC4232"),
  "ratchet-escape-hatch-added": govCode("SC4233"),
  "ratchet-schema-contract-weakened": govCode("SC4234"),
  "ratchet-aot-coverage-regressed": govCode("SC4235"),
  "ratchet-test-assertions-weakened": govCode("SC4236"),
  "database-rls-missing-index": govCode("SC4109"),
  "sql-unknown-table": govCode("SC4110"),
  "database-rls-policy-always-true": govCode("SC4237"),
  "database-unindexed-foreign-key": govCode("SC4238"),
  "database-rls-auth-initplan": govCode("SC4239"),
  "database-rls-multiple-permissive-policies": govCode("SC4259"),
  "env-scattered-client-access": govCode("SC4246"),
  "client-cjs-default-import": govCode("SC4247"),
  "vite-env-dts-drift": govCode("SC4248"),
  "sql-prepare-invalid": govCode("SC6029"),
  "sql-prepare-cache-miss": govCode("SC6030"),
  "sql-prepare-schema-drift": govCode("SC6031"),
  "pii-unknown-field": govCode("SC6032"),
  "pii-invalid-path": govCode("SC6013"),
};

const COUNTEREXAMPLES: Record<string, string> = {
  SC1001: `@Module({ name: "a", imports: [BModule] }) class AModule {}
@Module({ name: "b", imports: [AModule] }) class BModule {}`,
  SC1002: `@Injectable({ scope: "application" })
class AppService {
  constructor(private readonly request: RequestContext) {}
}`,
  SC1003: `@Module({ name: "ui", tags: ["type:ui"], imports: [DataModule] })
class UiModule {}
@Module({ name: "data", tags: ["type:data-access"] })
class DataModule {}`,
  SC1004: `// a.ts imports b.ts, while b.ts imports a.ts
import { BModule } from "./b";
import { AModule } from "./a";`,
  SC1005: `@Module({ name: "orphan" })
export class OrphanModule {}`,
  SC1006: `defineSupacloudConfig({ moduleBoundaryPreset: "not-a-preset" });`,
  SC1007: `const A = { provide: A_TOKEN, useExisting: B_TOKEN };
const B = { provide: B_TOKEN, useExisting: A_TOKEN };`,
  SC2001: `@Injectable()
class BillingService {
  constructor(private readonly missing: MissingService) {}
}`,
  SC2002: `@Module({ name: "billing", providers: [InvoiceService, InvoiceService] })
class BillingModule {}`,
  SC2003: `@Controller("/cases")
class CaseController {
  constructor(@Inject(DB_CLIENT) private readonly db: unknown) {}
}`,
  SC2004: `const SELF = { provide: TOKEN, useExisting: TOKEN };`,
  SC2005: `const TOKEN = new InjectionToken<string>("value");
@Injectable() class Consumer {
  constructor(@SkipSelf() @Inject(TOKEN) readonly value: string) {}
}
// The local application binding is skipped; no parent/imported binding exists.
@Module({ name: "child", providers: [{ provide: TOKEN, useValue: "local" }, Consumer] })
class ChildModule {}`,
  SC2006: `@Module({ name: "billing", exports: [PRIVATE_TOKEN] })
class BillingModule {}`,
  SC2007: `const Alias = { provide: PUBLIC_TOKEN, useExisting: MissingToken };`,
  SC2008: `const Alias = { provide: PUBLIC_TOKEN, useExisting: PUBLIC_TOKEN };`,
  SC2009: `const TOKEN = new InjectionToken<number>("TOKEN");
// No factory or provider is declared for TOKEN.`,
  SC2010: `const COUNT = new InjectionToken<number>("COUNT");
const provider = { provide: COUNT, useValue: "not a number" };`,
  SC2011: `const providers = makeEnvironmentProviders(loadProvidersAtRuntime());`,
  SC2012: `import { inject } from "@supacloud/app/runtime";
class Service { repository = inject(Repository); }`,
  SC2013: `@Module({ name: "a", providers: [{ provide: PORT, useValue: "a" }], exports: [PORT] }) class A {}
@Module({ name: "b", providers: [{ provide: PORT, useValue: "b" }], exports: [PORT] }) class B {}
@Injectable() class Consumer { constructor(@Inject(PORT) readonly port: string) {} }
@Module({ name: "feature", imports: [A, B], providers: [Consumer] }) class Feature {}`,
  SC2014: `@Injectable() class Consumer {
  constructor(@Self() @SkipSelf() @Inject(PORT) readonly port: string) {}
}`,
  SC2015: `@Injectable({ scope: "request" }) class RequestValue {}
@Module({ name: "other", providers: [RequestValue], exports: [RequestValue] }) class Other {}
@Controller("/") class View { constructor(readonly value: RequestValue) {} }
@Module({ name: "feature", imports: [Other], controllers: [View] }) class Feature {}`,
  SC2016: `@Module({ name: "feature", providers: [
  { provide: ITEMS, useValue: "a", multi: true, scope: "application" },
  { provide: ITEMS, useValue: "b", multi: true, scope: "request" },
] }) class Feature {}`,
  SC4032: `defineSupacloudConfig({
  permissions: { syntax: "colon" },
});
// @Command({ name: "orders.create", permission: "orders.create" }) uses dot syntax under colon validation.`,
  SC4033: `defineSupacloudConfig({
  aspectPolicies: [
    { id: "orders-module", target: "route", aspect: { name: "auditAspect", from: "./aspects/audit.ts" }, match: { modules: ["orders"] } },
    { id: "pci-wide", target: "route", aspect: { name: "auditAspect", from: "./aspects/audit.ts" }, match: { tags: ["tier:pci"] } },
  ],
});
// Module "orders" has tag "tier:pci": both policies weave "auditAspect" onto the same route.`,
  SC4034: `defineSupacloudConfig({
  aspectRules: {
    rateLimitAspect: { before: ["redactAspect"] },
    redactAspect: { before: ["rateLimitAspect"] },
  },
});
// Contradictory before/after topological constraints form a cycle.`,
  SC4035: `defineSupacloudConfig({
  aspectRules: {
    externalRetryAspect: { eligibility: { forbidInsideTransaction: true } },
  },
  fabrics: [
    { id: "payments", match: { modules: ["payments"] }, weave: [{ target: "command", aspect: { name: "externalRetryAspect", from: "./aspects/retry.ts" } }] },
  ],
});
// @Command({ name: "payments.charge", transaction: "required" }) violates forbidInsideTransaction.`,
  SC4036: `export const pciComplianceAspect = defineStaticAspect({
  effectKind: "guard",
  requireTargetContract: { forbidPublicAuth: true, requireModuleTags: ["tier:pci"] },
}, async (_ctx, next) => next());
@Controller("/checkout")
export class CheckoutController {
  @Get("/public-quote", { auth: "public", aspects: [pciComplianceAspect] })
  quote() { return { ok: true }; }
}`,
  SC4037: `@Module({
  name: "payments-vault",
  fabric: defineModuleFabric({
    importers: { onlyModules: ["billing"], forbidModulesWithTags: ["tier:public-edge"] },
  }),
})
export class PaymentsVaultModule {}
@Module({ name: "marketing", tags: ["tier:public-edge"], imports: [PaymentsVaultModule] })
export class MarketingModule {}`,
  SC4038: `const outerTrace = defineStaticAspect({ order: { before: ["innerGuard"] } }, async (_ctx, next) => next());
const innerGuard = defineStaticAspect({ effectKind: "guard" }, async (_ctx, next) => next());
@Controller("/items")
export class ItemsController {
  @Get("/", { aspects: [innerGuard, outerTrace] }) // contradicts outerTrace before innerGuard
  list() { return []; }
}`,
  SC4039: `@Module({
  name: "ai-sandbox",
  experimental: "LLM pipeline API under active iteration",
})
export class AiSandboxModule {}
@Module({ name: "checkout", imports: [AiSandboxModule] })
export class CheckoutModule {}`,
  SC4040: `@Controller({ path: "/cases", aspects: [rebacGuardAspect({})] })
export class CasesController {
  @Get("/:caseId")
  getCase() {
    return { ok: true };
  }
}
// rebacGuardAspect lacks a resolved domainType and permission.`,
  SC4041: `@Controller({ path: "/cases", aspects: [rebacGuardAspect({ domainType: "case" })] })
export class CasesController {
  @Get("/:caseId", { permission: "case:read" })
  getCase(@Param("caseId") caseId: string) {
    return { caseId };
  }
}
// Default resourceParam "id" does not match route path parameter ":caseId".`,
  SC4042: `// schema.zmodel declares domain=case with case:read only.
@Controller({ path: "/cases", aspects: [rebacGuardAspect({ domainType: "case", resourceParam: "caseId" })] })
export class CasesController {
  @Get("/:caseId", { permission: "case:unknown_action" })
  getCase(@Param("caseId") caseId: string) {
    return { caseId };
  }
}`,
  SC4043: `model Case {
  id String @id @default(uuid())
  tenantId String @map("tenant_id")
  @@meta("supacloud:rebacRoles", "viewer=case:read")
  @@meta("supacloud:rebac", "domain=case;relations=viewer:case:read|case:delete")
}
// Permission "case:delete" is granted by a relation but missing from every RBAC role ceiling.`,
  SC4044: `@Controller("/cases")
export class CasesController {
  @Get("/list", { permission: "case:read", aspects: [readCacheAspect({ varyBy: "public" })] })
  list() { return []; }
}
// Non-public route sets varyBy: "public" without allowSharedPublicCache: true.`,
  SC4045: `defineSupacloudConfig({ cacheGovernance: { requireTagClosure: true } });
@Controller("/cases")
export class CasesController {
  @Post("/", { invalidateTags: ["cases:typo"] })
  create() { return { ok: true }; }
}`,
  SC4046: `@InfraResource({ name: "evidence", kind: "bucket" })
export class EvidenceBucket {}
@Command({
  name: "cases.attach",
  permission: "case:write",
  transaction: "required",
  uses: [{ resource: EvidenceBucket, operations: ["write"] }],
})
export class AttachEvidenceCommand {}`,
  SC4047: `defineSupacloudConfig({
  storageBuckets: [{ id: "evidence" }],
});
// Private bucket "evidence" declares no pathPattern or rls.rules.`,
  SC4048: `defineSupacloudConfig({ queueGovernance: { requireTopologyClosure: true } });
// ZModel declares @@outbox(queue: "domain_events") with no consuming @Job.`,
  SC4049: `// ZModel Case @@outbox redacts @pii email to "[REDACTED]" (string).
// @Job({ queue: "case_events", input: BadEnvelope }) declares data.email as number.`,
  SC4050: `defineSupacloudConfig({
  imagePresets: [{ name: "avatar", width: 2048, maxWidth: 512 }],
});`,
  SC4051: `let invocationCount = 0;
export const leakyCounterAspect = defineStaticAspect(
  { effectKind: "observer", role: "telemetry" },
  async (ctx, next) => {
    invocationCount += 1; // mutates outer closure state without stateful.reason
    return await next(ctx);
  },
);`,
  SC4052: `@Controller("/orders")
export class OrdersController {
  @Get("/", {
    suppressDiagnostics: [{ code: "SC4044", reason: "Attempt to suppress non-suppressible tenant cache safety rule" }],
  })
  list() { return []; }
}`,
  SC4053: `export const jwtAuthAspect = defineStaticAspect(
  { role: "authz", effectKind: "guard", conflictsWith: ["apiKeyAuthAspect"] },
  async (_ctx, next) => next(),
);
export const apiKeyAuthAspect = defineStaticAspect(
  { role: "authz", effectKind: "guard" },
  async (_ctx, next) => next(),
);
@Controller("/orders")
export class OrdersController {
  @Get("/", { aspects: [jwtAuthAspect, apiKeyAuthAspect] })
  list() { return []; }
}`,
  SC4054: `export const orphanAuditAspect = defineStaticAspect(
  { role: "audit", effectKind: "observer" },
  async (_ctx, next) => next(),
);
// Exported project static aspect is never woven onto any module, route, command, or job boundary.`,
  SC4055: `const OrderQuery = Type.Object({
  tenantId: Type.String(),
  apiSecret: Type.String(),
});
@Controller("/orders")
export class OrdersController {
  @Get("/", { query: OrderQuery, aspects: [readCacheAspect({ keyFields: ["query.unknownField", "query.apiSecret"] })] })
  list() { return []; }
}`,
  SC4056: `// supacloud.config.ts: cacheGovernance: { profiles: { catalog: { ttlSeconds: 300, varyBy: "tenant" } } }
@Controller("/orders")
export class OrdersController {
  @Get("/", { aspects: [profileReadCacheAspect({ profile: "undeclaredProfile" })] })
  list() { return []; }
}`,
  SC4057: `defineSupacloudConfig({
  cacheGovernance: {
    requireTagClosure: true,
    tagDependencies: {
      cases: ["cases:summary"],
      "cases:summary": ["cases"], // DAG cycle cases -> cases:summary -> cases
    },
  },
});`,
  SC4058: `defineSupacloudConfig({
  platformRequirements: {
    minBunVersion: "99.0.0",
    postgresMajor: [19],
  },
});
// Active toolchain runs Bun 1.x / PostgreSQL 18 outside the declared matrix.`,
  SC4256: `defineSupacloudConfig({
  architectureRules: [
    {
      id: "no-json-parse-without-reviver",
      kind: "syntax-pattern",
      pattern: "JSON.parse($(payload))",
      message: "Use TypeBox AOT decoder instead of raw JSON.parse",
    },
  ],
});
// Feature source calls JSON.parse(rawBody) directly.`,
  SC4257: `@Internal({ reason: "Raw double-entry settlement engine", allowModules: ["billing"] })
@Injectable()
export class LedgerSettlementEngine {}
// Module "orders" injects LedgerSettlementEngine without matching allowModules / allowTags.`,
  SC4258: `@Closed({ reason: "Core payment gateway port sealed to billing adapters", allowModules: ["billing"] })
export class PaymentGatewayBase {}

// Module "orders" attempts cross-module subclassing instead of constructor DI:
export class RogueOrdersGateway extends PaymentGatewayBase {}`,
  SC4250: `defineSupacloudConfig({
  architectureRules: [
    {
      id: "clean-layers",
      kind: "layer-architecture",
      layers: [
        { name: "presentation", matchTags: ["layer:presentation"], mayDependOnLayers: ["domain"] },
        { name: "domain", matchTags: ["layer:domain"], mayDependOnLayers: [] },
      ],
    },
  ],
});
// @Module({ name: "core-domain", tags: ["layer:domain"], imports: [UiWebModule] }) violates layer dependency direction.`,
  SC4251: `defineSupacloudConfig({
  architectureRules: [
    {
      id: "no-billing-from-public",
      kind: "cannot-be-used-from",
      targetModules: ["billing-internal"],
      forbiddenTags: ["public-surface"],
    },
  ],
});
// @Module({ name: "public-portal", tags: ["public-surface"], imports: [BillingInternalModule] }) violates cannot-be-used-from.`,
  SC4252: `defineSupacloudConfig({
  architectureRules: [
    {
      id: "auditable-financial-commands",
      kind: "implement-contract",
      target: "command",
      modules: ["billing"],
      requireImplements: ["AuditableFinancialCommand"],
    },
  ],
});
// @Command({ name: "billing.capture" }) export class CapturePaymentCommand {} violates implement-contract.`,
  SC4253: `// fabric.verify.forbidLegacyAotPackages: true
import jwt from "jsonwebtoken";
import { v4 as uuid } from "uuid";`,
  SC4254: `// fabric.verify.requireMonomorphicAotShapes: true
export function formatOrder(flag: boolean, id: string, status: string) {
  if (flag) return { id, status };
  return { status, id };
}`,
  SC4255: `// schema.zmodel declares model OrderRecord with @@index([tenantId]) only
from("OrderRecord")
  .where((o, p) => o.tenantId === p.tenantId && o.totalCents >= p.minTotal)
  .orderByDesc((o) => o.totalCents)
  .limit(25);`,
  SC4249: `@Controller({
  path: "/orders",
  fabric: defineControllerFabric({
    verify: { codeMetrics: { maxCyclomaticComplexity: 2 } },
  }),
})
export class OrdersController {
  @Get("/report")
  report() {
    const x = Math.random();
    if (x > 0.8) return "a";
    if (x > 0.4) return "b";
    return "c";
  }
}`,
  SC4244: `// fabric.verify.forbidSyncHeavyMedia: true
import sharp from "sharp";
@Controller("/media")
export class MediaController {}`,
  SC4245: `// fabric.verify.requireQueueGovernance: true
@Job({ name: "cases.sync", queue: "case_events", idempotency: "none" })
export class SyncCasesJob {}`,
  SC4216: `@Module({
  name: "billing",
  controllers: [BillingResource],
  fabric: defineModuleFabric({
    verify: { namingConventions: { controllerClassPattern: "Controller$", routePathPrefix: "/billing" } },
  }),
})
export class BillingModule {}`,
  SC4217: `@Module({
  name: "billing",
  imports: [LegacySoapModule],
  fabric: defineModuleFabric({
    verify: { forbidDependOnModules: ["legacy-soap"] },
  }),
})
export class BillingModule {}`,
  SC4240: `defineSupacloudConfig({
  architectureRules: [
    { id: "vault-only-billing", kind: "can-only-be-used-from", targetModules: ["vault"], allowedModules: ["billing"] },
  ],
});
// Module "marketing" imports restricted module "vault".`,
  SC4241: `defineSupacloudConfig({
  architectureRules: [
    { id: "require-telemetry", kind: "require-operation-aspects", targets: ["route"], requireRoles: ["telemetry"] },
  ],
});
// Route GET /orders lacks any aspect with semantic role "telemetry".`,
  SC4242: `defineSupacloudConfig({
  architectureRules: [
    { id: "beta-billing", kind: "experimental-api", experimentalModules: ["billing-v2"], allowModules: ["internal-lab"] },
  ],
});
// Module "checkout" imports experimental module "billing-v2".`,
  SC4243: `defineSupacloudConfig({
  architectureRules: [
    { id: "cmd-suffix", kind: "naming-convention", target: "command", pattern: "^[a-z]+\\\\.[a-z][A-Za-z0-9]*$" },
  ],
});
// Command "CreateOrder" does not match the project naming convention.`,
  SC6014: `compileContractValidator({
  name: "createOrder",
  knownPaths: ["amount", "email"],
  fields: [{ path: "unknownField", positive: true }],
});`,
  SC6015: `compileContractValidator({
  name: "createOrder",
  fields: [{ path: "invalid..path", min: 10, max: 1 }],
});`,
  SC6016: `@Immutable()
export class MoneyDto {
  constructor(public amount: number) {}
}
@Controller("/orders")
export class OrdersController {
  @Post("/", { body: OrderBody })
  create(@Body() body: { items: string[]; total: MoneyDto }) {
    body.items.push("mutated");
    body.total.amount += 10;
    return body;
  }
}`,
  SC6017: `@Controller("/orders")
export class OrdersController {
  @Get("/remote")
  async fetchRemote(ctx: { signal: AbortSignal }) {
    return await fetch("/internal/upstream");
  }
}`,
  SC6018: `function runScopedTrace(startOrderScope: () => { [Symbol.dispose](): void }) {
  const scope = startOrderScope();
  return Boolean(scope);
}`,
  SC6019: `import { readFileSync } from "node:fs";
@Controller("/invoices")
export class InvoicesController {
  @Get("/export")
  async exportInvoice() {
    return readFileSync("/tmp/invoice.json", "utf8");
  }
}`,
  SC6020: `@Injectable()
export class InvoiceGatewayService {
  async fetchRemoteInvoice(endpoint: string) {
    return await fetch(endpoint);
  }
}`,
  SC6021: `@Injectable()
export class SettlementService {
  constructor(private readonly logger: { info(msg: string, meta?: Record<string, unknown>): void }) {}
  record(orderId: string) {
    this.logger.info(\`Order \${orderId} settled\`);
  }
}`,
  SC6022: `// schema.zmodel marks Customer.email with @pii
@Injectable()
export class CustomerAuditService {
  constructor(private readonly logger: { info(msg: string, meta?: Record<string, unknown>): void }) {}
  audit(email: string, apiSecret: string) {
    this.logger.info("Customer loaded", { email, apiSecret });
  }
}`,
  SC6023: `@Injectable()
export class PaymentGatewayService {
  async charge() {
    try {
      return await fetch("/upstream", { signal: AbortSignal.timeout(1000) });
    } catch (err) {
      throw new Error("Payment gateway charge failed");
    }
  }
}`,
  SC6024: `@Controller("/tokens")
export class TokensController {
  @Get("/nonce")
  issueNonce() {
    return { nonce: Math.random().toString(36).slice(2, 10) };
  }
}`,
  SC6025: `export const badMetricsAspect = injectableMetricsAspect({
  extractDimensions: (ctx) => ({ userId: String((ctx.input as { userId?: string }).userId ?? "") }),
});`,
  SC6026: `@Injectable()
export class PriceCalculator {
  normalize(amount: number) {
    if (amount !== amount) return 0;
    return amount;
  }
}`,
  SC6027: `@Controller("/catalog")
export class CatalogController {
  @Get("/search")
  search(q: string) {
    const re = new RegExp(q, "i");
    return re.test("item");
  }
}`,
  SC6028: `@Controller("/catalog")
export class CatalogController {
  @Get("/validate")
  validateSlug(slug: string) {
    return /^(a+)+$/.test(slug);
  }
}`,
  SC4031: `@Controller("/orders")
export class OrdersController {
  @Get("/")
  list() {
    return [];
  }
}
// compile with requireRoutePermissions: true; @Get("/") has no permission.`,
  SC4030: `const aspect = defineOperationAspect({
  kind: "command", name: "orders.approve", input: decode, result: decode, capabilities: () => ({}),
}, async (_context, next) => next());
@Command({ name: "orders.reject", permission: "orders:reject", aspects: [aspect] }) class Reject {}`,
  SC6007: `import { sql } from "kysely";
const count = sql<number>\`count(*)\`;`,
  SC6008: `import { sql } from "kysely";
const statement = sql.raw(request.body);`,
  SC6009: `declare const input: any;
export const value: string = input;`,
  SC6010: `async function work(): Promise<void> {}
work();`,
  SC6011: `type State = "draft" | "approved";
function render(state: State): number {
  switch (state) {
    case "draft": return 0;
    default: return 1;
  }
}`,
  SC6012: `import { createClient } from "@apollo/client";
export { createClient };`,
  SC3001: `@Get("/:id") findById() {}
@Get("/health") health() {}`,
  SC3002: `const routes = [{ path: "/old", redirectTo: "/missing" }];`,
  SC3003: `const routes = [
  { path: "/a", redirectTo: "/b" },
  { path: "/b", redirectTo: "/a" },
];`,
  SC3004: `@Route({ method: "TRACE", path: "/items", body: ItemBody })
handle() {}`,
  SC3005: `@Controller("/items")
class ItemController {
  @Get("/:id") find(@Param("slug") slug: string) {}
}`,
  SC3006: `@Controller("/items")
class ItemController {
  @Get("/:id") find() {}
}`,
  SC3007: `@Get("/items") first() {}
@Get("/items") second() {}`,
  SC3008: `@Post("/items") create(@Body() input: unknown) {}`,
  SC3009: `@Post("/items", { body: ItemBody }) create() {}`,
  SC3010: `@Get("//items") list() {}`,
  SC3011: `@Get("/items/:id/:id") get() {}`,
  SC3012: `@Get("/files/**/tail") read() {}`,
  SC3013: `@Get("/items") list(@Query("page-size") value: string) {}`,
  SC3014: `@Get("/items") get(@Param("id") id: string) {}`,
  SC3015: `@Get("/items") list(@Query({ transform: "number", default: "0" }) page: number) {}`,
  SC3016: `@Get("/items", { body: ItemBody })
list(@Body() input: unknown) {}`,
  SC3017: `@Get("/items") list(@Query("page") a: string, @Query("page") b: string) {}`,
  SC3018: `@Get("/items") @Post("/items") save() {}`,
  SC3019: `@Get("/items/{id}") get() {}`,
  SC3020: `@Post("/items", { contract: { body: "database" } }) create() {}`,
  SC4029: `@Command({ name: "billing.issue", permission: "billing.issue" })
class Issue { execute() {} }
function ungoverned(command: Issue) { return command.execute(); }`,
  SC4001: `@Command({ name: "billing.issueInvoice" })
class IssueInvoiceCommand {}`,
  SC4002: `@Command({ name: "billing.issueInvoice", permission: "billing.issue" })
class First {}
@Command({ name: "billing.issueInvoice", permission: "billing.issue" })
class Second {}`,
  SC4003: `@Controller("/billing")
class BillingController {
  @Post("/issue", { command: MissingCommand }) issue() {}
}`,
  SC4004: `defineSupacloudConfig({
  commandCapabilities: { permission: false, transaction: false },
});
@Command({ name: "billing.issue", permission: "billing.issue", transaction: "required" })
class Issue {}`,
  SC4005: `defineSupacloudConfig({ allowRouteCommandBindings: false });
@Post("/issue", { command: IssueCommand }) issue() {}`,
  SC4006: `@Get("/items", { command: UpdateItemCommand })
read() {}`,
  SC4007: `@Job({ name: "billing.rebuild", scope: "request" })
class RebuildJob {}`,
  SC4010: `const aspects = getAspectsFromConfig();
@Command({ name: "billing.issue", aspects })
class Issue {}`,
  SC4011: `@Command({ name: "billing.issue", aspects: [notAnAspect] })
class Issue {}`,
  SC4012: `@Command({ name: "billing.issue", transaction: "sometimes" })
class Issue {}`,
  SC4013: `@Command({ name: "billing.issue", rpc: "" })
class Issue {}`,
  SC4014: `@Command({ name: "billing.issue", rpc: "billingRpc" })
class Issue {}
// commandCapabilities.rpc does not declare billingRpc.`,
  SC4015: `@Job({ name: "billing.rebuild", timeoutSec: 0 })
class RebuildJob {}`,
  SC4016: `@Job({ name: "billing.rebuild", maxAttempts: 0 })
class RebuildJob {}`,
  SC4017: `@Job({ name: "billing.rebuild", idempotency: "optional" })
class RebuildJob {}`,
  SC4018: `@Job({ name: "billing.rebuild", mode: "cron" })
class RebuildJob {}`,
  SC4019: `@Job({ name: "billing.rebuild", input: Type.Object({ id: Type.String() }) })
class RebuildJob {}`,
  SC4020: `defineSupacloudConfig({
  commandCapabilities: { requirePersistentAdapters: true, permission: true },
});
@Command({ name: "billing.issue", permission: "billing.issue" })
class Issue {}`,
  SC4021: `defineSupacloudConfig({
  commandCapabilities: { rpc: { billing: { boundary: "external", transaction: true } } },
});
@Command({ name: "billing.issue", rpc: "billing", transaction: "required" })
class Issue {}`,
  SC4022: `defineSupacloudConfig({ commandCapabilities: { permission: false } });
@Command({ name: "billing.issue", permission: "billing.issue" })
class Issue {}`,
  SC4023: `defineSupacloudConfig({ commandCapabilities: { audit: false } });
@Command({ name: "billing.issue", permission: "billing.issue", audit: "billing.issued" })
class Issue {}`,
  SC4024: `defineSupacloudConfig({ commandCapabilities: { idempotency: false } });
@Command({ name: "billing.issue", permission: "billing.issue", idempotency: "required" })
class Issue {}`,
  SC4025: `defineSupacloudConfig({ commandCapabilities: { transaction: "rpc-only" } });
@Command({ name: "billing.issue", permission: "billing.issue", transaction: "required" })
class Issue {}`,
  SC4026: `defineSupacloudConfig({ commandCapabilities: { transaction: false } });
@Command({ name: "billing.issue", permission: "billing.issue", transaction: "required" })
class Issue {}`,
  SC4027: `@Job({ name: "billing.rebuild", maxAttempts: 3, idempotency: "none" })
class RebuildJob {}`,
  SC4028: `defineSupacloudConfig({
  commandCapabilities: {
    rpc: { billing: { boundary: "external", audit: true, idempotency: true, reconcile: false } },
  },
});
@Command({ name: "billing.issue", permission: "billing.issue", rpc: "billing", transaction: "none" })
class Issue {}`,
  SC3021: `@Post("/items")
create(@Body() input: unknown) {}`,
  SC3022: `const ItemResponse = Type.Any();
@Get("/items", { response: ItemResponse })
list() {}`,
  SC3023: `@Post("/items", {
  body: ItemBody,
  responses: { 200: ItemResponse },
  contract: { body: "domain" },
})
create() {}`,
  SC3024: `@Get("/items", { responses: { 200: Type.Object({ id: Type.String() }) } })
list() {}`,
  SC3025: `@Get("/items", { responses: { fallback: ItemResponse } })
list() {}`,
  SC3026: `@Get("/items", { response: ItemResponse, responses: { 200: ItemResponse } })
list() {}`,
  SC3030: `@Post("/cases", { effect: makeEffect() })
accept() {}`,
  SC3031: `@Post("/cases", { effect: { required: true, retry: "sometimes" } })
accept() {}`,
  SC3032: `@Post("/cases", { effect: { required: true, timeoutMs: 0 } })
accept() {}`,
  SC3033: `@Post("/cases", { effect: { required: true, dependencies: "CaseRepository" } })
accept() {}`,
  SC3034: `@Post("/cases", { effect: { required: true, errors: [{ tag: "NotFound", code: "not_found" }] } })
accept() {}`,
  SC3035: `@Post("/cases", { effect: { required: true, dependencies: [], errors: [] } })
accept(): { ok: boolean } {
  return { ok: true };
}`,
  SC3036: `// requireRouteEffects is enabled in the compiler config.
@Post("/cases")
accept(): Effect<{ ok: boolean }, never, never> {}`,
  SC3037: `// requireErrorMappings is enabled in the compiler config.
@Post("/cases", { effect: { required: true, dependencies: [] } })
accept(): Effect<{ ok: boolean }, never, never> {}`,
  SC3038: `// requireDependencies is enabled in the compiler config.
@Post("/cases", { effect: { required: true, errors: [] } })
accept(): Effect<{ ok: boolean }, never, never> {}`,
  SC3039: `@Command({ name: "case.accept", permission: "case.accept", idempotency: "none" })
class AcceptCaseCommand {}
@Post("/cases/:id/accept", {
  command: AcceptCaseCommand,
  effect: { required: true, errors: [], dependencies: [], retry: "explicit", maxAttempts: 3 },
})
accept(): Effect<{ ok: boolean }, never, never> {}`,
  SC3040: `@Post("/cases", { effect: { required: true, errors: [], dependencies: ["CaseRepository"] } })
accept(): Effect<{ ok: boolean }, never, never> {}`,
  SC3041: `@Post("/cases", { effect: { required: true, errors: [], dependencies: [] } })
accept(): Effect<{ ok: boolean }, unknown, never> {}`,
  SC3042: `@Post("/cases", {
  effect: { required: true, errors: [{ tag: "NotFound", status: 404, code: "NOT_FOUND" }], dependencies: [] },
})
accept(): Effect<{ ok: boolean }, { _tag: "Conflict" }, never> {}`,
  SC3043: `@Post("/cases", {
  effect: { required: true, errors: [], dependencies: ["CaseRepository"], timeoutMs: 1000 },
})
accept(): Effect<{ ok: boolean }, never, OtherRepository> {}`,
  SC3044: `@Post("/cases", {
  effect: { required: true, errors: [], dependencies: ["CaseRepository"] },
})
accept(): Effect<{ ok: boolean }, never, CaseRepository> {}`,
  SC3045: `import { Effect } from "effect";
@Post("/cases", { effect: { required: true, errors: [], dependencies: [] } })
accept(): Effect<{ ok: boolean }, never, never> {
  Effect.runPromise(program);
}`,
  SC3046: `@Post("/cases", { effect: { required: true, errors: [], dependencies: [] } })
accept(): Effect<{ ok: boolean }, never, never> {
  throw new Error("unexpected");
}`,
  SC3047: `@Post("/cases", { effect: { required: true, errors: [], dependencies: [] } })
accept(): Promise<{ ok: boolean }> {
  return Promise.resolve({ ok: true });
}`,
  SC3048: `@Post("/cases", {
  effect: {
    required: true,
    errors: [{ tag: "CaseNotFound", status: 404, code: "CASE_NOT_FOUND" }],
    dependencies: [],
    retry: "explicit",
    maxAttempts: 3,
  },
})
accept(): Effect<{ ok: boolean }, { _tag: "CaseNotFound" }, never> {}`,
  SC3049: `@Post("/cases", {
  effect: {
    required: true,
    errors: [{ tag: "CaseNotFound", status: 404, code: "CASE_NOT_FOUND", retryable: true }],
    dependencies: [],
    retry: "explicit",
    maxAttempts: 3,
  },
})
accept(): Effect<{ ok: boolean }, { _tag: "CaseNotFound" }, never> {}`,
  SC3050: `@Post("/cases", {
  effect: {
    required: true,
    errors: [],
    dependencies: [],
  },
})
accept(): Effect<{ ok: boolean }, never, never> {}`,
  SC3027: `@Get("/items", { responses: { "4XX": ItemResponse, "4xx": ItemResponse } })
list() {}`,
  SC3028: `@Post("/items", { idempotency: "sometimes" })
create() {}`,
  SC5001: `@Injectable({ providedIn: "root" })
class UnusedService {}`,
  SC8101: `@InfraResource({ name: "orders-db", kind: "database" })
class OrdersDatabase {}
@InfraResource({ name: "orders-db", kind: "bucket" })
class OrdersBucket {}`,
  SC8102: `class NotAResource {}
@Module({ name: "orders", resources: [NotAResource] })
class OrdersModule {}`,
  SC8103: `@InfraResource({ name: "orders-db", kind: "database" })
class OrdersDatabase {}
@Command({
  name: "orders.create",
  permission: "orders.create",
  uses: [{ resource: OrdersDatabase, operations: ["write"] }],
})
class CreateOrderCommand {}
@Module({ name: "orders", commands: [CreateOrderCommand] })
class OrdersModule {}`,
  SC8104: `@InfraResource({ name: "cache", kind: "redis" })
class Cache {}`,
  SC8105: `@InfraResource({ name: "orders-db", kind: "database" })
class OrdersDatabase {}
@Command({
  name: "orders.create",
  permission: "orders.create",
  uses: [{ resource: OrdersDatabase, operations: ["delete"] }],
})
class CreateOrderCommand {}
@Module({ name: "orders", resources: [OrdersDatabase], commands: [CreateOrderCommand] })
class OrdersModule {}`,
  SC8106: `@InfraResource({ name: "orders-db", kind: "database" })
class OrdersDatabase {}
// supacloud.environments.json omits a binding:
// { "schema": "supacloud.environments.v1", "environments": { "test": { "bindings": {} } } }`,
  SC8107: `@InfraResource({ name: "orders-db", kind: "database" })
class OrdersDatabase {}
// supacloud.environments.json binds an undeclared resource:
// { "schema": "supacloud.environments.v1", "environments": { "test": { "bindings": { "orders-db": "local", "cache": "local" } } } }`,
  SC8108: `@InfraResource({ name: "orders-db", kind: "database" })
class OrdersDatabase {}
// supacloud.environments.json embeds a credential/URL instead of a binding reference:
// { "schema": "supacloud.environments.v1", "environments": { "test": { "bindings": { "orders-db": "postgres://user:pass@host/db" } } } }`,
  SC6001: `// generated/application.ts
export const unsafe: any = value;`,
  SC6002: `export function decode(input: any) {
  return input;
}`,
  SC6003: `const item = input as Item;`,
  SC6004: `const item = maybeItem!;`,
  SC6005: `let state = "draft";
state = "approved";`,
  SC6006: `// @ts-ignore
export const value: number = "wrong";`,
  SC6101: `defineFeatureSpec({ name: "case", states: [], transitions: {} });`,
  SC6102: `defineFeatureSpec({
  name: "case",
  states: ["draft", "approved"],
  transitions: {
    approve: { from: "draft", to: "approved" },
    approveAgain: { from: "draft", to: "approved" },
  },
});`,
  SC6103: `defineFeatureSpec({
  name: "case",
  states: ["draft"],
  transitions: { approve: { from: "draft", to: "missing" } },
});`,
  SC6104: `defineFeatureSpec({
  name: "case",
  states: ["draft", "approved"],
  transitions: { approve: { from: "draft", to: "approved", command: "MissingCommand" } },
});`,
  SC6105: `defineFeatureSpec({
  name: "case",
  states: ["draft", "approved"],
  transitions: { approve: { from: "draft", to: "approved", permission: "case.wrong" } },
});`,
  SC6106: `defineFeatureSpec({
  name: "case",
  states: ["draft", "approved"],
  transitions: { approve: { from: "draft", to: "approved", route: "POST /missing" } },
});`,
  SC6107: `defineFeatureSpec({
  name: "case",
  states: ["draft", "approved"],
  transitions: { approve: { from: "draft", to: "approved", route: "GET /cases/:id" } },
});`,
  SC6108: `defineFeatureSpec(loadFeatureSpecAtRuntime());`,
  SC6110: `defineFeatureSpec({
  name: "case",
  states: ["draft", "approved"],
  transitions: {
    approve: {
      from: "draft", to: "approved",
      persistence: {
        boundary: "database",
        optimisticLock: "required",
        versionField: "",
        receipt: "required",
        reconciliation: "none",
      },
    },
  },
});`,
  SC6111: `defineFeatureSpec({
  name: "case",
  states: ["draft", "approved"],
  transitions: {
    approve: {
      from: "draft", to: "approved",
      command: "ApproveCase",
      persistence: {
        boundary: "database",
        optimisticLock: "required",
        receipt: "required",
        reconciliation: "none",
      },
    },
  },
});`,
  SC6112: `defineFeatureSpec({
  name: "case",
  states: ["draft", "approved"],
  tenantField: "tenant.id",
  transitions: {},
});`,
  SC6113: `defineFeatureSpec({
  name: "case",
  states: ["draft", "approved"],
  tenantField: "tenant_id",
  transitions: {
    approve: {
      from: "draft", to: "approved",
      persistence: {
        boundary: "database",
        optimisticLock: "required",
        versionField: "version",
        tenantField: "account_id",
        stateField: "state",
        receipt: "required",
        reconciliation: "none",
      },
    },
  },
});`,
  SC6114: `defineFeatureSpec({
  name: "case",
  states: ["draft", "approved"],
  tenantField: "tenant_id",
  transitions: {
    approve: {
      from: "draft", to: "approved",
      command: "ApproveCase",
      persistence: {
        boundary: "database",
        optimisticLock: "required",
        versionField: "version",
        tenantField: "tenant_id",
        stateField: "state",
        receipt: "required",
        reconciliation: "none",
      },
    },
  },
});
// @Query({ name: "case.list" }) has no tenantScope declaration.`,
  SC6115: `defineFeatureSpec({
  name: "case",
  states: ["draft", "approved"],
  tenantField: "tenant_id",
  transitions: {
    approve: {
      from: "draft", to: "approved",
      persistence: {
        boundary: "database",
        optimisticLock: "required",
        versionField: "version",
        tenantField: "tenant_id",
        stateField: "state",
        receipt: "required",
        reconciliation: "none",
      },
    },
  },
});
// @Job({ name: "case.refresh" }) has no tenantScope declaration.`,
  SC6122: `defineFeatureSpec({
  name: "case",
  states: ["draft", "approved"],
  transitions: {
    approve: {
      from: "draft", to: "approved",
      persistence: { boundary: "database", optimisticLock: "required", receipt: "required", reconciliation: "none" },
    },
  },
});`,
  SC6123: `defineFeatureSpec({
  name: "case",
  states: ["draft", "approved"],
  database: { source: "../db/schema.ts", table: "public.reviews", rowType: "ReviewRow" },
  transitions: {},
});`,
  SC6124: `defineFeatureSpec({
  name: "case",
  states: ["draft", "approved"],
  database: { source: "db/schema.ts", table: "reviews", rowType: "ReviewRow" },
  transitions: {},
});`,
  SC6125: `defineFeatureSpec({
  name: "case",
  states: ["draft", "approved"],
  database: { source: "db/schema.ts", table: "public.reviews", rowType: "Review Row" },
  transitions: {},
});`,
  SC6126: `defineFeatureSpec({
  name: "case",
  states: ["draft", "approved"],
  database: { source: "db/schema.ts", table: "public.reviews", rowType: "ReviewRow" },
  modules: [{
    name: "case",
    controllers: [{ path: "/cases", routes: [{ method: "GET", path: "", tags: ["case.list"] }] }],
  }],
  transitions: {
    approve: {
      from: "draft", to: "approved",
      persistence: { boundary: "database", optimisticLock: "required", receipt: "required", reconciliation: "none" },
    },
  },
});`,
  SC6127: `defineFeatureSpec({
  name: "case",
  states: ["draft", "approved"],
  tenantField: "organization_id",
  transitions: {
    approve: {
      from: "draft", to: "approved",
      persistence: {
        boundary: "database", tenantField: "tenant_id",
        versionField: "version", stateField: "state",
        optimisticLock: "required", receipt: "required", reconciliation: "none",
      },
    },
  },
});`,
  SC6128: `@Module({ name: "case", providers: [] })
class CaseModule {}
// The Feature transition references AcceptCommand, but the module does not
// register it as a runtime provider.`,
  SC6129: `@Module({ name: "case", providers: [] })
class CaseModule {}
// The Feature transition references RefreshCaseJob, but the module does not
// register it as a runtime provider.`,
  SC6130: `@Module({ name: "case", providers: [] })
class CaseModule {}
// The Feature query references ListCaseQuery, but the module does not
// register it as a runtime provider.`,
  SC6131: `@Module({ name: "case", providers: [{ useClass: "ListCaseQuery", scope: "application" }] })
class CaseModule {}
// Feature Queries must be request-scoped.`,
  SC6132: `@Module({ name: "case", providers: [{ useClass: "RefreshCaseJob", scope: "request" }] })
class CaseModule {}
// Feature Jobs must be job-scoped.`,
  SC6134: `@Module({ name: "case", providers: [{ useClass: "ApproveCaseCommand", scope: "application" }] })
class CaseModule {}
// Feature Commands must be request-scoped.`,
  SC6135: `defineFeatureSpec({
  name: "case",
  states: ["draft", "approved"],
  requiredAdapters: ["CaseReader"],
  transitions: {},
});
// The Feature module must register a provider for every required adapter.`,
  SC6136: `defineFeatureSpec({
  name: "case",
  states: ["draft", "approved"],
  requiredAdapters: ["CaseReader", "CaseReader"],
  transitions: {},
});
// Adapter requirements must be unique identifier names.`,
  SC6137: `defineFeatureSpec({
  name: "case",
  states: ["draft", "approved"],
  requiredAdapters: ["CaseRefresher"],
  requiredAdapterScopes: { CaseRefresher: "job" },
  transitions: {},
});
// The registered adapter provider must use the declared scope.`,
  SC6138: `@Query({ name: "case.list", tenantScope: "required" })
class ListCaseQuery {}
// Feature queries must declare an explicit read permission.`,
  SC6116: `defineFeatureSpec({
  name: "case",
  states: ["draft", "approved"],
  tenantField: "tenant_id",
  transitions: {
    approve: {
      from: "draft", to: "approved",
      command: "ApproveCase",
      persistence: {
        boundary: "database",
        optimisticLock: "required",
        versionField: "version",
        tenantField: "tenant_id",
        stateField: "state",
        receipt: "required",
        reconciliation: "none",
      },
    },
  },
});
// @Command({ name: "case.approve", tenantScope: undefined }) has no tenant scope.`,
  SC6117: `defineFeatureSpec({
  name: "case",
  states: ["draft", "approved"],
  transitions: {
    approve: { from: "draft", to: "approved", job: "case.missing" },
  },
});
// No matching @Job({ name: "case.missing" }) exists in the Feature module.`,
  SC6118: `defineFeatureSpec({
  name: "case",
  states: ["draft", "approved"],
  transitions: {
    approve: { from: "draft", to: "approved", job: "case.refresh" },
  },
});
// @Job({ name: "case.refresh", idempotency: "none" }) cannot safely replay.`,
  SC6119: `defineFeatureSpec({
  name: "case",
  states: ["draft", "approved"],
  transitions: {
    approve: { from: "draft", to: "approved", job: "case.refresh" },
  },
});
// @Job({ name: "case.refresh", mode: undefined }) has no execution adapter mode.`,
  SC6120: `defineFeatureSpec({
  name: "case",
  states: ["draft", "approved"],
  transitions: {
    approve: { from: "draft", to: "approved", job: "case.refresh" },
  },
});
// @Job({ name: "case.refresh", input: undefined }) has no non-opaque typed input contract.`,
  SC6121: `defineFeatureSpec({
  name: "case",
  states: ["draft", "approved"],
  transitions: {
    approve: { from: "draft", to: "approved", job: "case.refresh" },
  },
});
// A tenant-scoped @Job must inject JOB_CONTEXT.`,
  SC4101: `const TransformBody = Type.Transform(Type.String())
  .Decode((raw) => Number(raw))
  .Encode((num) => String(num));
@Controller("/items")
class ItemController {
  @Post("/", { body: TransformBody })
  create(@Body() body: unknown) { return body; }
}`,
  SC4102: `// warnOnAotFallback: true or requireStaticAot: true
const DynamicBody = loadSchemaAtRuntime();
@Controller("/items")
class ItemController {
  @Post("/", { body: DynamicBody })
  create(@Body() body: unknown) { return body; }
}`,
  SC4108: `// aotProfile: "strict" or requireStaticAot: true
import "reflect-metadata";
@Controller("/items")
class ItemController {
  @Get("/")
  list() { return []; }
}`,
  SC3051: `@Command({ name: "orders.stream", permission: "orders:write", transaction: "required", idempotency: "required" })
class StreamOrderCommand {}
@Controller("/orders")
class OrderController {
  @Post("/stream", { command: StreamOrderCommand, sse: OrderChunkSchema })
  async *stream() { yield { id: "1" }; }
}`,
  SC3052: `@Controller("/events")
class EventController {
  @Get("/feed", { sse: EventSchema, ndjson: EventSchema })
  async *feed() { yield { id: "1" }; }
}`,
  SC3053: `const ItemParams = Type.Object({ id: Type.String() });
const ItemBody = Type.Object({ id: Type.String(), title: Type.String() });
@Controller("/items")
class ItemController {
  @Post("/:id", { params: ItemParams, body: ItemBody, data: { webmcp: true } })
  update() {}
}`,
  SC3029: `const dynamicTag = getTagName();
@Controller("/orders")
class OrdersController {
  @Get("/", { tags: [dynamicTag] })
  list() { return []; }
}`,
  SC4103: `// DataCatalog declares public.orders(id, status, tenant_id)
await db.query("SELECT missing_column FROM public.orders WHERE id = $1", [orderId]);`,
  SC4104: `await db.query("SELECT id FROM public.orders WHERE tenant_id = $1 AND status = $2", [tenantId]);`,
  SC4105: `@Command({
  name: "orders.approve",
  permission: "orders:approve",
  aspects: [readCacheAspect({ ttlSeconds: 60 })],
})
export class ApproveOrderCommand {}`,
  SC4106: `@Command({
  name: "orders.approve",
  permission: "orders:approve",
  aspects: [rateLimitAspect({ max: 10 }), telemetryAspect()],
})
export class ApproveOrderCommand {}`,
  SC4107: `@Controller("/orders")
class OrdersController {
  @Post("/:id/capture", {
    effect: {
      required: true,
      dependencies: ["PaymentGateway"],
      timeoutMs: 5000,
      errors: [{ tag: "GatewayTimeout", status: 504, code: "GATEWAY_TIMEOUT", outcomeUnknown: true, retryable: true }],
    },
  })
  capture() {}
}`,
  SC4201: `// architectureRules forbids importing "node:child_process" in feature modules
import { execSync } from "node:child_process";
@Module({ name: "orders" })
export class OrdersModule {}`,
  SC4202: `// architectureRules requires command audit & idempotency in module "billing"
@Command({ name: "billing.charge", permission: "billing:charge", idempotency: "none" })
export class ChargeBillingCommand {}`,
  SC4203: `@Controller("/orders")
export class OrdersController {
  async cancel(db: { query: (sql: string) => Promise<unknown> }) {
    return db.query("UPDATE public.orders SET status = 'cancelled'");
  }
}`,
  SC4204: `// src/shared/format.ts (shared utility importing database/command runtime)
import { createBunSqlHost } from "@supacloud/db/bun";
export const sharedPool = createBunSqlHost();`,
  SC4205: `// src/rogue-helper.ts is not imported by any declared @Module slice or allowed host entry
export function unownedBusinessLogic() { return true; }`,
  SC4206: `// Browser client directly mutating a Command-governed table instead of calling the Command API
await supabase.from("orders").update({ status: "approved" }).eq("id", orderId);`,
  SC4207: `// src/features/shipping/ship.command.ts writing directly to public.invoices owned by "billing"
await tx.query("UPDATE public.invoices SET paid = true WHERE id = $1", [invoiceId]);`,
  SC4208: `// src/features/shipping/shipping.module.ts deep-importing internal file of another feature
import { BillingInternalRepo } from "../billing/internal/repo";`,
  SC4209: `@Controller("/orders")
export class OrdersController {
  @Post("/:id/force-close", { auth: "public", responses: { 200: OkSchema } })
  forceClose() { return { ok: true }; }
}`,
  SC4210: `// supacloud.config.ts defines envSchema without UNDECLARED_CHANNEL_KEY
const channel = process.env.UNDECLARED_CHANNEL_KEY;`,
  SC4211: `// envSchema marks STRIPE_WEBHOOK_SECRET as { required: true, secret: true }, but target bindings omit it`,
  SC4212: `// envSchema declares LOG_LEVEL: { enum: ["info", "warn", "error"] }, but target env sets LOG_LEVEL="verbose"`,
  SC4213: `// src/web/routes/+page.ts (client/browser bundle reading secret: true variable)
const key = import.meta.env.SUPABASE_SERVICE_ROLE_KEY;`,
  SC4214: `// Client query against a table lacking FORCE ROW LEVEL SECURITY / authenticated RLS policy in DataCatalog
await supabase.from("unprotected_audit_dump").select("*");`,
  SC4215: `// Client query selecting a @pii / @deny column from browser code
await supabase.from("users").select("id, password_hash, tax_ssn");`,
  SC4220: `// Single feature file exceeds hygiene.maxFileLines (e.g. > 400 lines in standard governance)`,
  SC4221: `// Single controller/command method exceeds hygiene.maxMethodLines (e.g. > 100 lines in standard governance)`,
  SC4222: `@Command({ name: "orders.legacyArchive", permission: "orders:archive" })
export class LegacyArchiveCommand {}
// Registered in module providers, but never bound to any HTTP route, Job, or durable facade.`,
  SC4230: `// Baseline config had governance: "enterprise"; candidate config downgrades to governance: "starter"`,
  SC4231: `// tsconfig.json weakens "strict": true -> false or enables "skipLibCheck" regression against baseline`,
  SC4232: `// Modifying an already-committed historical SQL file migrations/0001_init.sql instead of appending 0002_*.sql`,
  SC4233: `// Adding a new @ts-expect-error, as unknown as T, or suppressDiagnostics escape hatch above the baseline count`,
  SC4234: `// Widening a route, command, or job TypeBox schema from Type.Object(...) to Type.Unknown() against the ratchet baseline.`,
  SC4235: `// A previously static AOT route regresses to runtime schema fallback or adds a trusted-json axiom against the ratchet baseline.`,
  SC4236: `// A test file deletes expect(...) assertions or adds test.skip(...) against the ratchet baseline.`,
  SC4237: `CREATE POLICY "unsafe_all_write" ON public.orders FOR UPDATE TO authenticated USING (true) WITH CHECK (true);`,
  SC4238: `// SQL foreign key orders.customer_id REFERENCES customers(id) without a covering btree index on (customer_id).`,
  SC4239: `// RLS policy calls auth.uid() per-row instead of (SELECT auth.uid()) InitPlan wrapping.`,
  SC4259: `// Table public.orders defines two overlapping PERMISSIVE SELECT policies for role authenticated.`,
  SC3054: `@Get("/cases", { tags: ["cases.list", "cases.list"] })\nlistCases() { return []; }`,
  SC3055: `const dynamicPolicy = { parse: "none" as const };\n@Post("/cases", { ...dynamicPolicy })\ncreateCase() { return { ok: true }; }`,
  SC3056: `@Post("/cases", { parse: "raw" })\ncreateCase() { return { ok: true }; }`,
  SC3057: `@Delete("/cases/:id", { allowDeleteBody: false })\ndeleteCase() { return { ok: true }; }`,
  SC4008: `@Command({ name: "orders.route", branches: [{ when: "invalid selector", rpc: "" }] })\nexport class RouteOrderCommand {}`,
  SC4009: `@Command({ name: "orders.route", branchesFallback: "command" })\nexport class RouteOrderFallbackCommand {}`,
  SC4059: `@Get("/ping", { skipAspects: [{ name: "rateLimitAspect", reason: "" }] })\nping() { return { ok: true }; }`,
  SC4060: `@Get("/ping", { skipAspects: [{ name: "nonExistentAspect", reason: "healthcheck" }] })\nping() { return { ok: true }; }`,
  SC4109: `// RLS policy on public.invoices filters by owner_id without a leading B-tree index on (owner_id).\nCREATE POLICY "read_own" ON public.invoices FOR SELECT USING (owner_id = (SELECT auth.uid()));`,
  SC4110: `// SQL references public.ghost_table which is absent from data-catalog.json.\nconst rows = await db.query("SELECT id FROM public.ghost_table");`,
  SC4246: `// src/web/components/Header.svelte reading import.meta.env directly instead of generated/client-env.ts
const appChannel = import.meta.env.VITE_RELEASE_CHANNEL;`,
  SC4247: `// Client/Svelte module using a bare CJS default import that breaks ESM/Vite bundling
import qrcode from "qrcode";`,
  SC4248: `// generated/vite-env.d.ts is out of sync with supacloud.config.ts envSchema; run supacloud-compiler compile`,
  SC6013: `compilePiiRedactor({
  name: "redactOrder",
  fields: [{ path: "customer..email", strategy: "mask_email" }],
});`,
  SC6029: `// PostgreSQL PREPARE rejects query referencing missing column:\nconst q = "SELECT nope FROM public.users WHERE id = $1";`,
  SC6030: `// SQL query modified without refreshing .supacloud/sql-prepare-cache.json:\nconst q = "SELECT id, phone FROM public.users WHERE id = $1";`,
  SC6031: `// Current database schema hash differs from .supacloud/sql-prepare-cache.json schemaHash.`,
  SC6032: `compilePiiRedactor({
  name: "Order",
  fields: [{ path: "missingField", strategy: "redact" }],
  knownPaths: ["id", "email"],
});`,
};

const ROOT = resolve(import.meta.dir, "..");
const DOCS_DIR = resolve(ROOT, "docs/errors");

function collectEntries(): DiagnosticEntry[] {
  const byCode = new Map<string, DiagnosticEntry>();
  const registries = [
    ["compiler", COMPILER_DIAGNOSTIC_CODES] as const,
    ["type-safety", TYPE_SAFETY_DIAGNOSTIC_CODES] as const,
    ["governance", GOVERNANCE_DIAGNOSTIC_CODES] as const,
  ];
  for (const [registry, values] of registries) {
    for (const [name, rawMetadata] of Object.entries(values)) {
      const metadata = "code" in rawMetadata
        ? rawMetadata
        : { code: rawMetadata.errorCode, docsUrl: rawMetadata.docsUrl };
      const existing = byCode.get(metadata.code);
      if (existing && existing.registry !== registry) {
        throw new Error(
          `Diagnostic code ${metadata.code} is claimed by ${existing.registry} and ${registry}; codes must have one owner.`,
        );
      }
      if (existing) {
        if (!existing.names.includes(name)) existing.names.push(name);
        if (existing.docsUrl !== metadata.docsUrl) {
          throw new Error(`Diagnostic code ${metadata.code} has inconsistent documentation URLs.`);
        }
      } else {
        byCode.set(metadata.code, {
          code: metadata.code,
          names: [name],
          docsUrl: metadata.docsUrl,
          registry,
        });
      }
    }
  }
  return [...byCode.values()].sort((left, right) => left.code.localeCompare(right.code));
}

function displayName(name: string): string {
  return name.replaceAll("-", " ");
}

function cause(entry: DiagnosticEntry): string {
  const names = entry.names.map(displayName).join(", ");
  return `The compiler emitted this diagnostic for ${names}. The declaration or generated contract violates a statically checkable SupaCloud rule.`;
}

function fix(entry: DiagnosticEntry): string {
  const names = entry.names.join("` or `");
  if (entry.code === "SC2005") return "Provide a public parent/imported binding, or remove @SkipSelf() when the local scope is intended. A request/job consumer may resolve its owning module's application provider as a parent.";
  if (entry.code === "SC2013") return "Use an explicit local binding or import a single public provider. Re-exporting the same original provider through multiple paths is allowed; distinct origins are ambiguous.";
  if (entry.code === "SC2014") return "Choose @Self() or @SkipSelf() for each parameter. Different parameters may use different modifiers for the same token.";
  if (entry.code === "SC2015") return "Keep request/job providers in their owning feature. Export an application-scoped port and pass request/job data explicitly across features.";
  if (entry.code === "SC2016") return "Give all contributions to a multi token the same scope. Use separate tokens for different lifetimes.";
  if (entry.code === "SC4030") return "Bind the typed aspect to its exact kind and operation name. Route names are METHOD /full/path. Use a generic function for module-wide aspects.";
  if (entry.code === "SC4031") return "Declare permission on every protected route decorator or bind a governed @Command with permission. Keep public routes explicit when enabling requireRoutePermissions.";
  if (entry.code === "SC4032") return "Use the configured permission syntax consistently, or set permissions.syntax explicitly to colon (resource:action) or dot (resource.action) for the project.";
  if (entry.code === "SC4033") return "Narrow the match selectors so at most one aspectPolicies entry weaves an aspect onto each operation, or consolidate the policies. Preview the remove_aspect_policy quickfix before applying it.";
  if (entry.code === "SC4034") return "Break contradictory before/after ordering constraints in defineStaticAspect, aspectRules, aspectPolicies, or fabrics so static aspect ordering forms a directed acyclic graph.";
  if (entry.code === "SC4035") return "Narrow the policy/fabric selector, skip the aspect with an audited skipAspects reason, or update target governance (HTTP method, auth, idempotency, or transaction boundary) to satisfy the aspect eligibility contract.";
  if (entry.code === "SC4036") return "Satisfy the target contract required by the aspect (Effect error mappings, concrete response/output schema, command audit action, enclosing @Module tags, non-public auth, or cache/invalidation tags), or remove the aspect from that operation.";
  if (entry.code === "SC4037") return "Remove the forbidden module import, route the interaction through an authorized facade module listed in fabric.importers.onlyModules, or align the importing module tags with fabric.importers.";
  if (entry.code === "SC4038") return "Reorder the explicit decorator aspects array (or apply the reorder_explicit_aspects quickfix) so source declaration order matches compiled topological execution order.";
  if (entry.code === "SC4039") return "Declare allowExperimental: [\"<targetName>\"] (or [\"*\"]) on the consuming @Module to explicitly opt into the experimental module, provider, or static aspect, or switch to a stable non-experimental dependency.";
  if (entry.code === "SC4040") return "Provide both domainType and permission on rebacGuardAspect(...) (or cascade them from a fabric / @Controller via optionsStrategy: \"merge\" and route/command permission metadata).";
  if (entry.code === "SC4041") return "Align resourceParam with a declared string path/query/body/input field name, change the field schema to accept string values, or explicitly set staticDomainId: \"*\" for collection-level checks.";
  if (entry.code === "SC4042") return "Update domainType or permission to match the catalog declared in ZModel supacloud:rebac / supacloud:rebacRoles, or add the missing domain/permission to schema.zmodel.";
  if (entry.code === "SC4043") return "Reconcile ZModel supacloud:rebac relations, supacloud:rebacRoles ceilings, supacloud:rebacDutyScope, and RLS policies so every declared permission is reachable and every grantable/default relation exists.";
  if (entry.code === "SC4044") return "Set varyBy to \"tenant\" or \"principal\" on non-public read-cache routes (or explicitly pass allowSharedPublicCache: true for strictly non-sensitive shared data), and keep ttlSeconds > 0 / staleWhileRevalidateSeconds >= 0.";
  if (entry.code === "SC4045") return "Use non-empty literal cache tags without wildcards or control characters, and ensure invalidated tags match a declared read tag, allowedTags entry, or catalog table/model.";
  if (entry.code === "SC4046") return "Move direct bucket uploads and queue consumption outside transactional @Command boundaries (use presigned uploads + metadata registration, @Job handlers, or transaction: \"none\" with intent/reconcile).";
  if (entry.code === "SC4047") return "Declare every @InfraResource(kind: \"bucket\") in storageBuckets with valid limits, allowedMimeTypes, and pathPattern/rls rules (or explicitly mark public: true).";
  if (entry.code === "SC4048") return "Align ZModel @@outbox queues, @InfraResource(kind: \"queue\") declarations, @Job({ queue }) consumers, and queueGovernance.externalQueues so no queue is orphaned or misspelled.";
  if (entry.code === "SC4049") return "Align the consuming @Job input CloudEvents data schema with the ZModel outbox table columns and type @pii-redacted fields to accept \"[REDACTED]\" / string.";
  if (entry.code === "SC4050") return "Fix imagePresets names, dimension ceilings (width <= maxWidth, height <= maxHeight), quality (1..100), format/resize/access values, and watermark opacity (0, 1].";
  if (entry.code === "SC4051") return "Move shared mutable state into an injected DI port via defineInjectableAspect({ deps: [...] }), or declare a non-empty audit justification in stateful: { reason: \"...\" }.";
  if (entry.code === "SC4052") return "Provide a non-empty audit reason on suppressDiagnostics, suppress only allowlisted hygiene/metrics/naming/warning codes, and remove stale unused suppressions via the remove_diagnostic_suppression quickfix.";
  if (entry.code === "SC4053") return "Remove or skip one of the mutually exclusive aspects declared in conflictsWith (or apply the remove_explicit_aspect / remove_fabric_weave_rule / remove_aspect_policy quickfix), or narrow the conflicting policy/fabric selector.";
  if (entry.code === "SC4054") return "Weave the exported local static aspect onto a module, controller, route, command, or job boundary (or via a fabric/aspectPolicy), delete dead aspect code, or suppress SC4054 with an audited reason when intentionally exported for external consumption.";
  if (entry.code === "SC4055") return "Reference only declared route params/query/headers schema paths in readCacheAspect keyFields, exclude credential/token fields and [NotCacheKey] ({ \"x-cache-key\": false }) properties from cache keys, and never include ZModel @pii fields in varyBy: \"public\" shared cache keys.";
  if (entry.code === "SC4056") return "Reference a valid CachingProfile declared in cacheGovernance.profiles with positive ttlSeconds/slidingExpirationSeconds, non-negative acquireLockTimeoutMs, valid onLockTimeout (\"throw\" | \"bypass\" | \"serve-stale\"), and tenant/principal isolation on non-public routes.";
  if (entry.code === "SC4057") return "Break any cycles in cacheGovernance.tagDependencies so parent -> dependent cache tags form a strict directed acyclic graph (DAG), and ensure every dependent tag resolves to a declared read tag, allowedTags entry, or catalog table/model when requireTagClosure is enabled.";
  if (entry.code === "SC4058") return "Upgrade the active Bun runtime, TypeScript peer, @supacloud/compiler package, or target PostgreSQL major version to satisfy platformRequirements in supacloud.config.ts.";
  if (entry.code === "SC4256") return "Refactor the matched AST expression to satisfy the configured Oxc syntax-pattern architecture/fabric rule (or apply the replace_syntax_pattern quickfix when replaceWith is declared).";
  if (entry.code === "SC4257") return "Consume the target module through its public non-@Internal facade or port, or explicitly authorize the consumer module/tag in @Internal({ allowModules, allowTags }).";
  if (entry.code === "SC4258") return "Inject the @Closed() / @internalImplement port or base class via constructor DI instead of implementing or extending it across module boundaries, or authorize the implementing module/tag via allowModules / allowTags.";
  if (entry.code === "SC4250") return "Invert the cross-layer dependency via an exported interface/port in an allowed lower layer, or remove the forbidden @Module import via the remove_module_import quickfix.";
  if (entry.code === "SC4251") return "Remove the forbidden module/token/import dependency from the excluded consumer module or tag (or apply the remove_module_import quickfix).";
  if (entry.code === "SC4252") return "Implement the required TypeScript interface(s) and/or extend the required base class on the matching @Controller, @Command, @Job, or @Injectable class.";
  if (entry.code === "SC4108") return "Replace hard runtime blockers (`eval`/`new Function`/`.node` addons such as `ajv`, `depd`, `bcrypt`, `argon2`, `sharp`, `node:vm`) with zero-eval pure-ESM or Bun built-ins. Pure-JS soft slow-paths (`reflect-metadata`, `typeorm`, etc.) remain runnable under Hybrid `publishAot: \"compatible\"` (`aotProfile: \"aot-compatible\"`) or `publishAot: false`, or may be scope-suppressed with an explicit audit reason.";
  if (entry.code === "SC4253") return "Replace legacy non-AOT packages (`bcrypt`, `jsonwebtoken`, `uuid`, `axios`, `dotenv`, `ajv`, `ioredis`, etc.) with native Bun/WebCrypto or Pure-ESM AOT equivalents, migrate CommonJS syntax to Pure ESM, or apply the replace_legacy_aot_import quickfix.";
  if (entry.code === "SC4254") return "Return object literal properties in a consistent canonical order across branches (or apply the canonicalize_object_shape quickfix / compileCanonicalObjectMaterializer) and avoid mutating objects with `delete` so JSC Hidden Classes stay monomorphic.";
  if (entry.code === "SC4255") return "Add a covering PostgreSQL B-tree composite index matching the .linq / .read.sql / inline SELECT query E-S-R or E-G-S access path (leading equality columns from JOIN ON / WHERE =, followed by GROUP BY / SELECT DISTINCT / ORDER BY / Keyset Cursor sort columns and WHERE range columns, eliminating PGlite / PostgreSQL EXPLAIN Seq Scan and Sort degradations) via the add_zmodel_composite_index QuickFix (@@index([...]) in schema.zmodel) or CREATE INDEX CONCURRENTLY IF NOT EXISTS in migrations/*.sql.";
  if (entry.code === "SC4249") return "Decompose complex modules, controllers, handlers, commands, or jobs so LOC, statement count, cyclomatic complexity, parameter count, and constructor dependency count stay within configured codeMetrics thresholds.";
  if (entry.code === "SC4244") return "Remove synchronous heavy media imports, process_immediately: true, and unbounded inline base64 JSON payloads from controllers; use Rust image-gateway signed URLs or async Media Pipeline / Storage uploads.";
  if (entry.code === "SC4245") return "Declare idempotency: \"required\", explicit timeoutSec, and any required static aspect roles on queue-consuming @Job handlers.";
  if (entry.code === "SC4216") return "Rename the controller, command, job, or route path prefix to conform to the configured fabric namingConventions rule.";
  if (entry.code === "SC4217") return "Remove the disallowed outbound module dependency (or apply the remove_module_import quickfix) and route cross-domain interactions through an allowed port or module layer.";
  if (entry.code === "SC4240") return "Remove the restricted import/token usage or widen allowedModules/allowedTags in the can-only-be-used-from architecture rule.";
  if (entry.code === "SC4241") return "Bind the required static aspect or semantic role explicitly, via defaultAspects/aspectPolicies, or via a fabric.";
  if (entry.code === "SC4242") return "Replace the experimental module/token/import with a stable API or explicitly opt in via allowModules/allowTags.";
  if (entry.code === "SC4243") return "Rename the module, controller, command, job, query, provider token, or permission to satisfy the declared naming-convention rule.";
  if (entry.code === "SC3029") return "Declare route tags and invalidateTags as static arrays of non-empty string literals so cache invalidation and OpenAPI metadata remain deterministically analyzable.";
  if (entry.code === "SC4103") return "Reference only columns declared on the target schema.table in DataCatalog, or regenerate DataCatalog after adding the column via a reviewed forward migration.";
  if (entry.code === "SC4104") return "Match the highest $N SQL placeholder index to the exact number of elements in the static parameter array passed to .query(sql, params).";
  if (entry.code === "SC4105") return "Remove readCacheAspect from mutating HTTP routes and @Command boundaries; use invalidateTags on writes and bind readCacheAspect only to idempotent read operations.";
  if (entry.code === "SC4106") return "Order telemetry/observability aspects outside rate-limit, bulkhead, and circuit-breaker aspects so rejected requests are still observed in metrics and traces.";
  if (entry.code === "SC4107") return "Never mark an Effect error mapping with both outcomeUnknown: true and retryable: true, and declare explicit tagged error mappings on Effect-governed @Command routes.";
  if (entry.code === "SC4201") return "Remove the forbidden package/module import flagged by architectureRules (forbid-import) and use an approved platform port or adapter.";
  if (entry.code === "SC4202") return "Declare explicit permission, audit action, idempotency, and required aspects on every @Command covered by require-command-governance.";
  if (entry.code === "SC4203") return "Move mutating SQL statements out of @Controller classes into a governed durable @Command transaction.";
  if (entry.code === "SC4204") return "Keep src/shared utilities pure and domain-agnostic; move database clients, command ledgers, and feature I/O into owning feature modules or trusted host adapters.";
  if (entry.code === "SC4205") return "Register or import the unowned source file inside its owning @Module feature slice (or an explicitly allowed host entrypoint), or delete dead files.";
  if (entry.code === "SC4206") return "Route mutations on Command-governed tables through the generated typed Command HTTP client rather than direct browser supabase.from(...).insert/update/delete calls.";
  if (entry.code === "SC4207") return "Do not write directly to tables owned by another feature module in db/modules.ts; invoke that feature's exported application port or durable @Command.";
  if (entry.code === "SC4208") return "Import only from another feature's public @Module exports / index contract instead of deep-importing its internal files.";
  if (entry.code === "SC4209") return "Require authenticated/permission access or bind a governed @Command on mutating POST/PUT/PATCH/DELETE routes (or explicitly document a verified webhook signature guard).";
  if (entry.code === "SC4210") return "Declare every accessed environment variable in supacloud.config.ts under envSchema with its required, secret, and validation rules.";
  if (entry.code === "SC4211") return "Supply every envSchema variable marked required: true in the target environment bindings or deployment secret store.";
  if (entry.code === "SC4212") return "Update the environment variable value so it satisfies the enum allowlist and regex pattern declared in envSchema.";
  if (entry.code === "SC4213") return "Never reference envSchema variables marked secret: true in browser/client modules; move secret access to a trusted server @Command, host adapter, or Edge Function.";
  if (entry.code === "SC4214") return "Enable FORCE ROW LEVEL SECURITY and add explicit authenticated RLS policies before querying the table from client/browser code.";
  if (entry.code === "SC4215") return "Exclude @pii and @deny sensitive columns from client select() projections, or expose a sanitized read view/DTO.";
  if (entry.code === "SC4220") return "Split oversized source files into focused contracts, pure domain rules, commands, and controllers below hygiene.maxFileLines.";
  if (entry.code === "SC4221") return "Extract focused pure helper functions so every handler and command method stays below hygiene.maxMethodLines.";
  if (entry.code === "SC4222") return "Bind the @Command to a route, worker @Job, or durable facade, or remove the dead @Command class.";
  if (entry.code === "SC4230") return "Restore the stricter governance tier, Fabric verification rule, or contract declaration instead of weakening baseline governance settings.";
  if (entry.code === "SC4231") return "Restore strict TypeScript compilerOptions in tsconfig.json; do not weaken strictness flags below the committed baseline.";
  if (entry.code === "SC4232") return "Revert edits to already-committed historical SQL migration files and append a new forward migration file instead.";
  if (entry.code === "SC4233") return "Remove newly introduced type/lint/diagnostic suppression escape hatches and fix the underlying static contract violation.";
  if (entry.code === "SC4234") return "Restore the stricter route, command, or job TypeBox schema contract instead of widening it against the governance ratchet baseline.";
  if (entry.code === "SC4235") return "Preserve static AOT schema coverage and remove newly introduced trusted-json axioms against the governance ratchet baseline.";
  if (entry.code === "SC4236") return "Restore deleted expect(...) assertions and remove newly introduced test.skip/todo markers against the governance ratchet baseline.";
  if (entry.code === "SC4237") return "Replace unconditional USING (true) / WITH CHECK (true) RLS policies on mutating or private tables with tenant/principal predicates (Splinter 0024).";
  if (entry.code === "SC4238") return "Add a covering btree index on foreign-key columns referenced by RLS or joins (Splinter 0001).";
  if (entry.code === "SC4239") return "Wrap auth.uid() / auth.jwt() / current_setting() calls in (SELECT ...) inside RLS USING/WITH CHECK expressions (Splinter 0003).";
  if (entry.code === "SC4259") return "Consolidate multiple permissive RLS policies for the same table, role, and command into a single combined policy (Splinter 0006).";
  if (entry.code === "SC3054") return "Deduplicate values in route tags and invalidateTags string-literal arrays.";
  if (entry.code === "SC3055") return "Declare route body policy properties (parse, allowDeleteBody, tags, invalidateTags) as static literals without spreads or computed keys.";
  if (entry.code === "SC3056") return "Set route parse exclusively to the literal \"none\" or omit the property to keep the default parser.";
  if (entry.code === "SC3057") return "Set allowDeleteBody to literal true only on HTTP DELETE routes that also declare an explicit body schema.";
  if (entry.code === "SC4008") return "Declare @Command branches as distinct static equality objects ({ when, rpc, transaction, audit, idempotency, boundary }) without also setting a top-level rpc.";
  if (entry.code === "SC4009") return "Set branchesFallback to \"reject\" or \"command\" only when @Command also declares at least one branch.";
  if (entry.code === "SC4059") return "Declare skipAspects as a static array of { name, reason } literals with non-empty justification strings.";
  if (entry.code === "SC4060") return "Remove obsolete skipAspects entries or verify the aspect name / role:<role> selector matches configured defaultAspects, aspectPolicies, fabrics, or requires.";
  if (entry.code === "SC4109") return "Add a leading B-tree index covering the column referenced in the RLS USING predicate to prevent sequential scans.";
  if (entry.code === "SC4110") return "Define the referenced table in ZModel and regenerate data-catalog.json, or correct the table name in the SQL query.";
  if (entry.code === "SC6029") return "Fix the SQL syntax, table, or column mismatch rejected by PostgreSQL PREPARE.";
  if (entry.code === "SC6030") return "Refresh .supacloud/sql-prepare-cache.json against local PGlite or PostgreSQL after adding or modifying static SQL queries.";
  if (entry.code === "SC6031") return "Re-run live SQL PREPARE verification to refresh .supacloud/sql-prepare-cache.json after schema changes.";
  if (entry.code === "SC6032") return "Reference only declared field paths present in knownPaths or the target contract schema when configuring compilePiiRedactor.";
  if (entry.code === "SC4246") return "Read public client configuration exclusively through generated/client-env.ts (readClientEnv / loadSupacloudRuntimeConfig) rather than scattered import.meta.env accesses.";
  if (entry.code === "SC4247") return "Use a named ESM import or namespace import (import * as pkg from \"...\") instead of a bare CommonJS default import in client/Svelte code.";
  if (entry.code === "SC4248") return "Regenerate generated/client-env.ts and generated/vite-env.d.ts via supacloud-compiler compile and commit the updated files.";
  if (entry.code === "SC6013") return "Use valid dot-separated identifier paths (with optional [] array suffixes, e.g. \"customer.email\" or \"items[].phone\") in compilePiiRedactor rules.";
  if (entry.code === "SC6014") return "Use only field paths declared in knownPaths / the contract schema when configuring compile-time contract rules.";
  if (entry.code === "SC6015") return "Use valid dot-separated field paths (with optional [] array segments) and consistent min/max/minLength/maxLength bounds.";
  if (entry.code === "SC6016") return "Do not mutate Route, @Command, or @Job boundary parameters, RequestContext/JobContext, or @Immutable() / ImmutableValue DTOs in place; clone or project a new object/array instead.";
  if (entry.code === "SC6017") return "Forward the available AbortSignal (e.g. { signal } or { signal: ctx.signal }) into fetch(...) and signal-accepting async I/O calls, or apply the forward_abort_signal quickfix.";
  if (entry.code === "SC6018") return "Bind Disposable / AsyncDisposable resources ([Symbol.dispose] / [Symbol.asyncDispose]) with `using` or `await using` instead of `const`/`let` (or apply the convert_to_using quickfix) for deterministic block-exit disposal.";
  if (entry.code === "SC6019") return "Replace synchronous event-loop-blocking *Sync(...) calls inside async handlers, commands, jobs, or aspects with non-blocking async APIs such as node:fs/promises (or apply the replace_sync_io_call quickfix).";
  if (entry.code === "SC6020") return "Expose an AbortSignal or options?: { readonly signal?: AbortSignal } parameter on @Injectable async methods invoking fetch(...) or cancellable async I/O (or apply the add_abort_signal_parameter + forward_abort_signal quickfix chain).";
  if (entry.code === "SC6021") return "Pass a static string literal message template to structured logger methods and attach dynamic values as a structured context object (e.g. logger.info(\"Order settled\", { orderId })).";
  if (entry.code === "SC6022") return "Mask or redact ZModel @pii / @deny fields and credential keys before passing them to structured loggers (via generated pii.ts redactors, .logdef logProperties compile-time flattening, or the redact_log_pii_field quickfix).";
  if (entry.code === "SC6023") return "Do not swallow exceptions in empty catch blocks or discard original error provenance when re-wrapping errors; propagate cancellation errors and pass { cause: err } (or apply the preserve_error_cause quickfix).";
  if (entry.code === "SC6024") return "Replace Math.random() inside governed @Controller, @Command, @Job, @Injectable, and static Aspect paths with WebCrypto CSPRNG crypto.randomUUID() or crypto.getRandomValues(...) (or apply the replace_insecure_random quickfix).";
  if (entry.code === "SC6025") return "Remove unbounded identifier keys (userId, tenantId, requestId, traceId, orderId) and ZModel @pii/@deny fields from metric dimensions/tags; keep metric tags strictly to bounded low-cardinality enums.";
  if (entry.code === "SC6026") return "Fix redundant self-assignments (x = x), replace self-comparisons (x !== x) with explicit Number.isNaN(x) or the intended peer operand, and remove duplicate if / else if branch conditions.";
  if (entry.code === "SC6027") return "Replace dynamic new RegExp(runtimeInput) inside governed boundaries with a compile-time static regex literal (/.../), exact string matching (.includes / .startsWith), or declarative ContractFieldRule patterns.";
  if (entry.code === "SC6028") return "Rewrite the compile-time regular expression or ContractFieldRule.pattern with star-height 1 atomic tokens, non-overlapping alternations, and mandatory delimiters so matching runs in linear O(n) time.";
  if (entry.code === "SC2012") return "Use typed constructor parameters and compiler-generated scope factories instead of runtime inject() or injection contexts.";
  if (entry.code === "SC6007") return "Keep raw SQL results unknown and validate them with an explicit result decoder.";
  if (entry.code === "SC6008") return "Use parameterized SQL templates for values; raw SQL must be a static literal.";
  if (entry.code === "SC6012") return "Use the governed Supabase client/Postrust transport, RxJS for the existing reactive boundary, and Workflow/Command for durable execution. If an alternative is required, list its package explicitly in `typeSafety.allowAlternativeLibraries` and cover the boundary with focused governance tests.";
  if (entry.code.startsWith("SC81")) return "Correct the `@InfraResource` declaration or the module/command/job resource use. Declare each logical resource once, reference only declared resources, and keep operations within `read | write | publish | consume`.";
  if (entry.registry === "type-safety") return `Replace the unsafe type escape reported by \`${names}\` with an explicit type, \`unknown\` plus narrowing, or a constrained generic.`;
  if (entry.code.startsWith("SC1")) return `Inspect the module graph and change the dependency or scope declaration that triggered \`${names}\`. Keep dependencies one-way and make the smallest shared contract explicit.`;
  if (entry.code.startsWith("SC2")) return `Correct the provider or token declaration associated with \`${names}\`. Prefer a named provider, an explicit module export, and a boundary owned by the consuming layer.`;
  if (entry.code.startsWith("SC3")) return `Correct the route path, parameter binding, schema, or redirect associated with \`${names}\`. Keep request and response contracts explicit and status-specific.`;
  if (entry.code.startsWith("SC4")) return `Correct the command, job, or aspect declaration associated with \`${names}\`. Declare permission, persistence, idempotency, and execution order instead of relying on runtime inference.`;
  if (entry.code.startsWith("SC5")) return `Remove the unused root provider or make its ownership explicit. Generated output should contain only reachable providers.`;
  if (entry.code.startsWith("SC6")) return `Make the feature state machine and its transitions agree. Use declared states, commands, routes, and governance metadata as the single source of truth.`;
  if (entry.code.startsWith("SC7")) return `Replace the unsafe type escape reported by \`${names}\` with an explicit type, \`unknown\` plus narrowing, or a constrained generic.`;
  if (entry.code.startsWith("SC9")) return `Migrate off the deprecated declaration reported by \`${names}\` before its scheduled removeIn compiler version (run \`supacloud-compiler migrate --write\` when an automated codemod is registered).`;
  return `Follow the diagnostic suggestion for \`${names}\` and add a focused regression fixture before updating the snapshot.`;
}

function reproduction(entry: DiagnosticEntry): string {
  return `Place the example below in a focused compiler fixture and assert that \`${entry.code}\` is reported with a file location. The fixture must fail before the fix and pass after it.`;
}

function counterexample(entry: DiagnosticEntry): string {
  const example = COUNTEREXAMPLES[entry.code];
  if (!example) throw new Error(`Missing counterexample for diagnostic code ${entry.code}`);
  return `// Expected diagnostic: ${entry.code}\n${example}`;
}

function renderPage(entry: DiagnosticEntry): string {
  return `<!-- Generated by scripts/check_diagnostic_docs.ts. Edit the generator when changing this contract. -->
# ${entry.code}: ${entry.names[0]}

## Meaning

${cause(entry)}

## Fix

${fix(entry)}

## Reproduction

${reproduction(entry)}

## Failing Example

\`\`\`ts
${counterexample(entry)}
\`\`\`

## Registry

- Diagnostic names: ${entry.names.map((name) => `\`${name}\``).join(", ")}
- Owner: \`${entry.registry}\`
- Documentation URL: ${entry.docsUrl}
`;
}

function renderIndex(entries: DiagnosticEntry[]): string {
  const rows = entries.map((entry) =>
    `| [${entry.code}](${entry.code}.md) | ${entry.names.map((name) => `\`${name}\``).join(", ")} | ${entry.registry} |`,
  );
  const fence = "```";
  return `# Compiler Diagnostic Codes

Every public compiler diagnostic has a stable code, an actionable page, and a
negative fixture requirement. Codes are owned by exactly one registry; aliases
may share a page only when they describe the same rule family.

Run the gate with:

${fence}sh
bun run check:diagnostic-docs
${fence}

To intentionally regenerate the generated pages after a reviewed diagnostic
contract change:

${fence}sh
bun scripts/check_diagnostic_docs.ts --write
${fence}

| Code | Diagnostic names | Owner |
| --- | --- | --- |
${rows.join("\n")}
`;
}

async function main(): Promise<void> {
  const entries = collectEntries();
  for (const entry of entries) counterexample(entry);
  const write = process.argv.includes("--write");
  const missing: string[] = [];
  const invalid: string[] = [];

  if (write) await mkdir(DOCS_DIR, { recursive: true });
  for (const entry of entries) {
    const path = join(DOCS_DIR, `${entry.code}.md`);
    const expected = renderPage(entry);
    if (write) {
      await writeFile(path, expected, "utf8");
      continue;
    }
    try {
      const content = await readFile(path, "utf8");
      if (content !== expected) invalid.push(`${entry.code}: page is stale; run bun scripts/check_diagnostic_docs.ts --write`);
    } catch {
      missing.push(entry.code);
    }
  }

  const indexPath = join(DOCS_DIR, "README.md");
  if (write) {
    await writeFile(indexPath, renderIndex(entries), "utf8");
    console.log(`updated ${entries.length} diagnostic pages in ${DOCS_DIR}`);
    return;
  }
  try {
    const index = await readFile(indexPath, "utf8");
    if (index !== renderIndex(entries)) invalid.push("README.md: index is stale; run bun scripts/check_diagnostic_docs.ts --write");
  } catch {
    missing.push("README.md");
  }
  if (missing.length > 0 || invalid.length > 0) {
    throw new Error([
      "Diagnostic documentation gate failed.",
      ...(missing.length > 0 ? [`Missing: ${missing.join(", ")}`] : []),
      ...invalid.map((item) => `Invalid: ${item}`),
      "Run: bun scripts/check_diagnostic_docs.ts --write",
    ].join("\n"));
  }
  console.log(`ok: ${entries.length} diagnostic codes documented`);
}

if (import.meta.main) await main();
